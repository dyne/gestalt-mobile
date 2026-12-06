/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from './cli.js';
import { composeRelayApp } from './composition.js';
import { profileAppServerCommand } from './platform/catalog/profile-command.js';
import { httpProxyOverrides } from './platform/http/outbound-proxy.js';
import { initializeOriginHostConfig } from './platform/persistence/origin-host-config.js';

vi.mock('./platform/catalog/profile-command.js', () => ({ profileAppServerCommand: vi.fn() }));

const proxyEndpoint = '/api/configuration/http-proxy';
const hostname = 'external.invalid';
const firstBypass = 'first-bypass.invalid';
const secondBypass = 'second-bypass.invalid';
const relayControlHost = 'relay-control.invalid';
const proxyLogin = 'fixture-user';
const proxyPassword = 'fixture-pass';

async function listen(server: Server): Promise<number> {
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  onTestFinished(close);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

it('keeps the existing all-host proxy bypass', () => {
  const environment = { no_proxy: 'example.invalid', NO_PROXY: '*' };
  const proxy = httpProxyOverrides('https://proxy.invalid/', environment);
  expect(proxy.no_proxy).toBe('*');
  expect(proxy.NO_PROXY).toBe('*');
  expect(environment).toEqual({ no_proxy: 'example.invalid', NO_PROXY: '*' });
});

it('applies the saved proxy at startup for Git and a managed provider and restores inheritance after clear', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'gestalt-proxy-'));
  onTestFinished(() => rm(fixture, { recursive: true, force: true }));
  const workspaceRoot = join(fixture, 'projects');
  await mkdir(join(workspaceRoot, 'workspace'), { recursive: true });
  const originRequests: { path: string; throughProxy: boolean }[] = [];
  const origin = await listen(
    createServer((incoming, reply) => {
      originRequests.push({
        path: incoming.url ?? '',
        throughProxy: incoming.headers['x-fixture-proxy'] === 'true',
      });
      reply.setHeader('content-type', 'text/plain');
      reply.end();
    }),
  );

  async function proxyServer() {
    const paths: string[] = [];
    const tunnels: string[] = [];
    let authenticated = false;
    const server = createServer((incoming, reply) => {
      const url = new URL(incoming.url!);
      paths.push(url.pathname);
      const auth = Buffer.from(`${proxyLogin}:${proxyPassword}`).toString('base64');
      authenticated ||= incoming.headers['proxy-authorization'] === `Basic ${auth}`;
      const forwarding = request(
        {
          hostname: '127.0.0.1',
          port: origin,
          method: incoming.method,
          path: url.pathname + url.search,
          headers: { 'x-fixture-proxy': 'true' },
        },
        (response) => {
          reply.writeHead(response.statusCode!, response.headers);
          response.pipe(reply);
        },
      );
      forwarding.on('error', () => reply.writeHead(502).end());
      incoming.pipe(forwarding);
    });
    server.on('connect', (incoming, socket) => {
      tunnels.push(incoming.url ?? '');
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
    });
    return { port: await listen(server), paths, tunnels, authenticated: () => authenticated };
  }
  const savedProxy = await proxyServer();
  const inheritedProxy = await proxyServer();
  const initialProxyUrl = `http://${proxyLogin}:${proxyPassword}@127.0.0.1:${savedProxy.port}/`;
  const inheritedProxyUrl = `http://127.0.0.1:${inheritedProxy.port}/`;
  const homeDirectory = join(fixture, 'home');
  await initializeOriginHostConfig(homeDirectory, {
    cwd: workspaceRoot,
    httpProxy: initialProxyUrl,
  });

  const fakeProvider = join(fixture, 'fake-provider.mjs');
  await writeFile(
    fakeProvider,
    `import { createInterface } from 'node:readline';
import { get } from 'node:http';
const same = (name) => process.env[name] === process.env[name.toLowerCase()];
const settings = process.env;
function model() {
  const bypass = settings.NO_PROXY.split(',');
  if (settings.HTTP_PROXY.includes('@') && same('HTTP_PROXY') && same('HTTPS_PROXY') &&
      same('NO_PROXY') && settings.HTTP_PROXY === settings.HTTPS_PROXY &&
      ['localhost', '127.0.0.1', '::1', '${firstBypass}', '${secondBypass}', '${relayControlHost}'].every((name) => bypass.includes(name))) {
    return 'fixture-saved';
  }
  if (settings.HTTP_PROXY === '${inheritedProxyUrl}' && same('HTTP_PROXY') &&
      settings.NO_PROXY === '${secondBypass}' && settings.no_proxy === '${firstBypass}') {
    return 'fixture-inherited';
  }
  return 'fixture-unexpected';
}
function probe(host, path) {
  return new Promise((resolve, reject) => {
    const url = new URL('http://' + host + ':${origin}/' + path);
    const bypass = settings.no_proxy.split(',').includes(host);
    const proxy = settings.http_proxy && !bypass ? new URL(settings.http_proxy) : null;
    const credentials = proxy?.username && Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
    const options = proxy ? {
      hostname: proxy.hostname,
      port: proxy.port,
      path: url.href,
      headers: credentials ? { 'proxy-authorization': 'Basic ' + credentials } : {},
    } : url;
    get(options, (response) => {
      response.resume();
      response.once('end', () => response.statusCode === 200 ? resolve() : reject());
    }).on('error', reject);
  });
}
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'model/list') {
    try {
      for (const [host, path] of [['${hostname}', 'provider-external'], ['127.0.0.1', 'provider-loopback']]) {
        await probe(host, path);
      }
      console.log(JSON.stringify({ id, result: { data: [{ id: model() }] } }));
    } catch {
      console.log(JSON.stringify({ id, error: { code: -1, message: 'fixture request failed' } }));
    }
  } else console.log(JSON.stringify({ id, result: {} }));
});`,
  );
  vi.mocked(profileAppServerCommand).mockReturnValue({
    command: process.execPath,
    args: [fakeProvider],
  });

  // Give libcurl explicit addresses for the bypass fixture domains; no public lookup is required.
  const bin = join(fixture, 'bin');
  await mkdir(bin);
  await symlink('/usr/bin/git', join(bin, 'git'));
  const curlTrace = join(fixture, 'curl-trace.txt');
  const environment = {
    PATH: bin,
    HOME: homeDirectory,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TRACE_CURL: curlTrace,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'http.curloptResolve',
    GIT_CONFIG_VALUE_0: `${firstBypass}:${origin}:127.0.0.1`,
    GIT_CONFIG_KEY_1: 'http.curloptResolve',
    GIT_CONFIG_VALUE_1: `${secondBypass}:${origin}:127.0.0.1`,
    GIT_CONFIG_KEY_2: 'http.curloptResolve',
    GIT_CONFIG_VALUE_2: `${relayControlHost}:${origin}:127.0.0.1`,
    HTTP_PROXY: inheritedProxyUrl,
    http_proxy: inheritedProxyUrl,
    HTTPS_PROXY: 'http://127.0.0.1:1',
    https_proxy: 'http://127.0.0.1:2',
    NO_PROXY: secondBypass,
    no_proxy: firstBypass,
  };

  async function start(data: string) {
    const signals = new EventEmitter();
    let relay: Awaited<ReturnType<typeof composeRelayApp>> | undefined;
    const exit = await runCli({
      args: [
        '--disable-passkey-auth',
        '--disable-test-runner',
        '--host',
        relayControlHost,
        '--data-dir',
        join(fixture, data),
      ],
      homeDirectory,
      environment,
      stdout: { write: () => true },
      stderr: { write: () => true },
      signalSource: signals as NodeJS.Process,
      probeCodexVersion: async () => 'codex-cli 0.144.3',
      compose: async (options) => {
        relay = await composeRelayApp(options);
        const running = relay;
        onTestFinished(() => running.close());
        // The relay is exercised over Fastify injection. Only our origin and proxies bind sockets.
        vi.spyOn(running, 'listen').mockResolvedValue('http://127.0.0.1:3000' as never);
        return running;
      },
    });
    expect(exit).toBe(0);
    return relay!;
  }

  const app = await start('first-relay');
  const bootstrap = (await app.inject('/api/bootstrap')).json();
  expect(bootstrap.models.codex).toEqual(['fixture-saved']);
  expect(savedProxy.paths).toContain('/provider-external');
  expect(originRequests).toContainEqual({ path: '/provider-loopback', throughProxy: false });

  const workspaceId = bootstrap.workspaces[0].children[0].id;
  const clone = (address: string, instance = app) =>
    instance.inject({ method: 'POST', url: '/api/git/clone', payload: { address, workspaceId } });
  expect((await clone(`http://${hostname}:${origin}/routed.git`)).statusCode).toBe(202);
  expect(savedProxy.paths).toContain('/routed.git/info/refs');
  expect(savedProxy.authenticated()).toBe(true);
  for (const [host, path] of [
    ['127.0.0.1', 'loopback'],
    [firstBypass, 'lowercase-bypass'],
    [secondBypass, 'uppercase-bypass'],
    [relayControlHost, 'relay-control-bypass'],
  ]) {
    expect((await clone(`http://${host}:${origin}/${path}.git`)).statusCode).toBe(202);
    expect(originRequests).toContainEqual({
      path: `/${path}.git/info/refs?service=git-upload-pack`,
      throughProxy: false,
    });
  }
  const httpsFailure = await clone(`https://${hostname}/https-tunnel.git`);
  expect(httpsFailure.statusCode).toBe(500);
  expect(httpsFailure.body).not.toContain(proxyPassword);
  expect(savedProxy.tunnels).toContain(`${hostname}:443`);
  await expect(stat(curlTrace)).rejects.toMatchObject({ code: 'ENOENT' });

  const clear = await app.inject({ method: 'PUT', url: proxyEndpoint, payload: { url: null } });
  expect(clear.json()).toMatchObject({ active: { source: 'saved' }, saved: null, pending: true });

  const restarted = await start('second-relay');
  const state = await restarted.inject(proxyEndpoint);
  expect(state.json()).toEqual({
    active: { source: 'environment' },
    saved: null,
    pending: false,
    inheritsProxy: true,
  });
  expect((await restarted.inject('/api/bootstrap')).json().models.codex).toEqual([
    'fixture-inherited',
  ]);
  expect(inheritedProxy.paths).toContain('/provider-external');
  expect((await clone(`http://${hostname}:${origin}/inherited.git`, restarted)).statusCode).toBe(
    202,
  );
  expect(inheritedProxy.paths).toContain('/inherited.git/info/refs');

  expect((await clone(`http://${hostname}:${origin}/still-active.git`)).statusCode).toBe(202);
  expect(savedProxy.paths).toContain('/still-active.git/info/refs');
});
