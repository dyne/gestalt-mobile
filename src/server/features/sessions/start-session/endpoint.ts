/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { publicSession } from '../application/public-session.js';
import type { RelaySessionSnapshot } from '../model/relay-session.js';
import { idempotencyKey } from '../../../platform/http/idempotency.js';
import { parseStartSessionRequest } from './request.js';
import { startSession } from './use-case.js';
import { SkillProfileError } from '../../skills/model/errors.js';
import { problem } from '../../../platform/http/problem.js';
import {
  WriterAcquisitionError,
  writerAcquisitionProblem,
} from '../application/writer-acquisition.js';

export function registerStartSession(
  app: FastifyInstance,
  deps: Parameters<typeof startSession>[1] & {
    idempotency?: {
      get(scope: string, key: string): { statusCode: number; body: string } | null;
      put(scope: string, key: string, statusCode: number, body: string): void;
    };
    reportFailure?(operation: string, error: unknown): void;
  },
): void {
  app.post('/api/sessions', { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const key = idempotencyKey(request.headers);
    const body = parseStartSessionRequest(request.body);
    if (!body)
      return reply.code(400).type('application/problem+json').send({
        type: 'urn:gestalt-mobile:error:invalid-start-session-request',
        title: 'Invalid start session request',
        status: 400,
        detail: 'Workspace, profile, and Codex session settings must be valid.',
        code: 'INVALID_START_SESSION_REQUEST',
        retryable: false,
      });
    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const prior = key ? deps.idempotency?.get('start-session', key) : null;
    if (prior) {
      try {
        const cached = JSON.parse(prior.body) as {
          fingerprint?: string;
          response?: RelaySessionSnapshot;
        } & RelaySessionSnapshot;
        if (cached.fingerprint === fingerprint && cached.response)
          return reply.code(prior.statusCode).send(publicSession(cached.response));
        // Pre-binding receipts are compatible only with an omitted selection.
        if (cached.fingerprint === undefined && body.selection === undefined && cached.id)
          return reply.code(prior.statusCode).send(publicSession(cached));
      } catch {
        /* Corrupt receipts never become authority or echo their contents. */
      }
      return reply
        .code(409)
        .type('application/problem+json')
        .send(
          problem(
            'IDEMPOTENCY_KEY_REUSED',
            409,
            'This request key belongs to different session settings. Use a new request key.',
          ),
        );
    }
    // Managed creation may already have reached the provider even when no
    // success response was recorded. Never resolve a later default on retry.
    const pending = key ? deps.idempotency?.get('start-session-request', key) : null;
    if (pending) {
      try {
        const receipt = JSON.parse(pending.body) as { fingerprint?: unknown };
        if (typeof receipt.fingerprint === 'string' && receipt.fingerprint !== fingerprint)
          return reply
            .code(409)
            .type('application/problem+json')
            .send(
              problem(
                'IDEMPOTENCY_KEY_REUSED',
                409,
                'This request key belongs to different session settings. Use a new request key.',
              ),
            );
      } catch {
        /* An uncertain receipt never permits another creation. */
      }
      return reply
        .code(503)
        .type('application/problem+json')
        .send(
          problem(
            'OUTCOME_UNKNOWN',
            503,
            'This session creation is pending or uncertain. Review saved sessions before starting another.',
          ),
        );
    }
    let started;
    try {
      started = await startSession(body, {
        ...deps,
        reserveAccount: deps.reserveAccount
          ? (id, account) => {
              if (account.mode === 'managed' && key && deps.idempotency) {
                const receipt = JSON.stringify({ fingerprint, sessionId: id });
                deps.idempotency.put('start-session-request', key, 503, receipt);
                if (deps.idempotency.get('start-session-request', key)?.body !== receipt)
                  throw new Error('OUTCOME_UNKNOWN');
              }
              deps.reserveAccount!(id, account);
            }
          : undefined,
      });
    } catch (error) {
      deps.reportFailure?.('start-session', error);
      if (error instanceof WriterAcquisitionError) {
        const failure = writerAcquisitionProblem(error.kind);
        return reply
          .code(failure.status)
          .type('application/problem+json')
          .send(problem(failure.code, failure.status, failure.detail, failure.retryable));
      }
      const knownFailure = error instanceof Error ? sessionStartProblem(error.message) : null;
      if (knownFailure)
        return reply.code(knownFailure.status).type('application/problem+json').send(knownFailure);
      if (error instanceof Error && error.message === 'CODEX_EXECUTOR_MODEL_UNAVAILABLE')
        return reply
          .code(400)
          .type('application/problem+json')
          .send(
            problem(
              error.message,
              400,
              'The executor model is unavailable in Codex. Choose an available model in New session settings and retry.',
              true,
            ),
          );
      if (
        error instanceof Error &&
        (error.message.startsWith('SESSION_SCRATCH_') ||
          error.message.startsWith('SCRATCH_CLEANUP_'))
      )
        return reply
          .code(503)
          .type('application/problem+json')
          .send(
            problem(
              'SESSION_WORKSPACE_UNAVAILABLE',
              503,
              'The selected workspace is busy or its temporary ownership could not be confirmed. Retry shortly.',
              true,
            ),
          );
      if (
        error instanceof Error &&
        ['ORG_EXECUTOR_PROFILE_UNAVAILABLE', 'ORG_EXECUTOR_PROFILE_INVALID'].includes(error.message)
      )
        return reply
          .code(503)
          .type('application/problem+json')
          .send(
            problem(
              error.message,
              503,
              'The installed Org-plan executor profile could not be configured. Restore the Gestalt agent profile and retry.',
            ),
          );
      if (error instanceof SkillProfileError)
        return reply
          .code(400)
          .type('application/problem+json')
          .send(
            problem(
              error.code,
              400,
              error.code === 'UNKNOWN_SKILL_PROFILE'
                ? 'The selected skill profile does not exist.'
                : 'The selected skill profile is invalid.',
            ),
          );
      throw error;
    }
    const response = publicSession(started);
    if (key)
      deps.idempotency?.put('start-session', key, 202, JSON.stringify({ fingerprint, response }));
    return reply.code(202).send(response);
  });
}

/** Public guidance is allowlisted; runtime messages can contain private paths or credentials. */
function sessionStartProblem(code: string) {
  switch (code) {
    case 'INDEPENDENT_SESSION_DENIED':
      return problem(
        code,
        403,
        'An independent session is not permitted by current host/provider policy. Wait for usage to reset. The original session remains pinned.',
        false,
      );
    case 'MANAGED_UNSUPPORTED':
    case 'OUTCOME_UNKNOWN':
    case 'DOWNGRADE_DENIED':
    case 'CREDENTIAL_STALE':
    case 'SESSION_STALE':
    case 'WORKSPACE_CHANGED':
    case 'ISOLATION_UNPROVEN':
    case 'REQUEST_INVALID':
    case 'REVOKED':
    case 'PRINCIPAL_MISMATCH':
    case 'CAPABILITY_UNSUPPORTED':
    case 'VERSION_UNSUPPORTED':
    case 'BINDING_INVALID':
    case 'BINDING_PERSISTENCE_UNAVAILABLE':
    case 'ACCOUNT_UNAVAILABLE':
    case 'ACCOUNT_REQUIRED':
      return problem(
        code,
        503,
        'The selected account cannot be verified. Check the host account configuration before trying again. Existing history is preserved.',
        false,
      );
    case 'SESSION_REPLACEMENT_CHANGED':
      return problem(
        code,
        409,
        'The running session changed. Review the workspace and try again.',
        true,
      );
    case 'SESSION_REPLACEMENT_BUSY':
      return problem(
        code,
        409,
        'The running session has work or requests that need attention. Let it finish and try again.',
        true,
      );
    case 'SESSION_HANDOFF_FAILED':
      return problem(
        code,
        503,
        'The handoff could not be saved. The previous session and its history are still available.',
        true,
      );
    case 'SESSION_REPLACEMENT_UNAVAILABLE':
      return problem(
        code,
        503,
        'Session replacement requires an available provider runtime.',
        true,
      );
    case 'CODEX_MODEL_UNAVAILABLE':
      return problem(
        code,
        400,
        'The selected model is unavailable. Choose an available model in New session settings and retry.',
        true,
      );
    case 'WORKSPACE_NOT_FOUND':
      return problem(
        code,
        404,
        'The selected workspace is no longer available. Select an existing workspace and retry.',
        true,
      );
    case 'PROFILE_NOT_FOUND':
      return problem(
        code,
        400,
        'The selected launcher profile is unavailable. Refresh New session settings and retry.',
        true,
      );
    case 'LLM_RUNTIME_UNAVAILABLE':
      return problem(
        code,
        503,
        'The selected provider runtime is unavailable. Check the provider installation and authentication, then retry.',
        true,
      );
    default:
      return null;
  }
}
