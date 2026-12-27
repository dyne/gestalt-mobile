/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accountActionSchema } from '../../../../shared/contracts/codex-accounts.js';
import { problem } from '../../../platform/http/problem.js';
import type { CodexAccounts } from './use-case.js';

export function registerCodexAccounts(app: FastifyInstance, accounts: CodexAccounts): void {
  const path = '/api/configuration/codex-accounts';
  app.addHook('onClose', async () => accounts.close());
  app.get(path, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await accounts.read();
    } catch {
      return reply
        .code(503)
        .send(
          problem(
            'ACCOUNT_UNAVAILABLE',
            503,
            'Accounts could not be refreshed. Retry or check the host.',
          ),
        );
    }
  });
  app.post(path, { bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = accountActionSchema.safeParse(request.body);
    if (!input.success)
      return reply
        .code(400)
        .send(problem('REQUEST_INVALID', 400, 'Check the account action and label.'));
    try {
      return reply.code(202).send(await accounts.change(input.data));
    } catch {
      return reply
        .code(409)
        .send(
          problem(
            'ACCOUNT_OPERATION_FAILED',
            409,
            'The account action is unavailable or another action is pending. Refresh and retry.',
          ),
        );
    }
  });
  for (const method of ['GET', 'DELETE'] as const)
    app.route({
      method,
      url: `${path}/operations/:operationRef`,
      handler: async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const input = z.strictObject({ operationRef: z.string().uuid() }).safeParse(request.params);
        if (!input.success)
          return reply.code(400).send(problem('REQUEST_INVALID', 400, 'Invalid operation.'));
        try {
          const operation = await accounts.operation(input.data.operationRef, method === 'DELETE');
          return (
            operation ??
            reply
              .code(404)
              .send(
                problem('ACCOUNT_OPERATION_FAILED', 404, 'Refresh accounts to verify the outcome.'),
              )
          );
        } catch {
          return reply
            .code(503)
            .send(
              problem(
                'ACCOUNT_UNAVAILABLE',
                503,
                'Check the host and refresh accounts to verify the outcome.',
              ),
            );
        }
      },
    });
}
