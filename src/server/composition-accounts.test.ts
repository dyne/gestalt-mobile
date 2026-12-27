/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { composeRelayApp } from './composition.js';
import type { AccountHostConnection } from './platform/accounts/account-host.js';
import type { AccountBinding } from './features/sessions/model/account-binding.js';
import { workspaceId } from './platform/catalog/workspace-id.js';
import type { AppServer } from './platform/codex/session-runtime.js';
import { CodexJsonRpcError } from './platform/codex/json-rpc-client.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'relay-account-composition-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const data = join(root, 'state');
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(data)]);
  const bindings = new Map<string, AccountBinding>();
  const calls: Array<{ method: string; binding: AccountBinding; params: unknown }> = [];
  const launches: AccountBinding[] = [];
  let defaultAccount = 'account-a';
  let available = true;
  let principal = 'principal-a';
  let runtimeRef = 'runtime-a';
  let nextThread = 0;
  let runtimeEpoch = 1;
  let label = 'Account A';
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
          onNotification: () => () => {},
          onServerRequest: () => () => {},
          request: async (method, params) => {
            calls.push({ method, binding: input.binding, params });
            if (method === 'model/list') return { data: [{ id: 'gpt-6-sol' }] };
            if (method === 'skills/list')
              return {
                data: [{ cwd: (params as { cwds: string[] }).cwds[0], skills: [], errors: [] }],
              };
            if (method === 'thread/start') return { thread: { id: 'thread-' + ++nextThread } };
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
  const compose = (withHost = true) =>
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
    });
  return {
    root,
    workspace,
    data,
    bindings,
    calls,
    launches,
    host,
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
