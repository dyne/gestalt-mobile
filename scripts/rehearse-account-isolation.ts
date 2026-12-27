/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AccountRuntime } from '../src/server/platform/accounts/account-runtime.js';
import { ScopedGitHubOperations } from '../src/server/platform/accounts/github-host.js';
import { migrate } from '../src/server/platform/persistence/migrate.js';
import { SqliteSessionRepository } from '../src/server/platform/persistence/sqlite-session-repository.js';
import { SqliteWorkspaceLifecycle } from '../src/server/platform/persistence/sqlite-workspace-lifecycle.js';
import {
  SqliteTransportDiagnostics,
  readTransportDiagnostics,
} from '../src/server/platform/persistence/sqlite-transport-diagnostics.js';
import { RelaySession } from '../src/server/features/sessions/model/relay-session.js';
import { createSessionAccountChoices } from '../src/server/features/sessions/account-choice/use-case.js';
import { CodexAllowanceReader } from '../src/server/platform/codex/codex-allowance.js';
import { CodexAutoReset } from '../src/server/features/catalog/application/codex-auto-reset.js';
import { SqliteCodexResetStore } from '../src/server/platform/persistence/sqlite-codex-reset-store.js';
import { signedRepository } from './account-isolation/signing.js';
import { runtimeFixture } from './account-isolation/runtime.js';
import { githubFixture, type Pair } from './account-isolation/github.js';
import {
  bounded,
  clean,
  credentialMarkers,
  safeFailure,
  scanScratch,
  sha256,
  sourceCandidate,
  type Lifecycle,
  type Registry,
} from './account-isolation/primitives.js';
import type { AppServer } from '../src/server/platform/codex/session-runtime.js';
import type { GitHubOperationRequest } from '../src/shared/contracts/github-operation.js';

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  workspace = dirname(mobile);
const manager = join(workspace, 'gestalt'),
  agents = join(workspace, 'gestalt-agents');
const option = process.argv.indexOf('--evidence-dir');
assert(option >= 0 && process.argv[option + 1], '--evidence-dir ABS is required');
const evidence = resolve(process.argv[option + 1]!);
assert(evidence.startsWith(join(workspace, 'tmp') + '/'), 'Evidence must be workspace scratch');
const root = join(evidence, 'isolation-' + randomUUID());
await mkdir(root, { recursive: true, mode: 0o700 });
const load = (path: string) => import(pathToFileURL(join(manager, path)).href);
const observations: Array<{ name: string; observedAt: string; status: string; failure?: string }> =
  [];
async function check(name: string, operation: () => Promise<void>) {
  try {
    await operation();
    observations.push({ name, observedAt: new Date().toISOString(), status: 'passed' });
  } catch (error) {
    observations.push({
      name,
      observedAt: new Date().toISOString(),
      status: 'failed',
      failure: safeFailure(error),
    });
    throw error;
  }
}
const command = (
  operation: GitHubOperationRequest['operation'],
  id: string,
  parameters?: GitHubOperationRequest['parameters'],
): GitHubOperationRequest => ({
  requestRef: randomUUID(),
  operation,
  target: {
    id,
    ...(['actions.run.read', 'actions.run.cancel'].includes(operation) ? { number: 7 } : {}),
  },
  ...(parameters ? { parameters } : {}),
});
const environment = {
  HOME: root,
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const source: Record<string, unknown> = {};
const keys: Array<Awaited<ReturnType<typeof signedRepository>>> = [];
let registry: Registry | undefined;
let runtime: Awaited<ReturnType<typeof runtimeFixture>> | undefined;
let github: Awaited<ReturnType<typeof githubFixture>> | undefined;
let database: DatabaseSync | undefined;
let service = new ScopedGitHubOperations();
const processes: AppServer[] = [];
let failure: string | null = null;
const failures: Array<{ phase: string; failure: string }> = [];
const approvedSecretFiles = new Set<string>();
const requestTrace = new AsyncLocalStorage<string>();
const registryContention: Array<{
  method: string;
  code: string;
  observedAt: string;
  requestRef: string | null;
}> = [];
let stressSummary: { executed: number; confirmed: number; denied: number } | null = null;
const diagnosticLimitations: Array<{ actualReason: string; observed: unknown; source: string }> =
  [];
function retainFailure(phase: string, error: unknown) {
  const text = safeFailure(error);
  failure ??= text;
  if (failures.some((item) => item.failure === text)) return;
  const observed = observations.find((item) => item.status === 'failed' && item.failure === text);
  failures.push({ phase: observed?.name ?? phase, failure: text });
  if (!observed)
    observations.push({
      name: phase,
      status: 'failed',
      observedAt: new Date().toISOString(),
      failure: text,
    });
}
try {
  await check('exact current sources and production owner build are recorded', async () => {
    for (const [name, path] of [
      ['manager', manager],
      ['agents', agents],
      ['mobile', mobile],
    ]) {
      source[name!] = sourceCandidate(path!, environment);
    }
  });
  const { openPrivateAccountRegistry } = await load('src/cli/accounts/registry.ts');
  const { createAccountLifecycle } = await load('src/cli/accounts/lifecycle.ts');
  const { SyntheticLifecycleVault } = await load(
    'tests/fixtures/account-management/lifecycle-vault.mjs',
  );
  const { applyGitIdentity } = await load('src/cli/runtime/git-identity.mjs');
  const signing = await Promise.allSettled(
    ['a', 'b'].map(async (label) => {
      const result = await signedRepository(root, label, applyGitIdentity);
      keys.push(result);
      return result;
    }),
  );
  for (const result of signing) if (result.status === 'rejected') throw result.reason;
  assert.equal(keys.length, 2);
  keys.sort((a, b) => a.label.localeCompare(b.label));
  await check(
    'two independent disposable OpenPGP keys sign Jaromil author and committer objects',
    async () => {
      assert.notEqual(keys[0]!.fingerprint, keys[1]!.fingerprint);
      await writeFile(
        join(root, 'signatures.json'),
        JSON.stringify(
          keys.map((key) => ({
            label: key.label,
            fingerprint: key.fingerprint,
            commit: key.commit,
            baseline: key.baseline,
            publicKey: key.publicKey,
            signingAgent: key.agentScan,
            author: 'Jaromil <jaromil@dyne.org>',
            committer: 'Jaromil <jaromil@dyne.org>',
          })),
          null,
          2,
        ),
      );
    },
  );
  const actualRegistry = await openPrivateAccountRegistry({
    directory: join(root, 'private-registry'),
    workspaceRoots: keys.map((key) => key.workspace),
    sharedHomes: [],
  });
  registry = new Proxy(actualRegistry, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        try {
          return await Reflect.apply(value, target, args);
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'REGISTRY_BUSY'
          )
            registryContention.push({
              method: String(key),
              code: error.code,
              observedAt: new Date().toISOString(),
              requestRef: requestTrace.getStore() ?? null,
            });
          throw error;
        }
      };
    },
  });
  const installationRef = (await registry!.snapshot()).installationRef;
  const vault = await new SyntheticLifecycleVault(
    join(root, 'private-vault/state.json'),
  ).initialize(installationRef);
  approvedSecretFiles.add(vault.file);
  const events: Array<{ kind: string; accountRef: string }> = [];
  const sessions = {
    invalidate(accountRef: string) {
      events.push({ kind: 'invalidate', accountRef });
    },
    async close(accountRef: string) {
      events.push({ kind: 'close', accountRef });
    },
  };
  const lifecycle = createAccountLifecycle(registry, vault, 'broker-test', sessions) as Lifecycle;
  const codexRefs: string[] = [],
    githubRefs: string[] = [];
  for (const key of keys) {
    codexRefs.push(
      (
        await lifecycle.enroll({
          principalRef: 'codex-' + key.label,
          kind: 'codex',
          label: 'Codex ' + key.label,
        })
      ).accountRef,
    );
    githubRefs.push(
      (
        await lifecycle.enroll({
          principalRef: 'github-' + key.label,
          kind: 'github',
          label: 'GitHub ' + key.label,
        })
      ).accountRef,
    );
  }
  const pairs: Pair[] = keys.map((key, index) => ({
    ...key,
    githubRef: githubRefs[index]!,
    sessionRef: 'session-' + key.label,
    workspaceRef: 'workspace-' + key.label,
    repositoryRef: 'repository-' + key.label,
    actorId: String(101 + index),
    ownerId: String(201 + index),
    repositoryId: String(301 + index),
    runId: String(501 + index),
  }));
  runtime = await runtimeFixture(root, manager, registry!, lifecycle);
  database = new DatabaseSync(join(root, 'relay.sqlite'));
  migrate(database);
  let repository = new SqliteSessionRepository(database, new SqliteWorkspaceLifecycle(database));
  for (const [index, pair] of pairs.entries()) {
    const binding = await runtime.reserve(
      {
        workspaceRef: pair.workspaceRef,
        workspacePath: pair.repository,
        sessionRef: pair.sessionRef,
        sourceSessionRef: null,
      },
      codexRefs[index]!,
    );
    repository.save(
      RelaySession.create({
        id: pair.sessionRef,
        workspaceId: pair.workspaceRef,
        workspacePath: pair.repository,
        provider: 'codex',
        profile: 'default',
        sandbox: 'workspace-write',
        approvalPolicy: 'never',
        effectiveSkillSelection: { skills: [] },
        account: { mode: 'managed', binding },
        now: new Date().toISOString(),
      }).bindThread('thread-' + binding.principalRef, new Date().toISOString()).snapshot,
    );
  }
  const before = pairs.map((pair) => repository.find(pair.sessionRef)!);
  let legacyLaunches = 0;
  let accountRuntime = new AccountRuntime(
    repository,
    () => {
      legacyLaunches++;
      throw Error('Legacy fallback forbidden');
    },
    join(root, 'private-registry/configured'),
    runtime.accountHost,
  );
  github = await githubFixture(root, manager, registry!, lifecycle, pairs, (id) =>
    repository.find(id),
  );
  await check(
    'current agent profiles remain public instructions under the enforced host boundaries',
    async () => {
      const profileModule = await import(
        pathToFileURL(join(agents, 'plugins/gestalt/skills/org-plan/scripts/org-plan-profiles.mjs'))
          .href
      );
      const profileRoot = join(root, 'isolated-agent-profiles');
      await profileModule.prepareProfiles(
        'prepare-executor',
        ['--agents-dir', profileRoot, '--model', 'gpt-6.1-sol', '--reasoning-effort', 'medium'],
        { environment: { HOME: root, CODEX_HOME: join(root, 'profile-home') } },
      );
      const profile = await readFile(join(profileRoot, 'org-plan-executor.toml'));
      clean(profile, 'generated agent profile');
      assert(profile.toString().includes('authorized host commits'));
      await writeFile(
        join(root, 'agent-source.json'),
        JSON.stringify(
          {
            profileSha256: sha256(profile),
            helperPath: profileRoot,
            guidanceSha256: sha256(
              await readFile(join(agents, 'plugins/gestalt/skills/context-mode/SKILL.md')),
            ),
            nativeOwnerHelperSha256: runtime!.helperHash,
          },
          null,
          2,
        ),
      );
    },
  );
  await check(
    'simultaneous A/B launches traverse real manager proxy and relay runtime with separate clean process trees',
    async () => {
      processes.push(
        ...(await Promise.all(
          before.map((session) =>
            accountRuntime.launch({ session, profile: 'default', cwd: session.workspacePath }),
          ),
        )),
      );
      const results = await Promise.all(
        processes.map(async (process, index) => {
          await process.rpc.request('initialize', {
            clientInfo: { name: 'account-isolation', version: '1' },
            capabilities: {},
          });
          return process.rpc.request('thread/resume', { threadId: before[index]!.threadId });
        }),
      );
      for (const [index, value] of results.entries()) {
        clean(JSON.stringify(value), 'model-facing runtime result');
        const observed = value as {
          thread: { id: string };
          synthetic: {
            identity: { accountRef: string; principalRef: string };
            home: string;
            ambient: boolean;
          };
        };
        const account = before[index]!.account;
        assert(account?.mode === 'managed');
        assert.equal(observed.thread.id, before[index]!.threadId);
        assert.equal(observed.synthetic.identity.accountRef, account.binding.accountRef);
        assert.equal(observed.synthetic.identity.principalRef, account.binding.principalRef);
        assert.equal(observed.synthetic.ambient, false);
        const prepared = runtime!.prepares.findLast(
          (item) => item.binding.sessionRef === before[index]!.id,
        );
        assert.equal(observed.synthetic.home, prepared?.environment.CODEX_HOME);
      }
      const processScan = await runtime!.scanProcesses();
      assert.equal(
        processScan.length,
        2,
        'Both native engines must still be alive for process scans',
      );
      await writeFile(join(root, 'owned-process-scan.json'), JSON.stringify(processScan, null, 2));
      const active = runtime!.prepares.filter((item) =>
        item.binding.sessionRef.startsWith('session-'),
      );
      assert.equal(new Set(active.map((item) => item.environment.CODEX_HOME)).size, active.length);
      assert.equal(legacyLaunches, 0);
    },
  );
  await check(
    'mock HTTPS pushes use real pack plumbing and retain both native signatures despite hostile Git config',
    async () => {
      await Promise.all(pairs.map((pair) => github!.transfer(pair)));
      for (const [index, pair] of pairs.entries()) {
        const actual = (
          await keys[index]!.git(['--git-dir=' + pair.remote, 'rev-parse', 'refs/heads/main'])
        )
          .toString()
          .trim();
        assert.equal(actual, pair.commit);
        await keys[index]!.git([
          '--git-dir=' + pair.remote,
          '-c',
          'gpg.program=/usr/bin/gpg',
          'verify-commit',
          '--raw',
          pair.commit,
        ]);
        assert.deepEqual(
          await readFile(join(pair.repository, '.git/config')),
          keys[index]!.configBefore,
        );
      }
    },
  );
  await check(
    'concurrent scoped Actions and mock Pages dispatch stay with each immutable actor/repository pair',
    async () => {
      for (const operation of [
        'actions.run.read',
        'actions.run.cancel',
        'pages.build.request',
        'pages.publish',
      ] as const) {
        const results = await Promise.all(
          pairs.map((pair) =>
            service.execute(
              github!.host,
              github!.context(pair),
              () => true,
              command(
                operation,
                operation.startsWith('actions') ? pair.runId : pair.repositoryId,
                operation === 'pages.publish'
                  ? { artifactRef: randomUUID(), commitSha: pair.commit }
                  : undefined,
              ),
            ),
          ),
        );
        for (const result of results) {
          assert.equal('outcome' in result && result.outcome, 'confirmed');
          clean(JSON.stringify(result), 'operation result');
        }
      }
      assert(
        pairs.every((pair) => github!.mutations.some((mutation) => mutation.pair === pair.label)),
      );
      assert.equal(github!.listenerCount, 0);
    },
  );
  await check(
    'missing OIDC, elevated Pages, wrong target and forged scopes deny before mutations',
    async () => {
      const pair = pairs[0]!,
        count = github!.mutations.length;
      github!.setOidc(false);
      const request = command('pages.publish', pair.repositoryId, {
        artifactRef: randomUUID(),
        commitSha: pair.commit,
      });
      const denied = await service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        request,
      );
      assert('error' in denied && ['OIDC_REQUIRED', 'MAPPING_INVALID'].includes(denied.error));
      assert(github!.downstreamDenials.some((item) => item.code === 'OIDC_REQUIRED'));
      const repeated = await service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        request,
      );
      assert.deepEqual(repeated, denied);
      if (denied.error === 'MAPPING_INVALID')
        diagnosticLimitations.push({
          actualReason: 'OIDC_REQUIRED',
          observed: denied,
          source:
            'M src/cli/accounts/github-repositories.ts safe() masks downstream broker denial; terminal review against L9.2',
        });
      github!.setOidc(true);
      const elevation = await service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        command('pages.config.update', pair.repositoryId),
      );
      assert('error' in elevation);
      const wrongTarget = await service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        command('actions.run.read', pairs[1]!.runId),
      );
      assert(
        'error' in wrongTarget &&
          ['TARGET_MISMATCH', 'MAPPING_INVALID'].includes(wrongTarget.error),
      );
      assert(github!.downstreamDenials.some((item) => item.code === 'TARGET_MISMATCH'));
      if (wrongTarget.error === 'MAPPING_INVALID')
        diagnosticLimitations.push({
          actualReason: 'TARGET_MISMATCH',
          observed: wrongTarget,
          source:
            'M src/cli/accounts/github-repositories.ts safe() masks downstream target denial; terminal review against L9.2',
        });
      const forged = await service.execute(github!.host, github!.context(pair), () => true, {
        ...command('pages.read', pair.repositoryId),
        accountRef: pairs[1]!.githubRef,
      });
      assert.deepEqual(forged, { error: 'REQUEST_INVALID' });
      assert.equal(github!.mutations.length, count);
    },
  );
  await check('unknown Pages outcomes survive broker restart without replay', async () => {
    const pair = pairs[0]!,
      request = command('pages.publish', pair.repositoryId, {
        artifactRef: randomUUID(),
        commitSha: pair.commit,
      });
    github!.ambiguousNext(pair);
    const first = await service.execute(github!.host, github!.context(pair), () => true, request);
    assert.equal('outcome' in first && first.outcome, 'unknown');
    const count = github!.mutations.length;
    service.close();
    service = new ScopedGitHubOperations();
    github!.restartJournal();
    const again = await service.execute(github!.host, github!.context(pair), () => true, request);
    assert.equal('outcome' in again && again.outcome, 'unknown');
    assert.equal(github!.mutations.length, count);
  });
  await check(
    'quota exhaustion offers waiting without rebinding, replay or automatic account rotation',
    async () => {
      await registry!.setDefault('codex', codexRefs[1]!);
      await registry!.setDefault('github', githubRefs[1]!);
      const scopes = await Promise.all(
        before.map((session) => accountRuntime.allowanceScope(session)),
      );
      assert.notEqual(scopes[0]!.key, scopes[1]!.key);
      assert.deepEqual(
        (await Promise.all(scopes.map((scope) => scope.read()))).map(
          (value) => value.weeklyRemainingPercent,
        ),
        [0, 35],
      );
      const reader = new CodexAllowanceReader(
        root,
        () => {
          throw Error('Ambient usage launch forbidden');
        },
        5000,
        undefined,
        (session) => accountRuntime.allowanceScope(session),
      );
      for (let round = 0; round < 2; round++) {
        assert.deepEqual(
          (await Promise.all(before.map((session) => reader.read(session)))).map(
            (value) => value.weeklyRemainingPercent,
          ),
          [0, 35],
        );
      }
      const resetStore = new SqliteCodexResetStore(join(root, 'reset-ledger'));
      const autoReset = new CodexAutoReset(resetStore, randomUUID);
      for (const session of before) {
        const principal = await accountRuntime.resetPrincipal(session);
        resetStore.setEnabled(true, principal);
        const account = accountRuntime.weeklyResetAccount(session, () => true);
        assert(account, 'Managed quota account must be scoped');
        assert.equal(await autoReset.blocked(account), false);
        assert.deepEqual(resetStore.status(principal).resets, []);
      }
      const choices = createSessionAccountChoices({
        find: (id) => repository.find(id),
        failure: () => ({ code: 'usageLimitExceeded', turnId: 'limit-turn' }),
      });
      for (const pair of pairs) {
        const choice = await choices.read(pair.sessionRef);
        assert.equal(choice.limited, true);
        assert.equal(choice.pinned?.managed, true);
        assert.deepEqual(choice.accounts, []);
        await assert.rejects(
          () =>
            choices.create({
              sessionId: 'independent-' + pair.label,
              workspaceId: pair.workspaceRef,
              workspacePath: pair.repository,
              provider: 'codex',
              selection: { accountRef: codexRefs[1]! },
              independent: {
                sourceSessionId: pair.sessionRef,
                episodeRef: choice.episodeRef!,
                confirmed: true,
              },
            }),
          /INDEPENDENT_SESSION_DENIED/,
        );
      }
      assert.deepEqual(
        pairs.map((pair) => repository.find(pair.sessionRef)?.account),
        before.map((session) => session.account),
      );
      assert.equal(legacyLaunches, 0);
    },
  );
  await check(
    'child takeover retains the parent Codex principal and invalidates queued old scope grants',
    async () => {
      const pair = pairs[0]!,
        count = github!.mutations.length;
      const oldChild = github!.context(pair, 'child-1-' + pair.sessionRef);
      const childRead = await service.execute(
        github!.host,
        oldChild,
        () => true,
        command('pages.read', pair.repositoryId),
      );
      assert.equal('outcome' in childRead && childRead.outcome, 'confirmed');
      const held = github!.holdConfirmation();
      const queued = service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        command('pages.build.request', pair.repositoryId),
      );
      try {
        await bounded(held.entered, 'Queued confirmation did not arrive');
        github!.takeover(pair);
      } finally {
        held.release();
      }
      const rejected = await bounded(queued, 'Cancelled confirmation did not settle');
      assert('error' in rejected);
      assert.equal(github!.mutations.length, count);
      assert(
        'error' in
          (await service.execute(
            github!.host,
            oldChild,
            () => true,
            command('pages.read', pair.repositoryId),
          )),
      );
      const currentChild = github!.context(pair, 'child-2-' + pair.sessionRef);
      assert.equal(
        'outcome' in
          (await service.execute(
            github!.host,
            currentChild,
            () => true,
            command('pages.read', pair.repositoryId),
          )),
        true,
      );
      assert(
        'error' in
          (await service.execute(
            github!.host,
            currentChild,
            () => true,
            command('pages.build.request', pair.repositoryId),
          )),
      );
      const inherited = await runtime!.reserve(
        {
          workspaceRef: pair.workspaceRef,
          workspacePath: pair.repository,
          sessionRef: 'child-session-a',
          sourceSessionRef: pair.sessionRef,
        },
        codexRefs[0]!,
        ['fork', before[0]!.threadId!],
      );
      assert.equal(inherited.accountRef, codexRefs[0]);
      assert.equal(
        inherited.principalRef,
        before[0]!.account?.mode === 'managed'
          ? before[0]!.account.binding.principalRef
          : 'invalid',
      );
      await runtime!.denied(
        {
          workspaceRef: pair.workspaceRef,
          workspacePath: pair.repository,
          sessionRef: 'foreign-child-a',
          sourceSessionRef: pair.sessionRef,
        },
        codexRefs[1]!,
        ['fork', before[0]!.threadId!],
      );
      assert.equal(github!.listenerCount, 0);
    },
  );
  await check(
    'malicious workspace flags and unsupported native admission fail before process preparation',
    async () => {
      const pair = pairs[0]!,
        scope = {
          workspaceRef: pair.workspaceRef,
          workspacePath: pair.repository,
          sessionRef: pair.sessionRef,
          sourceSessionRef: null,
        };
      for (const args of [
        ['exec', '--yolo'],
        ['exec', '--sandbox=danger-full-access'],
        ['exec', '-c', 'hooks=true'],
      ])
        await runtime!.denied(scope, codexRefs[0]!, args);
      runtime!.setAdmitted(false);
      try {
        await runtime!.denied(scope, codexRefs[0]!, ['exec']);
      } finally {
        runtime!.setAdmitted(true);
      }
    },
  );
  await check(
    '24 simultaneous scoped reads stay isolated including bounded registry-contention denial',
    async () => {
      const mutationCount = github!.mutations.length;
      const results = await bounded(
        Promise.all(
          Array.from({ length: 24 }, (_, index) => {
            const pair = pairs[index % 2]!;
            const request = command('pages.read', pair.repositoryId);
            return requestTrace.run(request.requestRef, async () => ({
              requestRef: request.requestRef,
              pair: pair.label,
              result: await service.execute(
                github!.host,
                github!.context(pair),
                () => true,
                request,
              ),
            }));
          }),
        ),
        'Stress reads did not settle',
        120000,
      );
      assert.equal(results.length, 24);
      await writeFile(
        join(root, 'stress-results.json'),
        JSON.stringify({ results, registryContention }, null, 2),
      );
      for (const entry of results) {
        if ('outcome' in entry.result && entry.result.outcome === 'confirmed') continue;
        assert(
          'error' in entry.result &&
            ['ACCESS_UNVERIFIED', 'MAPPING_INVALID'].includes(entry.result.error),
        );
        assert(
          registryContention.some(
            (event) => event.requestRef === entry.requestRef && event.code === 'REGISTRY_BUSY',
          ),
          'A stress denial must have direct per-request registry contention evidence',
        );
      }
      const confirmed = results.filter(
        (entry) => 'outcome' in entry.result && entry.result.outcome === 'confirmed',
      ).length;
      assert(confirmed > 0, 'Stress must execute successful operations too');
      stressSummary = { executed: results.length, confirmed, denied: results.length - confirmed };
      assert.equal(github!.mutations.length, mutationCount);
      assert.equal(github!.listenerCount, 0);
    },
  );
  await Promise.all(processes.splice(0).map((process) => process.closeAndWait!()));
  await check(
    'removal cancels queued work and restart cannot resurrect a stale account or relay binding',
    async () => {
      const pair = pairs[1]!,
        count = github!.mutations.length,
        held = github!.holdConfirmation();
      const queued = service.execute(
        github!.host,
        github!.context(pair),
        () => true,
        command('pages.build.request', pair.repositoryId),
      );
      try {
        await bounded(held.entered, 'Removal confirmation did not arrive');
        github!.revoke(pair);
        repository.remove(pair.sessionRef);
        await lifecycle.invalidateAccount(pair.githubRef, 'forget');
        await lifecycle.invalidateAccount(codexRefs[1]!, 'forget');
        await runtime!.revoke(pair.sessionRef);
      } finally {
        held.release();
      }
      assert('error' in (await bounded(queued, 'Removed operation did not settle')));
      assert.equal(github!.mutations.length, count);
      assert.equal(github!.listenerCount, 0);
      service.close();
      service = new ScopedGitHubOperations();
      github!.restartJournal();
      runtime!.restartBindings();
      database!.close();
      database = new DatabaseSync(join(root, 'relay.sqlite'));
      migrate(database);
      repository = new SqliteSessionRepository(database, new SqliteWorkspaceLifecycle(database));
      accountRuntime = new AccountRuntime(
        repository,
        () => {
          legacyLaunches++;
          throw Error('Legacy fallback forbidden');
        },
        join(root, 'private-registry/configured'),
        runtime!.accountHost,
      );
      assert.equal(repository.find(pair.sessionRef), null);
      await assert.rejects(() =>
        accountRuntime.launch({ session: before[1]!, profile: 'default', cwd: pair.repository }),
      );
      assert(
        'error' in
          (await service.execute(
            github!.host,
            github!.context(pair),
            () => true,
            command('pages.read', pair.repositoryId),
          )),
      );
      const healthy = repository.find(pairs[0]!.sessionRef)!;
      assert.deepEqual(healthy.account, before[0]!.account);
      assert.equal(healthy.threadId, before[0]!.threadId);
      assert.equal(
        'outcome' in
          (await service.execute(
            github!.host,
            github!.context(pairs[0]!),
            () => true,
            command('pages.read', pairs[0]!.repositoryId),
          )),
        true,
      );
      assert.equal(legacyLaunches, 0);
    },
  );
  await check(
    'diagnostic bundles, protocol receipts, process environments and scratch have no escaped credentials',
    async () => {
      const transport = new SqliteTransportDiagnostics(database!);
      transport.record(pairs[0]!.sessionRef, {
        kind: 'history',
        durationMs: 1,
        status: 200,
        count: 1,
        token: credentialMarkers[0],
      } as Parameters<typeof transport.record>[1]);
      const bundle = {
        diagnostic: await github!.resolver.diagnose({
          workspaceRef: pairs[0]!.workspaceRef,
          repositoryRef: pairs[0]!.repositoryRef,
        }),
        transport: readTransportDiagnostics(database!, pairs[0]!.sessionRef),
        publicAccounts: await registry!.snapshot(),
        events,
        source,
        calls: github!.calls,
        mutations: github!.mutations,
        downstreamDenials: github!.downstreamDenials,
        diagnosticLimitations,
        registryContention,
        stressSummary,
      };
      clean(JSON.stringify(bundle), 'diagnostic bundle');
      assert(
        github!.buffers.every((bytes) => bytes.every((byte) => byte === 0)),
        'Credential buffers must be zeroed',
      );
      await writeFile(join(root, 'diagnostic-bundle.json'), JSON.stringify(bundle, null, 2));
      await runtime!.close();
      for (const key of keys) await key.destroy();
    },
  );
} catch (error) {
  retainFailure('fixture setup', error);
} finally {
  service.close();
  for (const process of processes) {
    try {
      await process.closeAndWait?.();
    } catch (error) {
      retainFailure('managed process cleanup', error);
    }
  }
  try {
    await runtime?.close();
  } catch (error) {
    retainFailure('native ownership cleanup', error);
  }
  for (const key of keys) {
    try {
      await key.destroy();
    } catch (error) {
      retainFailure('signing key cleanup', error);
    }
  }
  try {
    database?.close();
  } catch (error) {
    retainFailure('SQLite cleanup', error);
  }
  try {
    await registry?.close();
  } catch (error) {
    retainFailure('registry cleanup', error);
  }
  try {
    await check('post-cleanup scratch and unchanged source fingerprints are scanned', async () => {
      const scan = await scanScratch(root, approvedSecretFiles);
      assert.equal(scan.filter((item) => item.secretFixture).length, approvedSecretFiles.size);
      await writeFile(join(root, 'scratch-scan.json'), JSON.stringify(scan, null, 2));
      for (const [name, path] of [
        ['manager', manager],
        ['agents', agents],
        ['mobile', mobile],
      ])
        assert.deepEqual(
          sourceCandidate(path!, environment),
          source[name!],
          'Source changed during matrix execution',
        );
    });
  } catch (error) {
    retainFailure('post-cleanup scan', error);
  }
  const report = {
    observedAt: new Date().toISOString(),
    source,
    platform: process.platform,
    node: process.version,
    root,
    observations,
    failure,
    failures,
    diagnosticLimitations,
    registryContention,
    stressSummary,
    completeness: failure ? 'partial' : 'complete',
    limitations: [
      'Positive native/storage admission is synthetic. Production manager/relay rules and native Linux processes/Git/OpenPGP execute, but same-user secret isolation is unproven and stock managed mode remains disabled.',
      'All HTTPS/Actions/Pages endpoints are private request callbacks. Smart HTTP uses local git-http-backend; no external socket, push, workflow or deployment is performed. OIDC/artifact verification is synthetic.',
      'Disposable signing keys are generated for Jaromil author/committer, used only in fixture repositories, then destroyed. Public keys and signed objects remain for independent verification.',
      'Protected signing-agent environments may be unreadable. Their exact allowlisted launch inputs and observed argv are scanned; EACCES/EPERM remains an explicit coverage gap. Engine and native ownership-parent environment scans remain strict.',
      'Approved synthetic vault storage alone may contain its intentional secret marker. Scratch/output/diagnostics scans exclude that one designated fixture file and report it explicitly.',
      'Browser evidence is a separate required suite. Native macOS/Windows, live-provider, protected-vault and installed-adoption gates remain open.',
    ],
  };
  clean(JSON.stringify(report), 'matrix report');
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      passed: observations.filter((item) => item.status === 'passed').length,
      failed: observations.filter((item) => item.status === 'failed').length,
      report: join(root, 'report.json'),
      ...(failure ? { failure } : {}),
    }),
  );
  if (failure) process.exitCode = 1;
}
