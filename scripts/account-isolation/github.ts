/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  GitHubCallerContext,
  GitHubHostConnection,
  GitHubOperationCaller,
} from '../../src/server/platform/accounts/github-host.js';
import type { RelaySessionSnapshot } from '../../src/server/features/sessions/model/relay-session.js';
import {
  isGitHubWrite,
  type GitHubOperationRequest,
} from '../../src/shared/contracts/github-operation.js';
import {
  clean,
  credentialMarkers,
  deferred,
  JsonStore,
  run,
  type Account,
  type Lifecycle,
  type Registry,
} from './primitives.js';

export type Pair = {
  label: string;
  workspace: string;
  repository: string;
  remote: string;
  commit: string;
  baseline: string;
  githubRef: string;
  sessionRef: string;
  workspaceRef: string;
  repositoryRef: string;
  actorId: string;
  ownerId: string;
  repositoryId: string;
  runId: string;
};
type Selected = {
  workspaceRef: string;
  repositoryRef: string;
  repositoryId: string;
  accountRef: string;
  credentialGeneration: number;
  sessionEpoch: number;
};
type Journal = {
  version: 1;
  requests: Record<string, unknown>;
  pendingTargets: Record<string, string>;
};
export async function githubFixture(
  root: string,
  manager: string,
  registry: Registry,
  lifecycle: Lifecycle,
  pairs: Pair[],
  findSession: (id: string) => RelaySessionSnapshot | null,
) {
  const load = (path: string) => import(pathToFileURL(join(manager, path)).href);
  const { createHostGitHubProvider } = await load('src/cli/accounts/github-input.ts');
  const { createGitHubRepositoryResolver } = await load('src/cli/accounts/github-repositories.ts');
  const { createHostGitHubOperationApi } = await load('src/cli/accounts/github-operation-api.ts');
  const { createGitHubOperationBroker } = await load('src/cli/accounts/github-operations.ts');
  const { createHostGitHttpsTransfer } = await load('src/cli/accounts/git-https-transfer.ts');
  const journalFile = join(root, 'operation-journal.json');
  let journalStore = await new JsonStore<Journal>(journalFile).initialize({
    version: 1,
    requests: {},
    pendingTargets: {},
  });
  const profiles = new Map(
    pairs.map((pair) => [
      pair.githubRef,
      {
        host: 'github.com',
        actorId: pair.actorId,
        ownerId: pair.ownerId,
        repositoryIds: [pair.repositoryId],
        expiresAt: null,
        expirationSource: 'unknown',
        lastCheckedAt: Date.now(),
      },
    ]),
  );
  const tokens = new Map(pairs.map((pair, index) => [pair.githubRef, credentialMarkers[index]!]));
  const buffers: Uint8Array[] = [];
  const calls: Array<{ pair: string; path: string; method: string }> = [];
  const mutations: Array<{ pair: string; path: string; method: string }> = [];
  const native = {
    assertAdmitted: async () => {},
    async profile(account: Account) {
      const current = (await registry.snapshot()).accounts.find(
        (row) => row.accountRef === account.accountRef,
      );
      assert(current, 'Missing synthetic GitHub account');
      return {
        accountRef: account.accountRef,
        principalRef: account.principalRef,
        credentialGeneration: current.credentialGeneration,
        sessionEpoch: current.sessionEpoch,
        profile: profiles.get(account.accountRef),
      };
    },
    async withCredential<T>(account: Account, operation: (bytes: Uint8Array) => Promise<T>) {
      const lease = await lifecycle.lease(account.accountRef);
      try {
        assert.equal(lease.credentialGeneration, account.credentialGeneration);
        assert.equal(lease.sessionEpoch, account.sessionEpoch);
        assert.equal(lease.principalRef, account.principalRef);
        return await lifecycle.withLease(lease, async () => {
          const bytes = Uint8Array.from(Buffer.from(tokens.get(account.accountRef)!));
          buffers.push(bytes);
          try {
            return await operation(bytes);
          } finally {
            bytes.fill(0);
          }
        });
      } finally {
        lifecycle.releaseLease(lease);
      }
    },
  };
  const environment = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  let ambiguousPair: string | null = null;
  const states = new Map(pairs.map((pair) => [pair.label, 'in_progress']));
  const request = async (url: string, input: RequestInit) => {
    const parsed = new URL(url),
      headers = new Headers(input.headers);
    assert(
      ['https://api.github.com', 'https://github.com'].includes(parsed.origin),
      'Unexpected mock origin',
    );
    assert.equal(input.redirect, 'manual');
    assert.equal(input.credentials, 'omit');
    assert.equal(input.cache, 'no-store');
    assert.equal(input.referrerPolicy, 'no-referrer');
    const pair = pairs.find(
      (item) =>
        headers.get('authorization') ===
        (parsed.hostname === 'api.github.com'
          ? 'Bearer ' + tokens.get(item.githubRef)
          : 'Basic ' +
            Buffer.from('x-access-token:' + tokens.get(item.githubRef)).toString('base64')),
    );
    assert(pair, 'Credential must belong to exactly one synthetic pair');
    const method = input.method ?? 'GET';
    const event = { pair: pair.label, path: parsed.pathname, method };
    calls.push(event);
    const apiRoot = `/repos/owner-${pair.label}/project`;
    if (parsed.hostname === 'api.github.com') {
      if (parsed.pathname === '/user')
        return Response.json({ id: Number(pair.actorId), token: tokens.get(pair.githubRef) });
      assert(
        parsed.pathname === apiRoot || parsed.pathname.startsWith(apiRoot + '/'),
        'Cross-pair provider request',
      );
      if (parsed.pathname === apiRoot)
        return Response.json({
          id: Number(pair.repositoryId),
          owner: { id: Number(pair.ownerId) },
          token: tokens.get(pair.githubRef),
        });
      if (/\/actions\/runs\/[0-9]+$/.test(parsed.pathname))
        return Response.json({
          id: Number(pair.runId),
          run_number: 7,
          repository: { id: Number(pair.repositoryId) },
          status: states.get(pair.label),
          token: tokens.get(pair.githubRef),
        });
      if (parsed.pathname.endsWith('/cancel')) {
        mutations.push(event);
        states.set(pair.label, 'completed');
        return new Response(null, { status: 202 });
      }
      if (parsed.pathname.endsWith('/pages/builds')) {
        mutations.push(event);
        return Response.json(
          { status: 'queued', private: tokens.get(pair.githubRef) },
          { status: 201 },
        );
      }
      if (parsed.pathname.endsWith('/pages/deployments')) {
        const body = JSON.parse(String(input.body)) as {
          pages_build_version: string;
          oidc_token: string;
        };
        assert.equal(body.pages_build_version, pair.commit);
        assert(body.oidc_token === credentialMarkers[2], 'Incorrect synthetic OIDC credential');
        mutations.push(event);
        if (ambiguousPair === pair.label) {
          ambiguousPair = null;
          throw Error(tokens.get(pair.githubRef));
        }
        return Response.json({
          id: pair.commit,
          url: 'https://private.invalid/',
          token: tokens.get(pair.githubRef),
        });
      }
      if (parsed.pathname.endsWith('/pages'))
        return Response.json({ private: tokens.get(pair.githubRef) });
      throw Error('Unsupported mock provider endpoint');
    }
    assert(parsed.pathname.startsWith(`/owner-${pair.label}/project.git/`), 'Cross-pair Git path');
    const raw = await run(
      '/usr/bin/git',
      ['-c', 'http.receivepack=true', 'http-backend'],
      root,
      {
        ...environment,
        GIT_PROJECT_ROOT: join(root, 'mock-remotes'),
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: parsed.pathname,
        QUERY_STRING: parsed.search.slice(1),
        REQUEST_METHOD: method,
        CONTENT_TYPE: headers.get('content-type') ?? '',
        CONTENT_LENGTH: String((input.body as Uint8Array | undefined)?.byteLength ?? 0),
        REMOTE_USER: 'synthetic',
      },
      input.body ? Buffer.from(input.body as Uint8Array) : undefined,
    );
    const split = raw.indexOf('\r\n\r\n');
    assert(split >= 0, 'Invalid mock Git CGI response');
    const resultHeaders = new Headers();
    let status = 200;
    for (const line of raw.subarray(0, split).toString().split('\r\n')) {
      const colon = line.indexOf(':');
      if (line.startsWith('Status:'))
        status = Number(
          line
            .slice(colon + 1)
            .trim()
            .split(' ')[0],
        );
      else resultHeaders.set(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    return new Response(new Uint8Array(raw.subarray(split + 4)), {
      status,
      headers: resultHeaders,
    });
  };
  const locateRepository = async (id: string) => {
    const pair = pairs.find((item) => item.repositoryId === id);
    assert(pair, 'Unknown immutable repository');
    return { owner: 'owner-' + pair.label, repository: 'project' };
  };
  const provider = createHostGitHubProvider({ native, locateRepository, request });
  const resolver = createGitHubRepositoryResolver({
    registry,
    lifecycle,
    brokerRef: 'broker-test',
    provider,
    sessions: { invalidate() {}, async close() {} },
    gitExecutable: '/usr/bin/git',
    workspaces: async () =>
      pairs.map((pair) => ({
        workspaceRef: pair.workspaceRef,
        root: pair.workspace,
        repositories: [
          { repositoryRef: pair.repositoryRef, root: pair.repository, remoteName: 'origin' },
        ],
      })),
    authorize: async () => {},
  });
  for (const pair of pairs)
    await resolver.bind({
      workspaceRef: pair.workspaceRef,
      repositoryRef: pair.repositoryRef,
      accountRef: pair.githubRef,
    });
  const api = createHostGitHubOperationApi({
    registry,
    native,
    locateRepository,
    request,
    pages: {
      assertAdmitted: async () => {},
      async withDeployment<T>(
        selection: Selected,
        _artifact: string,
        commitSha: string,
        controls: { guard(): Promise<void> },
        operation: (artifact: {
          repositoryId: string;
          commitSha: string;
          artifactId: number;
          pagesBuildVersion: string;
          oidcToken: Uint8Array;
        }) => Promise<T>,
      ) {
        await controls.guard();
        const pair = pairs.find((item) => item.repositoryId === selection.repositoryId);
        assert(pair && pair.commit === commitSha, 'Artifact scope mismatch');
        const bytes = Uint8Array.from(Buffer.from(credentialMarkers[2]!));
        buffers.push(bytes);
        try {
          return await operation({
            repositoryId: pair.repositoryId,
            commitSha,
            artifactId: 99,
            pagesBuildVersion: commitSha,
            oidcToken: bytes,
          });
        } finally {
          bytes.fill(0);
        }
      },
    },
  });
  const epochs = new Map(pairs.map((pair) => [pair.sessionRef, 1]));
  const revoked = new Set<string>();
  const children = new Map(pairs.map((pair) => [pair.sessionRef, 'child-1-' + pair.sessionRef]));
  const watchers = new Set<{ caller: GitHubOperationCaller; notify(event: unknown): void }>();
  let confirmGate:
    | { entered: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> }
    | undefined;
  let oidcAllowed = true;
  const journal = {
    assertAdmitted: async () => {},
    atomic: <T>(operation: (state: Journal) => T) => journalStore.atomic(operation),
  };
  const downstreamDenials: Array<{ code: string; workspaceRef: string; repositoryRef: string }> =
    [];
  const brokerResolver = {
    withSelection<T>(
      input: { workspaceRef: string; repositoryRef: string },
      operation: (selection: Selected, signal: AbortSignal) => Promise<T>,
    ) {
      return resolver.withSelection(input, async (selection: Selected, signal: AbortSignal) => {
        try {
          return await operation(selection, signal);
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
          if (
            typeof code === 'string' &&
            [
              'OIDC_REQUIRED',
              'TARGET_MISMATCH',
              'PERMISSION_REQUIRED',
              'ELEVATION_REQUIRED',
            ].includes(code)
          )
            downstreamDenials.push({ code, ...input });
          throw error;
        }
      });
    },
  };
  const authorize = async (
    caller: GitHubOperationCaller,
    selection: Selected,
    command: GitHubOperationRequest,
  ) => {
    const pair = pairs.find((item) => item.sessionRef === caller.sessionRef);
    assert(pair && !revoked.has(pair.sessionRef), 'Revoked caller');
    assert.equal(caller.epoch, epochs.get(pair.sessionRef));
    assert.equal(selection.accountRef, pair.githubRef);
    assert.equal(selection.repositoryId, pair.repositoryId);
    assert(
      caller.callerRef === 'root-' + pair.sessionRef ||
        (caller.callerRef === children.get(pair.sessionRef) && !isGitHubWrite(command)),
      'Descendant write denied',
    );
    return {
      permissions: { metadata: 'read', contents: 'write', actions: 'write', pages: 'write' },
      elevatedPages: false,
      artifact: true,
      oidc: oidcAllowed,
    };
  };
  const host: GitHubHostConnection = {
    hello: async () => ({
      version: 1,
      capabilities: ['github-operations-v1'],
      installationRef: (await registry.snapshot()).installationRef,
      runtimeRef: 'matrix-github',
    }),
    resolveCaller: async (context) => {
      const pair = pairs.find((item) => item.sessionRef === context.sessionRef);
      assert(pair && !revoked.has(pair.sessionRef), 'Revoked caller');
      const stored = findSession(pair.sessionRef);
      assert(stored?.account?.mode === 'managed', 'Unknown durable relay session');
      assert.equal(context.workspaceRef, pair.workspaceRef);
      assert.equal(context.workspacePath, pair.repository);
      assert.equal(context.rootRef, 'root-' + pair.sessionRef);
      assert.equal(context.runtimeRef, 'matrix-runtime');
      assert(
        context.callerRef === context.rootRef ||
          context.callerRef === children.get(pair.sessionRef) ||
          context.callerRef === 'reviewer-' + pair.sessionRef,
        'Unknown descendant',
      );
      return {
        callerRef: context.callerRef,
        sessionRef: pair.sessionRef,
        workspaceRef: pair.workspaceRef,
        repositoryRef: pair.repositoryRef,
        epoch: epochs.get(pair.sessionRef)!,
      };
    },
    broker: (caller) =>
      createGitHubOperationBroker({ resolver: brokerResolver, api, journal, caller, authorize }),
    confirmWrite: async () => {
      const held = confirmGate;
      if (held) {
        held.entered.resolve();
        await held.release.promise;
      }
      return true;
    },
    authorizeDescendant: async (_context, caller, command) =>
      caller.callerRef === children.get(caller.sessionRef) && !isGitHubWrite(command),
    watch: (caller, notify) => {
      const record = { caller, notify };
      watchers.add(record);
      return () => {
        watchers.delete(record);
      };
    },
  };
  const context = (pair: Pair, callerRef = 'root-' + pair.sessionRef): GitHubCallerContext => ({
    sessionRef: pair.sessionRef,
    workspaceRef: pair.workspaceRef,
    workspacePath: pair.repository,
    callerRef,
    rootRef: 'root-' + pair.sessionRef,
    runtimeRef: 'matrix-runtime',
    turnRef: 'matrix-turn',
  });
  const invalidate = (pair: Pair, kind: 'revoked' | 'selectionChanged') => {
    const before = epochs.get(pair.sessionRef)!;
    epochs.set(pair.sessionRef, before + 1);
    for (const watcher of watchers)
      if (watcher.caller.sessionRef === pair.sessionRef)
        watcher.notify({ ...watcher.caller, kind });
  };
  return {
    host,
    resolver,
    calls,
    mutations,
    buffers,
    downstreamDenials,
    journalFile,
    context,
    setOidc(value: boolean) {
      oidcAllowed = value;
    },
    ambiguousNext(pair: Pair) {
      ambiguousPair = pair.label;
    },
    holdConfirmation() {
      const held = { entered: deferred<void>(), release: deferred<void>() };
      confirmGate = held;
      return {
        entered: held.entered.promise,
        release() {
          held.release.resolve();
          if (confirmGate === held) confirmGate = undefined;
        },
      };
    },
    takeover(pair: Pair) {
      invalidate(pair, 'selectionChanged');
      children.set(pair.sessionRef, 'child-2-' + pair.sessionRef);
    },
    revoke(pair: Pair) {
      revoked.add(pair.sessionRef);
      invalidate(pair, 'revoked');
    },
    restartJournal() {
      journalStore = new JsonStore<Journal>(journalFile);
    },
    get listenerCount() {
      return watchers.size;
    },
    async transfer(pair: Pair) {
      const phases: string[] = [];
      const transfer = createHostGitHttpsTransfer({
        registry,
        native,
        resolver,
        selection: async () => ({
          workspaceRef: pair.workspaceRef,
          repositoryRef: pair.repositoryRef,
        }),
        authorize: async (selection: Selected) => {
          assert.equal(selection.accountRef, pair.githubRef);
        },
        locateRepository,
        gitExecutable: '/usr/bin/git',
        request,
        isolation: {
          assertAdmitted: async () => {},
          async withRepository<T>(
            selection: Selected,
            operation: (lease: {
              objectDirectory: string;
              scratchDirectory: string;
              publish(): Promise<void>;
              recordPush(command: unknown, phase: string): Promise<void>;
            }) => Promise<T>,
          ) {
            assert.equal(selection.repositoryId, pair.repositoryId);
            const scratch = join(root, 'transfer-' + pair.label);
            await mkdir(scratch, { mode: 0o700 });
            return operation({
              objectDirectory: join(pair.repository, '.git/objects'),
              scratchDirectory: scratch,
              publish: async () => {
                throw Error('Push must not publish locally');
              },
              recordPush: async (_command: unknown, phase: string) => {
                if (phase === 'dispatching')
                  assert(!phases.includes('dispatching'), 'Duplicate push');
                phases.push(phase);
              },
            });
          },
        },
      });
      const result = await transfer.transfer({
        operation: 'push',
        ref: 'refs/heads/main',
        oid: pair.commit,
        expectedOid: pair.baseline,
      });
      clean(JSON.stringify(result), 'Git transfer receipt');
      assert.equal(result.outcome, 'confirmed');
      assert.deepEqual(phases, ['dispatching', 'confirmed']);
      return result;
    },
  };
}
