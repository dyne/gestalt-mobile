/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it, vi } from 'vitest';
import { parseGitHubOperation } from '../../../shared/contracts/github-operation.js';
import {
  executeScopedGitHubOperation,
  type GitHubHostConnection,
  type GitHubOperationCaller,
} from './github-host.js';

const context = {
  sessionRef: 'session',
  workspaceRef: 'workspace',
  workspacePath: '/trusted/workspace',
  callerRef: 'root',
  turnRef: 'turn',
  rootRef: 'root',
  runtimeRef: 'runtime',
};
const request = {
  requestRef: '11111111-1111-4111-8111-111111111111',
  operation: 'issue.read',
  target: { id: '42', number: 7 },
} as const;
const receipt = { outcome: 'confirmed', targetId: '42', state: 'open' } as const;
function fixture() {
  let epoch = 1;
  const dispatch = vi.fn(async () => receipt);
  const resolveCaller = vi.fn(async (input: typeof context) => ({
    callerRef: input.callerRef,
    sessionRef: input.sessionRef,
    workspaceRef: input.workspaceRef,
    repositoryRef: 'repository',
    epoch,
  }));
  const host: GitHubHostConnection = {
    hello: async () => ({
      version: 1,
      capabilities: ['github-operations-v1'],
      installationRef: 'installation',
      runtimeRef: 'runtime',
    }),
    resolveCaller,
    broker: (caller) => ({
      execute: async () => {
        await caller();
        return dispatch();
      },
    }),
    confirmWrite: vi.fn(async () => true),
    authorizeDescendant: async () => true,
    watch: () => () => {},
  };
  return {
    host,
    dispatch,
    resolveCaller,
    change: () => {
      epoch++;
    },
  };
}

it('accepts root, child, reviewer and resumed callers without a Codex account identity', async () => {
  for (const callerRef of ['root', 'child', 'reviewer', 'resumed']) {
    const f = fixture();
    expect(
      await executeScopedGitHubOperation(f.host, { ...context, callerRef }, () => true, request),
    ).toEqual(receipt);
    expect(f.resolveCaller).toHaveBeenCalledWith({ ...context, callerRef });
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.host.confirmWrite).not.toHaveBeenCalled();
  }
});

it('rejects forged selectors and unconstrained transport before entering the host', async () => {
  const f = fixture();
  for (const extra of [
    { accountRef: 'forged' },
    { repositoryRef: 'forged' },
    { url: 'https://example.invalid' },
    { authorization: 'proof' },
    { callerRef: 'root' },
  ]) {
    expect(
      await executeScopedGitHubOperation(f.host, context, () => true, { ...request, ...extra }),
    ).toEqual({ error: 'REQUEST_INVALID' });
  }
  expect(f.resolveCaller).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rejects malformed, secret-bearing and operation-incompatible parameters', () => {
  for (const input of [
    { ...request, operation: 'arbitrary' },
    { ...request, target: { ...request.target, owner: 'forged' } },
    { ...request, parameters: {} },
    {
      ...request,
      operation: 'issue.comment',
      parameters: { body: 'github_pat_SYNTHETIC_NEGATIVE' },
    },
    {
      ...request,
      operation: 'workflow.dispatch',
      target: { id: '42' },
      parameters: { branch: '../main', commitSha: 'a'.repeat(40) },
    },
  ])
    expect(parseGitHubOperation(input)).toBeNull();
});

it('fails closed with a disabled host or an inactive physical turn', async () => {
  const f = fixture();
  expect(await executeScopedGitHubOperation(undefined, context, () => true, request)).toEqual({
    error: 'HOST_UNAVAILABLE',
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => false, request)).toEqual({
    error: 'CALLER_DENIED',
  });
  expect(f.resolveCaller).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rejects a mismatched connector before resolving or networking', async () => {
  const f = fixture();
  f.host.hello = async () => ({
    version: 1,
    capabilities: ['codex-runtime-v1'],
    installationRef: 'installation',
    runtimeRef: 'runtime',
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
    error: 'CONNECTOR_MISMATCH',
  });
  expect(f.resolveCaller).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('bounds unknown workspace failures and refuses a forged caller association', async () => {
  const f = fixture();
  f.host.resolveCaller = async () => {
    throw Object.assign(new Error('private provider body'), { code: 'MAPPING_INVALID' });
  };
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
    error: 'MAPPING_INVALID',
  });
  f.host.resolveCaller = async () => ({
    callerRef: 'other',
    sessionRef: context.sessionRef,
    workspaceRef: context.workspaceRef,
    repositoryRef: 'repository',
    epoch: 1,
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
    error: 'CALLER_DENIED',
  });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rejects a stale selection handle at the manager caller guard before dispatch', async () => {
  const f = fixture();
  f.host.broker = (caller) => ({
    execute: async () => {
      f.change();
      await caller();
      return f.dispatch();
    },
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
    error: 'MAPPING_CHANGED',
  });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('requires fresh host confirmation for every affected write and exact request', async () => {
  const f = fixture();
  const write = { ...request, operation: 'issue.close' };
  expect(await executeScopedGitHubOperation(f.host, context, () => true, write)).toEqual(receipt);
  expect(f.host.confirmWrite).toHaveBeenCalledWith(
    {
      callerRef: 'root',
      sessionRef: 'session',
      workspaceRef: 'workspace',
      repositoryRef: 'repository',
      epoch: 1,
    },
    write,
    expect.any(AbortSignal),
  );
  await executeScopedGitHubOperation(f.host, context, () => true, write);
  expect(f.host.confirmWrite).toHaveBeenCalledTimes(2);
  delete f.host.confirmWrite;
  expect(await executeScopedGitHubOperation(f.host, context, () => true, write)).toEqual({
    error: 'CONFIRMATION_REQUIRED',
  });
  f.host.confirmWrite = async () => false;
  expect(await executeScopedGitHubOperation(f.host, context, () => true, write)).toEqual({
    error: 'CONFIRMATION_REQUIRED',
  });
  expect(f.dispatch).toHaveBeenCalledTimes(2);
});

it('invalidates write confirmation when selection or physical ownership changes', async () => {
  const f = fixture();
  f.host.confirmWrite = async () => {
    f.change();
    return true;
  };
  expect(
    await executeScopedGitHubOperation(f.host, context, () => true, {
      ...request,
      operation: 'issue.close',
    }),
  ).toEqual({ error: 'MAPPING_CHANGED' });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('rechecks connector and active authority after asynchronous host reads', async () => {
  const f = fixture();
  let active = true;
  f.host.resolveCaller = async () => {
    active = false;
    return {
      callerRef: 'root',
      sessionRef: 'session',
      workspaceRef: 'workspace',
      repositoryRef: 'repository',
      epoch: 1,
    };
  };
  expect(await executeScopedGitHubOperation(f.host, context, () => active, request)).toEqual({
    error: 'CALLER_DENIED',
  });
  expect(f.dispatch).not.toHaveBeenCalled();
  active = true;
  f.host.resolveCaller = f.resolveCaller;
  let calls = 0;
  f.host.hello = async () => ({
    version: 1,
    capabilities: ['github-operations-v1'],
    installationRef: 'installation',
    runtimeRef: 'runtime-' + calls++,
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => active, request)).toEqual({
    error: 'CONNECTOR_MISMATCH',
  });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('refuses unbounded or mismatched receipts and sanitizes native failures', async () => {
  const f = fixture();
  for (const result of [
    { ...receipt, token: 'SYNTHETIC' },
    { ...receipt, targetId: '99' },
    { ...receipt, log: { text: 'not a log operation', truncated: false } },
  ]) {
    f.host.broker = () => ({ execute: async () => result });
    expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
      error: 'RESPONSE_INVALID',
    });
  }
  f.host.broker = () => ({
    execute: async () => {
      throw new Error('private path or provider material');
    },
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual({
    error: 'ACCESS_UNVERIFIED',
  });
});

it('preserves structurally compatible manager broker caller and request contracts', async () => {
  const f = fixture();
  const observed: GitHubOperationCaller[] = [];
  f.host.broker = (caller) => ({
    execute: async (command) => {
      observed.push(await caller());
      expect(command).toEqual(request);
      return receipt;
    },
  });
  expect(await executeScopedGitHubOperation(f.host, context, () => true, request)).toEqual(receipt);
  expect(observed).toEqual([
    {
      callerRef: 'root',
      sessionRef: 'session',
      epoch: 1,
      workspaceRef: 'workspace',
      repositoryRef: 'repository',
    },
  ]);
});
