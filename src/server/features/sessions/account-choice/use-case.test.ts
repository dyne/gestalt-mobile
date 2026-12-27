/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, it, vi } from 'vitest';
import fastify from 'fastify';
import { createSessionAccountChoices } from './use-case.js';
import { registerSessionAccountChoices } from './endpoint.js';
import { RelaySession } from '../model/relay-session.js';
import { startSession } from '../start-session/use-case.js';
import { parseStartSessionRequest } from '../start-session/request.js';
import { publicSession } from '../application/public-session.js';
import { accountHostSelection } from '../../../platform/accounts/account-host.js';

const binding = (sessionRef = 'source', accountRef = 'a') => ({
  bindingRef: `binding-${sessionRef}`,
  sessionRef,
  accountRef,
  principalRef: `principal-${accountRef}`,
  workspaceRef: 'workspace',
  sessionEpoch: 1,
  credentialGeneration: 1,
  scopeRevision: 1,
});
function fixture() {
  const source = {
    ...RelaySession.create({
      id: 'source',
      workspaceId: 'workspace',
      workspacePath: '/project',
      provider: 'codex',
      profile: 'default',
      effectiveSkillSelection: { skills: [] },
      account: { mode: 'managed', binding: binding() },
      now: '2026-12-26T00:00:00Z',
    }).snapshot,
    threadId: 'original-thread',
    lastOrgPlan: { filename: 'original.org', title: 'Original plan', attached: true },
  };
  let failure: { code: string; turnId: string } | null = {
    code: 'usageLimitExceeded',
    turnId: 'failed-turn',
  };
  let defaultAccountRef = 'a';
  const list = vi.fn(async () => ({
    accounts: ['a', 'b'].map((accountRef) => ({
      accountRef,
      label: `Account ${accountRef}`,
      status: 'active',
    })),
    defaultAccountRef,
  }));
  const host = {
    read: vi.fn(async () => ({ accountRefs: ['b'] })),
    create: vi.fn(async (input: { sessionId: string; selection: { accountRef: string } }) =>
      binding(input.sessionId, input.selection.accountRef),
    ),
  };
  const deps = {
    list,
    find: (id: string) => (id === 'source' ? source : null),
    failure: () => failure,
    host,
  };
  const choices = createSessionAccountChoices(deps);
  return {
    source,
    host,
    deps,
    choices,
    setDefault: () => {
      defaultAccountRef = 'b';
    },
    setFailure: (value: typeof failure) => {
      failure = value;
    },
  };
}
function creationDependencies() {
  return {
    createId: () => 'new-session',
    now: () => '2026-12-26T00:00:00Z',
    save: vi.fn(),
    reserveAccount: vi.fn(),
    workspaces: {
      resolve: async () => ({ id: 'workspace-new', name: 'New', realPath: '/new-project' }),
    },
    profiles: {
      require: async () => ({ name: 'default', state: 'ok' as const, status: 'ready' as const }),
    },
    skillProfiles: {
      readGlobalProfile: async () => undefined,
      readWorkspaceDefault: async () => undefined,
    },
    skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
    catalogsForSession: () => ({
      models: { list: async () => ['fixture-model'] },
      skillCatalog: () => ({ list: async () => ({ skills: [], errors: [] }) }),
    }),
  };
}
it('projects only labels/choices and keeps the original pinned account when defaults change', async () => {
  const f = fixture();
  expect((await f.choices.read()).defaultAccountRef).toBe('a');
  f.setDefault();
  const result = await f.choices.read('source');
  expect(result).toMatchObject({
    defaultAccountRef: 'b',
    pinned: { label: 'Account a', managed: true },
    limited: true,
    accounts: [{ accountRef: 'b', label: 'Account b' }],
  });
  expect(result.episodeRef).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toMatch(/principal-|binding-|original-thread|original.org/);
});
it('uses explicit A after a concurrent default change to B in the real binding adapter', async () => {
  const f = fixture();
  await f.choices.read();
  f.setDefault();
  const createBinding = vi.fn(
    async (input: { sessionId: string; selection?: { accountRef: string } }) =>
      binding(input.sessionId, input.selection?.accountRef ?? 'b'),
  );
  const session = await startSession(
    {
      workspaceId: 'workspace-new',
      provider: 'codex',
      profile: 'default',
      selection: { accountRef: 'a' },
      mandatorySkillsOnly: true,
    },
    {
      ...creationDependencies(),
      accounts: accountHostSelection({
        inspect: async () => 'managed',
        hello: async () => ({
          version: 1,
          capabilities: ['binding-v1'],
          installationRef: 'installation',
          runtimeRef: 'runtime',
        }),
        createBinding,
      }),
    },
  );
  expect(session.account).toMatchObject({ binding: { accountRef: 'a' } });
  expect(createBinding.mock.calls[0][0].selection).toEqual({ accountRef: 'a' });
});
it('creates an independent B session without copying or mutating A, its thread, plan or continuation', async () => {
  const f = fixture();
  const original = JSON.stringify(f.source);
  const choice = await f.choices.read('source');
  f.setDefault();
  const deps = creationDependencies();
  const replace = vi.fn();
  const deliverHandoff = vi.fn();
  const activate = vi.fn(async (session) => ({
    ...session,
    threadId: 'fresh-thread',
    state: 'ready',
  }));
  const result = await startSession(
    {
      workspaceId: 'workspace-new',
      profile: 'default',
      provider: 'codex',
      selection: { accountRef: 'b' },
      independent: { sourceSessionId: 'source', episodeRef: choice.episodeRef!, confirmed: true },
      mandatorySkillsOnly: true,
    },
    {
      ...deps,
      accounts: {
        create: async () => {
          throw new Error('ordinary creation forbidden in this test');
        },
        createIndependent: (input) => f.choices.create(input),
      },
      replace,
      deliverHandoff,
      activate,
    },
  );
  expect(result).toMatchObject({
    id: 'new-session',
    threadId: 'fresh-thread',
    account: { binding: { accountRef: 'b' } },
    pendingInteractions: [],
    activeTurnId: null,
  });
  expect(result.lastOrgPlan).toBeUndefined();
  expect(result.pendingHandoffFile).toBeUndefined();
  expect(activate).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
  expect(deliverHandoff).not.toHaveBeenCalled();
  expect(JSON.stringify(f.source)).toBe(original);
  expect(publicSession(result)).not.toHaveProperty('account');
});
it('denies absent, malformed and changed authoritative policy even with browser confirmation', async () => {
  const f = fixture();
  const choice = await f.choices.read('source');
  const input = {
    sessionId: 'new-session',
    workspaceId: 'workspace-new',
    workspacePath: '/new-project',
    provider: 'codex',
    selection: { accountRef: 'b' },
    independent: {
      sourceSessionId: 'source',
      episodeRef: choice.episodeRef!,
      confirmed: true as const,
    },
  };
  for (const host of [
    undefined,
    { ...f.host, read: async () => ({ accountRefs: ['b'], forged: true }) },
    { ...f.host, read: async () => ({ accountRefs: [] }) },
  ]) {
    const choices = createSessionAccountChoices({ ...f.deps, host });
    expect((await choices.read('source')).accounts).toEqual([]);
    await expect(choices.create(input)).rejects.toThrow('INDEPENDENT_SESSION_DENIED');
  }
  expect(f.host.create).not.toHaveBeenCalled();
  f.host.create.mockRejectedValue(new Error('POLICY_CHANGED'));
  await expect(f.choices.create(input)).rejects.toThrow();
});
it('cannot send independent requests through an older ordinary account adapter', async () => {
  const f = fixture();
  const choice = await f.choices.read('source');
  const createBinding = vi.fn(async (input: { sessionId: string }) =>
    binding(input.sessionId, 'b'),
  );
  const ordinary = accountHostSelection({
    inspect: async () => 'managed',
    hello: async () => ({
      version: 1,
      capabilities: ['binding-v1'],
      installationRef: 'installation',
      runtimeRef: 'runtime',
    }),
    createBinding,
  });
  const deps = creationDependencies();
  await expect(
    startSession(
      {
        workspaceId: 'workspace-new',
        profile: 'default',
        provider: 'codex',
        selection: { accountRef: 'b' },
        independent: { sourceSessionId: 'source', episodeRef: choice.episodeRef!, confirmed: true },
      },
      { ...deps, accounts: ordinary },
    ),
  ).rejects.toThrow('INDEPENDENT_SESSION_DENIED');
  expect(createBinding).not.toHaveBeenCalled();
  expect(deps.save).not.toHaveBeenCalled();
});

it('denies a stale failure episode or source renewal before native creation', async () => {
  const f = fixture();
  const choice = await f.choices.read('source');
  const input = {
    sessionId: 'new-session',
    workspaceId: 'workspace-new',
    workspacePath: '/new-project',
    provider: 'codex',
    selection: { accountRef: 'b' },
    independent: {
      sourceSessionId: 'source',
      episodeRef: choice.episodeRef!,
      confirmed: true as const,
    },
  };
  f.setFailure({ code: 'usageLimitExceeded', turnId: 'next-turn' });
  await expect(f.choices.create(input)).rejects.toThrow('INDEPENDENT_SESSION_DENIED');
  f.setFailure(null);
  expect((await f.choices.read('source')).limited).toBe(false);
  await expect(f.choices.create(input)).rejects.toThrow('INDEPENDENT_SESSION_DENIED');
  expect(f.host.create).not.toHaveBeenCalled();
});
it('rejects independent requests missing consent/selection or asking for replacement', async () => {
  const f = fixture();
  const choice = await f.choices.read('source');
  const input = {
    workspaceId: 'workspace-new',
    profile: 'default',
    provider: 'codex',
    selection: { accountRef: 'b' },
    independent: {
      sourceSessionId: 'source',
      episodeRef: choice.episodeRef,
      confirmed: true as const,
    },
  };
  expect(parseStartSessionRequest(input)).not.toBeNull();
  for (const candidate of [
    { ...input, independent: { ...input.independent, confirmed: false } },
    { ...input, selection: undefined },
    { ...input, replaceSessionId: 'source' },
  ])
    expect(parseStartSessionRequest(candidate)).toBeNull();
  await expect(
    startSession(
      {
        ...input,
        provider: 'codex',
        independent: { ...input.independent, episodeRef: choice.episodeRef! },
        replaceSessionId: 'source',
      },
      creationDependencies(),
    ),
  ).rejects.toThrow('INDEPENDENT_SESSION_DENIED');
});
it('distinguishes verified legacy compatibility from unavailable managed identity and contains errors', async () => {
  const find = () => null;
  const failure = () => null;
  expect(
    (await createSessionAccountChoices({ find, failure, legacy: async () => {} }).read()).available,
  ).toBe(false);
  const app = fastify();
  registerSessionAccountChoices(
    app,
    createSessionAccountChoices({
      find,
      failure,
      legacy: async () => {
        throw new Error('SYNTHETIC_SECRET_MARKER');
      },
    }),
  );
  try {
    const response = await app.inject('/api/session-accounts');
    expect(response.statusCode).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).not.toContain('SYNTHETIC_SECRET_MARKER');
  } finally {
    await app.close();
  }
});
