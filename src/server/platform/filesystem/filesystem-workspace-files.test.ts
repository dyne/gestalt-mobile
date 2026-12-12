/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  realpath,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

import { parseRelativeDirectory } from '../../features/files/domain/relative-directory.js';
import { FilesystemWorkspaceFiles } from './filesystem-workspace-files.js';

const directory = (value: string) => parseRelativeDirectory(value)!;

describe('FilesystemWorkspaceFiles', () => {
  it('creates the Org upload directory and preserves existing plans with keep-both', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-org-upload-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const files = new FilesystemWorkspaceFiles();
    const upload = (content: string) =>
      files.upload(root, {
        directory: '.gestalt',
        filename: 'roadmap.org',
        conflict: 'keep-both',
        content: Buffer.from(content),
      });
    expect(await upload('original')).toMatchObject({
      kind: 'available',
      path: '.gestalt/roadmap.org',
    });
    const second = await upload('second');
    expect(second.kind).toBe('available');
    if (second.kind === 'available') {
      expect(second.path).not.toBe('.gestalt/roadmap.org');
      expect(await readFile(join(root, second.path), 'utf8')).toBe('second');
    }
    expect(await readFile(join(root, '.gestalt', 'roadmap.org'), 'utf8')).toBe('original');
    expect(
      await files.upload(root, {
        directory: '',
        filename: 'other.org',
        conflict: 'reject',
        content: Buffer.from('chosen root'),
      }),
    ).toMatchObject({ kind: 'available', path: 'other.org' });
    expect(await readFile(join(root, 'other.org'), 'utf8')).toBe('chosen root');
  });

  it.each(['symlink', 'file'])(
    'does not upload through a .gestalt %s or accept path traversal',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'gestalt-org-upload-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const workspace = join(root, 'workspace'),
        outside = join(root, 'outside');
      await mkdir(workspace);
      await mkdir(outside);
      const files = new FilesystemWorkspaceFiles();
      expect(
        await files.upload(workspace, {
          directory: '.gestalt',
          filename: '../escape.org',
          conflict: 'keep-both',
          content: Buffer.from('no'),
        }),
      ).toEqual({ kind: 'invalid-destination' });
      expect(await readdir(workspace)).toEqual([]);
      if (kind === 'symlink') await symlink(outside, join(workspace, '.gestalt'));
      else await writeFile(join(workspace, '.gestalt'), 'preserve');
      expect(
        await files.upload(workspace, {
          directory: '.gestalt',
          filename: 'plan.org',
          conflict: 'keep-both',
          content: Buffer.from('no'),
        }),
      ).toEqual({ kind: 'invalid-destination' });
      expect(await readdir(outside)).toEqual([]);
      if (kind === 'file')
        expect(await readFile(join(workspace, '.gestalt'), 'utf8')).toBe('preserve');
    },
  );

  it('rejects folder creation through symlinks and preserves existing targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    const outside = await mkdtemp(join(tmpdir(), 'gestalt-files-outside-'));
    await symlink(outside, join(root, 'link'));
    const files = new FilesystemWorkspaceFiles();
    expect(await files.createDirectory(root, { directory: 'link', name: 'escape' })).toEqual({
      kind: 'invalid-destination',
    });
    expect(await files.createDirectory(root, { directory: '', name: 'link' })).toEqual({
      kind: 'conflict',
      replaceAllowed: false,
    });
    expect(await files.createDirectory(root, { directory: '', name: '.git' })).toEqual({
      kind: 'invalid-destination',
    });
    expect(await readdir(outside)).toEqual([]);
  });

  it('does not create a folder when its destination parent is replaced by a symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    const outside = await mkdtemp(join(tmpdir(), 'gestalt-files-outside-'));
    await mkdir(join(root, 'destination'));
    const files = new FilesystemWorkspaceFiles(
      { lstat, readdir: (path, options) => readdir(path, options), realpath, stat },
      {
        afterParentCheck: async () => {
          await rename(join(root, 'destination'), join(root, 'original'));
          await symlink(outside, join(root, 'destination'));
        },
      },
    );
    expect(await files.createDirectory(root, { directory: 'destination', name: 'escape' })).toEqual(
      { kind: 'invalid-destination' },
    );
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(join(root, 'original'))).toEqual([]);
  });

  it('returns bounded deterministic pages and leaves symlinks disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'alpha'), 'a');
    await writeFile(join(root, '.dot'), 'd');
    await writeFile(join(root, '文'), 'u');
    await mkdir(join(root, '.git'));
    await symlink(join(root, 'nested'), join(root, 'internal-link'));
    await symlink(tmpdir(), join(root, 'escaping-link'));
    const files = new FilesystemWorkspaceFiles();
    const first = await files.list(root, { directory: directory(''), limit: 2 });
    expect(first).toMatchObject({
      kind: 'available',
      page: {
        entries: [
          { name: 'nested', kind: 'directory' },
          { name: '.dot', kind: 'file' },
        ],
      },
    });
    if (first.kind !== 'available') throw new Error('page unavailable');
    const second = await files.list(root, {
      directory: directory(''),
      limit: 20,
      cursor: first.page.nextCursor,
    });
    expect(second).toMatchObject({ kind: 'available' });
    if (second.kind !== 'available') throw new Error('page unavailable');
    expect([...first.page.entries, ...second.page.entries].map((entry) => entry.name)).toEqual([
      'nested',
      '.dot',
      'alpha',
      '文',
      'escaping-link',
      'internal-link',
    ]);
    expect(second.page.entries.find((entry) => entry.name === 'escaping-link')).toEqual({
      name: 'escaping-link',
      path: 'escaping-link',
      kind: 'symlink',
    });
    expect(await files.list(root, { directory: directory('internal-link'), limit: 1 })).toEqual({
      kind: 'missing',
    });
  });

  it('rejects malformed and stale cursors without exposing a filesystem path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await writeFile(join(root, 'one'), '1');
    await writeFile(join(root, 'two'), '2');
    const files = new FilesystemWorkspaceFiles();
    expect(
      await files.list(root, { directory: directory(''), limit: 1, cursor: 'not-a-cursor' }),
    ).toEqual({ kind: 'invalid-cursor' });
    const page = await files.list(root, { directory: directory(''), limit: 1 });
    if (page.kind !== 'available' || !page.page.nextCursor) throw new Error('missing cursor');
    await writeFile(join(root, 'three'), '3');
    expect(
      await files.list(root, { directory: directory(''), limit: 1, cursor: page.page.nextCursor }),
    ).toEqual({ kind: 'stale-cursor' });
  });

  it('uses Unicode code-point order rather than UTF-16 code-unit order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await writeFile(join(root, '\uE000'), 'bmp');
    await writeFile(join(root, '\u{10000}'), 'astral');
    const page = await new FilesystemWorkspaceFiles().list(root, {
      directory: directory(''),
      limit: 10,
    });
    expect(page).toMatchObject({ kind: 'available' });
    if (page.kind !== 'available') throw new Error('page unavailable');
    expect(page.page.entries.map((entry) => entry.name)).toEqual(['\uE000', '\u{10000}']);
  });

  it('returns sanitized missing, non-directory, unreadable, and disappearing outcomes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await writeFile(join(root, 'regular'), 'file');
    await writeFile(join(root, '.git'), 'protected');
    const files = new FilesystemWorkspaceFiles();
    expect(await files.list(root, { directory: directory('missing'), limit: 1 })).toEqual({
      kind: 'missing',
    });
    expect(await files.list(root, { directory: directory('regular'), limit: 1 })).toEqual({
      kind: 'not-directory',
    });
    const rootPage = await files.list(root, { directory: directory(''), limit: 10 });
    expect(rootPage).toMatchObject({ kind: 'available' });
    if (rootPage.kind !== 'available') throw new Error('page unavailable');
    expect(rootPage.page.entries.map((entry) => entry.name)).not.toContain('.git');
    const disappearing = new FilesystemWorkspaceFiles({
      lstat: async (path) => {
        if (String(path).endsWith('/gone')) {
          const error = Object.assign(new Error('gone'), { code: 'ENOENT' });
          throw error;
        }
        return lstat(path);
      },
      readdir: async () => ['gone'],
      realpath,
      stat,
    });
    expect(await disappearing.list(root, { directory: directory(''), limit: 1 })).toEqual({
      kind: 'available',
      page: { directory: '', entries: [] },
    });
    const unreadable = new FilesystemWorkspaceFiles({
      lstat,
      readdir: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      realpath,
      stat,
    });
    expect(await unreadable.list(root, { directory: directory(''), limit: 1 })).toEqual({
      kind: 'unreadable',
    });
  });

  it('copies project content recursively and omits generated directories by exact name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-folder-copy-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const project = join(root, 'project');
    const omitted = [
      'tmp',
      '.git',
      'src/.cache',
      'src/nested/build',
      'src/node_modules',
      'src/nested/dist',
    ];
    for (const path of [...omitted, 'builder', 'src/nested/empty']) {
      await mkdir(join(project, path), { recursive: true });
    }
    await writeFile(join(project, 'src/nested/build/artifact'), 'original');
    await writeFile(join(project, 'src/nested/cache'), 'regular file');
    await writeFile(join(project, '.env.example'), 'example');
    await mkdir(join(root, 'out'));
    const files = new FilesystemWorkspaceFiles();
    expect(
      await files.copy(root, {
        source: 'project',
        destinationDirectory: 'out',
        conflict: 'reject',
      }),
    ).toMatchObject({ kind: 'available', path: 'out/project' });
    const copied = join(root, 'out/project');
    for (const path of omitted)
      await expect(lstat(join(copied, path))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(join(copied, 'builder'))).toEqual([]);
    expect(await readdir(join(copied, 'src/nested/empty'))).toEqual([]);
    expect(await readFile(join(copied, 'src/nested/cache'), 'utf8')).toBe('regular file');
    expect(await readFile(join(copied, '.env.example'), 'utf8')).toBe('example');
    expect(await readFile(join(project, 'src/nested/build/artifact'), 'utf8')).toBe('original');
  });

  it('renames files and folders in place and preserves both entries on a collision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-rename-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'project/build'), { recursive: true });
    await writeFile(join(root, 'project/build/a'), 'one');
    await writeFile(join(root, 'project/build/b'), 'two');
    const files = new FilesystemWorkspaceFiles();
    const file = {
      source: 'project/build/a',
      destinationDirectory: 'project/build',
      conflict: 'reject' as const,
    };
    expect(await files.move(root, { ...file, newName: 'b' })).toEqual({
      kind: 'conflict',
      replaceAllowed: false,
    });
    expect(await readFile(join(root, 'project/build/b'), 'utf8')).toBe('two');
    for (const newName of ['../outside', '.git', '   '])
      expect(await files.move(root, { ...file, newName })).toEqual({ kind: 'invalid-destination' });
    expect(await files.copy(root, { ...file, newName: 'c' })).toEqual({
      kind: 'invalid-destination',
    });
    expect(await files.move(root, { ...file, newName: 'c' })).toMatchObject({
      kind: 'available',
      path: 'project/build/c',
    });
    expect(
      await files.move(root, {
        source: 'project',
        destinationDirectory: '',
        conflict: 'reject',
        newName: 'My project',
      }),
    ).toMatchObject({ kind: 'available', path: 'My project' });
    expect(await readdir(root)).toEqual(['My project']);
    expect(await readdir(join(root, 'My project/build'))).toEqual(['b', 'c']);
    expect(await readFile(join(root, 'My project/build/c'), 'utf8')).toBe('one');
  });

  it('copies, moves, uploads and deletes only workspace-relative regular entries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await mkdir(join(root, 'from', 'nested'), { recursive: true });
    await mkdir(join(root, 'to'));
    await writeFile(join(root, 'from', 'nested', 'source'), 'bytes');
    const files = new FilesystemWorkspaceFiles();
    expect(
      await files.copy(root, { source: 'from', destinationDirectory: 'to', conflict: 'reject' }),
    ).toMatchObject({ kind: 'available', path: 'to/from', entryKind: 'directory' });
    expect(await readFile(join(root, 'to', 'from', 'nested', 'source'), 'utf8')).toBe('bytes');
    expect(
      await files.move(root, {
        source: 'to/from/nested/source',
        destinationDirectory: '',
        conflict: 'reject',
      }),
    ).toMatchObject({ kind: 'available', path: 'source' });
    expect(
      await files.upload(root, {
        directory: '',
        filename: 'upload.bin',
        conflict: 'reject',
        content: Buffer.from([0, 255]),
      }),
    ).toMatchObject({ kind: 'available', path: 'upload.bin' });
    expect(await readFile(join(root, 'upload.bin'))).toEqual(Buffer.from([0, 255]));
    expect(await files.delete(root, { path: 'to', recursive: true })).toMatchObject({
      kind: 'available',
      entryKind: 'directory',
    });
    expect(await files.delete(root, { path: '.git', recursive: true })).toEqual({
      kind: 'protected',
    });
    await mkdir(join(root, '.git'));
    await writeFile(join(root, '.git', 'sentinel'), 'protected');
    expect(
      await files.copy(root, {
        source: 'source',
        destinationDirectory: '.git',
        conflict: 'reject',
      }),
    ).toEqual({ kind: 'invalid-destination' });
    expect(
      await files.move(root, {
        source: 'source',
        destinationDirectory: '.git',
        conflict: 'reject',
      }),
    ).toEqual({ kind: 'invalid-destination' });
    expect(await readFile(join(root, '.git', 'sentinel'), 'utf8')).toBe('protected');
  });

  it('does not overwrite a target created while a reject upload is being published', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    const files = new FilesystemWorkspaceFiles(
      { lstat, readdir: (path, options) => readdir(path, options), realpath, stat },
      { beforePublish: async () => writeFile(join(root, 'raced.txt'), 'raced') },
    );

    expect(
      await files.upload(root, {
        directory: '',
        filename: 'raced.txt',
        conflict: 'reject',
        content: Buffer.from('upload'),
      }),
    ).toEqual({ kind: 'unreadable' });
    expect(await readFile(join(root, 'raced.txt'), 'utf8')).toBe('raced');
  });

  it('does not follow a destination parent replaced by an escaping symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    const outside = await mkdtemp(join(tmpdir(), 'gestalt-files-outside-'));
    await mkdir(join(root, 'destination'));
    await writeFile(join(outside, 'sentinel'), 'outside');
    const files = new FilesystemWorkspaceFiles(
      { lstat, readdir: (path, options) => readdir(path, options), realpath, stat },
      {
        afterParentCheck: async () => {
          await rename(join(root, 'destination'), join(root, 'original-destination'));
          await symlink(outside, join(root, 'destination'));
        },
      },
    );

    expect(
      await files.upload(root, {
        directory: 'destination',
        filename: 'escape.txt',
        conflict: 'reject',
        content: Buffer.from('escape'),
      }),
    ).toEqual({ kind: 'invalid-destination' });
    expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('outside');
    expect(await readdir(outside)).toEqual(['sentinel']);
  });

  it('moves the current source inode atomically instead of copying then deleting it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await mkdir(join(root, 'destination'));
    await writeFile(join(root, 'source.txt'), 'before');
    const files = new FilesystemWorkspaceFiles(
      { lstat, readdir: (path, options) => readdir(path, options), realpath, stat },
      { beforePublish: async () => writeFile(join(root, 'source.txt'), 'latest') },
    );

    expect(
      await files.move(root, {
        source: 'source.txt',
        destinationDirectory: 'destination',
        conflict: 'reject',
      }),
    ).toMatchObject({ kind: 'available', path: 'destination/source.txt' });
    expect(await readFile(join(root, 'destination', 'source.txt'), 'utf8')).toBe('latest');
    await expect(lstat(join(root, 'source.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the move source when a reject destination races into existence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-files-'));
    await mkdir(join(root, 'destination'));
    await writeFile(join(root, 'source.txt'), 'source');
    const files = new FilesystemWorkspaceFiles(
      { lstat, readdir: (path, options) => readdir(path, options), realpath, stat },
      {
        beforePublish: async () =>
          writeFile(join(root, 'destination', 'source.txt'), 'raced destination'),
      },
    );

    expect(
      await files.move(root, {
        source: 'source.txt',
        destinationDirectory: 'destination',
        conflict: 'reject',
      }),
    ).toEqual({ kind: 'unreadable' });
    expect(await readFile(join(root, 'source.txt'), 'utf8')).toBe('source');
    expect(await readFile(join(root, 'destination', 'source.txt'), 'utf8')).toBe(
      'raced destination',
    );
  });
});

describe('workspace file previews', () => {
  it('recognizes image bytes and applies the image limit independently of the filename', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-image-preview-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const files = new FilesystemWorkspaceFiles();
    const png = await readFile(
      new URL('../../../../public/icons/gestalt-mobile-180.png', import.meta.url),
    );
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1024 * 1024)]);
    for (const [path, mediaType, bytes] of [
      ['screen', 'image/png', png],
      ['photo.JPG', 'image/jpeg', jpeg],
    ] as const) {
      await writeFile(join(root, path), bytes);
      expect(await files.read(root, path)).toEqual({
        kind: 'available',
        preview: {
          kind: 'image',
          path,
          mediaType,
          size: bytes.length,
          base64: bytes.toString('base64'),
        },
      });
    }
    await writeFile(join(root, 'large.png'), Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(await files.read(root, 'large.png')).toEqual({
      kind: 'available',
      preview: { kind: 'download', path: 'large.png', size: 10 * 1024 * 1024 + 1 },
    });
  });

  it('reads bounded UTF-8 files and directories without following links or leaving the workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-preview-'));
    await mkdir(join(root, 'docs'));
    await mkdir(join(root, '.git'));
    await writeFile(join(root, 'docs', 'notes.md'), '# Notes\n文');
    await writeFile(join(root, 'marked.txt'), '\uFEFFhello\r\n');
    await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]));
    await writeFile(join(root, 'invalid-utf8'), Buffer.from([255]));
    await writeFile(join(root, 'large'), Buffer.alloc(1024 * 1024 + 1, 65));
    await symlink(join(root, 'docs'), join(root, 'alias'));
    await symlink('/etc/passwd', join(root, 'escape'));
    const files = new FilesystemWorkspaceFiles();
    expect(await files.read(root, 'docs/notes.md')).toMatchObject({
      kind: 'available',
      preview: { kind: 'file', content: '# Notes\n文', path: 'docs/notes.md' },
    });
    expect(await files.read(root, join(root, 'docs/notes.md'))).toMatchObject({
      kind: 'available',
    });
    expect(await files.read(root, '')).toEqual({
      kind: 'available',
      preview: { kind: 'directory', path: '' },
    });
    expect(await files.read(root, 'docs')).toEqual({
      kind: 'available',
      preview: { kind: 'directory', path: 'docs' },
    });
    for (const path of ['/etc/passwd', '../outside', '.git', 'alias', 'alias/notes.md', 'escape'])
      expect(await files.read(root, path)).toEqual({ kind: 'unreadable' });
    expect(await files.read(root, 'marked.txt')).toEqual({
      kind: 'available',
      preview: {
        kind: 'file',
        path: 'marked.txt',
        content: 'hello\r\n',
        size: 10,
        hasUtf8Bom: true,
      },
    });
    for (const path of ['binary', 'invalid-utf8'])
      expect(await files.read(root, path)).toMatchObject({
        kind: 'available',
        preview: { kind: 'download', path },
      });
    expect(await files.read(root, 'large')).toMatchObject({
      kind: 'available',
      preview: { kind: 'download', path: 'large' },
    });
    for (const path of ['', 'docs', 'docs/notes.md', 'binary', 'large'])
      expect(await files.exists(root, path)).toBe(true);
    for (const path of [
      'missing',
      '/etc/passwd',
      '../outside',
      '.git',
      'alias',
      'alias/notes.md',
      'escape',
    ])
      expect(await files.exists(root, path)).toBe(false);
    expect(await files.read(root, 'missing')).toEqual({ kind: 'missing' });
  });
});
