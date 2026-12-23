/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import {
  gitCommitSettings,
  type GitCommitSettings,
} from '../../../../shared/contracts/git-commit.js';

export type GitCommitConfiguration = {
  read(): Promise<GitCommitSettings>;
  save(settings: GitCommitSettings): Promise<void>;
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
    const input = gitCommitSettings.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ code: 'INVALID_GIT_SETTINGS' });
    try {
      await settings.save(input.data);
      return input.data;
    } catch {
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
