/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import {
  gitCommitSettings,
  gitRouteChange,
  type GitRouteChange,
  type GitCommitState,
  type GitCommitSettings,
} from '../../../../shared/contracts/git-commit.js';

export type GitCommitConfiguration = {
  read(): Promise<GitCommitState>;
  save(settings: GitCommitSettings): Promise<GitCommitState>;
  selectRoute(input: GitRouteChange): Promise<GitCommitState>;
  test(settings: GitCommitSettings): Promise<void>;
};

export function registerGitCommitSettings(
  app: FastifyInstance,
  settings: GitCommitConfiguration,
): void {
  const path = '/api/configuration/git-commit';
  app.get(path, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await settings.read();
    } catch {
      return reply.code(500).send({ code: 'GIT_SETTINGS_UNAVAILABLE' });
    }
  });
  app.put(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const change = gitRouteChange.safeParse(request.body);
    const input = gitCommitSettings.safeParse(request.body);
    try {
      if (change.success) return await settings.selectRoute(change.data);
      if (!input.success) return reply.code(400).send({ code: 'INVALID_GIT_SETTINGS' });
      return await settings.save(input.data);
    } catch (error) {
      if (error instanceof Error && error.message === 'SIGNING_CONFIRMATION_REQUIRED')
        return reply.code(409).send({ code: error.message });
      return reply.code(500).send({ code: 'GIT_SETTINGS_UNAVAILABLE' });
    }
  });
  app.post(path + '/test', async (request, reply) => {
    const input = gitCommitSettings.safeParse(request.body);
    if (!input.success || !input.data.fingerprint)
      return reply.code(400).send({ code: 'INVALID_GIT_SETTINGS' });
    try {
      await settings.test(input.data);
      return { verified: true };
    } catch {
      return reply.code(422).send({ code: 'GIT_SIGNING_FAILED' });
    }
  });
}
