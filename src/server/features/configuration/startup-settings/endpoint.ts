/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { problem } from '../../../platform/http/problem.js';
import type { StartupSettings } from './use-case.js';

const endpoint = '/api/configuration/startup-settings';
const workspaceRoot = z.strictObject({ workspaceRoot: z.string().min(1) });
const invalidRoot = problem(
  'INVALID_WORKSPACE_ROOT',
  400,
  'Enter the absolute path of a directory the relay can read and search.',
);

export function registerStartupSettings(app: FastifyInstance, settings: StartupSettings): void {
  app.get(endpoint, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await settings.read();
    } catch {
      return reply
        .code(500)
        .type('application/problem+json')
        .send(problem('STARTUP_SETTINGS_UNAVAILABLE', 500, 'Could not read the startup settings.'));
    }
  });

  app.put(endpoint, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = workspaceRoot.safeParse(request.body);
    if (!parsed.success) return reply.code(400).type('application/problem+json').send(invalidRoot);
    try {
      const snapshot = await settings.save(parsed.data.workspaceRoot);
      if (snapshot === null)
        return reply.code(400).type('application/problem+json').send(invalidRoot);
      return snapshot;
    } catch {
      return reply
        .code(500)
        .type('application/problem+json')
        .send(
          problem('STARTUP_SETTINGS_SAVE_FAILED', 500, 'Could not save the workspace default.'),
        );
    }
  });
}
