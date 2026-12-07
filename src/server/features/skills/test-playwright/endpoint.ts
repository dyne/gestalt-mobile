/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PlaywrightDiagnostic } from '../../../../shared/contracts/managed-playwright.js';
import { problem } from '../../../platform/http/problem.js';
import type { WorkspaceCatalog } from '../../catalog/application/ports.js';

const requestSchema = z.object({ workspaceId: z.string().min(1) }).strict();

export type TestPlaywrightDependencies = {
  workspaces: Pick<WorkspaceCatalog, 'resolve'>;
  testPlaywright(cwd: string): Promise<PlaywrightDiagnostic>;
};

export function registerTestPlaywright(
  app: FastifyInstance,
  deps: TestPlaywrightDependencies,
): void {
  let running = false;
  app.post('/api/skills/playwright/test', async (request, reply) => {
    const input = requestSchema.safeParse(request.body);
    if (!input.success)
      return reply
        .code(400)
        .type('application/problem+json')
        .send(problem('INVALID_SKILL_REQUEST', 400, 'A workspace ID is required.'));
    if (running)
      return reply
        .code(409)
        .type('application/problem+json')
        .send(
          problem('PLAYWRIGHT_TEST_RUNNING', 409, 'A Playwright test is already running.', true),
        );
    running = true;
    try {
      const workspace = await deps.workspaces.resolve(input.data.workspaceId);
      return await deps.testPlaywright(workspace.realPath);
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND')
        return reply
          .code(404)
          .type('application/problem+json')
          .send(problem('WORKSPACE_NOT_FOUND', 404, 'The requested workspace was not found.'));
      return reply
        .code(502)
        .type('application/problem+json')
        .send(
          problem('PLAYWRIGHT_TEST_FAILED', 502, 'The Playwright test could not complete.', true),
        );
    } finally {
      running = false;
    }
  });
}
