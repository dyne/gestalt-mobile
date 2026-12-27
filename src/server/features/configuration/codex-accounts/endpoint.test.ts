/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { createCodexAccounts, type CodexAccountManager } from './use-case.js';
import { registerCodexAccounts } from './endpoint.js';

const list = () => ({
  accounts: [{ accountRef: 'a', label: 'Work account', status: 'active' }],
  defaultAccountRef: 'a',
});
const status = () => ({
  accountRef: 'a',
  status: 'active',
  plan: null,
  primary: { usedPercent: null, windowDurationMins: 300, resetsAt: null },
  secondary: null,
  freshness: 'partial',
  observedAt: 1234,
});
function manager(): CodexAccountManager {
  return {
    list: vi.fn(async () => list()),
    status: vi.fn(async () => status()),
    add: vi.fn(async () => ({})),
    authenticate: vi.fn(async () => ({})),
    refresh: vi.fn(async () => ({})),
    rename: vi.fn(async () => ({})),
    setDefault: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
  };
}
const applications: ReturnType<typeof fastify>[] = [];
afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});
const path = '/api/configuration/codex-accounts';
function app(host?: CodexAccountManager, admit = async () => {}) {
  const instance = fastify({ logger: false });
  applications.push(instance);
  registerCodexAccounts(
    instance,
    createCodexAccounts(host, () => 2, admit),
  );
  return instance;
}
it('preserves unsupported hosts and never starts management implicitly', async () => {
  const instance = app();
  const response = await instance.inject({ url: path });
  expect(response.json()).toEqual({ available: false, defaultAccountRef: null, accounts: [] });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(
    (
      await instance.inject({
        method: 'POST',
        url: path,
        payload: { action: 'add', label: 'Work' },
      })
    ).statusCode,
  ).toBe(409);
});
it('shows actual default, active-session impact and unknown subscription without inventing allowance', async () => {
  const host = manager();
  const instance = app(host);
  const response = await instance.inject({ url: path });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    defaultAccountRef: 'a',
    accounts: [{ activeSessions: 2, reading: { plan: null, freshness: 'partial' } }],
  });
  expect(host.list).toHaveBeenCalledTimes(2);
});
it('contains offline, mismatched and credential-bearing status results', async () => {
  const host = manager();
  const instance = app(host);
  for (const value of [
    { ...status(), accountRef: 'other' },
    { ...status(), token: 'SYNTHETIC_SECRET_MARKER' },
  ]) {
    vi.mocked(host.status).mockResolvedValue(value);
    const response = await instance.inject({ url: path });
    expect(response.json().accounts[0].reading).toBeNull();
    expect(response.body).not.toContain('SYNTHETIC_SECRET_MARKER');
  }
  vi.mocked(host.status).mockRejectedValue(new Error('SYNTHETIC_SECRET_MARKER'));
  expect((await instance.inject({ url: path })).json().accounts[0].reading).toBeNull();
});
it('fails closed on a concurrent default change or malformed registry data', async () => {
  const host = manager();
  const instance = app(host);
  vi.mocked(host.list)
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce({ ...list(), defaultAccountRef: null });
  expect((await instance.inject({ url: path })).statusCode).toBe(503);
  vi.mocked(host.list).mockResolvedValue({ ...list(), token: 'SYNTHETIC_SECRET_MARKER' });
  const response = await instance.inject({ url: path });
  expect(response.statusCode).toBe(503);
  expect(response.body).not.toContain('SYNTHETIC_SECRET_MARKER');
});
it('requires exact input and explicit removal confirmation, forwards only manager fields', async () => {
  const host = manager();
  const instance = app(host);
  for (const input of [
    { action: 'remove', accountRef: 'a' },
    { action: 'add', label: 'Work', token: 'SYNTHETIC_SECRET_MARKER' },
    { action: 'add', label: '\n' },
  ])
    expect((await instance.inject({ method: 'POST', url: path, payload: input })).statusCode).toBe(
      400,
    );
  for (const input of [
    { action: 'rename', accountRef: 'a', label: 'Renamed' },
    { action: 'default', accountRef: 'a' },
    { action: 'remove', accountRef: 'a', confirmed: true },
  ]) {
    const response = await instance.inject({ method: 'POST', url: path, payload: input });
    expect(response.statusCode).toBe(202);
    await vi.waitFor(async () =>
      expect(
        (
          await instance.inject({ url: `${path}/operations/${response.json().operationRef}` })
        ).json().state,
      ).toBe('completed'),
    );
  }
  expect(host.rename).toHaveBeenCalledWith({ accountRef: 'a', label: 'Renamed' });
  expect(host.setDefault).toHaveBeenCalledWith({ accountRef: 'a' });
  expect(host.remove).toHaveBeenCalledWith({ accountRef: 'a' });
});
it('cancels a pending native login, fences concurrent changes and never returns native login material', async () => {
  const host = manager();
  const instance = app(host);
  let signal: AbortSignal | undefined;
  vi.mocked(host.add).mockImplementation(async (_input, incoming) => {
    signal = incoming;
    return new Promise((_resolve, reject) =>
      incoming!.addEventListener(
        'abort',
        () => reject({ code: 'AUTH_CANCELLED', token: 'SYNTHETIC_SECRET_MARKER' }),
        { once: true },
      ),
    );
  });
  const first = await instance.inject({
    method: 'POST',
    url: path,
    payload: { action: 'add', label: 'Work' },
  });
  expect(first.json().state).toBe('pending');
  expect(signal?.aborted).toBe(false);
  expect(
    (
      await instance.inject({
        method: 'POST',
        url: path,
        payload: { action: 'default', accountRef: 'a' },
      })
    ).statusCode,
  ).toBe(409);
  const operationPath = `${path}/operations/${first.json().operationRef}`;
  expect((await instance.inject({ method: 'DELETE', url: operationPath })).statusCode).toBe(200);
  await vi.waitFor(async () =>
    expect((await instance.inject({ url: operationPath })).json()).toMatchObject({
      state: 'failed',
      code: 'AUTH_CANCELLED',
    }),
  );
  expect(signal?.aborted).toBe(true);
  expect((await instance.inject({ url: operationPath })).body).not.toContain(
    'SYNTHETIC_SECRET_MARKER',
  );
});
it('rechecks native admission per action and bounds error classifications', async () => {
  const host = manager();
  const admission = vi.fn(async () => {});
  const instance = app(host, admission);
  vi.mocked(host.authenticate).mockRejectedValue({
    code: 'ISOLATION_UNPROVEN',
    secret: 'SYNTHETIC_SECRET_MARKER',
  });
  const response = await instance.inject({
    method: 'POST',
    url: path,
    payload: { action: 'authenticate', accountRef: 'a' },
  });
  const operationPath = `${path}/operations/${response.json().operationRef}`;
  await vi.waitFor(async () =>
    expect((await instance.inject({ url: operationPath })).json()).toMatchObject({
      state: 'failed',
      code: 'ISOLATION_UNPROVEN',
    }),
  );
  expect(admission.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect((await instance.inject({ url: operationPath })).body).not.toContain(
    'SYNTHETIC_SECRET_MARKER',
  );
  admission.mockRejectedValue(new Error('SYNTHETIC_SECRET_MARKER'));
  expect(
    (
      await instance.inject({
        method: 'POST',
        url: path,
        payload: { action: 'add', label: 'Work' },
      })
    ).statusCode,
  ).toBe(409);
  expect(host.add).not.toHaveBeenCalled();
});
it('aborts pending host work on relay close', async () => {
  const host = manager();
  const instance = app(host);
  let stopped = false;
  vi.mocked(host.refresh).mockImplementation(
    async (_input, signal) =>
      new Promise((_resolve, reject) =>
        signal!.addEventListener(
          'abort',
          () => {
            stopped = true;
            reject({ code: 'AUTH_CANCELLED' });
          },
          { once: true },
        ),
      ),
  );
  await instance.inject({
    method: 'POST',
    url: path,
    payload: { action: 'refresh', accountRef: 'a' },
  });
  await instance.close();
  expect(stopped).toBe(true);
});
