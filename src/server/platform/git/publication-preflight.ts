/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { realpath, lstat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { inside } from './staged-commit.js';
import { promisify } from 'node:util';
import type { GitCommitState } from '../../../shared/contracts/git-commit.js';
import { githubRoute } from '../../../shared/contracts/git-commit.js';

const execute = promisify(execFile);

export async function githubAccess(
  home: string,
  host: NodeJS.ProcessEnv,
  repository: string,
): Promise<string> {
  const api = async (path: string, filter: string) =>
    (
      await execute('gh', ['api', '--hostname', 'github.com', path, '--jq', filter], {
        cwd: home,
        env: {
          ...host,
          HOME: home,
          GH_DEBUG: undefined,
          GH_HOST: undefined,
          GH_PROMPT_DISABLED: '1',
          GH_NO_UPDATE_NOTIFIER: '1',
        },
        timeout: 10000,
        maxBuffer: 4096,
      })
    ).stdout.trim();
  try {
    if ((await api('user', '(.id != null)')) !== 'true')
      return 'GitHub CLI authentication unverified.';
  } catch {
    return 'Could not verify GitHub CLI authentication. Check gh auth status and connectivity.';
  }
  try {
    const permission = await api(
      'repos/' + repository,
      'if .archived then "archived" else .permissions.push end',
    );
    if (permission === 'true')
      return 'GitHub CLI authenticated. Repository reports push access. Branch rules and Git transport still apply.';
    if (permission === 'false')
      return 'GitHub CLI authenticated. No push permission for this repository.';
    if (permission === 'archived') return 'Repository is archived.';
  } catch {
    /* Do not expose GitHub response bodies. */
  }
  return 'GitHub CLI authenticated. Repository access unverified.';
}

export async function publicationPreflight(
  input: {
    root: string;
    workspace: string;
    repository: string;
    home: string;
    host: NodeJS.ProcessEnv;
    settings: GitCommitState;
    managed: boolean;
    shell: NodeJS.ProcessEnv;
  },
  access = githubAccess,
) {
  const { workspace, repository, home, host, settings, managed, shell } = input;
  const route = githubRoute(settings, managed);
  const notes: string[] = [];
  if (!settings.name) notes.push('Host Git identity is not configured.');
  if (route.publication === 'github-app')
    notes.push(
      'App commits are unsigned. Verify authentication, repository push permission and branch rules through the connected GitHub app.',
    );
  else if (managed)
    notes.push('Verify the selected repository and permissions through the managed GitHub host.');
  else if (route.publication === 'host')
    notes.push('Verify authentication and push permission with the configured host Git transport.');
  if (settings.fingerprint)
    notes.push('Host signature required. Use Test signing in Configure to verify the default key.');
  try {
    const base = await realpath(workspace);
    if (isAbsolute(repository)) throw Error();
    const cwd = await realpath(resolve(base, repository));
    if (!inside(await realpath(input.root), base) || !inside(base, cwd)) throw Error();
    const meta = await lstat(join(cwd, '.git'));
    if (!meta.isFile() && !meta.isDirectory()) throw Error();
    const git = async (...args: string[]) =>
      (
        await execute('git', args, {
          cwd,
          timeout: 5000,
          maxBuffer: 8192,
          env: {
            ...shell,
            GIT_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_ALLOW_PROTOCOL: '',
            GIT_TERMINAL_PROMPT: '0',
          },
        })
      ).stdout.trim();
    if (
      !inside(base, await realpath(await git('rev-parse', '--absolute-git-dir'))) ||
      !inside(
        base,
        await realpath(await git('rev-parse', '--path-format=absolute', '--git-common-dir')),
      ) ||
      (await realpath(await git('rev-parse', '--show-toplevel'))) !== cwd
    )
      throw Error();
    const signing = await git('config', '--type=bool', '--get', 'commit.gpgSign').catch((e) =>
      e.code === 1 ? 'false' : 'unknown',
    );
    const local = await git('config', '--local', '--type=bool', '--get', 'commit.gpgSign').catch(
      (e) => (e.code === 1 ? 'false' : 'unknown'),
    );
    if (signing === 'unknown' || local === 'unknown')
      notes.push('Could not read Git signing policy.');
    if ((signing === 'true' || local === 'true') && route.publication === 'github-app')
      notes.push('Git requires signing. Unsigned app publication is blocked.');
    else if (local === 'true' && !settings.fingerprint)
      notes.push('Repository signing is enabled. Resolve the session override before publication.');
    else if (signing !== 'unknown' && (signing === 'true') !== !!settings.fingerprint)
      notes.push(
        'Git signing policy differs from Mobile. Check Git configuration before publishing.',
      );
    if (signing === 'true' && settings.fingerprint) {
      const key = await git('config', '--get', 'user.signingKey').catch(() => '');
      if (key.toUpperCase() !== settings.fingerprint)
        notes.push('Git signing key differs from the session key.');
    }
    const remote = await git('remote', 'get-url', '--push', '--all', 'origin').catch(() => '');
    const target =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
        remote,
      )?.[1];
    if (!target || /\/\.{1,2}$/.test(target))
      notes.push('No single supported GitHub origin. Check the push destination.');
    else {
      notes.push('Origin ' + target + '.');
      if (route.publication === 'gh') notes.push(await access(home, host, target));
    }
  } catch {
    notes.push(
      'Pass the relative path of a Git repository inside this workspace to gestalt_github_route.',
    );
  }
  return notes;
}
