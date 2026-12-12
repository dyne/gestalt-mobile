/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import type { FastifyInstance } from 'fastify';
import type { WorkspaceCatalog } from '../../catalog/application/ports.js';
import type { WorkspaceFileSource } from '../application/ports.js';
import { fileResponseMode, sendFileContent, sendPreview } from '../file-response.js';

export function registerReadEntry(
  app: FastifyInstance,
  deps: {
    workspaces: Pick<WorkspaceCatalog, 'resolve'>;
    files: WorkspaceFileSource;
  },
): void {
  if (!deps.files.read) return;
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/workspaces/:workspaceId/files/preview',
    handler: async (request, reply) => {
      const { path, content } = request.query as Record<string, unknown>;
      const mode = fileResponseMode(content);
      if (mode === null || typeof path !== 'string' || path.includes('\0') || path.length > 4096)
        return reply.code(400).send({ code: 'INVALID_FILE_PREVIEW' });
      try {
        const workspace = await deps.workspaces.resolve(
          (request.params as { workspaceId: string }).workspaceId,
        );
        if (mode === 'preview')
          return sendPreview(reply, await deps.files.read!(workspace.realPath, path));
        if (!deps.files.openContent)
          return reply.code(503).send({ code: 'WORKSPACE_FILES_UNAVAILABLE' });
        return sendFileContent(
          request,
          reply,
          await deps.files.openContent(workspace.realPath, path),
          mode,
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND')
          return reply.code(404).send({ code: 'WORKSPACE_NOT_FOUND' });
        return reply.code(503).send({ code: 'WORKSPACE_FILES_UNAVAILABLE' });
      }
    },
  });
}
