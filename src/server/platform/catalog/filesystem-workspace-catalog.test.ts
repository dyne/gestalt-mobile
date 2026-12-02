/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FilesystemWorkspaceCatalog } from './filesystem-workspace-catalog.js';
import {
  FilesystemSessionScratch,
  scratchMarkerName,
} from '../scratch/filesystem-session-scratch.js';
import { workspaceId } from './workspace-id.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

describe('FilesystemWorkspaceCatalog', () => {
  const directories: string[] = [];
  afterEach(async () =>
    Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true }))),
  );

  it('discovers a deterministic bounded tree and stops at repositories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-mobile-root-'));
    directories.push(root);
    await mkdir(join(root, 'beta'));
    await mkdir(join(root, 'Alpha', 'deep'), { recursive: true });
    await mkdir(join(root, 'devel', 'gestalt', '.git'), { recursive: true });
    await mkdir(join(root, 'devel', 'gestalt', 'not-traversed'));
    await mkdir(join(root, 'Alpha', 'deep', 'below-limit', '.git'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'dependency'), { recursive: true });
    await mkdir(join(root, 'devel', '__pycache__'), { recursive: true });
    await mkdir(join(root, 'cache'), { recursive: true });
    await symlink(join(root, 'node_modules', 'dependency'), join(root, 'dependency-alias'));
    await mkdir(join(root, '.hidden', 'secret'), { recursive: true });
    await mkdir(join(root, 'visible', '.hidden'), { recursive: true });
    await writeFile(join(root, 'ordinary-file'), 'not a directory');

    const shared = join(root, 'shared');
    await mkdir(join(shared, 'inside'), { recursive: true });
    await symlink(shared, join(root, 'alias'));
    await symlink(root, join(shared, 'cycle'));

    const unreadable = join(root, 'no-access');
    await mkdir(join(unreadable, 'private'), { recursive: true });
    await chmod(unreadable, 0o000);

    const outside = await mkdtemp(join(tmpdir(), 'gestalt-mobile-outside-'));
    directories.push(outside);
    await symlink(outside, join(root, 'escape'));
    await symlink(join(root, 'vanished-target'), join(root, 'vanished'));

    const catalog = new FilesystemWorkspaceCatalog(root);
    const workspaces = await catalog.list().finally(() => chmod(unreadable, 0o700));

    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({
      name: '/',
      relativePath: '.',
      isGitRepository: false,
    });
    expect(workspaces[0]?.children.map((workspace) => workspace.name)).toEqual([
      'alias',
      'Alpha',
      'beta',
      'devel',
      'visible',
    ]);

    const alias = workspaces[0]?.children[0];
    expect(alias).toMatchObject({
      relativePath: 'alias',
      children: [{ name: 'inside', relativePath: 'alias/inside' }],
    });
    const devel = workspaces[0]?.children[3];
    expect(workspaces[0]?.children[1]?.children).toMatchObject([{ name: 'deep', children: [] }]);
    expect(devel?.children).toHaveLength(1);
    const repository = devel?.children[0];
    expect(repository).toMatchObject({
      name: 'gestalt',
      relativePath: 'devel/gestalt',
      isGitRepository: true,
      children: [],
    });
    expect(workspaces[0]?.children[4]).toMatchObject({ name: 'visible', children: [] });

    const rootNode = workspaces[0];
    expect(rootNode && (await catalog.resolve(rootNode.id))).toEqual({
      id: rootNode?.id,
      name: '/',
      realPath: root,
    });
    expect(alias && (await catalog.resolve(alias.id))).toEqual({
      id: alias?.id,
      name: 'alias',
      realPath: shared,
    });
    expect(repository && (await catalog.resolve(repository.id))).toEqual({
      id: repository?.id,
      name: 'gestalt',
      realPath: join(root, 'devel', 'gestalt'),
    });
    await expect(catalog.resolveGitWorkspace(repository!.id)).resolves.toEqual({
      id: repository!.id,
      path: join(root, 'devel', 'gestalt'),
      isGitRepository: true,
    });
    await expect(catalog.resolveGitWorkspace(alias!.id)).resolves.toEqual({
      id: alias!.id,
      path: shared,
      isGitRepository: false,
    });
    const nodes = rootNode ? [rootNode] : [];
    for (let index = 0; index < nodes.length; index += 1) {
      nodes.push(...(nodes[index]?.children ?? []));
    }
    const resolvedNodes = await Promise.all(nodes.map((node) => catalog.resolve(node.id)));
    expect(resolvedNodes.map(({ id, name }) => ({ id, name }))).toEqual(
      nodes.map(({ id, name }) => ({ id, name })),
    );
    expect(rootNode?.id).not.toContain(root);
    expect(alias?.id).not.toContain(shared);
  });

  it('treats a repository root as a selectable terminal node', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-mobile-repository-root-'));
    directories.push(root);
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'not-traversed'));

    const [rootNode] = await new FilesystemWorkspaceCatalog(root).list();

    expect(rootNode).toMatchObject({
      name: '/',
      relativePath: '.',
      isGitRepository: true,
      children: [],
    });
  });

  it('resolves stale and retained IDs without reading past the picker limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-mobile-root-'));
    directories.push(root);

    const deep = join(root, 'first', 'second', 'third');
    await mkdir(deep, { recursive: true });
    await mkdir(join(root, 'node_modules', 'package'), { recursive: true });
    const catalog = new FilesystemWorkspaceCatalog(root);
    vi.mocked(readdir).mockClear();
    await catalog.list();
    await expect(catalog.resolve(workspaceId(deep))).rejects.toThrow('WORKSPACE_NOT_FOUND');
    await expect(catalog.resolveGitWorkspace(workspaceId(deep))).resolves.toBeNull();
    await expect(catalog.resolve(workspaceId(deep), deep)).resolves.toMatchObject({
      realPath: deep,
    });
    await mkdir(join(root, 'first', '.git'));
    await expect(catalog.resolve(workspaceId(deep), deep)).rejects.toThrow('WORKSPACE_NOT_FOUND');

    await expect(new FilesystemWorkspaceCatalog(root).resolve('unknown')).rejects.toThrow(
      'WORKSPACE_NOT_FOUND',
    );
    await expect(new FilesystemWorkspaceCatalog(root).resolveGitWorkspace('unknown')).resolves.toBe(
      null,
    );
    expect(new Set(vi.mocked(readdir).mock.calls.map(([path]) => path))).toEqual(
      new Set([root, join(root, 'first')]),
    );
  });

  it('excludes validated owner subtrees only from cleanup discovery while retaining ordinary workspaces and aliases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-mobile-discovery-'));
    directories.push(root);
    const workspacePath = join(root, 'workspace');
    await mkdir(workspacePath);
    const owner = await new FilesystemSessionScratch().allocate({
      id: 'catalog-owner',
      workspacePath,
    });
    await mkdir(join(owner.directory, 'generated', '.git'), { recursive: true });
    const ordinary = join(workspacePath, 'projects', 'nested');
    await mkdir(ordinary, { recursive: true });
    // Even a matching owner name in the reserved container is not sufficient.
    const unmarked = join(workspacePath, 'tmp', 'sessions', `mobile-${'a'.repeat(64)}`);
    await mkdir(join(unmarked, '.git'), { recursive: true, mode: 0o700 });
    await symlink(workspacePath, join(root, 'alias'));
    const catalog = new FilesystemWorkspaceCatalog(root, (id) =>
      id === workspaceId(owner.directory) ? owner.directory : undefined,
    );

    const paths = await catalog.knownWorkspacePaths();
    expect(paths).toEqual(expect.arrayContaining([root, workspacePath, ordinary, unmarked]));
    expect(paths.filter((path) => path === workspacePath)).toHaveLength(1);
    expect(
      paths.some((path) => path === owner.directory || path.startsWith(`${owner.directory}${sep}`)),
    ).toBe(false);
    await expect(catalog.resolve(workspaceId(owner.directory))).resolves.toMatchObject({
      realPath: owner.directory,
    });
    expect(await readFile(join(owner.directory, scratchMarkerName), 'utf8')).toContain(
      'catalog-owner',
    );
    // A configured root remains explicit even if it lies inside managed scratch.
    expect(await new FilesystemWorkspaceCatalog(owner.directory).knownWorkspacePaths()).toContain(
      owner.directory,
    );
  });

  it('retains invalid and linked markers in discovery without adopting their directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gestalt-mobile-discovery-'));
    directories.push(root);
    const workspacePath = join(root, 'workspace');
    await mkdir(workspacePath);
    const scratch = new FilesystemSessionScratch();
    const valid = await scratch.allocate({ id: 'valid', workspacePath });
    const invalid = await scratch.allocate({ id: 'invalid', workspacePath });
    const linked = await scratch.allocate({ id: 'linked', workspacePath });
    const marker = JSON.parse(await readFile(join(invalid.directory, scratchMarkerName), 'utf8'));
    await writeFile(
      join(invalid.directory, scratchMarkerName),
      JSON.stringify({ ...marker, schemaVersion: 99 }),
    );
    await unlink(join(linked.directory, scratchMarkerName));
    await symlink(
      join(valid.directory, scratchMarkerName),
      join(linked.directory, scratchMarkerName),
    );
    await mkdir(join(invalid.directory, 'keep'));
    await mkdir(join(linked.directory, 'keep'));
    await symlink(valid.directory, join(root, 'owner-alias'));

    const paths = await new FilesystemWorkspaceCatalog(root).knownWorkspacePaths();
    expect(paths).toEqual(
      expect.arrayContaining([
        invalid.directory,
        join(invalid.directory, 'keep'),
        linked.directory,
        join(linked.directory, 'keep'),
      ]),
    );
    expect(paths).not.toContain(valid.directory);
    expect(await readlink(join(linked.directory, scratchMarkerName))).toBe(
      join(valid.directory, scratchMarkerName),
    );
    expect(
      JSON.parse(await readFile(join(invalid.directory, scratchMarkerName), 'utf8')).schemaVersion,
    ).toBe(99);
  });
});
