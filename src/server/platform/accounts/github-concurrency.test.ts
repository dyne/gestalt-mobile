/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { isGitHubWrite } from '../../../shared/contracts/github-operation.js';
import {
  ScopedGitHubOperations,
  type GitHubCallerContext,
  type GitHubHostConnection,
  type GitHubOperationCaller,
} from './github-host.js';

const command = (operation: 'issue.read' | 'issue.close' = 'issue.read') => ({
  requestRef: randomUUID(),
  operation,
  target: { id: '42', number: 7 },
});
const context = (sessionRef = 'session-a', workspaceRef = 'workspace-a'): GitHubCallerContext => ({
  sessionRef,
  workspaceRef,
  workspacePath: '/trusted/' + workspaceRef,
  callerRef: 'root-' + sessionRef,
  rootRef: 'root-' + sessionRef,
  turnRef: 'turn',
  runtimeRef: 'runtime',
});
const confirmed = { outcome: 'confirmed', targetId: '42', state: 'open' } as const;
function fixture() {
  const listeners = new Set<{ caller: GitHubOperationCaller; notify(event: unknown): void }>();
  const blocked = new Set<string>();
  const epochs = new Map<string, number>();
  const network = vi.fn();
  const confirm = vi.fn(async () => true);
  let gate: (() => Promise<void>) | undefined;
  let afterNetwork: (() => void) | undefined;
  const host: GitHubHostConnection = {
    hello: async () => ({
      version: 1,
      capabilities: ['github-operations-v1'],
      installationRef: 'installation',
      runtimeRef: 'manager-runtime',
    }),
    resolveCaller: async (input) => {
      if (blocked.has(input.sessionRef))
        throw Object.assign(new Error('private'), { code: 'REVOKED' });
      return {
        callerRef: input.callerRef,
        sessionRef: input.sessionRef,
        workspaceRef: input.workspaceRef,
        repositoryRef: 'repository-' + input.workspaceRef,
        epoch: epochs.get(input.sessionRef) ?? 1,
      };
    },
    authorizeDescendant: async (_context, _caller, request) => !isGitHubWrite(request),
    confirmWrite: confirm,
    watch: (caller, notify) => {
      const entry = { caller, notify };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    broker: (caller) => ({
      execute: async (_request, signal) => {
        const owner = await caller();
        await gate?.();
        await caller();
        expect(signal?.aborted).toBe(false);
        network(owner);
        afterNetwork?.();
        return confirmed;
      },
    }),
  };
  return {
    host,
    listeners,
    network,
    confirm,
    blocked,
    hold: (value: () => Promise<void>) => {
      gate = value;
    },
    after: (value: () => void) => {
      afterNetwork = value;
    },
    revoke: (sessionRef: string) => {
      blocked.add(sessionRef);
      for (const listener of listeners)
        if (listener.caller.sessionRef === sessionRef)
          listener.notify({ ...listener.caller, kind: 'revoked' });
    },
    reauthorize: (sessionRef: string) => {
      blocked.delete(sessionRef);
      epochs.set(sessionRef, (epochs.get(sessionRef) ?? 1) + 1);
    },
    changeSelection: (sessionRef: string) => {
      epochs.set(sessionRef, (epochs.get(sessionRef) ?? 1) + 1);
      for (const listener of listeners)
        if (listener.caller.sessionRef === sessionRef)
          listener.notify({ ...listener.caller, kind: 'selectionChanged' });
    },
  };
}

it('partitions overlapping workspaces, sessions and listener epochs while cancelling only revoked queued work', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations();
  const held = Promise.withResolvers<void>();
  let entered = 0;
  f.hold(async () => {
    entered++;
    await held.promise;
  });
  const contexts = [context(), context('session-b', 'workspace-b'), context('session-c')];
  const pending = contexts.map((scope) => service.execute(f.host, scope, () => true, command()));
  try {
    await vi.waitFor(() => expect(entered).toBe(3));
    expect(f.listeners.size).toBe(3);
    for (const listener of f.listeners)
      listener.notify({ ...listener.caller, epoch: listener.caller.epoch + 1, kind: 'revoked' });
    expect(f.network).not.toHaveBeenCalled();
    f.revoke('session-a');
    held.resolve();
    expect(await Promise.all(pending)).toEqual([{ error: 'REVOKED' }, confirmed, confirmed]);
    expect(f.network.mock.calls.map(([caller]) => caller.sessionRef).sort()).toEqual([
      'session-b',
      'session-c',
    ]);
  } finally {
    held.resolve();
    await Promise.allSettled(pending);
    service.close();
  }
  expect(f.listeners.size).toBe(0);
});

it('cancels a pending confirmation and requires fresh authorization after revocation or restart', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations();
  const held = Promise.withResolvers<boolean>();
  f.host.confirmWrite = vi.fn(() => held.promise);
  const scope = context();
  const pending = service.execute(f.host, scope, () => true, command('issue.close'));
  try {
    await vi.waitFor(() => expect(f.host.confirmWrite).toHaveBeenCalledOnce());
    f.revoke(scope.sessionRef);
    expect(await pending).toEqual({ error: 'REVOKED' });
    expect(f.network).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
    const restarted = new ScopedGitHubOperations();
    expect(
      await restarted.execute(
        f.host,
        { ...scope, runtimeRef: 'new-runtime' },
        () => true,
        command('issue.close'),
      ),
    ).toEqual({ error: 'REVOKED' });
    f.reauthorize(scope.sessionRef);
    f.host.confirmWrite = f.confirm;
    expect(
      await restarted.execute(
        f.host,
        { ...scope, runtimeRef: 'new-runtime' },
        () => true,
        command('issue.close'),
      ),
    ).toEqual(confirmed);
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.network).toHaveBeenCalledOnce();
    expect(f.network.mock.calls[0]![0].epoch).toBe(2);
    restarted.close();
  } finally {
    held.resolve(false);
    await held.promise;
    await Promise.allSettled([pending]);
    service.close();
  }
  expect(f.listeners.size).toBe(0);
});

it('preserves uncertainty for a dispatched write when its authority is revoked', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations(),
    scope = context();
  const request = command('issue.close');
  f.after(() => f.revoke(scope.sessionRef));
  expect(await service.execute(f.host, scope, () => true, request)).toEqual({
    error: 'REVOKED',
    outcome: 'unknown',
    requestRef: request.requestRef,
  });
  expect(f.network).toHaveBeenCalledOnce();
  expect(await service.execute(f.host, scope, () => true, command('issue.close'))).toEqual({
    error: 'REVOKED',
  });
  expect(f.network).toHaveBeenCalledOnce();
  expect(f.listeners.size).toBe(0);
});

it('preserves uncertainty when the exact request is cancelled after dispatch', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations(),
    abort = new AbortController();
  const request = command('issue.close');
  f.after(() => abort.abort());
  expect(await service.execute(f.host, context(), () => true, request, abort.signal)).toEqual({
    error: 'CANCELLED',
    outcome: 'unknown',
    requestRef: request.requestRef,
  });
  expect(f.network).toHaveBeenCalledOnce();
  expect(f.listeners.size).toBe(0);
});

it('requires explicit per-operation descendant delegation and never inherits root write grants', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations();
  const scope = { ...context(), callerRef: 'reviewer' };
  expect(await service.execute(f.host, scope, () => true, command())).toEqual(confirmed);
  expect(await service.execute(f.host, scope, () => true, command('issue.close'))).toEqual({
    error: 'CALLER_DENIED',
  });
  delete f.host.authorizeDescendant;
  expect(await service.execute(f.host, scope, () => true, command())).toEqual({
    error: 'CALLER_DENIED',
  });
  expect(f.network).toHaveBeenCalledOnce();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.listeners.size).toBe(0);
});

it('cancels only the matching physical turn and never lets an old runtime retire a new one', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations();
  const held = Promise.withResolvers<boolean>();
  let confirmations = 0;
  f.host.confirmWrite = async () => {
    confirmations++;
    return held.promise;
  };
  const old = context(),
    current = { ...old, runtimeRef: 'new-runtime', turnRef: 'new-turn' };
  const pending = [old, current].map((scope) =>
    service.execute(f.host, scope, () => true, command('issue.close')),
  );
  try {
    await vi.waitFor(() => expect(confirmations).toBe(2));
    service.closeTurn(old.sessionRef, old.runtimeRef, old.callerRef, old.turnRef);
    expect(await pending[0]).toEqual({ error: 'CANCELLED' });
    held.resolve(true);
    expect(await pending[1]).toEqual(confirmed);
    expect(f.network).toHaveBeenCalledOnce();
  } finally {
    held.resolve(false);
    await Promise.allSettled(pending);
    service.close();
  }
  expect(f.listeners.size).toBe(0);
});

it('handles immediate invalidation during subscription and cleans up listener ownership', async () => {
  const f = fixture();
  let removed = false;
  f.host.watch = (caller, notify) => {
    notify({ ...caller, kind: 'revoked' });
    return () => {
      removed = true;
    };
  };
  expect(
    await new ScopedGitHubOperations().execute(f.host, context(), () => true, command()),
  ).toEqual({ error: 'REVOKED' });
  expect(removed).toBe(true);
  expect(f.network).not.toHaveBeenCalled();
});

it('invalidates queued selection epochs and requires a newly confirmed request', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations(),
    scope = context();
  const held = Promise.withResolvers<void>();
  let entered = false;
  f.hold(async () => {
    entered = true;
    await held.promise;
  });
  const request = command('issue.close');
  const pending = service.execute(f.host, scope, () => true, request);
  try {
    await vi.waitFor(() => expect(entered).toBe(true));
    f.changeSelection(scope.sessionRef);
    held.resolve();
    expect(await pending).toEqual({
      error: 'MAPPING_CHANGED',
      outcome: 'unknown',
      requestRef: request.requestRef,
    });
    expect(f.network).not.toHaveBeenCalled();
    expect(await service.execute(f.host, scope, () => true, command('issue.close'))).toEqual(
      confirmed,
    );
    expect(f.confirm).toHaveBeenCalledTimes(2);
    expect(f.network).toHaveBeenCalledOnce();
    expect(f.network.mock.calls[0]![0].epoch).toBe(2);
  } finally {
    held.resolve();
    await Promise.allSettled([pending]);
    service.close();
  }
  expect(f.listeners.size).toBe(0);
});

it('bounds per-session resources and drains queued host reads on shutdown', async () => {
  const f = fixture(),
    service = new ScopedGitHubOperations();
  const held = Promise.withResolvers<unknown>();
  f.host.hello = () => held.promise;
  const pending = Array.from({ length: 64 }, () =>
    service.execute(f.host, context(), () => true, command()),
  );
  try {
    expect(await service.execute(f.host, context(), () => true, command())).toEqual({
      error: 'REQUEST_LIMIT',
    });
    service.close();
    expect(await Promise.all(pending)).toEqual(
      Array.from({ length: 64 }, () => ({ error: 'CANCELLED' })),
    );
    expect(await service.execute(f.host, context(), () => true, command())).toEqual({
      error: 'CANCELLED',
    });
  } finally {
    held.resolve({});
    await held.promise;
    await Promise.allSettled(pending);
    service.close();
  }
  expect(f.listeners.size).toBe(0);
  expect(f.network).not.toHaveBeenCalled();
});
