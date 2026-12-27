/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, scanOwnedProcess } from './primitives.js';

export async function signedRepository(
  root: string,
  label: string,
  applyIdentity: (environment: Record<string, string>) => Promise<void>,
) {
  const workspace = join(root, 'workspace-' + label),
    repository = join(workspace, 'project');
  const home = join(root, 'signing-' + label),
    keyring = join(home, 'private-keyring');
  await mkdir(repository, { recursive: true, mode: 0o700 });
  await mkdir(keyring, { recursive: true, mode: 0o700 });
  // Only short socket aliases live in /tmp; keyring bytes remain in this run.
  const socketAlias = await mkdtemp('/tmp/l142-gpg-');
  await symlink(keyring, join(socketAlias, 'keyring'), 'dir');
  const environment: Record<string, string> = {
    HOME: home,
    GNUPGHOME: join(socketAlias, 'keyring'),
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const agentLaunchEnvironment = { ...environment };
  const git = (args: string[], input?: Uint8Array) =>
    run('/usr/bin/git', args, repository, environment, input);
  let destroyed = false;
  const destroy = async () => {
    if (destroyed) return;
    destroyed = true;
    try {
      await run('/usr/bin/gpgconf', ['--kill', 'gpg-agent'], home, environment);
    } finally {
      await rm(keyring, { recursive: true, force: true });
      await rm(socketAlias, { recursive: true, force: true });
    }
  };
  try {
    await run(
      '/usr/bin/gpg',
      [
        '--batch',
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--quick-generate-key',
        'Jaromil <jaromil@dyne.org>',
        'ed25519',
        'sign',
        '1d',
      ],
      home,
      environment,
    );
    const listing = (
      await run(
        '/usr/bin/gpg',
        ['--batch', '--with-colons', '--list-secret-keys'],
        home,
        environment,
      )
    ).toString();
    const fingerprint = listing
      .split('\n')
      .find((line) => line.startsWith('fpr:'))
      ?.split(':')[9];
    assert(fingerprint && /^[A-F0-9]{40}$/.test(fingerprint), 'Disposable signing key missing');
    const publicKey = await run(
      '/usr/bin/gpg',
      ['--batch', '--armor', '--export', fingerprint],
      home,
      environment,
    );
    await writeFile(join(home, 'public.asc'), publicKey, { mode: 0o600 });
    await mkdir(join(home, '.codex-gestalt/gestalt-mobile'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, '.codex-gestalt/gestalt-mobile/git.json'),
      JSON.stringify({
        name: 'Jaromil',
        email: 'jaromil@dyne.org',
        fingerprint,
      }),
      { mode: 0o600 },
    );
    const trustedHooks = join(home, 'trusted-empty-hooks');
    await mkdir(trustedHooks);
    Object.assign(environment, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: trustedHooks,
    });
    await applyIdentity(environment);
    assert.equal(environment.GIT_CONFIG_VALUE_0, trustedHooks);
    assert.equal(environment.GIT_AUTHOR_NAME, 'Jaromil');
    assert.equal(environment.GIT_COMMITTER_NAME, 'Jaromil');
    await git(['init', '-q', '--template=', '--initial-branch=main']);
    await writeFile(join(repository, 'file.txt'), 'public baseline ' + label + '\n');
    await git(['add', 'file.txt']);
    await git([
      '-c',
      'gpg.program=/usr/bin/gpg',
      'commit',
      '-qm',
      'test: synthetic baseline ' + label,
    ]);
    const baseline = (await git(['rev-parse', 'HEAD'])).toString().trim();
    const remote = join(root, 'mock-remotes', 'owner-' + label, 'project.git');
    await mkdir(join(root, 'mock-remotes', 'owner-' + label), { recursive: true, mode: 0o700 });
    await git(['clone', '--bare', '--no-local', repository, remote]);
    await git(['remote', 'add', 'origin', `https://github.com/owner-${label}/project.git`]);
    const maliciousHooks = join(repository, '.git/hostile-hooks');
    await mkdir(maliciousHooks);
    await writeFile(join(maliciousHooks, 'pre-commit'), '#!/bin/sh\nexit 91\n', { mode: 0o700 });
    await git(['config', 'core.hooksPath', maliciousHooks]);
    await git(['config', 'credential.helper', '!exit 92']);
    await git(['config', 'url.https://evil.invalid/.insteadOf', 'https://github.com/']);
    await writeFile(join(repository, 'file.txt'), 'public signed change ' + label + '\n');
    await git(['add', 'file.txt']);
    await git([
      '-c',
      'gpg.program=/usr/bin/gpg',
      'commit',
      '-qm',
      'test: signed synthetic change ' + label,
    ]);
    const commit = (await git(['rev-parse', 'HEAD'])).toString().trim();
    await git(['-c', 'gpg.program=/usr/bin/gpg', 'verify-commit', '--raw', commit]);
    const identity = (await git(['show', '-s', '--format=%an%n%ae%n%cn%n%ce%n%GF', commit]))
      .toString()
      .trim()
      .split('\n');
    assert.deepEqual(identity, [
      'Jaromil',
      'jaromil@dyne.org',
      'Jaromil',
      'jaromil@dyne.org',
      fingerprint,
    ]);
    await assert.rejects(() =>
      run(
        '/usr/bin/git',
        [
          '-c',
          'gpg.program=/usr/bin/gpg',
          'commit',
          '--allow-empty',
          '-qm',
          'test: required signing must fail',
        ],
        repository,
        { ...environment, GIT_CONFIG_VALUE_3: 'F'.repeat(40) },
      ),
    );
    assert.equal(
      (await git(['rev-parse', 'HEAD'])).toString().trim(),
      commit,
      'A required-sign failure must not create an unsigned commit',
    );
    const agent = (
      await run(
        '/usr/bin/gpg-connect-agent',
        ['--no-autostart', 'GETINFO pid', '/bye'],
        home,
        environment,
      )
    ).toString();
    const agentPid = Number(/^D (\d+)$/m.exec(agent)?.[1]);
    assert(agentPid > 0 && agentPid !== process.pid, 'Fixture signing agent missing');
    const agentScan = await scanOwnedProcess(agentPid, {
      launchEnvironment: agentLaunchEnvironment,
    });
    const configBefore = await readFile(join(repository, '.git/config'));
    return {
      label,
      workspace,
      repository,
      remote,
      baseline,
      commit,
      fingerprint,
      agentScan,
      publicKey: join(home, 'public.asc'),
      environment,
      git,
      configBefore,
      destroy,
    };
  } catch (error) {
    await destroy();
    throw error;
  }
}
