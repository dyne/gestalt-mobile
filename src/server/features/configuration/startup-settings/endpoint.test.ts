/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { validateWorkspaceRoot } from '../../../platform/filesystem/workspace-root.js';
import { registerAuthorizationBoundary } from '../../../platform/http/authorization-boundary.js';
import {
  readOriginHostConfig,
  saveOriginHttpProxy,
  saveOriginWorkspaceRoot,
} from '../../../platform/persistence/origin-host-config.js';
import { registerConfigurationRoutes } from '../register-routes.js';
import { createHttpProxySettings } from '../http-proxy/use-case.js';
import { createStartupSettings } from './use-case.js';

const endpoint = '/api/configuration/startup-settings';
const proxyEndpoint = '/api/configuration/http-proxy';
const origin = 'https://relay.example';
const cookie = 'gestalt_mobile_session=live';
const defaults = { origin, host: 'localhost', port: 4321, icon: '/brand.svg' };

async function setup(activeProxy: string | null = null, inheritsProxy = false) {
  const home = await mkdtemp(join(tmpdir(), 'gestalt-settings-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const configDir = join(home, '.codex-gestalt', 'gestalt-mobile');
  const configPath = join(configDir, 'origin.json');
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const contents = activeProxy ? { ...defaults, httpProxy: activeProxy } : defaults;
  await writeFile(configPath, JSON.stringify(contents), { mode: 0o600 });
  const workspaceRoot = join(home, 'next workspace');
  await mkdir(workspaceRoot);
  const effective = {
    effectiveRoot: '/current',
    cwdOverride: '/current',
    effectiveDataDir: '/state',
  };

  const app = fastify();
  onTestFinished(() => app.close());
  registerAuthorizationBoundary(app, {
    repository: {
      sessionDevice: (token: string) => (token === 'live' ? ('device' as never) : null),
    } as never,
    clock: { now: () => new Date() },
    publicOrigin: origin,
  });
  registerConfigurationRoutes(
    app,
    undefined,
    createStartupSettings(effective, {
      readSavedRoot: async () => (await readOriginHostConfig(home))?.cwd ?? null,
      validateRoot: validateWorkspaceRoot,
      saveRoot: (root) => saveOriginWorkspaceRoot(home, root),
    }),
    createHttpProxySettings(activeProxy, inheritsProxy, {
      read: async () => (await readOriginHostConfig(home))?.httpProxy ?? null,
      save: (address) => saveOriginHttpProxy(home, address),
    }),
  );
  return { app, home, configPath, workspaceRoot, effective };
}

describe('startup settings endpoint', () => {
  it('requires an authorized session and rejects cross-origin writes', async () => {
    const { app, configPath, workspaceRoot } = await setup();
    expect((await app.inject(endpoint)).statusCode).toBe(401);
    expect(
      (await app.inject({ url: endpoint, headers: { cookie: 'gestalt_mobile_session=revoked' } }))
        .statusCode,
    ).toBe(401);
    for (const [headers, status] of [
      [{ origin }, 401],
      [{ cookie }, 403],
      [{ cookie, origin: 'https://other.example' }, 403],
    ] as const) {
      const denied = await app.inject({
        method: 'PUT',
        url: endpoint,
        headers,
        payload: { workspaceRoot },
      });
      expect(denied.statusCode).toBe(status);
      expect(denied.body).not.toContain(workspaceRoot);
    }
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(defaults);
  });

  it('reads legacy settings without a cwd and saves only the next-start default', async () => {
    const { app, configPath, workspaceRoot, effective } = await setup();
    const before = await app.inject({ url: endpoint, headers: { cookie } });
    expect(before.statusCode).toBe(200);
    expect(before.headers['cache-control']).toBe('no-store');
    expect(before.json()).toEqual({ ...effective, savedRoot: null });
    const saved = await app.inject({
      method: 'PUT',
      url: endpoint,
      headers: { origin, cookie },
      payload: { workspaceRoot },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(saved.json()).toEqual({ ...effective, savedRoot: workspaceRoot });
    expect((await app.inject({ url: endpoint, headers: { cookie } })).json()).toEqual(saved.json());
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
      ...defaults,
      cwd: workspaceRoot,
    });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  it('rejects invalid input, a missing path and a file without altering saved settings', async () => {
    const { app, home, configPath, workspaceRoot } = await setup();
    const file = join(home, 'file');
    await writeFile(file, '');
    for (const body of [
      { workspaceRoot: 'relative/path' },
      { workspaceRoot: join(home, 'missing') },
      { workspaceRoot: file },
      { workspaceRoot: workspaceRoot + '\0' },
      { workspaceRoot, host: 'other' },
    ]) {
      const response = await app.inject({
        method: 'PUT',
        url: endpoint,
        headers: { origin, cookie },
        payload: body,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_WORKSPACE_ROOT' });
    }
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(defaults);
  });

  it.skipIf(process.getuid?.() === 0)(
    'rejects a directory the relay account cannot access',
    async () => {
      const { app, configPath, workspaceRoot } = await setup();
      await chmod(workspaceRoot, 0o000);
      try {
        const response = await app.inject({
          method: 'PUT',
          url: endpoint,
          headers: { origin, cookie },
          payload: { workspaceRoot },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'INVALID_WORKSPACE_ROOT' });
        expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(defaults);
      } finally {
        await chmod(workspaceRoot, 0o700);
      }
    },
  );

  it('reports a durable write failure without changing the saved or effective root', async () => {
    const { app, configPath, workspaceRoot, effective } = await setup();
    // An unusable coordination file produces a real filesystem failure without
    // touching the saved settings or depending on the test process's uid.
    await mkdir(join(configPath, '..', '.origin.lock.sqlite'));
    const response = await app.inject({
      method: 'PUT',
      url: endpoint,
      headers: { origin, cookie },
      payload: { workspaceRoot },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ code: 'STARTUP_SETTINGS_SAVE_FAILED' });
    expect((await app.inject({ url: endpoint, headers: { cookie } })).json()).toEqual({
      ...effective,
      savedRoot: null,
    });
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(defaults);
  });
});

describe('HTTP proxy settings endpoint', () => {
  const original = 'http://fixture-user:fixture-pass@proxy.example:8080/';
  const replacement = 'http://fixture-user:different-fixture-pass@proxy.example:8080/';
  const proxy = { address: 'http://proxy.example:8080', authenticated: true };

  it('adds a next-start proxy to legacy settings with no saved proxy', async () => {
    const { app, configPath } = await setup();
    expect((await app.inject({ url: proxyEndpoint, headers: { cookie } })).json()).toEqual({
      active: { source: 'none' },
      saved: null,
      pending: false,
      inheritsProxy: false,
    });
    const response = await app.inject({
      method: 'PUT',
      url: proxyEndpoint,
      headers: { origin, cookie },
      payload: { url: 'https://proxy.example:9443' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      active: { source: 'none' },
      saved: { address: 'https://proxy.example:9443', authenticated: false },
      pending: true,
    });
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
      ...defaults,
      httpProxy: 'https://proxy.example:9443/',
    });
  });

  it('requires authorization and blocks cross-origin proxy updates', async () => {
    const { app, configPath } = await setup();
    expect((await app.inject(proxyEndpoint)).statusCode).toBe(401);
    for (const [headers, status] of [
      [{ origin }, 401],
      [{ cookie }, 403],
      [{ cookie, origin: 'https://other.example' }, 403],
    ] as const) {
      const response = await app.inject({
        method: 'PUT',
        url: proxyEndpoint,
        headers,
        payload: { url: original },
      });
      expect(response.statusCode).toBe(status);
      expect(response.body).not.toContain('fixture-pass');
    }
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(defaults);
  });

  it('replaces and clears the next-start proxy while preserving workspace settings', async () => {
    const { app, configPath, workspaceRoot } = await setup(original, true);
    const put = (url: string | null) =>
      app.inject({
        method: 'PUT',
        url: proxyEndpoint,
        headers: { origin, cookie },
        payload: { url },
      });
    const read = () => app.inject({ url: proxyEndpoint, headers: { cookie } });
    const initial = await read();
    expect(initial.json()).toEqual({
      active: { source: 'saved', proxy },
      saved: proxy,
      pending: false,
      inheritsProxy: true,
    });
    expect(initial.headers['cache-control']).toBe('no-store');

    const replacementResponse = await put(replacement);
    expect(replacementResponse.json()).toEqual({ ...initial.json(), pending: true });
    expect(replacementResponse.body).not.toContain('fixture-user');
    expect(replacementResponse.body).not.toContain('fixture-pass');
    expect(replacementResponse.headers['cache-control']).toBe('no-store');
    await app.inject({
      method: 'PUT',
      url: endpoint,
      headers: { origin, cookie },
      payload: { workspaceRoot },
    });
    const persisted = JSON.parse(await readFile(configPath, 'utf8'));
    expect(persisted.cwd).toBe(workspaceRoot);
    expect(persisted.httpProxy === replacement).toBe(true);
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect((await put(null)).json()).toEqual({
      ...initial.json(),
      saved: null,
      pending: true,
    });
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
      ...defaults,
      cwd: workspaceRoot,
    });
  });

  it('keeps the previous saved proxy on invalid input and a failed atomic update', async () => {
    const { app, configPath } = await setup(original);
    const put = (url: unknown) =>
      app.inject({
        method: 'PUT',
        url: proxyEndpoint,
        headers: { origin, cookie },
        payload: { url },
      });
    for (const url of [
      '',
      'proxy.example:8080',
      'http:///proxy.example',
      'file://fixture-pass@proxy.example',
      'https://proxy.example/web',
      'http://proxy.example/?password=fixture-pass',
      'http://fixture-user:fixture-pass@',
      'http://proxy.example:65536',
      123,
    ]) {
      const response = await put(url);
      expect(response.json()).toMatchObject({ code: 'INVALID_HTTP_PROXY' });
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toContain('fixture-pass');
    }
    await mkdir(join(configPath, '..', '.origin.lock.sqlite'));
    const failed = await put(replacement);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toMatchObject({ code: 'HTTP_PROXY_SAVE_FAILED' });
    expect(failed.body).not.toContain('fixture-pass');
    expect(JSON.parse(await readFile(configPath, 'utf8')).httpProxy === original).toBe(true);
    expect((await app.inject({ url: proxyEndpoint, headers: { cookie } })).json()).toMatchObject({
      saved: proxy,
      pending: false,
    });
  });
});
