/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FilesystemSessionDefaults } from './platform/persistence/filesystem-session-defaults.js';
import { ManagedSkillProvenance } from './platform/skills/managed-skill-provenance.js';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { composeRelayApp, type ComposeRelayAppOptions } from './composition.js';
import type { AccountHostConnection } from './platform/accounts/account-host.js';
import type { AccountBinding } from './features/sessions/model/account-binding.js';
import { workspaceId } from './platform/catalog/workspace-id.js';
import type { AppServer } from './platform/codex/session-runtime.js';
import { CodexJsonRpcError } from './platform/codex/json-rpc-client.js';
import { SqliteAutopilotStore } from './platform/persistence/sqlite-autopilot-store.js';
import { disabledAutopilot } from './features/autopilot/domain/autopilot-session.js';
import { SqliteCodexResetStore } from './platform/persistence/sqlite-codex-reset-store.js';
import { SqliteOrgPlanLaunchStore } from './platform/persistence/sqlite-org-plan-launch-store.js';
import {
  planStatusDirectoryPath,
  planStatusFilePath,
} from './platform/plans/filesystem-plan-status-source.js';
import { newSessionFallback } from '../shared/contracts/session-defaults.js';
import { SqliteSessionRepository } from './platform/persistence/sqlite-session-repository.js';
import { RelaySession } from './features/sessions/model/relay-session.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'relay-account-composition-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const data = join(root, 'state');
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(data)]);
  const bindings = new Map<string, AccountBinding>();
  const calls: Array<{ method: string; binding: AccountBinding; params: unknown }> = [];
  const launches: AccountBinding[] = [];
  const notifications = new Map<
    string,
    (notification: { method: string; params: unknown }) => void
  >();
  let defaultAccount = 'account-a';
  let available = true;
  let principal = 'principal-a';
  let runtimeRef = 'runtime-a';
  let nextThread = 0;
  let runtimeEpoch = 1;
  let label = 'Account A';
  let catalogModels: unknown[] = [{ id: 'gpt-6-sol' }];
  let catalogSkills: unknown[] = [];
  let resumeError: Error | undefined;
  let resumeHook: (() => Promise<void>) | undefined;
  const createBinding = vi.fn(
    async (input: Parameters<AccountHostConnection['createBinding']>[0]) => {
      const binding = {
        bindingRef: 'binding-' + input.sessionId,
        accountRef: input.selection?.accountRef ?? defaultAccount,
        principalRef: principal,
        workspaceRef: input.workspaceId,
        sessionRef: input.sessionId,
        sessionEpoch: 1,
        credentialGeneration: 1,
        scopeRevision: 1,
      };
      bindings.set(input.sessionId, binding);
      return binding;
    },
  );
  const host: AccountHostConnection = {
    inspect: async () => 'managed',
    hello: async () => ({
      version: 1,
      capabilities: ['binding-v1', 'codex-runtime-v1'],
      installationRef: 'installation-a',
      runtimeRef,
    }),
    createBinding,
    validateBinding: async ({ binding }) => {
      if (!available) throw new Error('ACCOUNT_UNAVAILABLE');
      return bindings.get(binding.sessionRef);
    },
    launch: async (input) => {
      const db = new DatabaseSync(join(data, 'relay.sqlite'));
      try {
        const row = db
          .prepare('SELECT account_json FROM session_account_bindings WHERE session_id=?')
          .get(input.binding.sessionRef) as { account_json: string };
        expect(JSON.parse(row.account_json)).toEqual({ mode: 'managed', binding: input.binding });
      } finally {
        db.close();
      }
      launches.push(input.binding);
      const exits = new Set<() => void>();
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        for (const listener of exits) listener();
      };
      const process: AppServer = {
        close,
        closeAndWait: async () => close(),
        onExit: (listener) => {
          exits.add(listener);
          return () => exits.delete(listener);
        },
        rpc: {
          onNotification: (listener) => {
            notifications.set(input.binding.sessionRef, listener);
            return () => {
              if (notifications.get(input.binding.sessionRef) === listener)
                notifications.delete(input.binding.sessionRef);
            };
          },
          onServerRequest: () => () => {},
          request: async (method, params) => {
            calls.push({ method, binding: input.binding, params });
            if (method === 'model/list') return { data: catalogModels };
            if (method === 'skills/list')
              return {
                data: [
                  {
                    cwd: (params as { cwds: string[] }).cwds[0],
                    skills: catalogSkills,
                    errors: [],
                  },
                ],
              };
            if (method === 'thread/start') return { thread: { id: 'thread-' + ++nextThread } };
            if (method === 'turn/start') return { turn: { id: 'turn-test' } };
            if (method === 'thread/resume') {
              await resumeHook?.();
              if (resumeError) throw resumeError;
              return { thread: { id: (params as { threadId: string }).threadId } };
            }
            if (method === 'thread/read')
              return {
                thread: {
                  id: (params as { threadId: string }).threadId,
                  status: { type: 'idle' },
                  turns: [
                    {
                      id: 'prior-turn',
                      status: 'completed',
                      items: [
                        {
                          id: 'prior-answer',
                          type: 'agentMessage',
                          text: 'synthetic prior history',
                          phase: 'final_answer',
                        },
                      ],
                    },
                  ],
                },
              };
            if (method === 'thread/list') return { data: [] };
            return {};
          },
        },
      };
      return process;
    },
  };
  const legacy = vi.fn(() => {
    throw new Error('ambient launch forbidden by test');
  });
  const compose = (withHost = true, overrides: Partial<ComposeRelayAppOptions> = {}) =>
    composeRelayApp({
      root: workspace,
      dataDir: data,
      homeDirectory: home,
      launchEnvironment: { GESTALT_HOME: join(home, '.gestalt') },
      relyingParty: {
        publicOrigin: 'http://localhost:3000',
        rpId: 'localhost',
        rpName: 'Gestalt Mobile',
      },
      passkeyAuthEnabled: false,
      testRunnerEnabled: false,
      profiles: {
        list: async () => [{ name: 'default', state: 'ok', status: 'ready' }],
        require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
      },
      installedCodexVersion: 'synthetic',
      startAppServers: true,
      launchAppServer: legacy,
      ...(withHost ? { accountHost: host } : {}),
      ...overrides,
    });
  return {
    root,
    home,
    workspace,
    data,
    bindings,
    calls,
    launches,
    host,
    currentDefault: () => defaultAccount,
    isAvailable: () => available,
    setCatalog: (models: unknown[], skills: unknown[]) => {
      catalogModels = models;
      catalogSkills = skills;
    },
    notify: (id: string, value: { method: string; params: unknown }) =>
      notifications.get(id)!(value),
    legacy,
    createBinding,
    failResume: (error: Error) => {
      resumeError = error;
    },
    holdResume: (hook: () => Promise<void>) => {
      resumeHook = hook;
    },
    compose,
    changeDefault: () => {
      defaultAccount = 'account-b';
    },
    restartManager: () => {
      runtimeRef = 'runtime-' + ++runtimeEpoch;
    },
    rename: () => {
      label = 'Renamed account';
      return label;
    },
    remove: () => {
      available = false;
    },
    reauthenticate: (id: string) => {
      const previous = bindings.get(id)!;
      const binding = {
        ...previous,
        bindingRef: 'renewed-' + id,
        sessionEpoch: previous.sessionEpoch + 1,
        credentialGeneration: previous.credentialGeneration + 1,
      };
      bindings.set(id, binding);
      return binding;
    },
    mismatch: () => {
      principal = 'principal-b';
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}
const headers = { origin: 'http://localhost:3000' };

it('lists local logins and uses the selected home for catalogs, execution and restart', async () => {
  const f = await fixture();
  const manager = join(f.home, 'manager');
  const accountRef = 'local_11111111-2222-4333-8444-555555555555';
  const work = join(f.home, 'work');
  const accounts = [
    { label: 'default', accountRef: 'local_default', status: 'active' },
    { label: 'work', accountRef, status: 'active' },
  ];
  await writeFile(
    manager,
    `#!/bin/sh
case "$*" in
  "__local-login list --json") echo '${JSON.stringify({ accounts, defaultAccountRef: 'local_default' })}' ;;
  "__local-login resolve work ${accountRef}") printf '%s' '${work}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const calls: Array<[string, string | undefined]> = [];
  const start = () =>
    f.compose(false, {
      launchEnvironment: {
        GESTALT_HOME: join(f.home, '.gestalt'),
        GESTALT_MANAGER_BIN: manager,
        GESTALT_LOCAL_LOGINS_VERSION: '1',
      },
      launchAppServer: (input) => ({
        close: () => {},
        closeAndWait: async () => {},
        rpc: {
          onNotification: () => () => {},
          onServerRequest: () => () => {},
          request: async (method) => {
            calls.push([method, input.environment?.CODEX_HOME]);
            if (method === 'model/list') return { data: [{ id: 'gpt-6-sol' }] };
            if (method === 'skills/list')
              return { data: [{ cwd: f.workspace, skills: [], errors: [] }] };
            if (method === 'thread/start' || method === 'thread/resume')
              return { thread: { id: 'local-thread' } };
            if (method === 'thread/list') return { data: [] };
            return {};
          },
        },
      }),
    });
  let app = await start();
  try {
    const config = await app.inject({ url: '/api/configuration/codex-accounts', headers });
    expect(config.json()).toMatchObject({
      local: true,
      accounts: [{ label: 'default' }, { label: 'work' }],
    });
    const choices = await app.inject({ url: '/api/session-accounts', headers });
    expect(choices.json().accounts).toEqual([
      { label: 'default', accountRef: 'local_default' },
      { label: 'work', accountRef },
    ]);
    const payload = {
      workspaceId: workspaceId(f.workspace),
      profile: 'default',
      provider: 'codex',
    };
    const create = (ref: string) =>
      app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { ...payload, selection: { accountRef: ref } },
      });
    expect((await create('unknown')).statusCode).toBe(503);
    const created = await create(accountRef);
    expect(created.statusCode, created.body).toBe(202);
    for (const method of ['model/list', 'skills/list', 'thread/start'])
      expect(calls).toContainEqual([method, work]);
    const id = created.json().id;
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop`, headers });
    await app.close();
    app = await start();
    const restored = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/restore`,
      headers,
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(calls).toContainEqual(['thread/resume', work]);
    const pin = await app.inject({ url: `/api/sessions/${id}/account-choice`, headers });
    expect(pin.json().pinned.label).toBe('work');
  } finally {
    await app.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

it('reports active account impact separately from stopped history, other accounts and legacy sessions', async () => {
  const f = await fixture();
  f.host.management = {
    list: async () => ({
      accounts: ['a', 'b'].map((suffix) => ({
        accountRef: `account-${suffix}`,
        label: `Account ${suffix}`,
        status: 'active',
      })),
      defaultAccountRef: 'account-a',
    }),
    status: async () => null,
    add: async () => null,
    authenticate: async () => null,
    refresh: async () => null,
    rename: async () => null,
    setDefault: async () => null,
    remove: async () => null,
  };
  const app = await f.compose(true, { startAppServers: false });
  const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
  try {
    const repository = new SqliteSessionRepository(db);
    for (const [id, accountRef, desiredState] of [
      ['a-active', 'account-a', 'active'],
      ['a-stopped', 'account-a', 'stopped'],
      ['a-stopping', 'account-a', 'stopped'],
      ['b-active', 'account-b', 'active'],
      ['legacy-active', null, 'active'],
    ] as const) {
      const session = RelaySession.create({
        id,
        workspaceId: `workspace-${id}`,
        workspacePath: join(f.workspace, id),
        provider: 'codex',
        profile: 'default',
        effectiveSkillSelection: { skills: [] },
        now: '2026-12-26T00:00:00Z',
        account: accountRef
          ? {
              mode: 'managed',
              binding: {
                bindingRef: `binding-${id}`,
                accountRef,
                principalRef: `principal-${accountRef}`,
                workspaceRef: `workspace-${id}`,
                sessionRef: id,
                sessionEpoch: 1,
                credentialGeneration: 1,
                scopeRevision: 1,
              },
            }
          : { mode: 'legacy' },
      }).snapshot;
      repository.save({
        ...session,
        desiredState,
        state: id === 'a-stopped' ? 'stopped' : 'ready',
      });
    }
    const response = await app.inject('/api/configuration/codex-accounts');
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .accounts.map((account: { accountRef: string; activeSessions: number }) => [
          account.accountRef,
          account.activeSessions,
        ]),
    ).toEqual([
      ['account-a', 1],
      ['account-b', 1],
    ]);
    const active = repository.find('a-active')!;
    repository.save({ ...active, desiredState: 'stopped', state: 'stopped' });
    expect(
      (await app.inject('/api/configuration/codex-accounts'))
        .json()
        .accounts.map((account: { activeSessions: number }) => account.activeSessions),
    ).toEqual([0, 1]);
    expect(repository.list()).toHaveLength(5);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    db.close();
    await app.close();
    await f.close();
  }
});

/** Synthetic private authority with a verified local skill receipt; no installed host claim. */
it.each(['permit', 'deny-at-create', 'no-port'] as const)(
  'enforces %s native independent-session policy without modifying the original session',
  async (policy) => {
    const f = await fixture();
    const oldBase = join(f.workspace, 'old-base'),
      newBase = join(f.workspace, 'new-base');
    await Promise.all([mkdir(oldBase), mkdir(newBase)]);
    f.host.management = {
      list: async () => ({
        accounts: ['a', 'b'].map((suffix) => ({
          accountRef: `account-${suffix}`,
          label: `Account ${suffix}`,
          status: 'active',
        })),
        defaultAccountRef: f.currentDefault(),
      }),
      status: async () => null,
      add: async () => null,
      authenticate: async () => null,
      refresh: async () => null,
      rename: async () => null,
      setDefault: async () => null,
      remove: async () => null,
    };
    const nativeCreate = vi.fn(
      async (
        input: Parameters<NonNullable<AccountHostConnection['independentSessions']>['create']>[0],
      ) => {
        if (policy !== 'permit') throw new Error('SYNTHETIC_PRIVATE_POLICY_ERROR');
        expect(input.source.accountRef).toBe('account-a');
        expect(input.selection.accountRef).toBe('account-b');
        return f.createBinding(input);
      },
    );
    if (policy !== 'no-port')
      f.host.independentSessions = {
        read: async () => ({ accountRefs: ['account-b'] }),
        create: nativeCreate,
      };
    const app = await f.compose();
    const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          workspaceId: workspaceId(oldBase),
          profile: 'default',
          provider: 'codex',
          selection: { accountRef: 'account-a' },
        },
      });
      expect(first.statusCode).toBe(202);
      const sourceId = first.json().id;
      const repository = new SqliteSessionRepository(db);
      repository.save({
        ...repository.find(sourceId)!,
        lastOrgPlan: { filename: 'original.org', title: 'Original plan', attached: true },
      });
      const store = new SqliteAutopilotStore(db);
      store.save({
        ...disabledAutopilot(sourceId, '2026-12-26T00:00:00Z'),
        providerFailure: { code: 'usageLimitExceeded' },
        providerFailureTurnId: 'original-failed-turn',
      });
      const original = repository.find(sourceId)!;
      const control = store.find(sourceId);
      const choiceResponse = await app.inject(`/api/sessions/${sourceId}/account-choice`);
      expect(choiceResponse.statusCode).toBe(200);
      const choices = choiceResponse.json();
      expect(choices.pinned).toEqual({ label: 'Account a', managed: true });
      expect(choices.accounts).toHaveLength(policy === 'no-port' ? 0 : 1);
      f.changeDefault();
      f.mismatch();
      const created = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          workspaceId: workspaceId(newBase),
          profile: 'default',
          provider: 'codex',
          selection: { accountRef: 'account-b' },
          independent: {
            sourceSessionId: sourceId,
            episodeRef: choices.episodeRef,
            confirmed: true,
          },
        },
      });
      expect(created.statusCode).toBe(policy === 'permit' ? 202 : 403);
      expect(created.body).not.toContain('SYNTHETIC_PRIVATE_POLICY_ERROR');
      if (policy === 'permit') {
        const successor = repository.find(created.json().id)!;
        expect(successor.account).toMatchObject({
          binding: { accountRef: 'account-b', principalRef: 'principal-b' },
        });
        expect(successor.threadId).not.toBe(original.threadId);
        expect(successor.lastOrgPlan).toBeUndefined();
        expect(successor.pendingInteractions).toEqual([]);
        expect(created.json().pendingHandoffFile).toBeUndefined();
        expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(2);
      } else expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === 'turn/start')).toHaveLength(0);
      expect(repository.find(sourceId)).toEqual(original);
      expect(store.find(sourceId)).toEqual(control);
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      db.close();
      await app.close();
      await f.close();
    }
  },
);

/** Synthetic private authority with a verified local skill receipt; no installed host claim. */
async function managedPlanFixture() {
  const f = await fixture();
  const codexHome = join(f.data, 'codex-home');
  const managedRoot = join(codexHome, 'gestalt-skills');
  const discovery = join(codexHome, 'skills');
  const entry = 'skills/org-plan/SKILL.md';
  const content = '---\nname: org-plan\n---\nSynthetic supervision guidance.\n';
  const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  await mkdir(join(managedRoot, 'skills/org-plan'), { recursive: true });
  await mkdir(discovery, { recursive: true });
  await mkdir(join(f.workspace, '.gestalt'), { recursive: true });
  await writeFile(join(managedRoot, entry), content);
  await writeFile(join(managedRoot, 'LICENSE'), 'Synthetic license\n');
  const manifest = {
    schemaVersion: 1,
    repository: 'dyne/gestalt-skills',
    source: 'https://github.com/dyne/gestalt-skills',
    version: '0.1.0',
    skills: [{ name: 'org-plan', entry, files: [{ path: entry, sha256: hash(content) }] }],
  };
  const manifestBytes = JSON.stringify(manifest);
  await writeFile(join(managedRoot, 'manifest.json'), manifestBytes);
  await writeFile(
    join(managedRoot, 'receipt.json'),
    JSON.stringify({
      ...manifest,
      revision: 'a'.repeat(40),
      manifestSha256: hash(manifestBytes),
      managedRoot,
      discoveryRoot: discovery,
      verifiedSource: true,
      packageFiles: [{ path: 'LICENSE', sha256: hash('Synthetic license\n') }],
      installedAt: '2026-12-24T00:00:00Z',
      transactionId: 'b'.repeat(48),
    }),
  );
  expect(
    (await new ManagedSkillProvenance(codexHome).verify([join(managedRoot, entry)])).size,
  ).toBe(1);
  vi.stubEnv('CODEX_HOME', codexHome);
  await writeFile(
    join(f.workspace, '.gestalt/activation.org'),
    `#+TITLE: Managed admission
* TODO [#A] Work
:PROPERTIES:
:ID: work
:SKILLS: $gestalt:org-plan
:REVIEW_STATUS: UNREVIEWED
:END:
- Effort :: Small
- Goal :: Verify scoped dispatch.
- Notes :: Synthetic authority.
** TODO [#A] Child
:PROPERTIES:
:ID: child
:END:
- Why :: Exercise admission.
- Change :: Preserve account.
- Tests :: Verify races.
- Done when :: Scope is preserved.
`,
  );
  const defaults = new FilesystemSessionDefaults(f.home);
  await defaults.save({
    workspaceId: workspaceId(f.workspace),
    skillProfile: '',
    provider: 'codex',
    model: 'gpt-6-sol',
    reasoningEffort: 'medium',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });
  const models = ['gpt-6-sol', 'gpt-6-terra', 'gpt-6-luna'].map((id) => ({
    id,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({
      reasoningEffort,
    })),
  }));
  const skills = [
    {
      name: 'gestalt:org-plan',
      description: 'Supervise a plan.',
      path: join(managedRoot, entry),
      enabled: true,
    },
  ];
  f.setCatalog(models, skills);
  const catalogCalls: Array<{ accountRef: string; method: string }> = [];
  let hook: ((method: string) => void) | undefined;
  const identity = (accountRef: string) => ({
    accountRef,
    principalRef: accountRef === 'account-a' ? 'principal-a' : 'principal-b',
    sessionEpoch: 1,
    credentialGeneration: 1,
    scopeRevision: 1,
  });
  f.host.catalog = {
    read: async (input) => {
      if (!f.isAvailable()) throw new Error('ACCOUNT_UNAVAILABLE');
      expect(input.sandbox).toBe('workspace-write');
      expect(input.approvalPolicy).toBe('never');
      return identity(input.selection?.accountRef ?? f.currentDefault());
    },
    launch: async (input) => {
      const accountRef = input.selection!.accountRef;
      expect(input.expected).toEqual(identity(accountRef));
      let closed = false;
      return {
        close: () => {
          closed = true;
        },
        closeAndWait: async () => {
          closed = true;
        },
        rpc: {
          onNotification: () => () => {},
          onServerRequest: () => () => {},
          request: async (method, params) => {
            expect(closed).toBe(false);
            expect(['initialize', 'model/list', 'skills/list']).toContain(method);
            catalogCalls.push({ accountRef, method });
            hook?.(method);
            if (method === 'model/list') return { data: models };
            if (method === 'skills/list')
              return {
                data: [{ cwd: (params as { cwds: string[] }).cwds[0], skills, errors: [] }],
              };
            return {};
          },
        },
      };
    },
  };
  const create = f.host.createBinding;
  f.host.createBinding = async (input) => {
    const binding = (await create(input)) as AccountBinding;
    const result = { ...binding, principalRef: identity(binding.accountRef).principalRef };
    f.bindings.set(input.sessionId, result);
    return result;
  };
  const app = await f.compose();
  const reference = {
    kind: 'workspace',
    workspaceId: workspaceId(f.workspace),
    planName: '.gestalt/activation.org',
  };
  const prepare = async () =>
    (
      await app.inject({ method: 'POST', url: '/api/plans/prepare', headers, payload: reference })
    ).json();
  const execute = async (prepared: { revision: string }, launchId = 'managed-plan') =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/plans/execute',
        headers,
        payload: { reference, expectedRevision: prepared.revision, launchId },
      })
    ).json();
  return {
    ...f,
    app,
    defaults,
    prepare,
    execute,
    catalogCalls,
    onCatalog: (value: typeof hook) => {
      hook = value;
    },
    close: async () => {
      await app.close();
      vi.unstubAllEnvs();
      await f.close();
    },
  };
}

it.each([
  'stable',
  'default-during-capture',
  'default-before-execute',
  'revoke-during-capture',
] as const)(
  'composes managed read-only prepare through publication/bootstrap/replay: %s',
  async (scenario) => {
    const f = await managedPlanFixture();
    try {
      const prepared = await f.prepare();
      expect(prepared).toMatchObject({ kind: 'eligible' });
      expect(f.bindings.size).toBe(0);
      expect(f.launches).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(f.currentDefault()).toBe('account-a');
      expect(JSON.stringify(prepared)).not.toMatch(
        /principal-a|account-a|installation-a|runtime-a/,
      );
      if (scenario === 'default-before-execute') f.changeDefault();
      let skillReads = 0;
      f.onCatalog((method) => {
        if (method !== 'skills/list' || ++skillReads !== 2) return;
        if (scenario === 'default-during-capture') f.changeDefault();
        if (scenario === 'revoke-during-capture') f.remove();
      });
      const started = await f.execute(prepared);
      if (scenario === 'default-before-execute' || scenario === 'revoke-during-capture') {
        expect(started).toMatchObject({
          kind: 'blocked',
          code:
            scenario === 'default-before-execute' ? 'CONTEXT_CHANGED' : 'SKILL_PROFILE_UNAVAILABLE',
        });
        expect(f.bindings.size).toBe(0);
        expect(f.calls.filter((call) => call.method === 'turn/start')).toHaveLength(0);
        return;
      }
      expect(started).toMatchObject({ kind: 'started', bootstrap: { kind: 'accepted' } });
      expect(started.session.threadId).toBeTruthy();
      expect(started.session.activeTurnId).toBe('turn-test');
      expect(started.session).not.toHaveProperty('account');
      expect(JSON.stringify(started)).not.toMatch(
        /principal-a|account-a|binding-|installation-a|runtime-a/,
      );
      expect([...f.bindings.values()]).toHaveLength(1);
      expect([...f.bindings.values()][0].accountRef).toBe('account-a');
      f.changeDefault();
      const replay = await f.execute(prepared);
      expect(replay).toEqual(started);
      expect(f.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
      expect(f.legacy).not.toHaveBeenCalled();
      expect(f.catalogCalls.every((call) => call.accountRef === 'account-a')).toBe(true);
      f.remove();
      expect(await f.execute(prepared)).toMatchObject({ kind: 'blocked' });
      expect(f.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it('returns public partial activation and replay receipts for managed Org execution', async () => {
  const f = await managedPlanFixture();
  const launch = f.host.launch!;
  f.host.launch = async (input) => {
    const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
    try {
      if (db.prepare('SELECT id FROM relay_sessions WHERE id=?').get(input.binding.sessionRef))
        throw new Error('synthetic activation unavailable');
    } finally {
      db.close();
    }
    return launch(input);
  };
  try {
    const prepared = await f.prepare();
    expect(prepared).toMatchObject({ kind: 'eligible' });
    const partial = await f.execute(prepared);
    expect(partial).toMatchObject({ kind: 'partial' });
    expect(partial.session).not.toHaveProperty('account');
    expect(partial.session.id).toBeTruthy();
    const replay = await f.execute(prepared);
    expect(replay).toMatchObject({ kind: 'partial', session: { id: partial.session.id } });
    expect(replay.session).not.toHaveProperty('account');
    expect(JSON.stringify([partial, replay])).not.toMatch(/principal-a|account-a|binding-/);
    expect(f.bindings.size).toBe(1);
    expect(f.calls.filter((call) => call.method === 'turn/start')).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it.each(['capability', 'policy', 'model'] as const)(
  'blocks unsupported managed preparation without ambient fallback: %s',
  async (missing) => {
    const f = await managedPlanFixture();
    try {
      if (missing === 'capability') delete f.host.catalog;
      if (missing === 'policy')
        await f.defaults.save({ ...(await f.defaults.read())!, sandbox: 'workspace-git' });
      if (missing === 'model')
        await f.defaults.save({ ...(await f.defaults.read())!, model: 'unavailable-model' });
      expect(await f.prepare()).toMatchObject({
        kind: 'blocked',
        code:
          missing === 'capability'
            ? 'MANAGED_CATALOG_UNSUPPORTED'
            : missing === 'policy'
              ? 'ISOLATION_UNPROVEN'
              : 'MODEL_UNAVAILABLE',
      });
      expect(f.bindings.size).toBe(0);
      expect(f.calls).toHaveLength(0);
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each(['current', 'manual-off', 'refresh', 'revoked', 'handoff'] as const)(
  'fences a composed managed Autopilot wake against %s at the queued dispatch boundary',
  async (change) => {
    const f = await fixture();
    const timers: Array<{ callback: () => void; cancelled: boolean }> = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let rootThreadId = '';
    let atDispatch = false;
    const app = await f.compose(true, {
      autopilotSchedule: (callback) => {
        const timer = { callback, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      autopilotBeforeTurnAccepted: async () => {
        atDispatch = true;
        entered.resolve();
        await release.promise;
      },
      autopilotActivity: (sessionId) => {
        const observedAt = new Date().toISOString();
        return {
          sessionId,
          rootThreadId,
          root: { state: 'idle', reason: 'turnCompleted', observedAt, lastActivityAt: observedAt },
          subagents: [],
          aggregateSubagents: 'idle',
          confidence: 'fresh',
        };
      },
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
      });
      expect(created.statusCode).toBe(202);
      const id = created.json().id as string;
      rootThreadId = (await app.inject(`/api/sessions/${id}`)).json().threadId;
      const planPath = join(f.workspace, 'account-scope.org');
      await writeFile(
        planPath,
        '#+TITLE: Account scope\n* WIP [#A] Work\n:PROPERTIES:\n:ID: work\n:SKILLS: $gestalt:org-plan\n:REVIEW_STATUS: UNREVIEWED\n:END:\n- Effort :: Small\n- Goal :: Verify scoped dispatch.\n- Notes :: Synthetic authority.\n** TODO [#A] Child\n:PROPERTIES:\n:ID: child\n:END:\n- Why :: Exercise admission.\n- Change :: Preserve account.\n- Tests :: Verify races.\n- Done when :: Scope is preserved.\n',
      );
      const directory = planStatusDirectoryPath(f.workspace, id);
      await mkdir(directory, { recursive: true });
      await writeFile(
        planStatusFilePath(directory, planPath),
        JSON.stringify({
          schemaVersion: 1,
          planPath,
          reason: 'supervision-start',
          updatedAt: new Date().toISOString(),
        }),
      );
      await vi.waitFor(async () =>
        expect((await app.inject(`/api/sessions/${id}/plan`)).statusCode).toBe(200),
      );
      expect(
        (await app.inject({ method: 'POST', url: `/api/sessions/${id}/restore`, headers }))
          .statusCode,
      ).toBe(200);
      rootThreadId = (await app.inject(`/api/sessions/${id}`)).json().threadId;
      await vi.waitFor(() => expect(timers.some((timer) => !timer.cancelled)).toBe(true));
      timers.find((timer) => !timer.cancelled)!.callback();
      await vi.waitFor(() => expect(atDispatch).toBe(true));
      await entered.promise;
      if (change === 'manual-off')
        await app.inject({
          method: 'PUT',
          url: `/api/sessions/${id}/autopilot`,
          headers,
          payload: { enabled: false },
        });
      if (change === 'refresh') f.reauthenticate(id);
      if (change === 'revoked') f.remove();
      if (change === 'handoff') {
        using db = new DatabaseSync(join(f.data, 'relay.sqlite'));
        new SqliteOrgPlanLaunchStore(db).reserve({
          launchId: 'handoff',
          sessionId: 'next-owner',
          requestFingerprint: 'synthetic',
          canonicalPath: planPath,
          phase: 'reserved',
          skillSelection: { skills: [] },
          context: {
            kind: 'eligible',
            reference: {
              kind: 'workspace',
              workspaceId: workspaceId(f.workspace),
              planName: 'account-scope.org',
            },
            sourcePath: planPath,
            title: 'Account scope',
            revision: 'new',
            workspace: { id: workspaceId(f.workspace), path: f.workspace, name: 'workspace' },
            settings: {
              ...newSessionFallback,
              provider: 'codex',
              profile: 'default',
              skillProfile: '',
            },
            skillProfiles: [],
            warnings: [],
          },
        });
      }
      release.resolve();
      if (change === 'current')
        await vi.waitFor(() =>
          expect(f.calls.filter(({ method }) => method === 'turn/start')).toHaveLength(1),
        );
      else {
        // The private host double's remaining validations settle in microtasks.
        // No held operation remains after this event-loop boundary.
        await new Promise((resolve) => setImmediate(resolve));
        expect(f.calls.filter(({ method }) => method === 'turn/start')).toEqual([]);
      }
      expect(f.bindings.get(id)?.accountRef).toBe('account-a');
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await app.close();
      await f.close();
    }
  },
);

it('does not dispatch a queued managed turn after its session stops during private admission', async () => {
  const f = await fixture();
  const app = await f.compose();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const id = created.json().id as string;
    let held = false;
    f.host.validateBinding = async ({ binding }) => {
      if (!held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return f.bindings.get(binding.sessionRef);
    };
    pending = app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/turns`,
      headers,
      payload: { text: 'synthetic queued work' },
    });
    await entered.promise;
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop`, headers });
    release.resolve();
    await pending;
    expect(f.calls.filter(({ method }) => method === 'turn/start')).toEqual([]);
    expect((await app.inject(`/api/sessions/${id}`)).json().desiredState).toBe('stopped');
    expect(f.bindings.get(id)?.accountRef).toBe('account-a');
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await pending;
    await app.close();
    await f.close();
  }
});

it('derives reset preferences and receipt visibility from each session principal independently of legacy opt-in', async () => {
  const f = await fixture();
  const store = new SqliteCodexResetStore(join(f.root, 'home'));
  store.setEnabled(true); // Existing legacy opt-in must never become managed consent.
  const app = await f.compose();
  try {
    const create = async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
      });
      expect(response.statusCode).toBe(202);
      return response.json().id as string;
    };
    const a = await create();
    await app.inject({ method: 'POST', url: `/api/sessions/${a}/stop`, headers });
    await vi.waitFor(async () =>
      expect((await app.inject(`/api/sessions/${a}`)).json().state).toBe('stopped'),
    );
    f.changeDefault();
    f.mismatch();
    const b = await create();
    const route = '/api/codex/allowance/auto-reset';
    const status = async (id?: string) =>
      (await app.inject(route + (id ? `?sessionId=${id}` : ''))).json();
    const enable = (enabled: boolean, id?: string) =>
      app.inject({
        method: 'PUT',
        url: route + (id ? `?sessionId=${id}` : ''),
        headers,
        payload: { enabled },
      });
    expect((await enable(true)).statusCode).toBe(503);
    expect(await status(a)).toEqual({ enabled: false, resets: [] });
    expect(await status(b)).toEqual({ enabled: false, resets: [] });
    expect((await enable(true, a)).statusCode).toBe(200);
    expect(await status(b)).toEqual({ enabled: false, resets: [] });
    const principal = JSON.stringify(['installation-a', 'principal-a']);
    const now = Date.now();
    expect(store.claim('receipt-a', now, now / 1000 + 3600, principal)).toBe(true);
    store.recordReset('receipt-a', now);
    expect((await status(a)).resets).toEqual([{ id: 'receipt-a', occurredAt: now }]);
    expect((await app.inject(route)).statusCode).toBe(503);
    expect((await status(b)).resets).toEqual([]);
    f.reauthenticate(a);
    expect((await status(a)).enabled).toBe(true);
    await enable(true, b);
    await enable(false, a);
    expect((await status(b)).enabled).toBe(true);
    expect((await status(a)).enabled).toBe(false);
    expect((await app.inject(route + '?principal=principal-a')).statusCode).toBe(400);
    expect((await app.inject(route + '?sessionId=missing')).statusCode).toBe(503);
  } finally {
    await app.close();
    await f.close();
  }
});

it.each([
  'confirmed',
  'child-confirmed',
  'off-before-root',
  'off-before-child',
  'child-cancelled-before-consume',
  'cancelled-before-consume',
  'cancelled-after-consume',
  'unsupported',
] as const)(
  'uses only private native authority for a managed weekly reset: %s',
  async (outcome) => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const candidate = {
      claimRef: 'synthetic-claim',
      weeklyResetsAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const consume = vi.fn<NonNullable<AccountHostConnection['usage']>['consumeReset']>(
      async (_input, allowed) => {
        expect(allowed()).toBe(true);
        entered.resolve();
        if (outcome === 'cancelled-after-consume') await release.promise;
        return true;
      },
    );
    const readCandidate = vi.fn(async () => {
      if (outcome.endsWith('before-consume')) {
        entered.resolve();
        await release.promise;
      }
      return candidate;
    });
    if (outcome !== 'unsupported')
      f.host.usage = {
        read: async () => ({
          weeklyRemainingPercent: 0,
          weeklyResetsAt: candidate.weeklyResetsAt,
          resetsAvailable: 1,
        }),
        resetCandidate: readCandidate,
        consumeReset: consume,
      };
    const app = await f.compose();
    try {
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/codex/allowance/auto-reset',
            headers,
            payload: { enabled: true },
          })
        ).statusCode,
      ).toBe(503);
      const created = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
      });
      expect(created.statusCode).toBe(202);
      const id = created.json().id as string;
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/codex/allowance/auto-reset?sessionId=${id}`,
            headers,
            payload: { enabled: true },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/sessions/${id}/turns`,
            headers,
            payload: { text: 'synthetic task' },
          })
        ).statusCode,
      ).toBe(202);
      const session = (await app.inject(`/api/sessions/${id}`)).json();
      // Seed an active controller through its production store; timers and
      // plan admission are separate contracts covered by composition-autopilot.
      using db = new DatabaseSync(join(f.data, 'relay.sqlite'));
      new SqliteAutopilotStore(db).save({
        ...disabledAutopilot(id, new Date().toISOString()),
        state: 'monitoring',
        requestedEnabled: true,
        stopReason: null,
      });
      const child =
        outcome === 'child-confirmed' ||
        outcome === 'off-before-child' ||
        outcome === 'child-cancelled-before-consume';
      if (child)
        f.notify(id, {
          method: 'item/completed',
          params: {
            threadId: session.threadId,
            item: { id: 'child-spawn', type: 'collabAgentToolCall', receiverThreadId: 'child-a' },
          },
        });
      if (outcome.startsWith('off-before'))
        expect(
          (
            await app.inject({
              method: 'PUT',
              url: `/api/sessions/${id}/autopilot`,
              headers,
              payload: { enabled: false },
            })
          ).statusCode,
        ).toBe(200);
      f.notify(id, {
        method: 'error',
        params: {
          threadId: child ? 'child-a' : session.threadId,
          turnId: child ? 'child-turn' : session.activeTurnId,
          error: { codexErrorInfo: 'usageLimitExceeded' },
          willRetry: false,
        },
      });
      if (outcome.includes('cancelled')) {
        await vi.waitFor(() =>
          expect(
            outcome.endsWith('before-consume') ? readCandidate : consume,
          ).toHaveBeenCalledOnce(),
        );
        expect(
          (
            await app.inject({
              method: 'PUT',
              url: `/api/sessions/${id}/autopilot`,
              headers,
              payload: { enabled: false },
            })
          ).statusCode,
        ).toBe(200);
      }
      release.resolve();
      const spent =
        outcome === 'confirmed' ||
        outcome === 'child-confirmed' ||
        outcome === 'cancelled-after-consume';
      await vi.waitFor(async () => {
        const state = (await app.inject(`/api/sessions/${id}`)).json();
        expect(state.autopilot.reason).toBe(
          outcome.includes('cancelled') || outcome.startsWith('off-before')
            ? 'manualDisabled'
            : 'usageLimitExceeded',
        );
        if (outcome.startsWith('off-before'))
          expect(state.autopilot.providerFailure).toMatchObject({ code: 'usageLimitExceeded' });
        expect(
          (await app.inject(`/api/codex/allowance/auto-reset?sessionId=${id}`)).json().resets,
        ).toHaveLength(spent ? 1 : 0);
      });
      expect(consume).toHaveBeenCalledTimes(spent ? 1 : 0);
      if (outcome.startsWith('off-before')) expect(readCandidate).not.toHaveBeenCalled();
      expect(f.calls.some(({ method }) => method.startsWith('account/'))).toBe(false);
      expect(f.calls.filter(({ method }) => method === 'turn/start')).toHaveLength(1);
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await app.close();
      await f.close();
    }
  },
);

it('resolves scoped allowance through the pinned private host and denies global, stale and unsupported reads', async () => {
  const f = await fixture();
  const read = vi.fn<NonNullable<AccountHostConnection['usage']>['read']>(async ({ binding }) => ({
    weeklyRemainingPercent: binding.principalRef === 'principal-a' ? 0 : 90,
    weeklyResetsAt: null,
    resetsAvailable: 0,
  }));
  f.host.usage = { read, resetCandidate: async () => null, consumeReset: async () => false };
  const app = await f.compose();
  try {
    const create = async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
      });
      expect(response.statusCode).toBe(202);
      return response.json().id as string;
    };
    const a = await create();
    expect([200, 202]).toContain(
      (await app.inject({ method: 'POST', url: `/api/sessions/${a}/stop`, headers })).statusCode,
    );
    await vi.waitFor(async () =>
      expect((await app.inject(`/api/sessions/${a}`)).json().state).toBe('stopped'),
    );
    f.changeDefault();
    f.mismatch();
    const b = await create();
    const usage = (id: string) => app.inject(`/api/codex/allowance?sessionId=${id}`);
    expect((await usage(a)).json().weeklyRemainingPercent).toBe(0);
    expect((await usage(b)).json().weeklyRemainingPercent).toBe(90);
    expect((await usage(a)).json().weeklyRemainingPercent).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    f.reauthenticate(a);
    expect((await usage(a)).statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(3);
    expect((await app.inject('/api/codex/allowance')).statusCode).toBe(503);
    expect((await usage('missing')).statusCode).toBe(503);
    expect((await app.inject('/api/codex/allowance?accountRef=forged')).statusCode).toBe(400);
    delete f.host.usage;
    expect((await usage(b)).statusCode).toBe(503);
    expect(f.calls.some(({ method }) => method.startsWith('account/'))).toBe(false);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await f.close();
  }
});

it.each(['stopped', 'released', 'attentionRequired'] as const)(
  'replaces a confirmed missing managed rollout using original %s eligibility',
  async (state) => {
    const f = await fixture();
    const app = await f.compose();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
      });
      expect(created.statusCode).toBe(202);
      const original = created.json();
      await app.inject({ method: 'POST', url: `/api/sessions/${original.id}/stop`, headers });
      const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
      try {
        db.prepare('UPDATE relay_sessions SET state=? WHERE id=?').run(state, original.id);
      } finally {
        db.close();
      }
      const binding = f.reauthenticate(original.id);
      f.failResume(new CodexJsonRpcError(-32600, 'no rollout found for thread id thread-1'));
      const restored = await app.inject({
        method: 'POST',
        url: `/api/sessions/${original.id}/restore`,
        headers,
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json()).toMatchObject({
        threadId: 'thread-2',
        state: 'ready',
        recovery: { historyUnavailable: true, replacementCreated: true },
      });
      expect(restored.json()).not.toHaveProperty('account');
      expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(2);
      expect(f.calls.filter((call) => call.method === 'thread/start').at(-1)?.binding).toEqual(
        binding,
      );
      const reopened = new DatabaseSync(join(f.data, 'relay.sqlite'));
      try {
        expect(
          reopened
            .prepare('SELECT thread_id,account_json FROM relay_sessions WHERE id=?')
            .get(original.id),
        ).toMatchObject({
          thread_id: 'thread-2',
          account_json: JSON.stringify({ mode: 'managed', binding }),
        });
      } finally {
        reopened.close();
      }
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await f.close();
    }
  },
);

it('retains the original managed thread on unrelated resume errors and Stop during missing-rollout recovery', async () => {
  const f = await fixture();
  const app = await f.compose();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    const original = created.json();
    await app.inject({ method: 'POST', url: `/api/sessions/${original.id}/stop`, headers });
    f.failResume(new CodexJsonRpcError(-32600, 'invalid parameters'));
    expect(
      (await app.inject({ method: 'POST', url: `/api/sessions/${original.id}/restore`, headers }))
        .statusCode,
    ).toBe(502);
    expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
    f.failResume(new CodexJsonRpcError(-32600, 'no rollout found for thread id thread-1'));
    f.holdResume(async () => {
      entered.resolve();
      await release.promise;
    });
    pending = app.inject({ method: 'POST', url: `/api/sessions/${original.id}/restore`, headers });
    await entered.promise;
    expect(
      (await app.inject({ method: 'POST', url: `/api/sessions/${original.id}/stop`, headers }))
        .statusCode,
    ).toBe(202);
    release.resolve();
    expect(((await pending) as { statusCode: number }).statusCode).toBe(502);
    expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
    expect((await app.inject(`/api/sessions/${original.id}`)).json()).toMatchObject({
      state: 'stopped',
      desiredState: 'stopped',
      threadId: 'thread-1',
    });
  } finally {
    release.resolve();
    await pending;
    await app.close();
    await f.close();
  }
});

it('keeps a successor writer live when an older stopped restore fails late', async () => {
  const f = await fixture();
  const app = await f.compose();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let old: Promise<{ statusCode: number }> | undefined;
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const id = created.json().id;
    const post = (action: string) =>
      app.inject({ method: 'POST', url: `/api/sessions/${id}/${action}`, headers });
    await post('stop');
    f.holdResume(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('late old error');
    });
    old = post('restore');
    await entered.promise;
    expect((await post('stop')).statusCode).toBe(202);
    f.holdResume(async () => {});
    expect((await post('restore')).statusCode).toBe(200);
    const resumes = () => f.calls.filter((call) => call.method === 'thread/resume').length;
    expect(resumes()).toBe(2);
    expect((await post('restore')).statusCode).toBe(200);
    expect(resumes()).toBe(2);
    release.resolve();
    expect((await old).statusCode).toBe(502);
    expect((await post('restore')).statusCode).toBe(200);
    expect(resumes()).toBe(2);
    expect((await app.inject(`/api/sessions/${id}`)).json()).toMatchObject({
      state: 'ready',
      desiredState: 'active',
      threadId: 'thread-1',
    });
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await old;
    await app.close();
    await f.close();
  }
});

it('persists trusted recovered legacy execution policy before actual resume dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legacy-restore-policy-'));
  const home = join(root, 'home'),
    workspace = join(root, 'workspace'),
    data = join(root, 'state');
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(data)]);
  const rollout = join(root, 'rollout.jsonl');
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'turn_context',
      payload: {
        sandbox_policy: { type: 'read-only' },
        approval_policy: 'untrusted',
      },
    }) + '\n',
  );
  const calls: Array<{ method: string; params: unknown }> = [];
  const app = await composeRelayApp({
    root: workspace,
    dataDir: data,
    homeDirectory: home,
    launchEnvironment: { GESTALT_HOME: join(home, '.gestalt') },
    relyingParty: {
      publicOrigin: 'http://localhost:3000',
      rpId: 'localhost',
      rpName: 'Gestalt Mobile',
    },
    passkeyAuthEnabled: false,
    testRunnerEnabled: false,
    installedCodexVersion: 'synthetic',
    startAppServers: true,
    profiles: {
      list: async () => [{ name: 'default', state: 'ok', status: 'ready' }],
      require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
    },
    launchAppServer: () => ({
      close: () => {},
      closeAndWait: async () => {},
      rpc: {
        onNotification: () => () => {},
        onServerRequest: () => () => {},
        request: async (method, params) => {
          calls.push({ method, params });
          if (method === 'model/list') return { data: [{ id: 'gpt-6-sol' }] };
          if (method === 'skills/list')
            return { data: [{ cwd: workspace, skills: [], errors: [] }] };
          if (method === 'thread/start') return { thread: { id: 'legacy-thread' } };
          if (method === 'thread/list')
            return { data: [{ id: 'legacy-thread', cwd: workspace, path: rollout }] };
          if (method === 'thread/resume') {
            const db = new DatabaseSync(join(data, 'relay.sqlite'));
            try {
              expect(
                db.prepare('SELECT sandbox,approval_policy FROM relay_sessions').get(),
              ).toMatchObject({
                sandbox: 'read-only',
                approval_policy: 'untrusted',
              });
            } finally {
              db.close();
            }
          }
          return {};
        },
      },
    }),
  });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const id = created.json().id;
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop`, headers });
    const db = new DatabaseSync(join(data, 'relay.sqlite'));
    try {
      db.prepare('UPDATE relay_sessions SET sandbox=NULL,approval_policy=NULL WHERE id=?').run(id);
    } finally {
      db.close();
    }
    const restored = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/restore`,
      headers,
    });
    expect(restored.statusCode).toBe(200);
    expect(calls.find((call) => call.method === 'thread/resume')?.params).toMatchObject({
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
    });
    const reopened = new DatabaseSync(join(data, 'relay.sqlite'));
    try {
      expect(
        reopened.prepare('SELECT sandbox,approval_policy FROM relay_sessions WHERE id=?').get(id),
      ).toMatchObject({ sandbox: 'read-only', approval_policy: 'untrusted' });
    } finally {
      reopened.close();
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('denies replacement when managed admission is revoked while resume is pending', async () => {
  const f = await fixture();
  const app = await f.compose();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<{ statusCode: number }> | undefined;
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const id = created.json().id;
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop`, headers });
    f.failResume(new CodexJsonRpcError(-32600, 'no rollout found for thread id thread-1'));
    f.holdResume(async () => {
      entered.resolve();
      await release.promise;
    });
    pending = app.inject({ method: 'POST', url: `/api/sessions/${id}/restore`, headers });
    await entered.promise;
    f.remove();
    release.resolve();
    expect((await pending).statusCode).toBe(502);
    expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
    expect((await app.inject(`/api/sessions/${id}`)).json()).toMatchObject({
      threadId: 'thread-1',
      desiredState: 'stopped',
    });
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await pending;
    await app.close();
    await f.close();
  }
});

it('resumes a crash-recovery database image on its original principal after the installation default changes', async () => {
  const f = await fixture();
  let app: Awaited<ReturnType<typeof f.compose>> | undefined;
  try {
    app = await f.compose();
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const session = created.json();
    await app.close();
    app = undefined;
    const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
    try {
      db.prepare("UPDATE relay_sessions SET state='ready',desired_state='active' WHERE id=?").run(
        session.id,
      );
    } finally {
      db.close();
    }
    f.changeDefault();
    f.restartManager();
    app = await f.compose();
    const restored = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/restore`,
      headers,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().threadId).toBe(session.threadId);
    expect(f.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
    expect(
      f.calls
        .filter((call) => call.method === 'thread/resume')
        .every((call) => call.binding.accountRef === 'account-a'),
    ).toBe(true);
    expect(f.createBinding).toHaveBeenCalledTimes(1);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await app?.close();
    await f.close();
  }
}, 15000);

it('uses the pinned account for actual creation catalogs, restart, archived restore and same-principal reauthentication', async () => {
  const f = await fixture();
  let app: Awaited<ReturnType<typeof f.compose>> | undefined;
  try {
    app = await f.compose();
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: {
        workspaceId: workspaceId(f.workspace),
        profile: 'default',
        provider: 'codex',
        selection: { accountRef: 'account-a' },
      },
    });
    expect(created.statusCode).toBe(202);
    const session = created.json();
    expect(session.threadId).toBe('thread-1');
    expect(session).not.toHaveProperty('account');
    expect(f.calls.some((call) => call.method === 'model/list')).toBe(true);
    expect(f.calls.some((call) => call.method === 'skills/list')).toBe(true);
    expect(f.launches.every((binding) => binding.accountRef === 'account-a')).toBe(true);
    f.changeDefault();
    expect(f.rename()).toBe('Renamed account');
    f.restartManager();
    const liveRestart = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/restore`,
      headers,
    });
    expect(liveRestart.statusCode).toBe(200);
    expect(liveRestart.json().threadId).toBe(session.threadId);
    const stop = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/stop`,
      headers,
    });
    expect(stop.statusCode).toBe(202);
    await app.close();
    app = undefined;
    f.restartManager();
    app = await f.compose();
    const restore = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/restore`,
      headers,
    });
    expect(restore.statusCode).toBe(200);
    expect(restore.json().threadId).toBe(session.threadId);
    const renewed = f.reauthenticate(session.id);
    const resumed = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/restore`,
      headers,
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().threadId).toBe(session.threadId);
    const history = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/history` });
    expect(history.statusCode).toBe(200);
    expect(history.body).toContain('synthetic prior history');
    const bootstrap = await app.inject('/api/bootstrap');
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.body).not.toContain('principal-a');
    expect(
      bootstrap.json().sessions.find((row: { id: string }) => row.id === session.id),
    ).not.toHaveProperty('account');
    const selected = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/model`,
      headers,
      payload: { model: 'gpt-6-sol' },
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json()).not.toHaveProperty('account');
    const db = new DatabaseSync(join(f.data, 'relay.sqlite'));
    try {
      const row = db
        .prepare('SELECT account_json FROM relay_sessions WHERE id=?')
        .get(session.id) as { account_json: string };
      expect(JSON.parse(row.account_json)).toEqual({ mode: 'managed', binding: renewed });
      const events = db
        .prepare(
          "SELECT payload_json FROM session_events WHERE session_id=? AND type='session.updated'",
        )
        .all(session.id) as Array<{ payload_json: string }>;
      expect(
        events.every((event) => !Object.hasOwn(JSON.parse(event.payload_json), 'account')),
      ).toBe(true);
    } finally {
      db.close();
    }
    expect(
      f.calls
        .filter((call) => call.method === 'thread/resume')
        .every((call) => call.binding.accountRef === 'account-a'),
    ).toBe(true);
    expect(
      f.calls.some((call) => call.method === 'thread/resume' && call.binding.sessionEpoch === 2),
    ).toBe(true);
    expect(f.createBinding).toHaveBeenCalledTimes(1);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await app?.close();
    await f.close();
  }
}, 15000);

it('pauses removed accounts and keeps managed installation evidence when the host disappears on restart', async () => {
  const f = await fixture();
  let app: Awaited<ReturnType<typeof f.compose>> | undefined;
  try {
    app = await f.compose();
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const id = created.json().id;
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop`, headers });
    const launches = f.launches.length;
    f.remove();
    expect(
      (await app.inject({ method: 'POST', url: `/api/sessions/${id}/restore`, headers }))
        .statusCode,
    ).toBe(502);
    expect(f.launches).toHaveLength(launches);
    await app.close();
    app = undefined;
    app = await f.compose(false);
    const fresh = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers,
      payload: { workspaceId: workspaceId(f.workspace), profile: 'default', provider: 'codex' },
    });
    expect(fresh.statusCode).toBe(503);
    expect(fresh.json().code).toBe('DOWNGRADE_DENIED');
    expect(
      (await app.inject({ method: 'POST', url: `/api/sessions/${id}/restore`, headers }))
        .statusCode,
    ).toBe(502);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await app?.close();
    await f.close();
  }
}, 15000);
