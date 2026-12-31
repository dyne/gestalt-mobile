/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { commitStaged, testSigning } from './staged-commit.js';
import { commitEnvironment } from './commit-environment.js';
import { publicationPreflight, githubAccess } from './publication-preflight.js';
import { defaultGitCommitSettings } from '../../../shared/contracts/git-commit.js';

const exec = promisify(execFile);
const identity = { name: 'Test User', email: 'author@example.invalid', fingerprint: '' };
const request = { repository: '.', message: 'test: record staged content\n\nMessage body' };

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'git-identity-'));
  onTestFinished(() => rm(home, { force: true, recursive: true }));
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  const host = { HOME: home, PATH: process.env.PATH, GNUPGHOME: join(home, 'keys') };
  const git = async (...args: string[]) =>
    (await exec('git', args, { cwd: workspace, env: host })).stdout.trim();
  await git('init', '--quiet', '--template=');
  await git('config', 'user.name', 'Local Identity');
  await git('config', 'commit.gpgsign', 'true');
  await writeFile(join(workspace, 'file'), 'staged');
  await git('add', 'file');
  await writeFile(join(workspace, 'file'), 'not staged');
  const commit = (settings = identity, input = request, active = () => true) =>
    commitStaged(home, workspace, input, settings, host, active);
  return { workspace, git, host, commit, home };
}

it('commits only the index with the configured identity and no implicit signing or hooks', async () => {
  const { commit, workspace, git } = await fixture();
  await mkdir(join(workspace, '.git/hooks'), { recursive: true });
  await writeFile(join(workspace, '.git/hooks/reference-transaction'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
  const result = await commit();
  expect(result).toEqual({ hash: await git('rev-parse', 'HEAD'), signed: false });
  expect(await git('show', 'HEAD:file')).toBe('staged');
  expect(await readFile(join(workspace, 'file'), 'utf8')).toBe('not staged');
  expect(await git('log', '-1', '--format=%an %ae %cn %ce %G?')).toBe(
    'Test User author@example.invalid Test User author@example.invalid N',
  );
  expect(await git('log', '-1', '--format=%B')).toBe(request.message);
  expect(await commit()).toEqual({ error: 'NOTHING_STAGED' });
  await git('add', 'file');
  expect(await commit()).toHaveProperty('hash');
  expect(await git('rev-parse', 'HEAD^')).toBe(result.hash);
});

it('limits Self DEBUG to its exact workspace and keeps ordinary sessions in the catalog', async () => {
  const { home, workspace, host } = await fixture();
  const catalog = join(home, 'projects');
  await mkdir(catalog);
  const check = (root: Parameters<typeof commitStaged>[0]) =>
    commitStaged(root, workspace, request, identity, host, () => true);
  const denied = { error: 'OUTSIDE_WORKSPACE' };
  expect(await check(catalog)).toEqual(denied);
  expect(await check({ selfDebugRoot: home })).toEqual(denied);
  expect(await check({ selfDebugRoot: catalog })).toEqual(denied);
  const alias = join(home, 'self-debug');
  await symlink(workspace, alias);
  expect(await check({ selfDebugRoot: alias })).toEqual(denied);
});

it('rejects invalid overrides, stale calls, escapes and staged plan files', async () => {
  const { commit, workspace, git, home } = await fixture();
  expect(await commit(defaultGitCommitSettings)).toEqual({ error: 'NOT_CONFIGURED' });
  expect(await commit(identity, { ...request, repository: '..' })).toEqual({
    error: 'OUTSIDE_WORKSPACE',
  });
  await symlink(home, join(workspace, 'escape'));
  expect(await commit(identity, { ...request, repository: 'escape' })).toEqual({
    error: 'OUTSIDE_WORKSPACE',
  });
  const override = { ...request, sign: false };
  expect(await commit(identity, override)).toEqual({ error: 'INVALID_REQUEST' });
  let active = true;
  expect(
    await commit(identity, request, () => {
      const was = active;
      active = false;
      return was;
    }),
  ).toEqual({ error: 'STALE_COMMIT' });
  await mkdir(join(workspace, '.gestalt'));
  await writeFile(join(workspace, '.gestalt/plan.org'), 'fixture');
  await git('add', '.gestalt/plan.org');
  expect(await commit()).toEqual({ error: 'PLAN_STAGED' });
  await expect(git('rev-parse', '--verify', 'HEAD')).rejects.toThrow();
});

it('appends Git settings without dropping inherited configuration and leaves defaults untouched', () => {
  expect(commitEnvironment(defaultGitCommitSettings, {})).toEqual({});
  expect(commitEnvironment(identity, { GIT_CONFIG_COUNT: '1' })).toMatchObject({
    GIT_AUTHOR_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_1: 'commit.gpgSign',
    GIT_CONFIG_VALUE_1: 'false',
  });
});

it('tests a disposable signing key, verifies the published signature and never falls back to unsigned', async () => {
  const { host, git, commit } = await fixture();
  await mkdir(host.GNUPGHOME, { mode: 0o700 });
  onTestFinished(async () => {
    await exec('gpgconf', ['--kill', 'gpg-agent'], { env: host });
  });
  const gpg = async (...args: string[]) =>
    (await exec('gpg', ['--batch', ...args], { env: host })).stdout;
  await gpg(
    '--pinentry-mode',
    'loopback',
    '--passphrase',
    '',
    '--quick-generate-key',
    'Test User <author@example.invalid>',
    'ed25519',
    'sign',
    '0',
  );
  const fingerprint = (await gpg('--with-colons', '--list-secret-keys'))
    .split('\n')
    .find((line) => line.startsWith('fpr:'))!
    .split(':')[9]!;
  const settings = { ...identity, fingerprint };
  await testSigning(settings, host);
  await git('config', 'gpg.openpgp.program', 'false');
  const result = await commit(settings);
  expect(result).toMatchObject({ signed: true });
  expect(await git('-c', 'gpg.openpgp.program=gpg', 'log', '-1', '--format=%GF')).toBe(fingerprint);
  await git('add', 'file');
  expect(await commit({ ...identity, fingerprint: 'A'.repeat(40) })).toEqual({
    error: 'SIGNING_FAILED',
  });
  expect(await git('rev-parse', 'HEAD')).toBe(result.hash);
  expect(await git('diff', '--cached', '--name-only')).toBe('file');
});

it('distinguishes CLI authentication and repository access without disclosing diagnostics', async () => {
  const { home } = await fixture();
  await writeFile(
    join(home, 'gh'),
    `#!/bin/sh
case "$4" in
  user) echo true ;;
  repos/org/allowed) echo true ;;
  repos/org/blocked) echo false ;;
  *) echo private >&2; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const check = (repo: string) => githubAccess(home, { PATH: home }, 'org/' + repo);
  expect(await check('allowed')).toContain('reports push access');
  expect(await check('blocked')).toContain('No push permission');
  expect(await check('unknown')).toBe('GitHub CLI authenticated. Repository access unverified.');
  expect(await githubAccess(home, { PATH: join(home, 'missing') }, 'org/project')).toContain(
    'Could not verify',
  );
});

it('checks only the selected GitHub transport and rejects unsafe destinations', async () => {
  const { workspace, git, host, home } = await fixture();
  await git('remote', 'add', 'origin', 'git@github.com:Owner/Project.git');
  await git('config', 'commit.gpgSign', 'true');
  const options = {
    root: home,
    workspace,
    repository: '.',
    host,
    home,
    shell: host,
    managed: false,
    settings: { ...identity, githubMethod: 'gh' as const },
  };
  const calls: string[] = [];
  const check = (input: Parameters<typeof publicationPreflight>[0]) =>
    publicationPreflight(input, async (_, __, target) => {
      calls.push(target);
      return 'checked';
    });
  expect(await check(options)).toContain('checked');
  expect(
    (await check({ ...options, settings: { ...identity, githubMethod: 'github-app' } })).join(' '),
  ).toContain('publication is blocked');
  await check({ ...options, managed: true });
  expect((await check({ ...options, repository: '..' })).join(' ')).toContain(
    'inside this workspace to gestalt_github_route',
  );
  await git('remote', 'set-url', 'origin', 'https://private@github.com/Owner/Project.git');
  expect((await check(options)).join(' ')).not.toContain('private');
  expect(calls).toEqual(['Owner/Project']);
});
