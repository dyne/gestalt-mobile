/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerTestPlaywright } from './endpoint.js';

it('runs the launch test only for a resolved workspace and prevents overlapping tests', async () => {
  const app = fastify();
  const started = Promise.withResolvers<string>();
  const complete = Promise.withResolvers<{ installation: 'absent' }>();
  const testPlaywright = vi.fn(async (cwd: string) => {
    started.resolve(cwd);
    return complete.promise;
  });
  const inject = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/skills/playwright/test', payload });
  registerTestPlaywright(app, {
    workspaces: {
      resolve: async (id) => {
        if (id !== 'known') throw new Error('WORKSPACE_NOT_FOUND');
        return { id, name: 'work', realPath: '/authorized/workspace' };
      },
    },
    testPlaywright,
  });

  try {
    expect((await inject({ workspaceId: 'known', executablePath: '/untrusted' })).statusCode).toBe(
      400,
    );
    expect((await inject({ workspaceId: 'missing' })).statusCode).toBe(404);
    expect(testPlaywright).not.toHaveBeenCalled();
    const first = inject({ workspaceId: 'known' }).then((response) => response);
    try {
      expect(await started.promise).toBe('/authorized/workspace');
      expect((await inject({ workspaceId: 'known' })).statusCode).toBe(409);
    } finally {
      complete.resolve({ installation: 'absent' });
      await first;
    }
    expect((await first).json()).toEqual({ installation: 'absent' });
    expect((await inject({ workspaceId: 'known' })).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
