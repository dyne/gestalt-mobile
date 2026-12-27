/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { AccountRuntime } from './account-runtime.js';
import type { AccountHostConnection } from './account-host.js';
import { migrate } from '../persistence/migrate.js';
import { SqliteSessionRepository } from '../persistence/sqlite-session-repository.js';
import { RelaySession } from '../../features/sessions/model/relay-session.js';
import {
  sessionAccountKey,
  type AccountBinding,
} from '../../features/sessions/model/account-binding.js';
import { CodexAllowanceReader } from '../codex/codex-allowance.js';
import { CodexAutoReset } from '../../features/catalog/application/codex-auto-reset.js';
import { CodexJsonRpcError } from '../codex/json-rpc-client.js';
import { CodexSessionRuntime, type AppServer } from '../codex/session-runtime.js';
import fastify from 'fastify';
import { registerRestoreSession } from '../../features/sessions/restore-session/endpoint.js';
import { registerSelectModel } from '../../features/sessions/select-model/endpoint.js';
import { SqliteForgetOperationStore } from '../persistence/sqlite-forget-operation-store.js';

async function bounded<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const binding: AccountBinding = {
  bindingRef: 'binding-a',
  accountRef: 'account-a',
  principalRef: 'principal-a',
  workspaceRef: 'workspace-a',
  sessionRef: 'session-a',
  sessionEpoch: 1,
  credentialGeneration: 1,
  scopeRevision: 1,
};
const fakeProcess = () => ({
  rpc: {
    request: vi.fn<AppServer['rpc']['request']>(async () => ({
      rateLimits: { secondary: { windowDurationMins: 10080, usedPercent: 20 } },
    })),
    onNotification: (() => () => {}) as AppServer['rpc']['onNotification'],
    onServerRequest: (() => () => {}) as AppServer['rpc']['onServerRequest'],
  },
  close: vi.fn(),
  closeAndWait: vi.fn(async () => {}),
  onExit: () => () => {},
});
async function fixture(managed = true) {
  const root = await mkdtemp(join(tmpdir(), 'relay-account-runtime-'));
  const db = new DatabaseSync(join(root, 'relay.sqlite'));
  migrate(db);
  const repository = new SqliteSessionRepository(db);
  const process = fakeProcess();
  const legacy = vi.fn(() => process);
  let current = binding;
  const host: AccountHostConnection = {
    inspect: async () => 'managed',
    hello: async () => ({
      version: 1,
      capabilities: ['binding-v1', 'codex-runtime-v1'],
      installationRef: 'installation-a',
      runtimeRef: 'runtime-a',
    }),
    createBinding: async () => current,
    validateBinding: vi.fn(async () => current),
    launch: vi.fn(async () => process),
  };
  const session = RelaySession.create({
    id: 'session-a',
    workspaceId: 'w',
    workspacePath: root,
    provider: 'codex',
    profile: 'default',
    sandbox: 'workspace-write',
    effectiveSkillSelection: { skills: [] },
    account: managed ? { mode: 'managed', binding } : { mode: 'legacy' },
    now: 't',
  }).bindThread('thread-a', 't').snapshot;
  repository.save(session);
  return {
    root,
    db,
    repository,
    process,
    legacy,
    host,
    session,
    runtime: new AccountRuntime(
      repository,
      legacy,
      join(root, 'configured'),
      managed ? host : undefined,
    ),
    renew: () => {
      current = { ...current, bindingRef: 'binding-b', sessionEpoch: 2, credentialGeneration: 2 };
      return current;
    },
    set: (value: AccountBinding) => {
      current = value;
    },
    close: async () => {
      db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it('persists same-principal renewal before dispatch and rejects replay of an old grant', async () => {
  const f = await fixture();
  try {
    const renewed = f.renew();
    const next = await f.runtime.revalidate(f.session);
    expect(next.account).toEqual({ mode: 'managed', binding: renewed });
    expect(next.threadId).toBe('thread-a');
    expect(f.repository.find('session-a')?.account).toEqual(next.account);
    expect(sessionAccountKey(next)).not.toBe(sessionAccountKey(f.session));
    await expect(
      f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root }),
    ).rejects.toThrow('BINDING_INVALID');
    const process = await f.runtime.launch({ session: next, profile: 'default', cwd: f.root });
    await process.rpc.request('thread/resume', { threadId: 'thread-a' });
    expect(f.host.launch).toHaveBeenCalledTimes(1);
    expect(f.legacy).not.toHaveBeenCalled();
    process.close();
  } finally {
    await f.close();
  }
});

it('retains a durable renewal when the bound model catalog revalidates during model selection', async () => {
  const f = await fixture();
  const app = fastify();
  try {
    const renewed = f.renew();
    registerSelectModel(app, {
      find: (id) => f.repository.find(id),
      models: async (_provider, session) => {
        await f.runtime.revalidate(session);
        return ['synthetic-model'];
      },
      now: () => 'after',
      save: (session) => f.repository.save(session),
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session-a/model',
      payload: { model: 'synthetic-model' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty('account');
    expect(f.repository.find('session-a')).toMatchObject({
      model: 'synthetic-model',
      threadId: 'thread-a',
      account: { mode: 'managed', binding: renewed },
    });
  } finally {
    await app.close();
    await f.close();
  }
});

it.each([false, true])(
  'keeps a successor live across failed release waits with reused marker=%s',
  async (reuseMarker) => {
    const f = await fixture();
    const release = Promise.withResolvers<void>();
    const oldProcess = fakeProcess();
    const successorProcess = fakeProcess();
    let releasing: Promise<void> | undefined;
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[19] = f.runtime;
    const runtime = new CodexSessionRuntime(...args);
    try {
      const stopped = RelaySession.rehydrate(f.session).stop('before').snapshot;
      const recovery = RelaySession.rehydrate(stopped).beginRecovery('old-recovery').snapshot;
      f.repository.save(recovery);
      oldProcess.rpc.request.mockImplementation(async (method) => {
        if (method === 'thread/resume') throw new Error('old restore failed');
        return {};
      });
      oldProcess.closeAndWait.mockImplementation(async () => release.promise);
      f.host.launch = async () => oldProcess;
      await expect(runtime.restoreWithOutcome(recovery, 'old', undefined, stopped)).rejects.toThrow(
        'old restore failed',
      );
      await vi.waitFor(() => expect(oldProcess.closeAndWait).toHaveBeenCalledTimes(1));
      releasing = runtime.releaseFailedRestore(
        recovery,
        () => f.repository.find('session-a')?.updatedAt === recovery.updatedAt,
      );
      f.repository.save(stopped);
      const next = RelaySession.rehydrate(stopped).beginRecovery(
        reuseMarker ? 'old-recovery' : 'new-recovery',
      ).snapshot;
      f.repository.save(next);
      successorProcess.rpc.request.mockResolvedValue({});
      f.host.launch = async () => successorProcess;
      const successor = await runtime.restoreWithOutcome(
        next,
        reuseMarker ? 'old-recovery' : 'new',
        undefined,
        stopped,
      );
      if (!reuseMarker) f.repository.save(successor.session);
      release.resolve();
      if (reuseMarker)
        await expect(bounded(releasing, 'old release did not settle')).rejects.toThrow(
          'SESSION_RELEASE_UNCONFIRMED',
        );
      else await bounded(releasing, 'old process release did not settle');
      expect(runtime.ownsWriter('session-a')).toBe(true);
      expect(successorProcess.close).not.toHaveBeenCalled();
      expect(f.repository.find('session-a')).toMatchObject({
        state: reuseMarker ? 'recovering' : 'ready',
        desiredState: 'active',
      });
    } finally {
      release.resolve();
      await releasing?.catch(() => undefined);
      runtime.stopAll();
      await f.close();
    }
  },
);

it('refuses to infer failed-resource ownership from an active matching recovery marker', async () => {
  const f = await fixture();
  const process = fakeProcess();
  const args: ConstructorParameters<typeof CodexSessionRuntime> = [
    (input) => f.runtime.launch(input),
  ];
  args[19] = f.runtime;
  const runtime = new CodexSessionRuntime(...args);
  try {
    const stopped = RelaySession.rehydrate(f.session).stop('before').snapshot;
    const recovery = RelaySession.rehydrate(stopped).beginRecovery('same-marker').snapshot;
    f.repository.save(recovery);
    process.rpc.request.mockResolvedValue({});
    f.host.launch = async () => process;
    await runtime.restoreWithOutcome(recovery, 'ready', undefined, stopped);
    // A successor can be live before its HTTP response publishes ready. Even
    // identical/reused marker data cannot authorize cleanup of that live handle.
    await expect(runtime.releaseFailedRestore(recovery, () => true)).rejects.toThrow(
      'SESSION_RELEASE_UNCONFIRMED',
    );
    expect(runtime.ownsWriter('session-a')).toBe(true);
    expect(process.close).not.toHaveBeenCalled();
  } finally {
    runtime.stopAll();
    await f.close();
  }
});

it('rejects late managed output after explicit Stop without replacing the stopped state', async () => {
  const f = await fixture();
  let release!: (value: unknown) => void;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    f.process.rpc.request.mockImplementationOnce(() => held);
    const result = process.rpc.request('thread/read', { threadId: 'thread-a' });
    await vi.waitFor(() => expect(f.process.rpc.request).toHaveBeenCalledTimes(1));
    f.repository.save(RelaySession.rehydrate(f.session).stop('after').snapshot);
    process.close();
    release({ thread: { id: 'thread-a' } });
    await expect(result).rejects.toThrow('BINDING_INVALID');
    expect(f.repository.find('session-a')).toMatchObject({
      state: 'stopped',
      desiredState: 'stopped',
      account: { mode: 'managed', binding },
    });
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    release({});
    await f.close();
  }
});

it.each(['remove', 'forget-finalize'] as const)(
  'permanently invalidates %s despite a retained reservation and valid manager grant',
  async (action) => {
    const f = await fixture();
    let reopened: DatabaseSync | undefined;
    try {
      if (action === 'remove') f.repository.remove('session-a');
      else {
        const store = new SqliteForgetOperationStore(f.db);
        const operation = store.begin('session-a')!;
        const finalizing = store.update({ ...operation, phase: 'finalizing' });
        store.finalize(finalizing);
      }
      expect(f.repository.accountInvalidated('session-a')).toBe(true);
      expect(f.repository.find('session-a')).toBeNull();
      await expect(
        f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root }),
      ).rejects.toThrow('BINDING_INVALID');
      if (action === 'remove')
        expect(() => f.repository.save(f.session)).toThrow('BINDING_INVALID');
      else f.repository.save(f.session);
      expect(f.repository.find('session-a')).toBeNull();
      reopened = new DatabaseSync(join(f.root, 'relay.sqlite'));
      migrate(reopened);
      const repository = new SqliteSessionRepository(reopened);
      const restarted = new AccountRuntime(
        repository,
        f.legacy,
        join(f.root, 'configured'),
        f.host,
      );
      await expect(
        restarted.launch({
          session: f.session,
          profile: 'default',
          cwd: f.root,
          purpose: 'catalog',
        }),
      ).rejects.toThrow('BINDING_INVALID');
      expect(() => repository.reserveAccount('session-a', f.session.account!)).toThrow(
        'BINDING_INVALID',
      );
      expect(f.host.launch).not.toHaveBeenCalled();
    } finally {
      reopened?.close();
      await f.close();
    }
  },
);

it('allows a reservation only for explicit prepublication catalog calls', async () => {
  const f = await fixture();
  try {
    const pending = RelaySession.create({
      id: 'pending',
      workspaceId: 'w',
      workspacePath: f.root,
      provider: 'codex',
      profile: 'default',
      sandbox: 'workspace-write',
      effectiveSkillSelection: { skills: [] },
      account: { mode: 'managed', binding: { ...binding, sessionRef: 'pending' } },
      now: 't',
    }).snapshot;
    f.repository.reserveAccount('pending', pending.account!);
    f.host.validateBinding = async (input) => input.binding;
    await expect(
      f.runtime.launch({ session: pending, profile: 'default', cwd: f.root }),
    ).rejects.toThrow('BINDING_INVALID');
    const catalog = await f.runtime.launch({
      session: pending,
      profile: 'default',
      cwd: f.root,
      purpose: 'catalog',
    });
    await catalog.rpc.request('initialize', {
      clientInfo: { name: 'synthetic', version: '1' },
      capabilities: null,
    });
    await expect(catalog.rpc.request('thread/resume', { threadId: 'thread-a' })).rejects.toThrow(
      'OPERATION_DENIED',
    );
    expect(f.process.close).toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('discards late provider output after durable deletion', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  try {
    f.process.rpc.request.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return { synthetic: 'history' };
    });
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    pending = process.rpc.request('thread/read', { threadId: 'thread-a' });
    void pending.catch(() => {});
    await bounded(entered.promise, 'deleted output barrier not entered');
    f.repository.remove('session-a');
    release.resolve();
    await expect(pending).rejects.toThrow('BINDING_INVALID');
    expect(f.process.close).toHaveBeenCalled();
  } finally {
    release.resolve();
    await pending?.catch(() => {});
    await f.close();
  }
});

it('drains acquisitions still in asynchronous revalidation before permitting Forget release', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let acquire: Promise<unknown> | undefined;
  let forgetting: Promise<void> | undefined;
  try {
    f.host.validateBinding = async (input) => {
      entered.resolve();
      await release.promise;
      return input.binding;
    };
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[19] = f.runtime;
    const runtime = new CodexSessionRuntime(...args);
    acquire = runtime.ensureWriter(f.session, 't');
    void acquire.catch(() => {});
    await bounded(entered.promise, 'acquisition barrier not entered');
    let finished = false;
    forgetting = runtime.releaseForForget(f.session).then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(f.host.launch).not.toHaveBeenCalled();
    release.resolve();
    await expect(acquire).rejects.toThrow();
    await bounded(forgetting, 'Forget did not drain acquisition');
    expect(runtime.ownsWriter('session-a')).toBe(false);
    expect(f.host.launch).not.toHaveBeenCalled();
    f.repository.remove('session-a');
    await expect(runtime.ensureWriter(f.session, 'later')).rejects.toThrow();
    expect(f.host.launch).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.allSettled([acquire, forgetting]);
    await f.close();
  }
});

it('drains all acquisition epochs for one session rather than only the current cache key', async () => {
  const f = await fixture();
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  let forgetting: Promise<void> | undefined;
  try {
    let active = binding;
    let hold = true;
    let entered = 0;
    f.host.validateBinding = async () => {
      if (hold) {
        if (++entered === 1) firstEntered.resolve();
        else secondEntered.resolve();
        await release.promise;
      }
      return active;
    };
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[19] = f.runtime;
    const runtime = new CodexSessionRuntime(...args);
    first = runtime.ensureWriter(f.session, 'old');
    void first.catch(() => {});
    await bounded(firstEntered.promise, 'old epoch not entered');
    hold = false;
    active = f.renew();
    const renewed = await f.runtime.revalidate(f.session);
    hold = true;
    second = runtime.ensureWriter(renewed, 'new');
    void second.catch(() => {});
    await bounded(secondEntered.promise, 'new epoch not entered');
    let finished = false;
    forgetting = runtime.releaseForForget(renewed).then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);
    release.resolve();
    await Promise.allSettled([first, second]);
    await bounded(forgetting, 'epochs did not drain');
    expect(f.host.launch).not.toHaveBeenCalled();
    expect(runtime.ownsWriter('session-a')).toBe(false);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second, forgetting]);
    await f.close();
  }
});

it('does not let a stale request stop a writer already restored under a newer grant', async () => {
  const f = await fixture();
  let runtime: CodexSessionRuntime | undefined;
  try {
    f.host.launch = async () => fakeProcess();
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[19] = f.runtime;
    runtime = new CodexSessionRuntime(...args);
    const first = await runtime.restore(f.session, 't1');
    f.repository.save(first);
    f.renew();
    const renewed = await runtime.restore(first, 't2');
    f.repository.save(renewed);
    expect(runtime.ownsWriter('session-a')).toBe(true);
    await expect(runtime.readHistory(first)).rejects.toThrow('BINDING_INVALID');
    await expect(
      runtime.startExecutorTurn(first, 'child-a', 'synthetic input', 'request-old'),
    ).rejects.toThrow('BINDING_INVALID');
    await expect(runtime.queueTurnInput(first, 'old-turn', 'synthetic input')).rejects.toThrow(
      'BINDING_INVALID',
    );
    await expect(runtime.interruptTurn(first, 'old-turn')).rejects.toThrow('BINDING_INVALID');
    expect(runtime.ownsWriter('session-a')).toBe(true);
  } finally {
    await runtime?.release('session-a');
    await f.close();
  }
});

it('retains a verified renewal when a stale writer fails to resume afterward', async () => {
  const f = await fixture();
  const app = fastify();
  try {
    const renewed = f.renew();
    registerRestoreSession(app, {
      find: (id) => f.repository.find(id),
      ownsWriter: () => false,
      save: (session) => f.repository.save(session),
      restore: async (session) => {
        await f.runtime.revalidate(session);
        throw new Error('RUNTIME_FAILED');
      },
      close: async () => {},
    });
    const result = await app.inject({ method: 'POST', url: '/api/sessions/session-a/restore' });
    expect(result.statusCode).toBe(502);
    expect(f.repository.find('session-a')).toMatchObject({
      state: 'stopped',
      threadId: 'thread-a',
      account: { mode: 'managed', binding: renewed },
    });
  } finally {
    await app.close();
    await f.close();
  }
});

it('preserves managed request/notification order without blocking notifications on user input', async () => {
  const f = await fixture();
  const response = Promise.withResolvers<unknown>();
  let pending: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notify: ((notification: { method: string; params: unknown }) => void) | undefined;
  let request:
    ((input: { id: number; method: string; params: unknown }) => Promise<unknown>) | undefined;
  try {
    f.process.rpc.onNotification = (listener) => {
      notify = listener;
      return () => {};
    };
    f.process.rpc.onServerRequest = (listener) => {
      request = listener;
      return () => {};
    };
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    const order: string[] = [];
    process.rpc.onServerRequest(async () => {
      order.push('request');
      return response.promise;
    });
    process.rpc.onNotification(() => {
      order.push('notification');
      response.resolve('accepted');
    });
    pending = request!({ id: 1, method: 'item/tool/requestUserInput', params: {} });
    notify!({ method: 'serverRequest/resolved', params: { requestId: 1 } });
    expect(
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('ingress barrier timed out')), 1000);
        }),
      ]),
    ).toBe('accepted');
    expect(order).toEqual(['request', 'notification']);
    process.close();
  } finally {
    clearTimeout(timer);
    response.resolve('cleanup');
    await pending?.catch(() => {});
    await f.close();
  }
});

it('keeps quarantined managed rows out of startup dispatch while retaining their installation and scratch fences', async () => {
  const f = await fixture();
  try {
    f.db.prepare('DELETE FROM account_installation_state').run();
    f.db
      .prepare('UPDATE relay_sessions SET account_json=? WHERE id=?')
      .run('{"mode":"legacy"}', 'session-a');
    expect(f.repository.list()).toEqual([]);
    expect(f.repository.scratchOwners().map((owner) => owner.id)).toContain('session-a');
    const restarted = new AccountRuntime(f.repository, f.legacy, join(f.root, 'configured'));
    await expect(
      restarted.select({
        sessionId: 'new-session',
        workspaceId: 'w',
        workspacePath: f.root,
        provider: 'codex',
      }),
    ).rejects.toThrow('DOWNGRADE_DENIED');
    expect(f.repository.accountInstallationManaged()).toBe(true);
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(['accountRef', 'principalRef', 'workspaceRef', 'sessionRef', 'scopeRevision'] as const)(
  'rejects renewal which changes %s',
  async (field) => {
    const f = await fixture();
    try {
      const next = { ...f.renew(), [field]: field === 'scopeRevision' ? 2 : 'other' };
      f.set(next as AccountBinding);
      await expect(f.runtime.revalidate(f.session)).rejects.toThrow('BINDING_INVALID');
      expect(f.repository.find('session-a')?.account).toEqual(f.session.account);
      expect(f.host.launch).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each([
  'missing host',
  'old manager',
  'removed account',
  'failed inspection',
  'rollback',
] as const)('never falls back to ambient launch after %s', async (scenario) => {
  const f = await fixture();
  try {
    let runtime = f.runtime;
    if (scenario === 'missing host')
      runtime = new AccountRuntime(f.repository, f.legacy, join(f.root, 'configured'));
    if (scenario === 'old manager')
      f.host.hello = async () => ({
        version: 1,
        capabilities: ['binding-v1'],
        installationRef: 'installation-a',
        runtimeRef: 'runtime-a',
      });
    if (scenario === 'removed account')
      f.host.validateBinding = async () => {
        throw new Error('ACCOUNT_UNAVAILABLE');
      };
    if (scenario === 'failed inspection')
      f.host.inspect = async () => {
        throw new Error('synthetic-private-inspector-error');
      };
    if (scenario === 'rollback') f.host.inspect = async () => 'unconfigured';
    await expect(runtime.revalidate(f.session)).rejects.toThrow();
    await expect(runtime.assertLegacy()).rejects.toThrow();
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('discards a delayed RPC result after reauthentication and closes its old process', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    f.process.rpc.request.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return { synthetic: 'private-history' } as never;
    });
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    pending = process.rpc.request('thread/read', { threadId: 'thread-a' });
    const rejection = expect(pending).rejects.toThrow('CREDENTIAL_STALE');
    await Promise.race([
      entered.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('RPC barrier not entered')), 1000);
      }),
    ]);
    clearTimeout(timer);
    f.renew();
    release.resolve();
    await rejection;
    expect(f.process.close).toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
    release.resolve();
    await pending?.catch(() => {});
    await f.close();
  }
});

it('closes a launch which becomes stale while the native host is preparing it', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    f.host.launch = async () => {
      entered.resolve();
      await release.promise;
      return f.process;
    };
    pending = f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    const rejection = expect(pending).rejects.toThrow('CREDENTIAL_STALE');
    await Promise.race([
      entered.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('launch barrier not entered')), 1000);
      }),
    ]);
    clearTimeout(timer);
    f.renew();
    release.resolve();
    await rejection;
    expect(f.process.close).toHaveBeenCalled();
    expect(f.process.closeAndWait).toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
    release.resolve();
    await pending?.catch(() => {});
    await f.close();
  }
});

it('does not coalesce a renewed history reader with an in-flight older epoch', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let old: Promise<unknown> | undefined;
  let fresh: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    f.host.launch = async (input) => {
      const process = fakeProcess();
      process.rpc.request.mockImplementation(async (method, params) => {
        if (method !== 'thread/read') return {};
        if (input.binding.sessionEpoch === 1) {
          entered.resolve();
          await release.promise;
        }
        return {
          thread: {
            id: (params as { threadId: string }).threadId,
            turns: [
              {
                id: 'turn-a',
                status: 'completed',
                items: [
                  {
                    type: 'agentMessage',
                    id: 'message-a',
                    text: 'generation-' + input.binding.sessionEpoch,
                  },
                ],
              },
            ],
          },
        };
      });
      return process;
    };
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[19] = f.runtime;
    const runtime = new CodexSessionRuntime(...args);
    old = runtime.readHistory(f.session);
    void old.catch(() => {});
    await Promise.race([
      entered.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('history barrier not entered')), 1000);
      }),
    ]);
    clearTimeout(timer);
    f.renew();
    const renewed = await runtime.revalidateSession(f.session);
    fresh = runtime.readHistory(renewed);
    const result = await Promise.race([
      fresh,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('new epoch coalesced with old history')), 1000);
      }),
    ]);
    clearTimeout(timer);
    expect(JSON.stringify(result)).toContain('generation-2');
    release.resolve();
    await expect(old).rejects.toThrow(/BINDING_INVALID|CREDENTIAL_STALE/);
  } finally {
    clearTimeout(timer);
    release.resolve();
    await Promise.allSettled([old, fresh]);
    await f.close();
  }
});

it('preserves never-managed stock legacy, then retains the deny fence after marker removal', async () => {
  const f = await fixture(false);
  try {
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    await process.rpc.request('initialize', {});
    process.close();
    expect(f.legacy).toHaveBeenCalledTimes(1);
    await writeFile(join(f.root, 'configured'), 'synthetic marker');
    await expect(f.runtime.assertLegacy()).rejects.toThrow('DOWNGRADE_DENIED');
    await rm(join(f.root, 'configured'));
    const restarted = new AccountRuntime(f.repository, f.legacy, join(f.root, 'configured'));
    await expect(restarted.assertLegacy()).rejects.toThrow('DOWNGRADE_DENIED');
  } finally {
    await f.close();
  }
});

it('denies a cached legacy allowance after managed enablement', async () => {
  const f = await fixture(false);
  try {
    const reader = new CodexAllowanceReader(
      f.root,
      (input) => f.runtime.launch(input),
      1000,
      () => f.runtime.assertLegacy(),
    );
    await reader.read();
    expect(f.legacy).toHaveBeenCalledTimes(1);
    f.repository.markAccountManaged();
    await expect(reader.read()).rejects.toThrow('DOWNGRADE_DENIED');
    expect(f.legacy).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it.each(['root', 'executor', 'reviewer', 'sub-agent', 'child-resume', 'steer', 'goal'] as const)(
  'fences %s at the actual managed dispatch after delayed admission',
  async (kind) => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = true;
    const args: ConstructorParameters<typeof CodexSessionRuntime> = [
      (input) => f.runtime.launch(input),
    ];
    args[14] = async () => ({
      model: 'gpt-6.1-sol',
      reasoningEffort: 'medium',
      assertCurrent: () => {
        if (!active) throw new Error('EXECUTOR_AUTHORITY_CHANGED');
      },
    });
    args[19] = f.runtime;
    const runtime = new CodexSessionRuntime(...args);
    let pending: Promise<unknown> | undefined;
    try {
      await runtime.restoreWithOutcome(f.session, 't');
      f.process.rpc.request.mockClear();
      f.process.rpc.request.mockImplementation(async (method) => {
        if (kind === 'child-resume' && method === 'turn/start')
          throw new CodexJsonRpcError(-32600, 'thread not found: child-resume');
        if (method === 'thread/goal/get') return { goal: null };
        if (method === 'turn/start') return { turn: { id: 'unexpected' } };
        return {};
      });
      let checks = 0;
      const threshold = kind === 'goal' || kind === 'child-resume' ? 3 : 2;
      f.host.validateBinding = async ({ binding }) => {
        if (++checks === threshold) {
          entered.resolve();
          await release.promise;
        }
        return binding;
      };
      pending =
        kind === 'root'
          ? runtime.startTurn(f.session, 'synthetic', undefined, 't', () => active)
          : kind === 'steer'
            ? runtime.queueTurnInput(f.session, 'turn', 'synthetic', undefined, () => active)
            : kind === 'goal'
              ? runtime.updatePlanGoal(
                  f.session.id,
                  'thread-a',
                  'synthetic goal',
                  'active',
                  true,
                  () => active,
                )
              : runtime.startExecutorTurn(f.session, kind, 'synthetic', 'id', () => active);
      void pending.catch(() => undefined);
      await bounded(entered.promise, 'dispatch admission not entered');
      active = false;
      release.resolve();
      await expect(pending).rejects.toThrow();
      const methods = f.process.rpc.request.mock.calls.map(([method]) => method);
      expect(methods.filter((method) => method === 'turn/start')).toHaveLength(
        kind === 'child-resume' ? 1 : 0,
      );
      expect(methods).not.toContain('thread/resume');
      expect(methods).not.toContain('turn/steer');
      expect(methods).not.toContain('thread/goal/set');
      expect(f.legacy).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await pending?.catch(() => undefined);
      runtime.stopAll();
      await f.close();
    }
  },
);

it('cannot deliver an old runtime reply into a recycled request ID after writer replacement', async () => {
  const f = await fixture();
  const listeners: Array<Parameters<AppServer['rpc']['onServerRequest']>[0]> = [];
  const responses: Array<(result: unknown) => boolean> = [];
  const origins: string[] = [];
  f.host.launch = async () => {
    const process = fakeProcess();
    process.rpc.onServerRequest = (listener) => {
      listeners.push(listener);
      return () => {};
    };
    return process;
  };
  const args: ConstructorParameters<typeof CodexSessionRuntime> = [
    (input) => f.runtime.launch(input),
  ];
  args[3] = async (_id, _request, origin, respond) => {
    origins.push(origin.runtimeId!);
    responses.push(respond);
    return true;
  };
  args[19] = f.runtime;
  const runtime = new CodexSessionRuntime(...args);
  let old: Promise<unknown> | undefined, fresh: Promise<unknown> | undefined;
  try {
    await runtime.restoreWithOutcome(f.session, 't');
    old = listeners[0]!({ id: 7, method: 'item/tool/call', params: {} });
    void old.catch(() => undefined);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    runtime.stop(f.session.id);
    await old.catch(() => undefined);
    await runtime.restoreWithOutcome(f.session, 't');
    fresh = listeners[1]!({ id: 7, method: 'item/tool/call', params: {} });
    void fresh.catch(() => undefined);
    await vi.waitFor(() => expect(responses).toHaveLength(2));
    expect(origins[0]).not.toBe(origins[1]);
    expect(responses[0]!({ source: 'old' })).toBe(false);
    expect(responses[1]!({ source: 'new' })).toBe(true);
    expect(await bounded(fresh, 'new response did not settle')).toEqual({ source: 'new' });
  } finally {
    runtime.stopAll();
    await Promise.allSettled([old, fresh].filter((value) => value !== undefined));
    await f.close();
  }
});

it('reads managed counters through private authority, invalidates on renewal and never uses account RPC', async () => {
  const f = await fixture();
  const value = { weeklyRemainingPercent: 0, weeklyResetsAt: null, resetsAvailable: 1 };
  const held = Promise.withResolvers<typeof value>();
  const read = vi.fn(async () => held.promise);
  f.host.usage = { read, resetCandidate: async () => null, consumeReset: async () => false };
  const reader = new CodexAllowanceReader(
    f.root,
    (input) => f.runtime.launch(input),
    1000,
    () => f.runtime.assertLegacy(),
    (session) => f.runtime.allowanceScope(session),
  );
  const pending = reader.read(f.session);
  const rejected = expect(pending).rejects.toThrow('CREDENTIAL_STALE');
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const renewed = f.renew();
    held.resolve(value);
    await rejected;
    // The next explicit read uses the renewed binding, without an account switch.
    expect(await reader.read(f.repository.find(f.session.id)!)).toEqual(value);
    expect(read).toHaveBeenLastCalledWith({
      binding: renewed,
      workspaceId: 'w',
      workspacePath: f.root,
    });
    await reader.read(f.repository.find(f.session.id)!);
    expect(read).toHaveBeenCalledTimes(2);
    expect(f.process.rpc.request).not.toHaveBeenCalled();
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    held.resolve(value);
    await pending.catch(() => undefined);
    await f.close();
  }
});

it('fences managed reset handles after refresh and manual cancellation during verification', async () => {
  const f = await fixture();
  let allowed = true;
  const consume = vi.fn(
    async (
      _input: Parameters<NonNullable<AccountHostConnection['usage']>['consumeReset']>[0],
      current: () => boolean,
    ) => current(),
  );
  f.host.usage = {
    read: async () => ({ weeklyRemainingPercent: 0, weeklyResetsAt: null, resetsAvailable: 1 }),
    resetCandidate: async () => ({ claimRef: 'synthetic-claim', weeklyResetsAt: 1_800_000_000 }),
    consumeReset: consume,
  };
  try {
    await f.runtime.revalidate(f.session);
    const account = f.runtime.weeklyResetAccount(f.session, () => allowed)!;
    expect(f.runtime.sharesResetScope(f.session, account)).toBe(true);
    expect(f.runtime.sharesResetScope(f.session, { ...account, principal: 'other' })).toBe(false);
    expect(f.runtime.sharesResetScope(f.session, { ...account, generation: 'stale' })).toBe(false);
    expect(f.runtime.sharesResetScope({ ...f.session, id: 'unknown' }, account)).toBe(false);
    expect(await account.readCandidate(1)).toEqual({
      creditId: 'synthetic-claim',
      weeklyResetsAt: 1_800_000_000,
    });
    f.host.validateBinding = async ({ binding }) => {
      allowed = false;
      return binding;
    };
    await expect(account.redeem('synthetic-claim', 'request')).rejects.toThrow(
      'CODEX_RESET_SESSION_CHANGED',
    );
    expect(consume).not.toHaveBeenCalled();
    allowed = true;
    const renewed = f.renew();
    f.host.validateBinding = async () => renewed;
    await expect(account.redeem('synthetic-claim', 'request')).rejects.toThrow('CREDENTIAL_STALE');
    expect(consume).not.toHaveBeenCalled();
    expect(f.process.rpc.request).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(['before', 'after'] as const)(
  'fences a timed-out native debit %s dispatch and records actual late success once',
  async (mode) => {
    const f = await fixture();
    const held = Promise.withResolvers<void>();
    let spent = 0;
    const recorded = vi.fn();
    const consume = vi.fn<NonNullable<AccountHostConnection['usage']>['consumeReset']>(
      async (_input, current) => {
        if (mode === 'before') await held.promise;
        if (!current()) return false;
        spent++;
        if (mode === 'after') await held.promise;
        return true;
      },
    );
    f.host.usage = {
      read: async () => ({ weeklyRemainingPercent: 0, weeklyResetsAt: null, resetsAvailable: 1 }),
      resetCandidate: async () => ({
        claimRef: 'synthetic-claim',
        weeklyResetsAt: Math.floor(Date.now() / 1000) + 3600,
      }),
      consumeReset: consume,
    };
    let pending: Promise<boolean> | undefined;
    try {
      await f.runtime.revalidate(f.session);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const service = new CodexAutoReset(
        { enabled: () => true, claim: () => true, recordReset: recorded },
        () => 'request',
      );
      pending = service.blocked(f.runtime.weeklyResetAccount(f.session, () => true)!);
      await vi.advanceTimersByTimeAsync(0);
      expect(consume).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toBe(false);
      expect(spent).toBe(mode === 'after' ? 1 : 0);
      held.resolve();
      await consume.mock.results[0].value;
      await vi.advanceTimersByTimeAsync(0);
      expect(spent).toBe(mode === 'after' ? 1 : 0);
      expect(recorded).toHaveBeenCalledTimes(mode === 'after' ? 1 : 0);
      expect(await pending).toBe(false);
    } finally {
      held.resolve();
      await pending;
      vi.useRealTimers();
      await f.close();
    }
  },
);

it('fences a legacy debit whose asynchronous admission finishes after timeout', async () => {
  const f = await fixture(false);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let pending: Promise<boolean> | undefined;
  let debit: Promise<boolean> | undefined;
  try {
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    f.runtime.assertLegacy = async () => {
      entered.resolve();
      await held.promise;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const record = vi.fn();
    const service = new CodexAutoReset(
      { enabled: () => true, claim: () => true, recordReset: record },
      () => 'request',
    );
    pending = service.blocked({
      readCandidate: async () => ({
        creditId: 'synthetic-credit',
        weeklyResetsAt: Math.floor(Date.now() / 1000) + 3600,
      }),
      redeem: (_credit, _id, current) => {
        debit = process.rpc
          .request('account/rateLimitResetCredit/consume', {}, current)
          .then(() => true);
        return debit;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toBe(false);
    held.resolve();
    await expect(debit).rejects.toThrow('CODEX_RESET_SESSION_CHANGED');
    expect(f.process.rpc.request).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    await pending;
    await debit?.catch(() => undefined);
    vi.useRealTimers();
    await f.close();
  }
});

it('discards queued old-generation usage notifications before they reach recovery', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let notify: ((notification: { method: string; params: unknown }) => void) | undefined;
  const listener = vi.fn();
  try {
    f.process.rpc.onNotification = (callback) => {
      notify = callback;
      return () => {};
    };
    const process = await f.runtime.launch({ session: f.session, profile: 'default', cwd: f.root });
    process.rpc.onNotification(listener);
    f.host.validateBinding = async () => {
      entered.resolve();
      await release.promise;
      return renewed;
    };
    notify!({ method: 'account/rateLimits/updated', params: { synthetic: true } });
    await bounded(entered.promise, 'notification verification not entered');
    const renewed = f.renew();
    release.resolve();
    await vi.waitFor(() => expect(f.process.close).toHaveBeenCalled());
    expect(listener).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await f.close();
  }
});

it('retains a pending managed reservation and installation fence without a published session', async () => {
  const f = await fixture(false);
  try {
    f.repository.reserveAccount('pending', {
      mode: 'managed',
      binding: { ...binding, sessionRef: 'pending' },
    });
    const restarted = new AccountRuntime(f.repository, f.legacy, join(f.root, 'configured'));
    await expect(
      restarted.select({
        sessionId: 'next',
        workspaceId: 'w',
        workspacePath: f.root,
        provider: 'codex',
      }),
    ).rejects.toThrow('DOWNGRADE_DENIED');
    expect(f.legacy).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
