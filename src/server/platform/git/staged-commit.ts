/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gitCommitRequest, type GitCommitSettings } from '../../../shared/contracts/git-commit.js';
import { commitEnvironment } from './commit-environment.js';

const execute = promisify(execFile);
export const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
};

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// No Git directory, command, credential or configuration overrides from the caller.
// Plumbing avoids running checkout-controlled hooks, editors and signing programs.
function repositoryGit(cwd: string, settings: GitCommitSettings, host: NodeJS.ProcessEnv) {
  const env = {
    PATH: host.PATH,
    HOME: host.HOME,
    GNUPGHOME: host.GNUPGHOME,
    GPG_TTY: host.GPG_TTY,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    ...commitEnvironment(settings, {}),
  };
  return async (...args: string[]) =>
    execute(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'gpg.format=openpgp',
        '-c',
        'gpg.program=gpg',
        '-c',
        'gpg.openpgp.program=gpg',
        ...args,
      ],
      { cwd, env, timeout: 60000, maxBuffer: 1024 * 1024 },
    );
}

async function makeCommit(
  git: ReturnType<typeof repositoryGit>,
  tree: string,
  parent: string | undefined,
  message: string,
  fingerprint: string,
) {
  const hash = (
    await git(
      'commit-tree',
      tree,
      ...(parent ? ['-p', parent] : []),
      fingerprint ? '-S' + fingerprint : '--no-gpg-sign',
      '-m',
      message,
    )
  ).stdout.trim();
  if (fingerprint) {
    const { stderr } = await git('verify-commit', '--raw', hash);
    const valid = stderr.split('\n').some((line) => {
      const fields = line.trim().split(/\s+/);
      return (
        fields[0] === '[GNUPG:]' &&
        fields[1] === 'VALIDSIG' &&
        (fields[2] === fingerprint || fields[11] === fingerprint)
      );
    });
    if (!valid) throw new Error('Signature fingerprint mismatch');
  }
  return hash;
}

export async function testSigning(settings: GitCommitSettings, host: NodeJS.ProcessEnv) {
  if (!settings.fingerprint) throw new Error('Fingerprint required');
  const cwd = await mkdtemp(join(tmpdir(), 'git-signing-'));
  try {
    const git = repositoryGit(cwd, settings, host);
    await git('init', '--quiet', '--template=');
    const tree = (await git('write-tree')).stdout.trim();
    await makeCommit(git, tree, undefined, 'Gestalt signing test', settings.fingerprint);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function commitStaged(
  root: string | { selfDebugRoot: string },
  workspace: string,
  raw: unknown,
  settings: GitCommitSettings,
  host: NodeJS.ProcessEnv,
  stillActive: () => boolean,
) {
  const request = gitCommitRequest.safeParse(raw);
  if (!request.success || isAbsolute(request.data.repository)) return { error: 'INVALID_REQUEST' };
  if (!settings.name) return { error: 'NOT_CONFIGURED' };
  const { repository, message } = request.data;
  try {
    const base = await realpath(workspace);
    // Self DEBUG records one canonical workspace outside the browsing catalog.
    // Never treat its parent or its child repositories as additional workspaces.
    const admitted =
      typeof root === 'string'
        ? inside(await realpath(root), base)
        : workspace === base &&
          (await lstat(root.selfDebugRoot)).isDirectory() &&
          (await realpath(root.selfDebugRoot)) === base;
    if (!admitted) return { error: 'OUTSIDE_WORKSPACE' };
    const cwd = await realpath(resolve(base, repository));
    if (!inside(base, cwd) || !stillActive()) return { error: 'OUTSIDE_WORKSPACE' };
    const dotGit = join(cwd, '.git');
    const meta = await lstat(dotGit);
    if (!meta.isDirectory() && !meta.isFile()) return { error: 'INVALID_REPOSITORY' };
    const git = repositoryGit(cwd, settings, host);
    const read = async (...args: string[]) => (await git(...args)).stdout.trimEnd();
    const gitDir = await realpath(await read('rev-parse', '--absolute-git-dir'));
    const common = await realpath(
      await read('rev-parse', '--path-format=absolute', '--git-common-dir'),
    );
    if (
      !inside(base, gitDir) ||
      !inside(base, common) ||
      (await realpath(await read('rev-parse', '--show-toplevel'))) !== cwd
    )
      return { error: 'INVALID_REPOSITORY' };
    for (const marker of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-apply',
      'rebase-merge',
      'sequencer',
      'index.lock',
    ]) {
      if (await exists(join(gitDir, marker))) return { error: 'GIT_OPERATION_IN_PROGRESS' };
    }
    const branch = await read('symbolic-ref', 'HEAD');
    if (!branch.startsWith('refs/heads/')) return { error: 'BRANCH_REQUIRED' };
    const parent = (await read('for-each-ref', '--format=%(refname) %(objectname)', branch))
      .split('\n')
      .find((line) => line.startsWith(branch + ' '))
      ?.split(' ')[1];
    // Validate the immutable tree we will sign, even if the index changes concurrently.
    const tree = await read('write-tree');
    const staged = parent
      ? await read(
          'diff-tree',
          '-r',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--name-only',
          '-z',
          parent,
          tree,
          '--',
        )
      : await read('ls-tree', '-r', '--name-only', '-z', tree);
    if (!staged) return { error: 'NOTHING_STAGED' };
    if (staged.split('\0').some((file) => /(^|\/)\.gestalt\/.*\.org$/i.test(file)))
      return { error: 'PLAN_STAGED' };
    let hash: string;
    try {
      hash = await makeCommit(git, tree, parent, message, settings.fingerprint);
    } catch {
      return { error: settings.fingerprint ? 'SIGNING_FAILED' : 'COMMIT_FAILED' };
    }
    if (
      (await read('symbolic-ref', 'HEAD')) !== branch ||
      (await read('write-tree')) !== tree ||
      !stillActive()
    )
      return { error: 'STALE_COMMIT' };
    await git(
      'update-ref',
      '-m',
      'Gestalt staged commit',
      branch,
      hash,
      parent ?? '0'.repeat(hash.length),
    );
    return { hash, signed: Boolean(settings.fingerprint) };
  } catch {
    return { error: 'GIT_COMMIT_FAILED' };
  }
}
