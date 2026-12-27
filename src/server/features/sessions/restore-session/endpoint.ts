/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { publicSession } from '../application/public-session.js';
import { WorkspaceSessionConflict } from '../application/workspace-conflict.js';

import { idempotencyKey } from '../../../platform/http/idempotency.js';
import { RelaySession, relayOwnsWriter } from '../model/relay-session.js';
import type { RestoreSessionResult } from '../../../platform/codex/session-runtime.js';
import type { RelaySessionSnapshot } from '../model/relay-session.js';
import { canRestore } from './use-case.js';

export function registerRestoreSession(
  app: FastifyInstance,
  deps: {
    find(id: string): RelaySessionSnapshot | null;
    validate?(session: RelaySessionSnapshot): Promise<RelaySessionSnapshot>;
    restore(session: RelaySessionSnapshot): Promise<RestoreSessionResult | RelaySessionSnapshot>;
    save(session: RelaySessionSnapshot): void;
    ownsWriter?(id: string): boolean;
    close?(id: string): void | Promise<void>;
    /** Release only this failed recovery's resources; never a successor writer. */
    cleanupFailedRestore?(
      recovery: RelaySessionSnapshot,
      stillCurrent: () => boolean,
    ): void | Promise<void>;
    idempotency?: {
      get(scope: string, key: string): { statusCode: number; body: string } | null;
      put(scope: string, key: string, statusCode: number, body: string): void;
    };
  },
): void {
  app.post('/api/sessions/:id/restore', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const key = idempotencyKey(request.headers);
    const scope = `restore-session:${id}`;
    const prior = key ? deps.idempotency?.get(scope, key) : null;
    if (prior)
      return reply
        .code(prior.statusCode)
        .send(publicSession(JSON.parse(prior.body) as RelaySessionSnapshot));
    let session = deps.find(id);
    if (!session) return reply.code(404).send({ code: 'SESSION_NOT_FOUND' });
    try {
      session = (await deps.validate?.(session)) ?? session;
    } catch {
      return reply.code(502).send({ code: 'RESTORE_FAILED' });
    }
    // Opening an already live session is a safe no-op. It must not tear down or
    // replace this relay's writer merely because a client retried Open while the
    // session was becoming ready.
    const staleWriter = relayOwnsWriter(session) && deps.ownsWriter?.(id) === false;
    if (!canRestore(session) && !staleWriter) {
      if (relayOwnsWriter(session)) return reply.send(publicSession(session));
      return reply.code(409).send({ code: 'SESSION_CANNOT_RESTORE' });
    }
    const recovering = RelaySession.rehydrate(session).beginRecovery(
      new Date().toISOString(),
    ).snapshot;
    deps.save(recovering);
    const sameLifecycle = (current: RelaySessionSnapshot | null, snapshot: RelaySessionSnapshot) =>
      current?.state === snapshot.state &&
      current.id === snapshot.id &&
      current.provider === snapshot.provider &&
      current.workspaceId === snapshot.workspaceId &&
      current.workspacePath === snapshot.workspacePath &&
      current.desiredState === snapshot.desiredState &&
      current.threadId === snapshot.threadId &&
      current.updatedAt === snapshot.updatedAt &&
      current.failureCount === snapshot.failureCount;
    const stillCurrent = () => {
      const current = deps.find(id);
      return sameLifecycle(current, recovering) || sameLifecycle(current, session);
    };
    let restored: RestoreSessionResult | RelaySessionSnapshot;
    try {
      restored = await deps.restore(session);
    } catch (error) {
      // Check ownership before any cleanup side effects, then use an attempt
      // scope which stays safe if a successor is created while release waits.
      if (!stillCurrent()) return reply.code(502).send({ code: 'RESTORE_FAILED' });
      try {
        if (deps.cleanupFailedRestore) await deps.cleanupFailedRestore(recovering, stillCurrent);
        else await deps.close?.(id);
      } catch {
        return reply.code(502).send({ code: 'RESTORE_FAILED' });
      }
      // The pre-I/O recovery marker must never strand a saved session: keep
      // its original thread and inactive state available for a later Open.
      const current = deps.find(id);
      // Stop, deletion or a newer recovery owns its durable state. A failed
      // older attempt may not publish its original snapshot over that owner.
      if (!current || !stillCurrent()) return reply.code(502).send({ code: 'RESTORE_FAILED' });
      const retained = {
        ...session,
        account: current.account ?? session.account,
        ...(current.executionPolicy ? { executionPolicy: current.executionPolicy } : {}),
      };
      deps.save(
        staleWriter
          ? RelaySession.rehydrate(retained).stop(new Date().toISOString()).snapshot
          : retained,
      );
      if (error instanceof WorkspaceSessionConflict) throw error;
      return reply.code(502).send({ code: 'RESTORE_FAILED' });
    }
    const response =
      'session' in restored
        ? {
            ...restored.session,
            ...(restored.replacementCreated
              ? { recovery: { historyUnavailable: true, replacementCreated: true } }
              : {}),
          }
        : restored;
    deps.save(response);
    const settled =
      (response.state === 'ready' || response.state === 'turnActive') &&
      deps.ownsWriter &&
      !deps.ownsWriter(id)
        ? RelaySession.rehydrate(response).stop(new Date().toISOString()).snapshot
        : response;
    if (settled !== response) deps.save(settled);
    const publicResponse = publicSession(settled);
    if (key) deps.idempotency?.put(scope, key, 200, JSON.stringify(publicResponse));
    return reply.send(publicResponse);
  });
}
