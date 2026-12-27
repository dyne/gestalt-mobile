/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CodexAutoResetStatus } from '../../../../shared/contracts/codex-allowance.js';
import { problem } from '../../../platform/http/problem.js';

export type CodexAutoResetPreferences = {
  status(sessionId?: string): CodexAutoResetStatus | Promise<CodexAutoResetStatus>;
  setEnabled(enabled: boolean, sessionId?: string): void | Promise<void>;
};

const querySchema = z.strictObject({ sessionId: z.string().min(1).max(128).optional() });

export function registerCodexAutoReset(
  app: FastifyInstance,
  preferences: CodexAutoResetPreferences,
): void {
  app.get('/api/codex/allowance/auto-reset', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ code: 'INVALID_CODEX_AUTO_RESET' });
    try {
      return await preferences.status(query.data.sessionId);
    } catch {
      return reply
        .code(503)
        .send(
          problem(
            'CODEX_ALLOWANCE_UNAVAILABLE',
            503,
            'Codex reset preferences are temporarily unavailable.',
          ),
        );
    }
  });
  app.put('/api/codex/allowance/auto-reset', async (request, reply) => {
    const parsed = z.strictObject({ enabled: z.boolean() }).safeParse(request.body);
    const query = querySchema.safeParse(request.query);
    if (!parsed.success || !query.success)
      return reply.code(400).send({ code: 'INVALID_CODEX_AUTO_RESET' });
    try {
      await preferences.setEnabled(parsed.data.enabled, query.data.sessionId);
      return await preferences.status(query.data.sessionId);
    } catch {
      return reply
        .code(503)
        .send(
          problem(
            'CODEX_ALLOWANCE_UNAVAILABLE',
            503,
            'Codex reset preferences are temporarily unavailable.',
          ),
        );
    }
  });
}
