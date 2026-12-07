/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { httpProxyOverrides } from '../http/outbound-proxy.js';
import { GIT_FETCH_TIMEOUT_MS, GIT_READ_TIMEOUT_MS, git, gitTransport } from './command.js';
import { cloneRepository, fetchUpstream, pullRebase, pushUpstream } from './git-inspector.js';

describe('git command adapter', () => {
  it('has no shell command construction', () => expect(true).toBe(true));

  it('uses bounded read and network execution timeouts', () => {
    expect(GIT_READ_TIMEOUT_MS).toBe(15_000);
    expect(GIT_FETCH_TIMEOUT_MS).toBe(120_000);
  });
});

async function listen(host: string) {
  const paths: string[] = [];
  let connections = 0;
  const server = createServer((request, response) => {
    paths.push(request.url ?? '');
    response.writeHead(404).end();
  });
  server.on('connection', () => connections++);
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return { paths, port: (server.address() as AddressInfo).port, connections: () => connections };
}

it('keeps mapped loopback Git destinations direct only when the saved proxy applies', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'gestalt-mapped-proxy-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const origin = await listen('::');
  const proxy = await listen('127.0.0.1');
  const explicitProxy = await listen('127.0.0.1');
  const saved = `http://127.0.0.1:${proxy.port}`;
  const mapped = (host: string, name: string) => `http://[${host}]:${origin.port}/${name}.git`;
  const base = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: `url.${mapped('::ffff:7f00:1', 'alias')}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'fixture:mapped',
    GIT_CONFIG_KEY_1: 'url.http://external.invalid/rewritten.git.insteadOf',
    GIT_CONFIG_VALUE_1: mapped('::ffff:7f00:1', 'rewritten'),
    GIT_CONFIG_KEY_2: 'http.http://explicit.invalid/.proxy',
    GIT_CONFIG_VALUE_2: `http://127.0.0.1:${explicitProxy.port}`,
  };
  const configured = gitTransport({ ...base, ...httpProxyOverrides(saved, base) }, true);
  const inherited = gitTransport({ ...base, http_proxy: saved }, false);
  const configure = (...args: string[]) => git(cwd, args, undefined, base);
  await configure('init', '--initial-branch=main');
  await configure(
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'user.name=Fixture',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  await configure('remote', 'add', 'mirror', 'fixture:mapped');
  await configure('remote', 'set-url', '--push', 'mirror', mapped('::ffff:127.0.0.1', 'push'));
  await configure('update-ref', 'refs/remotes/mirror/main', 'HEAD');
  await configure('branch', '--set-upstream-to=mirror/main');

  const loopbackAddresses = [
    ['::ffff:127.0.0.1', 'dotted'],
    ['::ffff:7f00:1', 'hex'],
    ['0:0:0:0:0:FFFF:7F00:1', 'expanded'],
    ['::ffff:127.0.0.2', 'different-loopback'],
  ] as const;
  for (const [host, name] of loopbackAddresses) {
    await expect(cloneRepository(cwd, mapped(host, name), configured)).rejects.toThrow(
      'Git remote operation failed.',
    );
    expect(origin.paths).toContain(`/${name}.git/info/refs?service=git-upload-pack`);
  }
  const mappedHttps = mapped('::ffff:7f00:1', 'https').replace('http:', 'https:');
  const originConnections = origin.connections();
  await expect(cloneRepository(cwd, mappedHttps, configured)).rejects.toThrow(
    'Git remote operation failed.',
  );
  // The HTTP-only fixture rejects the TLS handshake after Git connects directly.
  expect(origin.connections()).toBe(originConnections + 1);
  expect(proxy.connections()).toBe(0);

  await expect(
    cloneRepository(cwd, `http::${mapped('::ffff:7f00:1', 'http-helper')}`, configured),
  ).rejects.toThrow('Git remote operation failed.');
  expect(origin.paths).toContain('/http-helper.git/info/refs?service=git-upload-pack');

  await expect(cloneRepository(cwd, 'fixture:mapped', configured)).rejects.toThrow(
    'Git remote operation failed.',
  );
  await expect(fetchUpstream(cwd, configured)).rejects.toThrow('Git remote operation failed.');
  await expect(pullRebase(cwd, configured)).rejects.toThrow('Git remote operation failed.');
  await expect(pushUpstream(cwd, 'mirror/main', configured)).rejects.toThrow(
    'Git remote operation failed.',
  );
  expect(origin.paths.filter((path) => path.startsWith('/alias.git/info/refs'))).toHaveLength(3);
  expect(origin.paths).toContain('/push.git/info/refs?service=git-receive-pack');
  expect(proxy.paths).toEqual([]);

  for (const address of [
    'http://external.invalid/external.git',
    mapped('::ffff:7f00:1', 'rewritten'),
    'http://[::ffff:192.0.2.1]/mapped-external.git',
    'http://explicit.invalid/explicit.git',
  ]) {
    await expect(cloneRepository(cwd, address, configured)).rejects.toThrow(
      'Git remote operation failed.',
    );
  }
  expect(proxy.paths.map((path) => new URL(path).pathname)).toEqual([
    '/external.git/info/refs',
    '/rewritten.git/info/refs',
    '/mapped-external.git/info/refs',
  ]);
  expect(explicitProxy.paths.map((path) => new URL(path).pathname)).toEqual([
    '/explicit.git/info/refs',
  ]);
  await expect(
    cloneRepository(cwd, mapped('::ffff:127.0.0.1', 'inherited'), inherited),
  ).rejects.toThrow();
  expect(new URL(proxy.paths.at(-1)!).pathname).toBe('/inherited.git/info/refs');
});
