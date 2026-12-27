/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { publicSession } from '../application/public-session.js';

import { idempotencyKey } from '../../../platform/http/idempotency.js';
import type { RelaySessionSnapshot } from '../model/relay-session.js';

export function registerStopSession(
  app: FastifyInstance,
  deps: {
    find(id: string): RelaySessionSnapshot | null;
    stop(session: RelaySessionSnapshot): RelaySessionSnapshot;
    save(session: RelaySessionSnapshot): void;
    close(id: string): void | Promise<void>;
    idempotency?: {
      get(scope: string, key: string): { statusCode: number; body: string } | null;
      put(scope: string, key: string, statusCode: number, body: string): void;
    };
  },
): void {
  app.post('/api/sessions/:id/stop', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const key = idempotencyKey(request.headers);
    const scope = `stop-session:${id}`;
    const prior = key ? deps.idempotency?.get(scope, key) : null;
    if (prior)
      return reply
        .code(prior.statusCode)
        .send(publicSession(JSON.parse(prior.body) as RelaySessionSnapshot));
    const session = deps.find(id);
    if (!session) return reply.code(404).send({ code: 'SESSION_NOT_FOUND' });
    const stopped = deps.stop(session);
    deps.save(stopped);
    await deps.close(id);
    const response = publicSession(stopped);
    if (key) deps.idempotency?.put(scope, key, 202, JSON.stringify(response));
    return reply.code(202).send(response);
  });
}
