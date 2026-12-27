/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { migrate } from '../../../platform/persistence/migrate.js';
import { SqliteSessionRepository } from '../../../platform/persistence/sqlite-session-repository.js';
import {
  accountHostSelection,
  type AccountHostConnection,
} from '../../../platform/accounts/account-host.js';
import { registerStartSession } from './endpoint.js';
import { parseStartSessionRequest } from './request.js';
import { startSession } from './use-case.js';
import { RelaySession } from '../model/relay-session.js';
import { createSessionReplacement } from './replace-session.js';

const binding = (accountRef = 'account-a', sessionRef = 'session-a') => ({
  bindingRef: 'binding-a',
  accountRef,
  principalRef: 'principal-a',
  workspaceRef: 'workspace-a',
  sessionRef,
  sessionEpoch: 1,
  credentialGeneration: 1,
  scopeRevision: 1,
});
const request = { workspaceId: 'w', profile: 'default', provider: 'codex' as const };
const deps = () => ({
  createId: () => 'session-a',
  now: () => '2026-12-24T05:30:00Z',
  save: vi.fn(),
  reserveAccount: vi.fn(),
  workspaces: { resolve: async () => ({ id: 'w', name: 'workspace', realPath: '/workspace' }) },
  profiles: {
    require: async () => ({ name: 'default', state: 'ok' as const, status: 'ready' as const }),
  },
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
const host = (createBinding: AccountHostConnection['createBinding']): AccountHostConnection => ({
  inspect: async () => 'managed',
  hello: async () => ({
    version: 1,
    capabilities: ['binding-v1'],
    installationRef: 'installation-a',
    runtimeRef: 'runtime-a',
  }),
  createBinding,
});

describe('durable account selection at session creation', () => {
  it('rejects explicit selection on an unconfigured installation before negotiation or creation', async () => {
    const createBinding = vi.fn();
    const h = host(createBinding);
    h.inspect = async () => 'unconfigured';
    h.hello = vi.fn(h.hello);
    await expect(
      startSession(
        { ...request, selection: { accountRef: 'account-a' } },
        { ...deps(), accounts: accountHostSelection(h) },
      ),
    ).rejects.toThrow('ACCOUNT_UNAVAILABLE');
    expect(h.hello).not.toHaveBeenCalled();
    expect(createBinding).not.toHaveBeenCalled();
  });

  it.each([
    { version: 1, capabilities: ['binding-v1'] },
    {
      version: 1,
      capabilities: ['binding-v1'],
      installationRef: 'installation-a',
      runtimeRef: 'runtime-a',
      forged: true,
    },
    {
      version: 1,
      capabilities: ['binding-v1', 'binding-v1'],
      installationRef: 'installation-a',
      runtimeRef: 'runtime-a',
    },
    { version: 1, capabilities: ['binding-v1'], installationRef: '', runtimeRef: 'runtime-a' },
  ])('rejects malformed or unknown hello response fields without fallback', async (hello) => {
    const createBinding = vi.fn();
    const h = host(createBinding);
    h.hello = async () => hello;
    await expect(
      startSession(request, { ...deps(), accounts: accountHostSelection(h) }),
    ).rejects.toThrow('MANAGED_UNSUPPORTED');
    expect(createBinding).not.toHaveBeenCalled();
  });

  it('negotiates the exact v1 shape and sends the resolved durable workspace association', async () => {
    const createBinding = vi.fn(async () => binding());
    const h = host(createBinding);
    h.hello = vi.fn(h.hello);
    await startSession(request, {
      ...deps(),
      workspaces: {
        resolve: async () => ({
          id: 'durable-workspace',
          name: 'workspace',
          realPath: '/canonical/workspace',
        }),
      },
      accounts: accountHostSelection(h),
    });
    expect(h.hello).toHaveBeenCalledWith({
      api: 'account-host',
      versions: [1],
      requiredCapabilities: ['binding-v1'],
      optionalCapabilities: [],
    });
    expect(createBinding).toHaveBeenCalledWith({
      sessionId: 'session-a',
      workspaceId: 'durable-workspace',
      workspacePath: '/canonical/workspace',
    });
  });

  it('stops before catalogs and activation when binding persistence fails', async () => {
    const models = { list: vi.fn() };
    const activate = vi.fn();
    await expect(
      startSession(request, {
        ...deps(),
        accounts: accountHostSelection(host(async () => binding())),
        models,
        activate,
        reserveAccount: () => {
          throw new Error('BINDING_PERSISTENCE_UNAVAILABLE');
        },
      }),
    ).rejects.toThrow('BINDING_PERSISTENCE_UNAVAILABLE');
    expect(models.list).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it('never records raw host failures or treats unknown inspection as unconfigured', async () => {
    const d = deps();
    const h = host(async () => {
      throw new Error('synthetic-private-provider-body');
    });
    await expect(
      startSession(request, { ...d, accounts: accountHostSelection(h) }),
    ).rejects.toThrow(/^REQUEST_INVALID$/);
    h.inspect = async () => 'unknown' as 'managed';
    await expect(
      startSession(request, { ...d, accounts: accountHostSelection(h) }),
    ).rejects.toThrow(/^ACCOUNT_UNAVAILABLE$/);
    expect(d.save).not.toHaveBeenCalled();
  });

  it('does not transfer history to a different account during replacement', async () => {
    const source = RelaySession.create({
      ...request,
      id: 'source',
      workspacePath: '/workspace',
      account: { mode: 'managed', binding: binding('account-a', 'source') },
      effectiveSkillSelection: { skills: [] },
      now: 't',
    }).bindThread('thread-a', 't').snapshot;
    const successor = RelaySession.create({
      ...request,
      id: 'successor',
      workspacePath: '/workspace',
      account: { mode: 'managed', binding: binding('account-b', 'successor') },
      effectiveSkillSelection: { skills: [] },
      now: 't',
    }).snapshot;
    const submit = vi.fn();
    const readHistory = vi.fn();
    const replace = createSessionReplacement({
      find: () => source,
      workspaceKey: (path) => path,
      blocked: () => false,
      ready: async () => true,
      submit,
      readHistory,
      saveHandoff: vi.fn(),
      replace: vi.fn(),
      wait: async () => {},
    });
    await expect(replace('source', successor)).rejects.toThrow('BINDING_INVALID');
    expect(submit).not.toHaveBeenCalled();
    expect(readHistory).not.toHaveBeenCalled();
  });

  it.each([
    null,
    '',
    [],
    {},
    { accountRef: '' },
    { accountRef: 'a', principalRef: 'forged' },
    { accountRef: '../a' },
  ])('rejects malformed present selection %j rather than resolving a default', (selection) => {
    expect(parseStartSessionRequest({ ...request, selection })).toBeNull();
  });

  it.each([false, true])(
    'migrates %s populated old databases twice without assigning a default',
    (populated) => {
      const db = new DatabaseSync(':memory:');
      try {
        migrate(db);
        const repository = new SqliteSessionRepository(db);
        if (populated)
          repository.save(
            RelaySession.create({
              ...request,
              id: 'old',
              workspacePath: '/workspace',
              effectiveSkillSelection: { skills: [] },
              now: 't',
            }).snapshot,
          );
        // Historical schemas predate the guards that reference account_json.
        db.exec('DROP TRIGGER managed_provider_insert; DROP TRIGGER managed_provider_update');
        db.exec('ALTER TABLE relay_sessions DROP COLUMN account_json');
        db.exec('DROP TABLE session_account_bindings');
        migrate(db);
        migrate(db);
        if (populated) expect(repository.find('old')?.account).toEqual({ mode: 'legacy' });
        else expect(repository.list()).toEqual([]);
        expect(
          db
            .prepare('PRAGMA table_info(relay_sessions)')
            .all()
            .filter((column) => column.name === 'account_json'),
        ).toHaveLength(1);
        expect(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('managed_provider_insert','managed_provider_update') ORDER BY name",
            )
            .all(),
        ).toEqual([{ name: 'managed_provider_insert' }, { name: 'managed_provider_update' }]);
        repository.save(
          RelaySession.create({
            ...request,
            id: 'managed-after-upgrade',
            workspacePath: '/workspace',
            effectiveSkillSelection: { skills: [] },
            now: 't',
            account: { mode: 'managed', binding: binding('account-a', 'managed-after-upgrade') },
          }).snapshot,
        );
        expect(() =>
          db
            .prepare("UPDATE relay_sessions SET provider='codex' WHERE id='managed-after-upgrade'")
            .run(),
        ).toThrow('MANAGED_SESSION_WRITE_DENIED');
      } finally {
        db.close();
      }
    },
  );

  it.each([undefined, { accountRef: 'account-a' }])(
    'persists the verified selection before activation despite a concurrent default change (%j)',
    async (selection) => {
      const db = new DatabaseSync(':memory:');
      const app = fastify();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let inFlight: Promise<unknown> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        migrate(db);
        const repository = new SqliteSessionRepository(db);
        let defaultAccount = 'account-a';
        const createBinding = vi.fn(
          async (input: Parameters<AccountHostConnection['createBinding']>[0]) => {
            const selected = input.selection?.accountRef ?? defaultAccount;
            entered.resolve();
            await release.promise;
            return binding(selected, input.sessionId);
          },
        );
        const activate = vi.fn(async (session) => {
          expect(defaultAccount).toBe('account-b');
          expect(repository.find(session.id)?.account).toEqual({
            mode: 'managed',
            binding: binding(),
          });
          return session;
        });
        registerStartSession(app, {
          ...deps(),
          accounts: accountHostSelection(host(createBinding)),
          reserveAccount: (id, account) => repository.reserveAccount(id, account),
          catalogsForSession: () => ({
            models: {
              list: async () => {
                const reserved = db
                  .prepare('SELECT account_json FROM session_account_bindings WHERE session_id=?')
                  .get('session-a') as { account_json: string };
                expect(JSON.parse(reserved.account_json)).toEqual({
                  mode: 'managed',
                  binding: binding(),
                });
                expect(repository.find('session-a')).toBeNull();
                return ['gpt-6-sol'];
              },
            },
            skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
          }),
          save: (session) => repository.save(session),
          activate,
        });
        const responsePromise = app.inject({
          method: 'POST',
          url: '/api/sessions',
          payload: { ...request, ...(selection ? { selection } : {}) },
        });
        inFlight = Promise.resolve(responsePromise);
        await Promise.race([
          entered.promise,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error('binding reservation gate not entered')),
              1000,
            );
          }),
        ]);
        clearTimeout(deadline);
        expect(createBinding).toHaveBeenCalledTimes(1);
        defaultAccount = 'account-b';
        release.resolve();
        const response = await responsePromise;
        expect(response.statusCode).toBe(202);
        expect(createBinding).toHaveBeenCalledTimes(1);
        expect(activate).toHaveBeenCalledTimes(1);
        expect(repository.find('session-a')?.account).toEqual({
          mode: 'managed',
          binding: binding(),
        });
        expect(() =>
          repository.save({ ...repository.find('session-a')!, account: { mode: 'legacy' } }),
        ).toThrow('BINDING_INVALID');
        expect(() =>
          repository.save({
            ...repository.find('session-a')!,
            account: { mode: 'managed', binding: binding('account-b') },
          }),
        ).toThrow('BINDING_INVALID');
      } finally {
        clearTimeout(deadline);
        release.resolve();
        await inFlight;
        await app.close();
        db.close();
      }
    },
  );

  it.each(['ACCOUNT_UNAVAILABLE', 'ACCOUNT_REQUIRED', 'MANAGED_UNSUPPORTED'])(
    'fails closed on %s without saving or launching',
    async (code) => {
      const d = deps();
      const activate = vi.fn();
      await expect(
        startSession(
          { ...request, selection: { accountRef: 'account-stale' } },
          {
            ...d,
            activate,
            accounts: accountHostSelection(
              host(async () => {
                throw new Error(code);
              }),
            ),
          },
        ),
      ).rejects.toThrow(code);
      expect(d.save).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
    },
  );

  it.each([
    binding('another'),
    { ...binding(), sessionRef: 'another' },
    { ...binding(), principalRef: '' },
    { ...binding(), token: 'synthetic-forbidden' },
  ])('rejects unverified or inconsistent manager snapshots', async (snapshot) => {
    const d = deps();
    await expect(
      startSession(
        { ...request, selection: { accountRef: 'account-a' } },
        { ...d, accounts: accountHostSelection(host(async () => snapshot)) },
      ),
    ).rejects.toThrow('BINDING_INVALID');
    expect(d.save).not.toHaveBeenCalled();
  });

  it('rejects an unsupported manager without invoking create or falling back to legacy', async () => {
    const createBinding = vi.fn();
    const h = host(createBinding);
    h.hello = async () => ({ version: 2, capabilities: ['binding-v1'] });
    await expect(
      startSession(request, { ...deps(), accounts: accountHostSelection(h) }),
    ).rejects.toThrow('MANAGED_UNSUPPORTED');
    expect(createBinding).not.toHaveBeenCalled();
  });

  it('preserves old unconfigured clients as explicit legacy and rejects selection without a host', async () => {
    expect((await startSession(request, deps())).account).toEqual({ mode: 'legacy' });
    await expect(
      startSession({ ...request, selection: { accountRef: 'account-a' } }, deps()),
    ).rejects.toThrow('MANAGED_UNSUPPORTED');
    const h = host(vi.fn());
    h.inspect = async () => 'unconfigured';
    expect(
      (await startSession(request, { ...deps(), accounts: accountHostSelection(h) })).account,
    ).toEqual({ mode: 'legacy' });
  });

  it('rejects non-Codex selections even for direct use-case callers', async () => {
    await expect(
      startSession(
        { ...request, provider: 'other' as 'codex', selection: { accountRef: 'account-a' } },
        deps(),
      ),
    ).rejects.toThrow('ACCOUNT_UNAVAILABLE');
  });
});
