/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FileContentResult, FilePreviewResult } from './application/ports.js';
import { fileMediaType } from './domain/media-type.js';

type ContentMode = 'download' | 'media';
export function fileResponseMode(value: unknown): 'preview' | ContentMode | null {
  if (value === undefined) return 'preview';
  return value === 'download' || value === 'media' ? value : null;
}

export function sendPreview(reply: FastifyReply, result: FilePreviewResult, directories = true) {
  if (result.kind === 'available' && (directories || result.preview.kind !== 'directory'))
    return reply.send(result.preview);
  return sendFileError(reply, result.kind === 'available' ? 'unsupported' : result.kind);
}

function sendFileError(reply: FastifyReply, kind: Exclude<FilePreviewResult['kind'], 'available'>) {
  const [status, code] = (
    {
      missing: [404, 'FILE_PREVIEW_NOT_FOUND'],
      unreadable: [403, 'FILE_PREVIEW_UNREADABLE'],
      unsupported: [415, 'FILE_PREVIEW_UNSUPPORTED'],
      'too-large': [413, 'FILE_PREVIEW_TOO_LARGE'],
    } as const
  )[kind];
  return reply.code(status).send({ code });
}

function byteRange(header: string | undefined, size: number) {
  const match = header && /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end ? null : { start, end };
}

function attachmentName(path: string) {
  return encodeURIComponent(path.split('/').at(-1) || 'download').replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export async function sendFileContent(
  request: FastifyRequest,
  reply: FastifyReply,
  result: FileContentResult,
  mode: ContentMode,
) {
  if (result.kind !== 'available') return sendFileError(reply, result.kind);
  const { file } = result;
  try {
    if (reply.raw.destroyed) {
      await file.close();
      return reply;
    }
    const type = fileMediaType(file.path);
    if (mode !== 'download' && !type) {
      await file.close();
      return sendFileError(reply, 'unsupported');
    }
    const head = request.method === 'HEAD';
    const range = head ? undefined : byteRange(request.headers.range, file.size);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Accept-Ranges', 'bytes');
    if (range === null) {
      await file.close();
      return reply.header('Content-Range', `bytes */${file.size}`).code(416).send();
    }

    if (mode === 'download') {
      reply.type('application/octet-stream');
      reply.header(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${attachmentName(file.path)}`,
      );
    } else {
      reply.type(type!);
    }
    if (range) {
      reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
      reply.header('Content-Length', range.end - range.start + 1);
    } else {
      reply.header('Content-Length', file.size);
    }
    if (head || file.size === 0) {
      await file.close();
      return reply.send();
    }

    const stream = file.read(range ?? { start: 0, end: file.size - 1 });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void file.close().catch(() => undefined);
    };
    stream.once('end', close).once('close', close).once('error', close);
    reply.raw.once('close', () => {
      stream.destroy();
      close();
    });
    return reply.send(stream);
  } catch {
    await file.close().catch(() => undefined);
    return reply
      .removeHeader('Content-Length')
      .removeHeader('Content-Range')
      .removeHeader('Content-Disposition')
      .type('application/json')
      .code(503)
      .send({ code: 'WORKSPACE_FILES_UNAVAILABLE' });
  }
}
