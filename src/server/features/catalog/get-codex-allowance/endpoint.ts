/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import type { CodexAllowance } from '../../../../shared/contracts/codex-allowance.js';
import { problem } from '../../../platform/http/problem.js';
import { z } from 'zod';

export type CodexAllowanceReader = {
  read(): Promise<CodexAllowance>;
  readForSession?(sessionId: string): Promise<CodexAllowance>;
};

const querySchema = z.object({ sessionId: z.string().min(1).max(128).optional() }).strict();

export function registerGetCodexAllowance(
  app: FastifyInstance,
  reader: CodexAllowanceReader,
): void {
  app.get('/api/codex/allowance', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = querySchema.safeParse(request.query);
    if (!query.success)
      return reply.code(400).send(problem('REQUEST_INVALID', 400, 'Invalid allowance selection.'));
    try {
      if (query.data.sessionId !== undefined) {
        if (!reader.readForSession) throw new Error('CODEX_ALLOWANCE_UNAVAILABLE');
        return await reader.readForSession(query.data.sessionId);
      }
      return await reader.read();
    } catch {
      return reply
        .code(503)
        .type('application/problem+json')
        .send(
          problem(
            'CODEX_ALLOWANCE_UNAVAILABLE',
            503,
            'Codex allowance is temporarily unavailable.',
          ),
        );
    }
  });
}
