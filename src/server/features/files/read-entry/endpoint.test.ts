/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { registerReadEntry } from './endpoint.js';
import { FilesystemWorkspaceFiles } from '../../../platform/filesystem/filesystem-workspace-files.js';

describe('file preview route', () => {
  it('streams ranged media and exact archive downloads from the authorized workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-media-endpoint-'));
    const app = fastify();
    onTestFinished(async () => {
      await app.close();
      await rm(root, { recursive: true });
    });
    const bytes = Buffer.from([0, 3, 5, 7, 9, 255]);
    await writeFile(join(root, 'clip.mp4'), bytes);
    await writeFile(join(root, 'archive été.tar.gz'), bytes);
    await symlink(join(root, 'clip.mp4'), join(root, 'alias.mp4'));
    registerReadEntry(app, {
      workspaces: { resolve: async () => ({ id: 'one', name: 'one', realPath: root }) },
      files: new FilesystemWorkspaceFiles(),
    });
    const url = (path: string, content?: string) =>
      '/api/workspaces/one/files/preview?' +
      new URLSearchParams({ path, ...(content ? { content } : {}) });
    expect((await app.inject(url('clip.mp4'))).json()).toEqual({
      kind: 'media',
      path: 'clip.mp4',
      mediaType: 'video/mp4',
      size: 6,
    });
    for (const [range, start, end] of [
      ['bytes=1-3', 1, 3],
      ['bytes=4-', 4, 5],
      ['bytes=-2', 4, 5],
    ] as const) {
      const response = await app.inject({ url: url('clip.mp4', 'media'), headers: { range } });
      expect(response.statusCode).toBe(206);
      expect(response.headers).toMatchObject({
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/6`,
        'content-length': String(end - start + 1),
      });
      expect(response.rawPayload).toEqual(bytes.subarray(start, end + 1));
    }
    const invalid = await app.inject({
      url: url('clip.mp4', 'media'),
      headers: { range: 'bytes=100-' },
    });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.headers['content-range']).toBe('bytes */6');
    const path = 'archive été.tar.gz';
    const head = await app.inject({ method: 'HEAD', url: url(path, 'download') });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('6');
    expect(head.payload).toBe('');
    const download = await app.inject(url(path, 'download'));
    expect(download.headers['content-type']).toBe('application/octet-stream');
    expect(download.headers['content-disposition']).toBe(
      "attachment; filename*=UTF-8''archive%20%C3%A9t%C3%A9.tar.gz",
    );
    expect(download.rawPayload).toEqual(bytes);
    expect((await app.inject(url(path, 'media'))).statusCode).toBe(415);
    expect((await app.inject(url('alias.mp4', 'media'))).statusCode).toBe(403);
    expect((await app.inject(url('../clip.mp4', 'download'))).statusCode).toBe(403);
  });

  it('validates requests and returns a read-only preview', async () => {
    const app = fastify();
    registerReadEntry(app, {
      workspaces: { resolve: async () => ({ id: 'one', name: 'one', realPath: '/safe' }) },
      files: {
        list: async () => ({ kind: 'missing' }),
        read: async (_root, path) => ({
          kind: 'available',
          preview: { kind: 'file', path, content: 'hello', size: 5 },
        }),
      },
    });
    for (const query of ['', '?path=a&path=b', '?path=%00', `?path=${'a'.repeat(4097)}`]) {
      expect((await app.inject(`/api/workspaces/one/files/preview${query}`)).statusCode).toBe(400);
    }
    expect(
      (await app.inject('/api/workspaces/one/files/preview?path=docs%2Fhello.txt')).json(),
    ).toEqual({ kind: 'file', path: 'docs/hello.txt', content: 'hello', size: 5 });
    await app.close();
  });
  it.each([
    ['missing', 404],
    ['unreadable', 403],
    ['unsupported', 415],
    ['too-large', 413],
  ] as const)('maps %s without exposing paths', async (kind, status) => {
    const app = fastify();
    registerReadEntry(app, {
      workspaces: { resolve: async () => ({ id: 'one', name: 'one', realPath: '/safe' }) },
      files: { list: async () => ({ kind: 'missing' }), read: async () => ({ kind }) },
    });
    expect((await app.inject('/api/workspaces/one/files/preview?path=hello')).statusCode).toBe(
      status,
    );
    await app.close();
  });
});
