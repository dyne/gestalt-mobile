/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import type { FastifyInstance } from 'fastify';
import { problem } from '../../../platform/http/problem.js';
import type { SessionAccountChoices } from './use-case.js';

export function registerSessionAccountChoices(
  app: FastifyInstance,
  choices: SessionAccountChoices,
) {
  for (const url of ['/api/session-accounts', '/api/sessions/:id/account-choice'])
    app.get(url, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        return await choices.read((request.params as { id?: string }).id);
      } catch {
        return reply
          .code(503)
          .send(
            problem(
              'ACCOUNT_UNAVAILABLE',
              503,
              'Account identity or policy is unavailable. Existing sessions remain pinned.',
            ),
          );
      }
    });
}
