/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeRelayApp } from './composition.js';
import type {
  GitHubCallerContext,
  GitHubHostConnection,
  GitHubOperationCaller,
} from './platform/accounts/github-host.js';
import { SqliteAutopilotStore } from './platform/persistence/sqlite-autopilot-store.js';
import { disabledAutopilot } from './features/autopilot/domain/autopilot-session.js';
import { JsonRpcClient } from './platform/codex/json-rpc-client.js';

it('dispatches GitHub calls through current root, child and reviewer authority and fences retired callers', async () => {
  const base = await mkdtemp(join(tmpdir(), 'github-composition-'));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root'),
    cwd = join(root, 'repo');
  await mkdir(cwd, { recursive: true });
  let dispatch:
    ((request: { id: number; method: string; params: unknown }) => Promise<unknown>) | undefined;
  let notify: ((message: { method: string; params: unknown }) => void) | undefined;
  let processExit: (() => void) | undefined;
  let wireInput: PassThrough;
  const wireReplies: Array<{ id: number; result?: unknown; error?: unknown }> = [];
  const contexts: GitHubCallerContext[] = [];
  let turnNumber = 0;
  let resumes = 0;
  let epoch = 1;
  let revoked = false;
  const listeners = new Set<{ caller: GitHubOperationCaller; invalidated(event: unknown): void }>();
  let waitBeforeNetwork: (() => Promise<void>) | undefined;
  const confirmations = vi.fn(async () => true);
  const network = vi.fn();
  const host: GitHubHostConnection = {
    watch: (caller, invalidated) => {
      const entry = { caller, invalidated };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    authorizeDescendant: async (_context, _caller, request) => request.operation === 'issue.read',
    confirmWrite: confirmations,
    hello: async () => ({
      version: 1,
      capabilities: ['github-operations-v1'],
      installationRef: 'installation',
      runtimeRef: 'runtime',
    }),
    resolveCaller: async (context) => {
      if (revoked) throw Object.assign(new Error('private'), { code: 'REVOKED' });
      contexts.push(context);
      return {
        callerRef: context.callerRef,
        sessionRef: context.sessionRef,
        workspaceRef: context.workspaceRef,
        repositoryRef: 'selected-repository',
        epoch,
      };
    },
    broker: (caller) => ({
      execute: async () => {
        await caller();
        await waitBeforeNetwork?.();
        await caller();
        network();
        return { outcome: 'confirmed', targetId: '42', state: 'open' };
      },
    }),
  };
  const origin = 'http://localhost:3000';
  const app = await composeRelayApp({
    root,
    homeDirectory: join(base, 'home'),
    dataDir: join(base, 'state'),
    passkeyAuthEnabled: false,
    relyingParty: { publicOrigin: origin, rpId: 'localhost', rpName: 'Gestalt Mobile' },
    installedCodexVersion: 'synthetic',
    startAppServers: true,
    githubHost: host,
    testRunnerEnabled: false,
    profiles: {
      list: async () => [],
      require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
    },
    launchAppServer: () => {
      const input = new PassThrough(),
        output = new PassThrough();
      const client = new JsonRpcClient(input, output);
      output.on('data', (bytes) => wireReplies.push(JSON.parse(bytes.toString())));
      const close = () => {
        input.destroy();
        output.destroy();
      };
      return {
        rpc: {
          request: async (method, params) => {
            if (method === 'thread/start') {
              expect((params as { dynamicTools: { name: string }[] }).dynamicTools).toContainEqual(
                expect.objectContaining({ name: 'gestalt_github_operation' }),
              );
              return { thread: { id: 'root' } };
            }
            if (method === 'turn/start') return { turn: { id: 'turn-' + ++turnNumber } };
            if (method === 'thread/resume') {
              resumes++;
              return { thread: { id: 'root' } };
            }
            if (method === 'model/list') return { data: [{ id: 'fixture' }] };
            if (method === 'skills/list') return { data: [{ cwd, skills: [], errors: [] }] };
            if (method === 'thread/read')
              return { thread: { id: 'root', status: { type: 'idle' }, turns: [] } };
            return {};
          },
          onNotification: (listener) => {
            notify = listener;
            return client.onNotification(listener);
          },
          onServerRequest: (listener) => {
            dispatch = listener;
            wireInput = input;
            return client.onServerRequest(listener);
          },
          onServerResponseSettled: (listener) => client.onServerResponseSettled(listener),
        },
        close,
        closeAndWait: async () => close(),
        onExit: (listener) => {
          processExit = listener;
          return () => {};
        },
      };
    },
  });
  onTestFinished(() => app.close());
  const bootstrap = (await app.inject('/api/bootstrap')).json();
  const workspaceId = bootstrap.workspaces[0].children.find(
    (child: { name: string }) => child.name === 'repo',
  ).id;
  const response = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { origin },
    payload: { workspaceId, profile: 'default', provider: 'codex' },
  });
  expect(response.statusCode).toBe(202);
  const sessionId = response.json().id;
  await vi.waitFor(() => expect(dispatch).toBeDefined());
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/sessions/' + sessionId + '/turns',
        headers: { origin },
        payload: { text: 'synthetic' },
      })
    ).statusCode,
  ).toBe(202);
  const turnId = (await app.inject('/api/sessions/' + sessionId)).json().activeTurnId;
  let id = 0;
  const call = async (threadId: string, turn: string, extra = {}, requestId = ++id) => {
    const result = (await dispatch!({
      id: requestId,
      method: 'item/tool/call',
      params: {
        threadId,
        turnId: turn,
        tool: 'gestalt_github_operation',
        arguments: {
          requestRef: '11111111-1111-4111-8111-111111111111',
          operation: 'issue.read',
          target: { id: '42', number: 7 },
          ...extra,
        },
      },
    })) as { contentItems: { text: string }[] };
    return JSON.parse(result.contentItems[0]!.text);
  };
  expect(await call('root', 'stale')).toEqual({ error: 'CALLER_DENIED' });
  expect(await call('root', turnId, { accountRef: 'forged' })).toEqual({
    error: 'REQUEST_INVALID',
  });
  expect(network).not.toHaveBeenCalled();
  expect(await call('root', turnId)).toHaveProperty('outcome', 'confirmed');
  for (const child of ['child', 'reviewer']) {
    expect(await call(child, 'child-turn')).toEqual({ error: 'CALLER_DENIED' });
    notify!({
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId,
        item: { type: 'collabAgentToolCall', tool: 'spawn_agent', receiverThreadIds: [child] },
      },
    });
    notify!({ method: 'turn/started', params: { threadId: child, turn: { id: 'child-turn' } } });
    expect(await call(child, 'child-turn')).toHaveProperty('outcome', 'confirmed');
    notify!({
      method: 'turn/completed',
      params: { threadId: child, turn: { id: 'child-turn', status: 'completed' } },
    });
    expect(await call(child, 'child-turn')).toEqual({ error: 'CALLER_DENIED' });
  }
  expect(network).toHaveBeenCalledTimes(3);
  // Use the production controller store; scheduling/plan admission has its own
  // composition suite. GitHub revocation must apply even with Autopilot enabled.
  using controllerDb = new DatabaseSync(join(base, 'state', 'relay.sqlite'));
  const controller = new SqliteAutopilotStore(controllerDb);
  controller.save({
    ...disabledAutopilot(sessionId, new Date().toISOString()),
    state: 'monitoring',
    requestedEnabled: true,
    stopReason: null,
  });
  const held = Promise.withResolvers<void>();
  let entered = false;
  waitBeforeNetwork = async () => {
    entered = true;
    await held.promise;
  };
  const pendingWrite = call('root', turnId, { operation: 'issue.close' });
  try {
    await vi.waitFor(() => expect(entered).toBe(true));
    revoked = true;
    for (const listener of listeners) listener.invalidated({ ...listener.caller, kind: 'revoked' });
    held.resolve();
    expect(await pendingWrite).toEqual({
      error: 'REVOKED',
      outcome: 'unknown',
      requestRef: '11111111-1111-4111-8111-111111111111',
    });
    expect(await call('root', turnId)).toEqual({ error: 'REVOKED' });
    expect(network).toHaveBeenCalledTimes(3);
    expect(controller.find(sessionId)?.requestedEnabled).toBe(true);
  } finally {
    held.resolve();
    await Promise.allSettled([pendingWrite]);
    waitBeforeNetwork = undefined;
  }
  expect(listeners.size).toBe(0);
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: `/api/sessions/${sessionId}/autopilot`,
        headers: { origin },
        payload: { enabled: false },
      })
    ).statusCode,
  ).toBe(200);
  notify!({
    method: 'turn/completed',
    params: { threadId: 'root', turn: { id: turnId, status: 'completed' } },
  });
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/release`,
        headers: { origin },
      })
    ).statusCode,
  ).toBe(202);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/restore`,
        headers: { origin },
      })
    ).statusCode,
  ).toBe(200);
  expect(resumes).toBe(1);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/turns`,
        headers: { origin },
        payload: { text: 'synthetic resumed turn' },
      })
    ).statusCode,
  ).toBe(202);
  const resumedTurnId = (await app.inject('/api/sessions/' + sessionId)).json().activeTurnId;
  expect(resumedTurnId).not.toBe(turnId);
  expect(await call('root', turnId)).toEqual({ error: 'CALLER_DENIED' });
  expect(network).toHaveBeenCalledTimes(3);
  expect(await call('root', resumedTurnId)).toEqual({ error: 'REVOKED' });
  // Reopening Codex never reauthorizes GitHub. Only the trusted host may renew
  // the binding epoch, followed by a fresh affected-write confirmation.
  revoked = false;
  epoch++;
  expect(await call('root', resumedTurnId)).toHaveProperty('outcome', 'confirmed');
  expect(network).toHaveBeenCalledTimes(4);
  expect(
    await call('root', resumedTurnId, {
      operation: 'issue.close',
      requestRef: '22222222-2222-4222-8222-222222222222',
    }),
  ).toHaveProperty('outcome', 'confirmed');
  expect(confirmations).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenCalledTimes(5);
  expect(listeners.size).toBe(0);
  const approval = Promise.withResolvers<boolean>();
  const siblingGate = Promise.withResolvers<void>();
  let waitingForApproval = false,
    siblingEntered = false;
  host.confirmWrite = async () => {
    waitingForApproval = true;
    return approval.promise;
  };
  const reusedId = ++id;
  const cleared = call('root', resumedTurnId, { operation: 'issue.close' }, reusedId).catch(
    (error: unknown) => error,
  );
  let sibling: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(waitingForApproval).toBe(true));
    notify!({
      method: 'serverRequest/resolved',
      params: { threadId: 'root', requestId: reusedId },
    });
    // Reuse before the old asynchronous handler unwinds: it must neither
    // respond to nor remove the replacement request with this numeric ID.
    waitBeforeNetwork = async () => {
      siblingEntered = true;
      await siblingGate.promise;
    };
    sibling = call('root', resumedTurnId, {}, reusedId);
    expect(await cleared).toEqual(
      expect.objectContaining({ message: 'CODEX_SERVER_REQUEST_CLEARED' }),
    );
    await vi.waitFor(() => expect(siblingEntered).toBe(true));
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    expect((await app.inject('/api/sessions/' + sessionId)).json().activeTurnId).toBe(
      resumedTurnId,
    );
    approval.resolve(true);
    // Flush the old confirmation/handler completion while its replacement is
    // held; the only remaining listener belongs to the replacement.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(network).toHaveBeenCalledTimes(5);
    expect(listeners.size).toBe(1);
    siblingGate.resolve();
    expect(await sibling).toHaveProperty('outcome', 'confirmed');
    expect(network).toHaveBeenCalledTimes(6);
  } finally {
    approval.resolve(false);
    siblingGate.resolve();
    await Promise.allSettled([cleared, ...(sibling ? [sibling] : [])]);
    waitBeforeNetwork = undefined;
  }
  expect(listeners.size).toBe(0);
  const wireApproval = Promise.withResolvers<boolean>();
  let wireWaiting = false;
  host.confirmWrite = async () => {
    wireWaiting = true;
    return wireApproval.promise;
  };
  const requestLine = (requestId: number, operation = 'issue.close') =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'item/tool/call',
      params: {
        threadId: 'root',
        turnId: resumedTurnId,
        tool: 'gestalt_github_operation',
        arguments: {
          requestRef: '33333333-3333-4333-8333-333333333333',
          operation,
          target: { id: '42', number: 7 },
        },
      },
    });
  const clearLine = (requestId: number) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'serverRequest/resolved',
      params: { threadId: 'root', requestId },
    });
  try {
    // Both lines arrive in one actual transport chunk. Cancellation must see
    // the already registered request before any host confirmation or dispatch.
    expect(wireInput!.destroyed).toBe(false);
    wireInput!.write(requestLine(1000) + '\n' + clearLine(1000) + '\n');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wireWaiting).toBe(false);
    expect(listeners.size).toBe(0);
    expect(network).toHaveBeenCalledTimes(6);
    expect(wireReplies).toEqual([]);
    wireInput!.write(requestLine(1001) + '\n');
    await vi.waitFor(() => expect(wireWaiting).toBe(true));
    wireInput!.end(clearLine(1001) + '\n' + requestLine(1001, 'issue.read') + '\n');
    await vi.waitFor(() => expect(wireReplies).toHaveLength(1));
    wireApproval.resolve(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(network).toHaveBeenCalledTimes(7);
    expect(wireReplies).toEqual([
      { jsonrpc: '2.0', id: 1001, result: expect.objectContaining({ success: true }) },
    ]);
    expect(listeners.size).toBe(0);
  } finally {
    wireApproval.resolve(false);
    await wireApproval.promise;
  }
  const disposedApproval = Promise.withResolvers<boolean>();
  let disposedWaiting = false;
  host.confirmWrite = async () => {
    disposedWaiting = true;
    return disposedApproval.promise;
  };
  const disposed = call('root', resumedTurnId, { operation: 'issue.close' }).catch(
    (error: unknown) => error,
  );
  try {
    await vi.waitFor(() => expect(disposedWaiting).toBe(true));
    processExit!();
    expect(await disposed).toEqual(
      expect.objectContaining({ message: 'CODEX_SERVER_REQUEST_CANCELLED' }),
    );
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    disposedApproval.resolve(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(network).toHaveBeenCalledTimes(7);
  } finally {
    disposedApproval.resolve(false);
    await Promise.allSettled([disposed]);
  }
  expect(contexts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        sessionRef: sessionId,
        workspaceRef: workspaceId,
        workspacePath: cwd,
        callerRef: 'root',
        turnRef: turnId,
      }),
    ]),
  );
  expect(contexts.every((context) => !('accountRef' in context))).toBe(true);
});
