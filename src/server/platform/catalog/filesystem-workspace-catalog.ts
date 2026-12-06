/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { constants, type Dirent } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import type {
  WorkspaceCatalog,
  WorkspaceOption,
} from '../../features/catalog/application/ports.js';
import type { GitWorkspace, GitWorkspaceResolver } from '../../features/git/application/ports.js';
import { isManagedScratchOwnerDirectory } from '../scratch/managed-scratch-owner.js';
import { workspaceId } from './workspace-id.js';

type Discovery = 'explorer' | 'cleanup';
const explorerDepth = 2;
const omittedExplorerDirectories = new Set(['node_modules', '__pycache__', 'cache', 'tmp', 'temp']);

export class FilesystemWorkspaceCatalog implements WorkspaceCatalog, GitWorkspaceResolver {
  private readonly root: Promise<string>;
  constructor(
    root: string,
    private readonly sessionPath?: (id: string) => string | undefined,
  ) {
    this.root = realpath(root);
  }
  async list(): Promise<WorkspaceOption[]> {
    return [(await this.tree()).option];
  }
  /** Follow only the canonical ancestry of a known directory, stopping at catalog boundaries. */
  async ancestors(directory?: string): Promise<{ id: string; name: string; realPath: string }[]> {
    const root = await this.root;
    const entries = [{ id: workspaceId(root), name: '/', realPath: root }];
    if (!directory || directory === root) return entries;
    if (!this.isWithin(root, directory) || (await realpath(directory)) !== directory) return [];
    await access(root, constants.R_OK | constants.X_OK);
    let parent = root;
    for (const name of relative(root, directory).split(sep)) {
      if (name.startsWith('.') || (await this.isGitRepository(parent))) break;
      parent = join(parent, name);
      await access(parent, constants.R_OK | constants.X_OK);
      entries.push({ id: workspaceId(parent), name, realPath: parent });
    }
    return entries;
  }
  /** Keep canonical catalog identities without treating owned scratch as workspaces. */
  async knownWorkspacePaths(): Promise<string[]> {
    const paths: string[] = [];
    const collect = (entry: CatalogEntry) => {
      paths.push(entry.realPath);
      for (const child of entry.children) collect(child);
    };
    collect(await this.tree('cleanup'));
    return paths;
  }
  async resolve(
    id: string,
    retainedPath?: string,
  ): Promise<{ id: string; name: string; realPath: string }> {
    const root = await this.root;
    if (id === workspaceId(root)) return { id, name: '/', realPath: root };
    const found = this.find(await this.tree(), id);
    if (found) return { id, name: found.option.name, realPath: found.realPath };
    // Older sessions and plans carry a server-owned path. Revalidate just its ancestry.
    const path = retainedPath ?? this.sessionPath?.(id);
    if (
      path &&
      workspaceId(path) === id &&
      this.isWithin(root, path) &&
      (await realpath(path).catch(() => null)) === path &&
      (await stat(path).catch(() => null))?.isDirectory()
    ) {
      try {
        await access(path, constants.R_OK | constants.X_OK);
        for (let child = path; child !== root; child = dirname(child)) {
          const parent = dirname(child);
          if (basename(child).startsWith('.') || (await this.isGitRepository(parent))) break;
          await access(parent, constants.R_OK | constants.X_OK);
          if (parent === root) return { id, name: basename(path), realPath: path };
        }
      } catch {
        // A retained path can disappear or become unreadable.
      }
    }
    throw new Error('WORKSPACE_NOT_FOUND');
  }
  async resolveGitWorkspace(id: string): Promise<GitWorkspace | null> {
    const found = this.find(await this.tree(), id);
    return found
      ? {
          id: found.option.id,
          path: found.realPath,
          isGitRepository: found.option.isGitRepository,
        }
      : null;
  }
  private async tree(discovery: Discovery = 'explorer'): Promise<CatalogEntry> {
    const root = await this.root;
    return (
      (await this.visit({
        root,
        realPath: root,
        name: '/',
        relativePath: '.',
        visited: new Set<string>(),
        depth: 0,
        discovery,
      })) ?? this.entry(root, '/', '.', false, [])
    );
  }
  private async visit(input: {
    root: string;
    realPath: string;
    name: string;
    relativePath: string;
    visited: Set<string>;
    depth: number;
    discovery: Discovery;
  }): Promise<CatalogEntry | null> {
    if (input.visited.has(input.realPath)) return null;
    input.visited.add(input.realPath);
    if (
      input.discovery === 'cleanup' &&
      input.depth > 0 &&
      (await isManagedScratchOwnerDirectory(input.realPath))
    )
      return null;

    const isGitRepository = await this.isGitRepository(input.realPath);
    const explorer = input.discovery === 'explorer';
    if (isGitRepository || (explorer && input.depth === explorerDepth)) {
      if (!isGitRepository) await access(input.realPath, constants.R_OK | constants.X_OK);
      return this.entry(input.realPath, input.name, input.relativePath, isGitRepository, []);
    }

    let directoryEntries: Dirent[];
    try {
      directoryEntries = await readdir(input.realPath, { withFileTypes: true });
    } catch {
      return input.depth === 0
        ? this.entry(input.realPath, input.name, input.relativePath, false, [])
        : null;
    }

    const children: CatalogEntry[] = [];
    for (const child of directoryEntries
      .filter(
        (entry) =>
          !entry.name.startsWith('.') && !(explorer && omittedExplorerDirectories.has(entry.name)),
      )
      .sort((left, right) => this.compareNames(left.name, right.name))) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      try {
        const childRealPath = await realpath(join(input.realPath, child.name));
        if (!this.isWithin(input.root, childRealPath)) continue;
        if (
          explorer &&
          relative(input.root, childRealPath)
            .split(sep)
            .some((part) => part.startsWith('.') || omittedExplorerDirectories.has(part))
        )
          continue;
        if (!(await stat(childRealPath)).isDirectory()) continue;
        const childRelativePath =
          input.relativePath === '.' ? child.name : `${input.relativePath}/${child.name}`;
        const visitedChild = await this.visit({
          root: input.root,
          realPath: childRealPath,
          name: child.name,
          relativePath: childRelativePath,
          visited: input.visited,
          depth: input.depth + 1,
          discovery: input.discovery,
        });
        if (visitedChild) children.push(visitedChild);
      } catch {
        // Entries may vanish or become unreadable while the tree is being discovered.
      }
    }
    return this.entry(input.realPath, input.name, input.relativePath, false, children);
  }
  private entry(
    realPath: string,
    name: string,
    relativePath: string,
    isGitRepository: boolean,
    children: CatalogEntry[],
  ): CatalogEntry {
    return {
      option: {
        id: workspaceId(realPath),
        name,
        relativePath,
        isGitRepository,
        children: children.map((child) => child.option),
      },
      realPath,
      children,
    };
  }
  private find(entry: CatalogEntry, id: string): CatalogEntry | undefined {
    if (entry.option.id === id) return entry;
    for (const child of entry.children) {
      const found = this.find(child, id);
      if (found) return found;
    }
    return undefined;
  }
  private compareNames(left: string, right: string): number {
    const foldedLeft = left.toLowerCase();
    const foldedRight = right.toLowerCase();
    if (foldedLeft < foldedRight) return -1;
    if (foldedLeft > foldedRight) return 1;
    return left < right ? -1 : left > right ? 1 : 0;
  }
  private isWithin(root: string, path: string): boolean {
    const fromRoot = relative(root, path);
    return (
      fromRoot === '' ||
      (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`))
    );
  }
  private async isGitRepository(path: string): Promise<boolean> {
    return stat(join(path, '.git'))
      .then(() => true)
      .catch(() => false);
  }
}

type CatalogEntry = {
  option: WorkspaceOption;
  realPath: string;
  children: CatalogEntry[];
};
