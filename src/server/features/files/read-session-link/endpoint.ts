/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import {
  linkedLocalFiles,
  localFilePathFromHref,
} from '../../../../shared/contracts/local-file-link.js';
import type { RelaySessionSnapshot } from '../../sessions/model/relay-session.js';
import { toChatItems, type HistoryTurn } from '../../sessions/get-history/history-mapper.js';
import type { FileContentResult, FilePreviewResult } from '../application/ports.js';
import { fileResponseMode, sendFileContent, sendPreview } from '../file-response.js';

/** Files outside the workspace are readable only when linked by this session's assistant. */
export function registerReadSessionLink(
  app: FastifyInstance,
  deps: {
    find(id: string): RelaySessionSnapshot | null;
    readHistory(session: RelaySessionSnapshot): Promise<{ turns: HistoryTurn[] }>;
    readWorkspaceFile(root: string, path: string): Promise<FilePreviewResult>;
    readLinkedFile(root: string, path: string): Promise<FilePreviewResult>;
    openWorkspaceFile?(root: string, path: string): Promise<FileContentResult>;
    openLinkedFile?(root: string, path: string): Promise<FileContentResult>;
  },
): void {
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/sessions/:id/files/preview',
    handler: async (request, reply) => {
      const { path, content } = request.query as Record<string, unknown>;
      const mode = fileResponseMode(content);
      if (
        mode === null ||
        typeof path !== 'string' ||
        path.length > 4096 ||
        localFilePathFromHref(path, false) !== path
      )
        return reply.code(400).send({ code: 'INVALID_FILE_PREVIEW' });
      const session = deps.find((request.params as { id: string }).id);
      if (!session) return reply.code(404).send({ code: 'SESSION_NOT_FOUND' });
      try {
        const linked = async () =>
          toChatItems((await deps.readHistory(session)).turns).some(
            (item) => item.kind === 'agent' && linkedLocalFiles(item.text).includes(path),
          );
        if (mode === 'preview') {
          const workspacePreview = await deps.readWorkspaceFile(session.workspacePath, path);
          if (workspacePreview.kind === 'available') return sendPreview(reply, workspacePreview);
          if (!(await linked())) return reply.code(403).send({ code: 'FILE_PREVIEW_NOT_LINKED' });
          return sendPreview(reply, await deps.readLinkedFile(session.workspacePath, path), false);
        }
        if (!deps.openWorkspaceFile || !deps.openLinkedFile)
          return reply.code(503).send({ code: 'SESSION_FILE_PREVIEW_UNAVAILABLE' });
        const workspaceFile = await deps.openWorkspaceFile(session.workspacePath, path);
        if (workspaceFile.kind === 'available')
          return sendFileContent(request, reply, workspaceFile, mode);
        if (!(await linked())) return reply.code(403).send({ code: 'FILE_PREVIEW_NOT_LINKED' });
        return sendFileContent(
          request,
          reply,
          await deps.openLinkedFile(session.workspacePath, path),
          mode,
        );
      } catch {
        return reply.code(503).send({ code: 'SESSION_FILE_PREVIEW_UNAVAILABLE' });
      }
    },
  });
}
