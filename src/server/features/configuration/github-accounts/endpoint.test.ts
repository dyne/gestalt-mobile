/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../app.js';
import type { AuthorizationRepository } from '../../auth/application/ports.js';
import {
  authorizationSessionId,
  authorizedDeviceId,
  webAuthnCredentialId,
  passkeyCeremonyId,
} from '../../auth/domain/identifiers.js';
import { deviceNickname } from '../../auth/domain/device-nickname.js';
import { createGitHubAccounts, type GitHubManagementHost } from './use-case.js';
import { createGitHubSecretInput } from '../../../platform/accounts/github-secret-input.js';
import { registerUploadFile } from '../../files/upload-file/endpoint.js';
import type { WorkspaceFileSource } from '../../files/application/ports.js';

const path = '/api/configuration/github-accounts';
const marker = 'github_pat_SYNTHETIC_L122_ONLY';
const profile = {
  host: 'github.com',
  actorId: '101',
  ownerId: '201',
  repositoryIds: ['301'],
  expiresAt: null,
  expirationSource: 'unknown',
  lastCheckedAt: 100,
};
const list = {
  accounts: [{ accountRef: 'work', label: 'Work connection', status: 'active' }],
  defaultAccountRef: 'work',
};
const input = { action: 'replace', accountRef: 'work', ownerId: '201', repositoryIds: ['301'] };
const active: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  await Promise.all(active.splice(0).map((app) => app.close()));
});
async function setup(
  origin = 'https://relay.example',
  browserInput = true,
  cli?: Parameters<typeof createGitHubAccounts>[1],
) {
  let now = 1000000;
  let generation = 1;
  const session = Buffer.alloc(32, 7).toString('base64url');
  const device = {
    id: authorizedDeviceId('device'),
    credentialId: webAuthnCredentialId('credential'),
    publicKey: new Uint8Array([1]),
    counter: 1,
    version: 0,
    transports: ['internal'] as const,
    deviceType: 'singleDevice' as const,
    backedUp: false,
    nickname: deviceNickname('Test device'),
    createdAt: new Date(0).toISOString(),
  };
  const valid = new Set([session]);
  const repository = {
    sessionDevice: (id: string) => (valid.has(id) ? device.id : null),
    readCeremony: () => ({
      id: passkeyCeremonyId('ceremony'),
      purpose: 'authentication',
      challenge: new Uint8Array([1]),
      expectedOrigin: origin,
      rpId: 'relay.example',
      expiresAt: new Date(now + 600000).toISOString(),
    }),
    findDeviceByCredentialId: () => device,
    completeAuthentication: () => true,
  } as unknown as AuthorizationRepository;
  const prompt = vi.fn(async () => new TextEncoder().encode(marker));
  const secretInput = createGitHubSecretInput(prompt);
  let seen: Uint8Array | null = null;
  const consume = vi.fn(async (_input: unknown, signal?: AbortSignal) => {
    seen = await secretInput.readSecret(signal!);
    generation++;
    return { token: marker }; // Malformed native mutation results must be discarded.
  });
  const host: GitHubManagementHost = {
    manager: {
      list: vi.fn(async () => list),
      status: vi.fn(async () => ({
        accountRef: 'work',
        status: 'active',
        credentialGeneration: generation,
        profile,
        expired: null,
        revokeUrl: 'https://github.com/settings/personal-access-tokens',
      })),
      add: consume,
      replace: consume,
      rename: vi.fn(async () => ({})),
      setDefault: vi.fn(async () => ({})),
      remove: vi.fn(async () => ({})),
      pollReminders: vi.fn(async () => ({ due: [], nextAt: null })),
    },
    resolver: {
      bind: vi.fn(async () => ({})),
      diagnose: vi.fn(async () => ({
        identity: 'verified',
        repositoryRead: 'verified',
        writes: 'untested',
        reason: 'ok',
        remediation: 'none',
        actorId: '101',
        ownerId: '201',
        repositoryId: '301',
        requiredPermissions: [[{ permission: 'contents', level: 'read' }]],
        retryAt: null,
        observedAt: now,
      })),
    },
    repositories: async () => [
      { workspaceRef: 'workspace', repositoryRef: 'repo', label: 'Work / project' },
    ],
    ...(browserInput
      ? { browserInput: { bodyCaptureDisabled: true as const, withSecret: secretInput.withSecret } }
      : {}),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let beforeBody: (() => Promise<void>) | undefined;
  const app = await buildApp({
    health: {
      read: async () => ({
        status: 'ok',
        version: 'test',
        codex: { installedVersion: null, protocolVersion: 'test', compatible: true },
        providers: { codex: { available: true } },
      }),
    },
    logger,
    githubAccounts: cli ? createGitHubAccounts(undefined, cli) : createGitHubAccounts(host),
    auth: {
      repository,
      clock: { now: () => new Date(now) },
      random: { bytes: (length) => new Uint8Array(length).fill(1) },
      identifiers: { sessionId: () => authorizationSessionId(session), deviceId: () => device.id },
      relyingParty: { publicOrigin: origin, rpId: 'relay.example', rpName: 'Relay' },
      webauthn: {
        authenticationOptions: async () => ({ challenge: 'fixture' }),
        registrationOptions: async () => ({}),
        verifyAuthentication: async () => ({
          credentialId: device.credentialId,
          counter: 2,
          userVerified: true,
        }),
        verifyRegistration: async () => {
          throw new Error('unused');
        },
      },
    },
  });
  active.push(app);
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.routeOptions.url === `${path}/secret`) await beforeBody?.();
    return payload;
  });
  const headers = {
    origin,
    cookie: `gestalt_mobile_session=${session}`,
    'sec-fetch-site': 'same-origin',
  };
  async function verify() {
    const result = await app.inject({
      method: 'POST',
      url: '/api/auth/login/verify',
      headers: { ...headers, cookie: `gestalt_mobile_login=ceremony` },
      payload: {
        response: {
          id: 'credential',
          rawId: 'raw',
          type: 'public-key',
          response: { clientDataJSON: 'data', authenticatorData: 'auth', signature: 'sig' },
          clientExtensionResults: {},
        },
      },
    });
    expect(result.statusCode).toBe(200);
  }
  async function ticket(entry: unknown = input) {
    const response = await app.inject({
      method: 'POST',
      url: `${path}/entry`,
      headers,
      payload: { input: entry, trustedBrowser: true },
    });
    expect(response.statusCode).toBe(200);
    return response.json().ticket as string;
  }
  async function submit(ticket: string, value: string | Buffer = marker, extra = {}) {
    return app.inject({
      method: 'POST',
      url: `${path}/secret`,
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-gestalt-github-entry': ticket,
        ...extra,
      },
      payload: Buffer.isBuffer(value) ? value : Buffer.from(value),
    });
  }
  return {
    app,
    host,
    logger,
    headers,
    verify,
    ticket,
    submit,
    consume,
    prompt,
    seen: () => seen,
    expire: () => {
      now += 300001;
    },
    expireTicket: () => {
      now += 60001;
    },
    beforeBody: (hook: () => Promise<void>) => {
      beforeBody = hook;
    },
    revoke: () => valid.clear(),
  };
}

it('restricts gh login to an explicit one-time passkey ticket and the current CLI selection', async () => {
  let selected = true;
  const login = vi.fn(async (secret: Uint8Array) => {
    expect(Buffer.from(secret).toString()).toBe(marker);
  });
  const f = await setup('https://relay.example', false, { selected: async () => selected, login });
  const entry = { action: 'gh-login' };
  const prepare = (payload: unknown) =>
    f.app.inject({
      method: 'POST',
      url: path + '/entry',
      headers: f.headers,
      payload: { input: payload, trustedBrowser: true },
    });
  expect((await prepare(entry)).statusCode).toBe(403);
  await f.verify();
  expect((await prepare(input)).statusCode).toBe(403);
  const stale = await f.ticket(entry);
  selected = false;
  expect((await f.submit(stale)).statusCode).toBe(409);
  expect(login).not.toHaveBeenCalled();
  selected = true;
  const ticket = await f.ticket(entry);
  expect((await f.submit(ticket)).json()).toEqual({ completed: true });
  expect(login).toHaveBeenCalledTimes(1);
  expect(login.mock.calls[0]![0].every((byte) => byte === 0)).toBe(true);
  expect((await f.submit(ticket)).statusCode).toBe(403);
  expect(JSON.stringify(f.logger)).not.toContain(marker);
});

it('wires recent passkey verification, write-only replacement and stable actor/repository identity', async () => {
  const fixture = await setup();
  expect(
    (
      await fixture.app.inject({
        method: 'POST',
        url: `${path}/entry`,
        headers: fixture.headers,
        payload: { input, trustedBrowser: true },
      })
    ).statusCode,
  ).toBe(403);
  await fixture.verify();
  const key = await fixture.ticket();
  const result = await fixture.submit(key);
  expect(result.statusCode).toBe(200);
  expect(result.body.includes(marker)).toBe(false);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(fixture.consume).toHaveBeenCalledTimes(1);
  expect(fixture.prompt).not.toHaveBeenCalled();
  expect(fixture.seen()?.every((byte) => byte === 0)).toBe(true);
  const reading = await fixture.app.inject({ url: path, headers: fixture.headers });
  expect(reading.json().accounts[0].reading.profile).toMatchObject({
    actorId: '101',
    ownerId: '201',
    repositoryIds: ['301'],
  });
  expect(reading.body.includes(marker)).toBe(false);
  expect((await fixture.submit(key)).statusCode).toBe(403);
  expect(fixture.consume).toHaveBeenCalledTimes(1);
  expect(
    JSON.stringify([
      fixture.logger.info.mock.calls,
      fixture.logger.warn.mock.calls,
      fixture.logger.error.mock.calls,
    ]).includes(marker),
  ).toBe(false);
});

it('isolates the bounded GitHub parser from an inherited larger workspace-upload parser', async () => {
  const f = await setup();
  const upload = vi.fn<NonNullable<WorkspaceFileSource['upload']>>(async () => ({
    kind: 'available',
    source: '',
    path: 'large.bin',
    entryKind: 'file',
    conflict: 'keep-both',
  }));
  // Match production registration order: the root parser is registered after
  // the GitHub plugin is queued, but before its deferred child boot.
  registerUploadFile(f.app, {
    workspaces: {
      resolve: async () => ({ id: 'one', name: 'one', realPath: '/synthetic/workspace' }),
    },
    files: { list: async () => ({ kind: 'missing' }), upload },
  });
  const payload = Buffer.alloc(1024 * 1024 + 1, 42);
  const ordinary = await f.app.inject({
    method: 'PUT',
    url: '/api/workspaces/one/files/upload?directory=&filename=large.bin&conflict=keep-both',
    headers: { ...f.headers, 'content-type': 'application/octet-stream' },
    payload,
  });
  expect(ordinary.statusCode).toBe(200);
  expect(upload).toHaveBeenCalledOnce();
  expect(upload.mock.calls[0]![1].content.length).toBe(payload.length);
  expect(upload.mock.calls[0]![1].content[0]).toBe(42);
  await f.verify();
  expect((await f.submit(await f.ticket())).statusCode).toBe(200);
  const tooLarge = await f.submit(await f.ticket(), Buffer.alloc(513, 65));
  expect(tooLarge.statusCode).toBe(400);
  expect(tooLarge.headers['cache-control']).toBe('no-store');
  expect(tooLarge.body.includes(marker)).toBe(false);
  expect(f.consume).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledOnce();
  expect(f.logger.info).not.toHaveBeenCalled();
  expect(f.logger.warn).not.toHaveBeenCalled();
  expect(f.logger.error).not.toHaveBeenCalled();
});

it.each(['http://localhost', 'https://relay.example'])(
  'refuses browser entry without HTTPS and host no-capture admission: %s',
  async (origin) => {
    const f = await setup(origin, origin === 'http://localhost');
    await f.verify();
    const response = await f.app.inject({
      method: 'POST',
      url: `${path}/entry`,
      headers: f.headers,
      payload: { input, trustedBrowser: true },
    });
    expect(response.statusCode).toBe(403);
    expect(f.consume).not.toHaveBeenCalled();
  },
);

it('rejects origin, session revocation, expired verification and copied or replayed CSRF tickets before manager use', async () => {
  const f = await setup();
  await f.verify();
  const ticket = await f.ticket();
  expect((await f.submit(ticket, marker, { origin: 'https://other.invalid' })).statusCode).toBe(
    403,
  );
  expect((await f.submit(ticket, marker, { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
  expect((await f.submit(ticket, marker, { cookie: '' })).statusCode).toBe(401);
  expect((await f.submit('00000000-0000-4000-8000-000000000000')).statusCode).toBe(403);
  f.expire();
  expect((await f.submit(ticket)).statusCode).toBe(403);
  await f.verify();
  const second = await f.ticket();
  f.revoke();
  expect((await f.submit(second)).statusCode).toBe(401);
  expect(f.consume).not.toHaveBeenCalled();
});

it('bounds raw bodies, burns failed tickets and emits fixed errors without token/native error bytes', async () => {
  const f = await setup();
  await f.verify();
  for (const body of [Buffer.alloc(513, 65), Buffer.from('not\na-token'), Buffer.alloc(0)]) {
    const key = await f.ticket();
    const response = await f.submit(key, body);
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.includes(marker)).toBe(false);
    expect((await f.submit(key)).statusCode).toBe(403);
  }
  f.consume.mockRejectedValueOnce(new Error(marker));
  const key = await f.ticket();
  const response = await f.submit(key);
  expect(response.statusCode).toBe(409);
  expect(response.body.includes(marker)).toBe(false);
  expect((await f.submit(key)).statusCode).toBe(403);
});

it('uses native host input, defaults, repository overrides, read-only diagnostics and deduplicated reminder states', async () => {
  const f = await setup();
  await f.verify();
  const post = (payload: Record<string, unknown>) =>
    f.app.inject({ method: 'POST', url: path, headers: f.headers, payload });
  expect((await post(input)).statusCode).toBe(200);
  expect(f.prompt).toHaveBeenCalledTimes(1);
  expect((await post({ action: 'default', accountRef: 'work' })).statusCode).toBe(200);
  expect(f.host.manager.setDefault).toHaveBeenCalledWith({ accountRef: 'work' });
  expect(
    (
      await post({
        action: 'bind',
        workspaceRef: 'workspace',
        repositoryRef: 'repo',
        accountRef: 'work',
      })
    ).statusCode,
  ).toBe(200);
  const result = await post({
    action: 'diagnose',
    workspaceRef: 'workspace',
    repositoryRef: 'repo',
  });
  expect(result.json().diagnostic).toMatchObject({
    identity: 'verified',
    repositoryRead: 'verified',
    writes: 'untested',
  });
  expect(
    (
      await post({
        action: 'bind',
        workspaceRef: 'forged',
        repositoryRef: 'repo',
        accountRef: 'work',
      })
    ).statusCode,
  ).toBe(409);
  vi.mocked(f.host.manager.pollReminders).mockResolvedValue({
    due: [{ accountRef: 'work', credentialGeneration: 2, days: 7, expiresAt: 100000000 }],
    nextAt: 2000000,
  });
  for (let n = 0; n < 2; n++)
    expect(
      (await f.app.inject({ url: path, headers: f.headers })).json().reminders.due,
    ).toHaveLength(1);
  expect((await post({ action: 'remove', accountRef: 'work' })).statusCode).toBe(200);
  expect(f.host.manager.remove).toHaveBeenCalledWith({ accountRef: 'work' });
});

it('contains malformed or credential-bearing native status and diagnostics', async () => {
  const f = await setup();
  await f.verify();
  vi.mocked(f.host.manager.status).mockResolvedValue({ token: marker });
  const reading = await f.app.inject({ url: path, headers: f.headers });
  expect(reading.json().accounts[0].reading).toBeNull();
  expect(reading.body.includes(marker)).toBe(false);
  vi.mocked(f.host.resolver.diagnose).mockResolvedValue({ error: marker });
  const result = await f.app.inject({
    method: 'POST',
    url: path,
    headers: f.headers,
    payload: { action: 'diagnose', workspaceRef: 'workspace', repositoryRef: 'repo' },
  });
  expect(result.statusCode).toBe(409);
  expect(result.body.includes(marker)).toBe(false);
});

it('fails closed without passkey authentication even when a private management port was injected', async () => {
  const f = await setup();
  vi.mocked(f.host.manager.list).mockClear();
  vi.mocked(f.host.manager.pollReminders).mockClear();
  const app = await buildApp({
    health: {
      read: async () => ({
        status: 'ok',
        version: 'test',
        codex: { installedVersion: null, protocolVersion: 'test', compatible: true },
        providers: { codex: { available: true } },
      }),
    },
    logger: f.logger,
    githubAccounts: createGitHubAccounts(f.host),
    passkeyAuthDisabled: true,
  });
  active.push(app);
  const response = await app.inject({ url: path });
  expect(response.json()).toMatchObject({ available: false, accounts: [], repositories: [] });
  expect(f.host.manager.list).not.toHaveBeenCalled();
  expect(f.host.manager.pollReminders).not.toHaveBeenCalled();
  expect(
    (await app.inject({ method: 'POST', url: path, headers: f.headers, payload: input }))
      .statusCode,
  ).toBe(403);
});

it.each(['ticket', 'verification', 'revocation', 'attestation'] as const)(
  'rechecks %s after a held upload before any credential use',
  async (change) => {
    const f = await setup();
    await f.verify();
    const key = await f.ticket();
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.beforeBody(async () => {
      entered();
      await held;
    });
    const pending = f.submit(key);
    try {
      await reached;
      if (change === 'ticket') f.expireTicket();
      else if (change === 'verification') f.expire();
      else if (change === 'revocation') f.revoke();
      else f.host.browserInput = undefined;
    } finally {
      release();
    }
    const response = await pending;
    expect(response.statusCode).toBe(403);
    expect(f.consume).not.toHaveBeenCalled();
    expect(response.body.includes(marker)).toBe(false);
  },
);

it('rejects secret-shaped opaque fields in native account, workspace and reminder responses', async () => {
  const f = await setup();
  for (const native of [
    { ...list, accounts: [{ ...list.accounts[0], accountRef: marker }], defaultAccountRef: marker },
    { ...list, defaultAccountRef: marker },
  ]) {
    vi.mocked(f.host.manager.list).mockResolvedValueOnce(native);
    const response = await f.app.inject({ url: path, headers: f.headers });
    expect(response.statusCode).toBe(503);
    expect(response.body.includes(marker)).toBe(false);
  }
  f.host.repositories = async () => [
    { workspaceRef: marker, repositoryRef: 'repo', label: 'Work' },
  ];
  const response = await f.app.inject({ url: path, headers: f.headers });
  expect(response.statusCode).toBe(503);
  expect(response.body.includes(marker)).toBe(false);
});
