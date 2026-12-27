/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { RelaySession } from '../model/relay-session.js';
import { registerStartSession } from '../start-session/endpoint.js';
import { registerGetSession } from '../get-session/endpoint.js';
import { registerListSessions } from '../list-sessions/endpoint.js';
import { registerRestoreSession } from '../restore-session/endpoint.js';
import { registerReleaseSession } from '../release-session/endpoint.js';
import { registerStopSession } from '../stop-session/endpoint.js';
import { registerStartTurn } from '../start-turn/endpoint.js';
import { registerSelectModel } from '../select-model/endpoint.js';
import { migrate } from '../../../platform/persistence/migrate.js';
import { SqliteSessionRepository } from '../../../platform/persistence/sqlite-session-repository.js';
import { SqliteIdempotencyStore } from '../../../platform/persistence/sqlite-idempotency-store.js';
import { publicSession } from './public-session.js';

const binding = {
  bindingRef: 'binding-a',
  accountRef: 'account-a',
  principalRef: 'principal-a',
  workspaceRef: 'workspace-a',
  sessionRef: 'session-a',
  sessionEpoch: 1,
  credentialGeneration: 1,
  scopeRevision: 1,
};
const base = () =>
  RelaySession.create({
    id: 'session-a',
    workspaceId: 'w',
    workspacePath: '/workspace',
    provider: 'codex',
    profile: 'default',
    account: { mode: 'managed', binding },
    effectiveSkillSelection: { skills: [] },
    now: '2026-12-24T05:30:00Z',
  });

it('does not resolve a new default when retrying an uncertain managed creation', async () => {
  const db = new DatabaseSync(':memory:');
  const app = fastify();
  try {
    migrate(db);
    const sessions = new SqliteSessionRepository(db);
    const idempotency = new SqliteIdempotencyStore(db);
    let accountRef = 'account-a';
    let created = 0;
    const create = vi.fn(async (input: { sessionId: string }) => ({
      mode: 'managed' as const,
      binding: { ...binding, accountRef, sessionRef: input.sessionId },
    }));
    registerStartSession(app, {
      createId: () => `session-${++created}`,
      now: () => 't',
      accounts: { create },
      reserveAccount: (id, account) => sessions.reserveAccount(id, account),
      save: (session) => sessions.save(session),
      idempotency,
      activate: async () => {
        throw new Error('RUNTIME_FAILED');
      },
      workspaces: { resolve: async () => ({ id: 'w', name: 'workspace', realPath: '/workspace' }) },
      profiles: { require: async () => ({ name: 'default', state: 'ok', status: 'ready' }) },
      skillProfiles: {
        readGlobalProfile: async () => undefined,
        readWorkspaceDefault: async () => undefined,
      },
      skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
      catalogsForSession: () => ({
        models: { list: async () => ['gpt-6-sol'] },
        skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
      }),
    });
    const request = {
      method: 'POST' as const,
      url: '/api/sessions',
      headers: { 'idempotency-key': 'uncertain' },
      payload: { workspaceId: 'w', profile: 'default', provider: 'codex' },
    };
    expect((await app.inject(request)).statusCode).toBe(500);
    accountRef = 'account-b';
    const retry = await app.inject(request);
    expect(retry.statusCode).toBe(503);
    expect(retry.json().code).toBe('OUTCOME_UNKNOWN');
    const conflict = await app.inject({
      ...request,
      payload: { ...request.payload, selection: { accountRef: 'account-b' } },
    });
    expect(conflict.statusCode).toBe(409);
    expect(create).toHaveBeenCalledTimes(1);
    expect(created).toBe(1);
    expect(sessions.find('session-1')?.account).toMatchObject({
      mode: 'managed',
      binding: { accountRef: 'account-a' },
    });
    expect(idempotency.get('start-session-request', 'uncertain')?.body).not.toContain(
      'principal-a',
    );
  } finally {
    await app.close();
    db.close();
  }
});

it('keeps the manager grant out of creation responses and durable receipts and rejects conflicting retries', async () => {
  const db = new DatabaseSync(':memory:');
  const app = fastify();
  try {
    migrate(db);
    const sessions = new SqliteSessionRepository(db);
    const idempotency = new SqliteIdempotencyStore(db);
    const create = vi.fn(async () => ({ mode: 'managed' as const, binding }));
    registerStartSession(app, {
      catalogsForSession: () => ({
        models: { list: async () => ['gpt-6-sol'] },
        skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
      }),
      createId: () => 'session-a',
      now: () => '2026-12-24T05:30:00Z',
      accounts: { create },
      reserveAccount: (id, account) => sessions.reserveAccount(id, account),
      save: (session) => sessions.save(session),
      idempotency,
      workspaces: { resolve: async () => ({ id: 'w', name: 'workspace', realPath: '/workspace' }) },
      profiles: { require: async () => ({ name: 'default', state: 'ok', status: 'ready' }) },
      skillProfiles: {
        readGlobalProfile: async () => undefined,
        readWorkspaceDefault: async () => undefined,
      },
      skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
    });
    const request = {
      method: 'POST' as const,
      url: '/api/sessions',
      headers: { 'idempotency-key': 'request-a' },
      payload: {
        workspaceId: 'w',
        provider: 'codex',
        profile: 'default',
        selection: { accountRef: 'account-a' },
      },
    };
    const response = await app.inject(request);
    const retry = await app.inject(request);
    expect(response.statusCode).toBe(202);
    expect(retry.json()).toEqual(response.json());
    expect(response.json()).not.toHaveProperty('account');
    expect(response.body).not.toContain('principal-a');
    const receipt = idempotency.get('start-session', 'request-a')!;
    expect(JSON.parse(receipt.body).response).toEqual(response.json());
    expect(receipt.body).not.toContain('binding-a');
    expect(receipt.body).not.toContain('principal-a');
    expect(sessions.find('session-a')?.account).toEqual({ mode: 'managed', binding });
    const conflict = await app.inject({
      ...request,
      payload: { ...request.payload, selection: { accountRef: 'account-b' } },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('IDEMPOTENCY_KEY_REUSED');
    const malformed = await app.inject({
      ...request,
      payload: { ...request.payload, selection: null },
    });
    expect(malformed.statusCode).toBe(400);
    expect(create).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
    db.close();
  }
});

it('preserves old receipt shape for legacy retries but rejects an explicit selection on an unbound receipt', async () => {
  const app = fastify();
  const old = publicSession(base().snapshot);
  const create = vi.fn();
  try {
    registerStartSession(app, {
      createId: create,
      now: () => 't',
      save: vi.fn(),
      workspaces: { resolve: vi.fn() },
      profiles: { require: vi.fn() },
      skillProfiles: { readGlobalProfile: vi.fn(), readWorkspaceDefault: vi.fn() },
      skillCatalog: vi.fn(),
      idempotency: { get: () => ({ statusCode: 202, body: JSON.stringify(old) }), put: vi.fn() },
    });
    const request = {
      method: 'POST' as const,
      url: '/api/sessions',
      headers: { 'idempotency-key': 'old-key' },
      payload: { workspaceId: 'w', profile: 'default', provider: 'codex' },
    };
    expect((await app.inject(request)).json()).toEqual(old);
    expect(
      (
        await app.inject({
          ...request,
          payload: { ...request.payload, selection: { accountRef: 'account-a' } },
        })
      ).statusCode,
    ).toBe(409);
    expect(create).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('keeps grants private across session reads, lifecycle responses and their receipts', async () => {
  const app = fastify();
  const source = base().bindThread('thread-a', '2026-12-24T05:31:00Z').snapshot;
  const receipts: string[] = [];
  const idempotency = {
    get: () => null,
    put: (_scope: string, _key: string, _status: number, body: string) => {
      receipts.push(body);
    },
  };
  try {
    registerGetSession(app, () => source);
    registerListSessions(app, { list: () => [source] });
    registerRestoreSession(app, {
      find: () => RelaySession.rehydrate(source).stop('t').snapshot,
      restore: async () => source,
      save: vi.fn(),
      idempotency,
    });
    registerReleaseSession(app, {
      find: () => source,
      release: (session) => session,
      save: vi.fn(),
      close: vi.fn(),
      idempotency,
    });
    registerStopSession(app, {
      find: () => source,
      stop: (session) => session,
      save: vi.fn(),
      close: vi.fn(),
      idempotency,
    });
    registerSelectModel(app, {
      find: () => source,
      models: async () => ['gpt-6-sol'],
      now: () => 't',
      save: vi.fn(),
    });
    registerStartTurn(app, {
      find: () => source,
      start: async () => source,
      save: vi.fn(),
      idempotency,
      submit: async () => ({ kind: 'accepted', session: source }),
    });
    for (const [method, url, payload] of [
      ['GET', '/api/sessions/session-a', undefined],
      ['GET', '/api/sessions', undefined],
      ['POST', '/api/sessions/session-a/restore', {}],
      ['POST', '/api/sessions/session-a/release', {}],
      ['POST', '/api/sessions/session-a/stop', {}],
      ['POST', '/api/sessions/session-a/model', { model: 'gpt-6-sol' }],
      ['POST', '/api/sessions/session-a/turns', { text: 'synthetic prompt' }],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        payload,
        headers: { 'idempotency-key': 'request-a' },
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(response.body).not.toContain('binding-a');
      expect(response.body).not.toContain('principal-a');
      expect(
        Array.isArray(response.json()) ? response.json()[0] : response.json(),
      ).not.toHaveProperty('account');
    }
    expect(receipts).toHaveLength(3);
    expect(
      receipts.every((body) => !body.includes('binding-a') && !body.includes('principal-a')),
    ).toBe(true);
    expect(source.account).toEqual({ mode: 'managed', binding });
  } finally {
    await app.close();
  }
});
