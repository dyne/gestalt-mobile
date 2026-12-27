/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { migrate } from '../src/server/platform/persistence/migrate.js';
import { SqliteSessionRepository } from '../src/server/platform/persistence/sqlite-session-repository.js';
import { RelaySession } from '../src/server/features/sessions/model/relay-session.js';
import type { SessionAccount } from '../src/server/features/sessions/model/account-binding.js';
import { AccountRuntime } from '../src/server/platform/accounts/account-runtime.js';
import {
  checkAuthorizationHostname,
  SqliteAuthorizationStore,
} from '../src/server/platform/auth/sqlite-authorization-store.js';
import { SqliteWorkspaceLifecycle } from '../src/server/platform/persistence/sqlite-workspace-lifecycle.js';
import type { AccountHostConnection } from '../src/server/platform/accounts/account-host.js';

// Deliberately separate from npm test: this cross-repository rehearsal requires
// all three source histories and retains its exact archives and evidence.
const mobile = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspace = dirname(mobile);
const manager = join(workspace, 'gestalt');
const agents = join(workspace, 'gestalt-agents');
const option = process.argv.indexOf('--evidence-dir');
assert(option >= 0 && process.argv[option + 1], '--evidence-dir ABS is required');
const evidence = resolve(process.argv[option + 1]!);
assert(evidence.startsWith(join(workspace, 'tmp') + '/'), 'Evidence must be workspace scratch');
const root = join(evidence, 'upgrade-' + randomUUID());
mkdirSync(root, { recursive: true, mode: 0o700 });
const old = {
  mobile: '1e4bceb089d5edb1a87da488acd47c531583c7a8',
  manager: '3502b9904694bd32132b79eb62d0e911d652cff0',
  agents: '11327f317123200c657c7a8e3e52459b0f118552',
};
const git = (repository: string, ...args: string[]) =>
  execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
function archive(repository: string, sha: string, name: string, paths: string[]) {
  const destination = join(root, name);
  mkdirSync(destination);
  const bytes = execFileSync('git', ['-C', repository, 'archive', sha, ...paths], {
    maxBuffer: 128 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', destination], { input: bytes });
  return destination;
}
const oldMobile = archive(mobile, old.mobile, 'old-mobile', ['src', 'package.json']);
symlinkSync(join(mobile, 'node_modules'), join(oldMobile, 'node_modules'), 'dir');
const preGuardSha = 'f6624bbd23848cc3cab95d1c63dd4f99f35a1b97';
const preGuardMobile = archive(mobile, preGuardSha, 'pre-guard-mobile', ['src', 'package.json']);
symlinkSync(join(mobile, 'node_modules'), join(preGuardMobile, 'node_modules'), 'dir');
const oldManager = archive(manager, old.manager, 'old-manager', ['src', 'package.json']);
const oldAgents = archive(agents, old.agents, 'old-agents', ['plugins/gestalt/skills/org-plan']);
const load = (path: string) => import(pathToFileURL(path).href);
const { migrate: oldMigrate } = await load(
  join(oldMobile, 'src/server/platform/persistence/migrate.ts'),
);
const { SqliteSessionRepository: OldRepository } = await load(
  join(oldMobile, 'src/server/platform/persistence/sqlite-session-repository.ts'),
);
const { migrate: preGuardMigrate } = await load(
  join(preGuardMobile, 'src/server/platform/persistence/migrate.ts'),
);
const { SqliteSessionRepository: PreGuardRepository } = await load(
  join(preGuardMobile, 'src/server/platform/persistence/sqlite-session-repository.ts'),
);
const { codexLaunchEnvironment: oldEnvironment } = await load(
  join(oldManager, 'src/cli/runtime/codex-environment.ts'),
);
const { codexLaunchEnvironment: newEnvironment } = await load(
  join(manager, 'src/cli/runtime/codex-environment.ts'),
);
const { openPrivateAccountRegistry } = await load(join(manager, 'src/cli/accounts/registry.ts'));
const { createAccountVaultReadiness } = await load(join(manager, 'src/cli/accounts/vault.ts'));
const { createAccountLifecycle } = await load(join(manager, 'src/cli/accounts/lifecycle.ts'));
const { SyntheticLifecycleVault } = await load(
  join(manager, 'tests/fixtures/account-management/lifecycle-vault.mjs'),
);
const { SqliteAuthorizationStore: OldAuthorizationStore } = await load(
  join(oldMobile, 'src/server/platform/auth/sqlite-authorization-store.ts'),
);
const observations: Array<{ name: string; observedAt: string; status: string; failure?: string }> =
  [];
async function check(name: string, body: () => void | Promise<void>) {
  try {
    await body();
    observations.push({ name, observedAt: new Date().toISOString(), status: 'passed' });
  } catch (error) {
    observations.push({
      name,
      observedAt: new Date().toISOString(),
      status: 'failed',
      failure: error instanceof Error ? error.message : 'Unknown failure',
    });
    throw error;
  }
}
const home = join(root, 'original-home');
const fixtures: Record<string, string> = {
  '.codex/auth.json': '{"OPENAI_API_KEY":"SYNTHETIC_UPGRADE_API_KEY"}',
  '.codex/config.toml': 'model = "synthetic-model"\nmodel_reasoning_effort = "medium"\n',
  '.config/gh/hosts.yml': 'github.com:\n  oauth_token: SYNTHETIC_UPGRADE_GH\n',
  '.ssh/id_ed25519': 'SYNTHETIC_UPGRADE_SSH_PRIVATE',
  '.ssh/config': 'Host github.com\n  IdentityFile ~/.ssh/id_ed25519\n',
  '.codex-gestalt/gestalt-mobile/git.json':
    '{"name":"Synthetic Author","email":"synthetic@example.invalid"}',
};
for (const [path, bytes] of Object.entries(fixtures)) {
  mkdirSync(dirname(join(home, path)), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, path), bytes, { mode: 0o400 });
}
const auth = new OldAuthorizationStore(home, {
  publicOrigin: 'https://synthetic.example.invalid',
  rpId: 'synthetic.example.invalid',
  rpName: 'Gestalt Mobile',
});
const owner = auth.initializeOwner(new Uint8Array([1, 2, 3]));
assert.equal(
  auth.claimFirstDevice(owner, {
    id: 'synthetic-device',
    credentialId: 'synthetic-credential',
    publicKey: new Uint8Array([1, 2, 3]),
    counter: 0,
    transports: ['internal'],
    deviceType: 'singleDevice',
    backedUp: false,
    nickname: 'Synthetic device',
    createdAt: '2026-12-24T00:00:00Z',
    version: 0,
  }),
  'claimed',
);
const originalOwner = auth.readOwner();
const originalDevices = auth.listAuthorizedDevices();
auth.close();
// Freeze a checkpointed database: a read-only fixture must not need WAL/SHM
// creation merely to inspect the existing RP-ID and public credential.
const checkpoint = new DatabaseSync(join(home, '.codex-gestalt/gestalt-mobile/auth.sqlite'));
checkpoint.exec('PRAGMA journal_mode=DELETE');
checkpoint.close();
const fixtureDb = join(home, '.codex-gestalt/gestalt-mobile/relay.sqlite');
let db = new DatabaseSync(fixtureDb);
oldMigrate(db);
const legacy = RelaySession.create({
  id: 'legacy',
  workspaceId: 'workspace-a',
  workspacePath: join(root, 'workspace'),
  provider: 'codex',
  profile: 'default',
  model: 'synthetic-model',
  modelSettings: { reasoningEffort: 'medium' },
  effectiveSkillSelection: { skills: [] },
  now: '2026-12-24T00:00:00Z',
}).bindThread('original-thread', '2026-12-24T00:00:00Z').snapshot;
new OldRepository(db).save(legacy);
db.close();
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
function files(directory: string): string[] {
  return readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const path = join(directory, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
}
const original = Object.fromEntries(files(home).map((path) => [path, digest(path)]));
for (const file of files(home)) chmodSync(file, 0o400);
function readonlyDirectories(directory: string) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) readonlyDirectories(path);
  }
  chmodSync(directory, 0o500);
}
readonlyDirectories(home);
mkdirSync(join(root, 'workspace'));
const workingDb = join(root, 'working.sqlite');
copyFileSync(fixtureDb, workingDb);
chmodSync(workingDb, 0o600);
db = new DatabaseSync(workingDb);
const managed: SessionAccount = {
  mode: 'managed',
  binding: {
    bindingRef: 'binding-a',
    accountRef: 'account-a',
    principalRef: 'principal-a',
    workspaceRef: 'workspace-a',
    sessionRef: 'managed',
    sessionEpoch: 1,
    credentialGeneration: 1,
    scopeRevision: 1,
  },
};
const managedSession = {
  ...legacy,
  id: 'managed',
  workspaceId: 'managed-workspace',
  workspacePath: join(root, 'managed-workspace'),
  threadId: 'managed-thread',
  account: managed,
  executionPolicy: { sandbox: 'workspace-write' as const, approvalPolicy: 'never' as const },
};
mkdirSync(managedSession.workspacePath);
try {
  await check(
    'old SQLite upgrade, repeated migration and restart retain legacy identity/settings',
    () => {
      migrate(db);
      migrate(db);
      db.close();
      db = new DatabaseSync(workingDb);
      migrate(db);
      const upgraded = new SqliteSessionRepository(db).find('legacy');
      assert.deepEqual(upgraded?.account, { mode: 'legacy' });
      assert.equal(upgraded?.threadId, legacy.threadId);
      assert.equal(upgraded?.model, legacy.model);
      assert.deepEqual(upgraded?.modelSettings, legacy.modelSettings);
    },
  );
  await check(
    'actual pre-guard migration fault rolls back all valid and uncertain rows before restart',
    () => {
      const file = join(root, 'interrupted.sqlite');
      let interrupted = new DatabaseSync(file);
      try {
        preGuardMigrate(interrupted);
        const beforeRepository = new PreGuardRepository(interrupted);
        beforeRepository.save(managedSession);
        const managedBefore = beforeRepository.find('managed');
        beforeRepository.save(legacy);
        beforeRepository.save({ ...legacy, id: 'uncertain' });
        beforeRepository.save({
          ...managedSession,
          id: 'reserved',
          account: {
            mode: 'managed',
            binding: { ...managed.binding, sessionRef: 'reserved' },
          },
        });
        const fencedIds = ['forget-fenced', 'invalidated-fenced', 'both-fenced'];
        for (const id of fencedIds) {
          beforeRepository.save({
            ...managedSession,
            id,
            account: {
              mode: 'managed',
              binding: { ...managed.binding, sessionRef: id },
            },
          });
          if (id !== 'invalidated-fenced')
            interrupted
              .prepare(
                'INSERT INTO session_forget_operations(session_id,operation_id,phase,updated_at) VALUES (?,?,?,?)',
              )
              .run(id, randomUUID(), 'failed', '2026-12-24T00:00:00Z');
          if (id !== 'forget-fenced')
            interrupted
              .prepare('INSERT INTO session_account_invalidations(session_id) VALUES (?)')
              .run(id);
          // Reproduce the actual old reader's unsafe pre-upgrade view.
          assert.equal(new OldRepository(interrupted).find(id)?.threadId, managedSession.threadId);
        }
        interrupted.exec(`UPDATE relay_sessions SET account_json='{malformed' WHERE id='uncertain';
        UPDATE relay_sessions SET account_json='{"mode":"legacy"}' WHERE id='reserved';
        CREATE TRIGGER injected_migration_fault BEFORE UPDATE OF provider ON relay_sessions
        WHEN NEW.id='both-fenced' BEGIN SELECT RAISE(ABORT, 'INJECTED_MIGRATION_INTERRUPTION'); END;`);
        const readFences = () =>
          interrupted
            .prepare(
              "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('forget_fence_update','invalidated_session_update') ORDER BY name",
            )
            .all();
        const originalFences = readFences();
        const prior = interrupted.prepare('SELECT * FROM relay_sessions ORDER BY id').all();
        const fencedBefore = fencedIds.map((id) =>
          interrupted.prepare('SELECT * FROM relay_sessions WHERE id=?').get(id),
        );
        assert.throws(() => migrate(interrupted), /INJECTED_MIGRATION_INTERRUPTION/);
        assert.equal(interrupted.isTransaction, false);
        assert.deepEqual(
          interrupted.prepare('SELECT * FROM relay_sessions ORDER BY id').all(),
          prior,
        );
        assert.deepEqual(readFences(), originalFences);
        for (const id of fencedIds)
          assert.equal(
            interrupted.prepare("UPDATE relay_sessions SET model='foreign' WHERE id=?").run(id)
              .changes,
            0,
          );
        interrupted.close();
        interrupted = new DatabaseSync(file);
        interrupted.exec('DROP TRIGGER injected_migration_fault');
        migrate(interrupted);
        migrate(interrupted);
        const upgraded = new SqliteSessionRepository(interrupted);
        assert.equal(upgraded.find('legacy')?.threadId, 'original-thread');
        assert.deepEqual(upgraded.find('managed'), managedBefore);
        assert.throws(() => upgraded.find('uncertain'), /BINDING_INVALID/);
        assert.throws(() => upgraded.find('reserved'), /BINDING_INVALID/);
        const oldReader = new OldRepository(interrupted);
        for (const id of ['managed', 'uncertain', 'reserved']) {
          assert.equal(oldReader.find(id), null);
          assert.throws(
            () => oldReader.save({ ...legacy, id, threadId: 'foreign-thread' }),
            /MANAGED_SESSION_WRITE_DENIED/,
          );
        }
        for (const [index, id] of fencedIds.entries()) {
          const row = () => {
            const value = interrupted.prepare('SELECT * FROM relay_sessions WHERE id=?').get(id);
            assert(value);
            return { ...value };
          };
          assert.deepEqual(row(), { ...fencedBefore[index], provider: 'codex-managed-v1' });
          // Historical saves already return early for a pending/failed Forget.
          // Either its preserved ignore fence or the new provider guard must
          // retain the entire row when the old writer knows a stale ID.
          try {
            oldReader.save({ ...legacy, id, threadId: 'foreign-thread' });
          } catch (error) {
            assert.match(
              error instanceof Error ? error.message : '',
              /MANAGED_SESSION_WRITE_DENIED/,
            );
          }
          assert.deepEqual(row(), { ...fencedBefore[index], provider: 'codex-managed-v1' });
          assert.equal(
            interrupted
              .prepare("UPDATE relay_sessions SET thread_id='foreign',model='foreign' WHERE id=?")
              .run(id).changes,
            0,
          );
          assert.deepEqual(row(), { ...fencedBefore[index], provider: 'codex-managed-v1' });
        }
        assert.deepEqual(
          oldReader.list().map((row: { id: string }) => row.id),
          ['legacy'],
        );
      } finally {
        interrupted.close();
      }
    },
  );
  let repository = new SqliteSessionRepository(db);
  repository.save(managedSession);
  await check('managed provider discriminator retains the workspace writer fence', () => {
    const guarded = new SqliteSessionRepository(db, new SqliteWorkspaceLifecycle(db));
    assert.throws(
      () =>
        guarded.save({
          ...legacy,
          id: 'competing',
          workspaceId: managedSession.workspaceId,
          workspacePath: managedSession.workspacePath,
        }),
      (error: unknown) =>
        error instanceof Error && 'sessionId' in error && error.sessionId === 'managed',
    );
    assert.equal(repository.find('competing'), null);
  });
  await check('old relay rejects managed histories and still reads legacy rollback', () => {
    oldMigrate(db);
    const oldReader = new OldRepository(db);
    assert.equal(oldReader.find('managed'), null);
    assert.deepEqual(
      oldReader.list().map((row: { id: string }) => row.id),
      ['legacy'],
    );
    assert.equal(oldReader.find('legacy')?.threadId, 'original-thread');
    assert.equal(repository.find('managed')?.threadId, 'managed-thread');
    const snapshot = repository.find('managed');
    // The real old upsert attempts reassignment, not an identical status write.
    assert.throws(
      () =>
        oldReader.save({
          ...legacy,
          id: 'managed',
          workspaceId: 'foreign-workspace',
          workspacePath: join(root, 'foreign'),
          threadId: 'foreign-thread',
          model: 'foreign-model',
          modelSettings: { reasoningEffort: 'high' },
          account: { mode: 'legacy' },
        }),
      /MANAGED_SESSION_WRITE_DENIED/,
    );
    assert.equal(oldReader.find('managed'), null);
    assert.deepEqual(repository.find('managed'), snapshot);
    db.close();
    db = new DatabaseSync(workingDb);
    migrate(db);
    assert.deepEqual(new SqliteSessionRepository(db).find('managed'), snapshot);
    repository = new SqliteSessionRepository(db);
    repository.save({ ...managedSession, model: 'current-model' });
    assert.equal(repository.find('managed')?.model, 'current-model');
    repository.save(managedSession);
  });
  await check('upgrading pre-guard managed rows fences them before old-reader reuse', () => {
    const file = join(root, 'pre-guard.sqlite');
    const before = new DatabaseSync(file);
    try {
      preGuardMigrate(before);
      new PreGuardRepository(before).save(managedSession);
      assert.equal(new OldRepository(before).find('managed')?.threadId, 'managed-thread');
      migrate(before);
      assert.equal(new OldRepository(before).find('managed'), null);
      assert.deepEqual(new SqliteSessionRepository(before).find('managed')?.account, managed);
    } finally {
      before.close();
    }
  });
  await check(
    'rollback without host or vault never launches a managed thread under legacy credentials',
    async () => {
      let launches = 0;
      const runtime = new AccountRuntime(
        repository,
        () => {
          launches++;
          throw new Error('Legacy launcher must not be reached');
        },
        join(root, 'configured'),
      );
      await assert.rejects(() =>
        runtime.launch({ session: managedSession, profile: 'default', cwd: root }),
      );
      await assert.rejects(() => runtime.assertLegacy(), /DOWNGRADE_DENIED/);
      assert.equal(launches, 0);
      assert.deepEqual(repository.find('managed')?.account, managed);
    },
  );
  const registryOptions = {
    directory: join(root, 'private-accounts'),
    workspaceRoots: [join(root, 'workspace')],
    sharedHomes: [home],
  };
  await check(
    'staged metadata is not enrollment; interrupted registry restart fails closed and recovers',
    async () => {
      let registry = await openPrivateAccountRegistry(registryOptions);
      const initial = await registry.snapshot();
      await registry.prepareMetadata({
        principalRef: 'principal-a',
        kind: 'codex',
        label: 'Synthetic account',
      });
      await registry.close();
      registry = await openPrivateAccountRegistry(registryOptions);
      assert.deepEqual(await registry.snapshot(), initial);
      await registry.close();
      const path = join(registryOptions.directory, 'registry.json');
      renameSync(path, path + '.interrupted');
      await assert.rejects(
        () => openPrivateAccountRegistry(registryOptions),
        /REGISTRY_UNAVAILABLE/,
      );
      renameSync(path + '.interrupted', path);
      registry = await openPrivateAccountRegistry(registryOptions);
      assert.deepEqual(await registry.snapshot(), initial);
      await registry.close();
    },
  );
  await check(
    'native vault remains unavailable rather than importing a legacy login during recovery',
    async () => {
      const vault = createAccountVaultReadiness();
      await assert.rejects(
        () => vault.requireReady({ principalRef: 'principal-a' }),
        /ISOLATION_UNPROVEN/,
      );
      const restarted = createAccountVaultReadiness();
      await assert.rejects(
        () => restarted.requireReady({ principalRef: 'principal-a' }),
        /ISOLATION_UNPROVEN/,
      );
    },
  );
  await check(
    'production manager slot-loss recovery keeps the principal, advances epochs and denies relay fallback',
    async () => {
      const registry = await openPrivateAccountRegistry({
        ...registryOptions,
        directory: join(root, 'lifecycle-accounts'),
      });
      const installationRef = (await registry.snapshot()).installationRef;
      let vault = await new SyntheticLifecycleVault(
        join(root, 'synthetic-vault/state.json'),
      ).initialize(installationRef);
      const closed: string[] = [];
      const sessions = {
        invalidate(accountRef: string) {
          closed.push(accountRef);
        },
        async close(accountRef: string) {
          closed.push(accountRef);
        },
      };
      let lifecycle = createAccountLifecycle(registry, vault, 'broker-test', sessions);
      try {
        const enrolled = await lifecycle.enroll({
          principalRef: 'principal-lifecycle',
          kind: 'codex',
          label: 'Synthetic lifecycle',
        });
        const lease = await lifecycle.lease(enrolled.accountRef);
        assert.equal(
          await lifecycle.withLease(lease, async () => 'synthetic-provider-success'),
          'synthetic-provider-success',
        );
        const binding = {
          ...managed.binding,
          sessionRef: 'lifecycle',
          bindingRef: 'lifecycle-binding-' + lease.sessionEpoch,
          accountRef: lease.accountRef,
          principalRef: lease.principalRef,
          sessionEpoch: lease.sessionEpoch,
          credentialGeneration: lease.credentialGeneration,
        };
        const pinned = {
          ...managedSession,
          id: 'lifecycle',
          account: { mode: 'managed' as const, binding },
        };
        repository.save(pinned);
        let legacyLaunches = 0;
        const host: AccountHostConnection = {
          inspect: async () => 'managed',
          hello: async () => ({
            version: 1,
            capabilities: ['binding-v1', 'codex-runtime-v1'],
            installationRef,
            runtimeRef: 'synthetic-runtime',
          }),
          createBinding: async () => {
            throw Error('Explicit enrollment only');
          },
          launch: async () => {
            throw Error('Synthetic native launch must not be reached');
          },
          validateBinding: async ({ binding: previous }) => {
            const current = await lifecycle.lease(previous.accountRef);
            try {
              assert.equal(current.principalRef, previous.principalRef);
              return {
                ...previous,
                sessionEpoch: current.sessionEpoch,
                credentialGeneration: current.credentialGeneration,
                bindingRef: 'lifecycle-binding-' + current.sessionEpoch,
              };
            } finally {
              lifecycle.releaseLease(current);
            }
          },
        };
        const runtime = new AccountRuntime(
          repository,
          () => {
            legacyLaunches++;
            throw Error('Legacy fallback forbidden');
          },
          join(registryOptions.directory, 'configured'),
          host,
        );
        assert.deepEqual((await runtime.revalidate(pinned)).account, pinned.account);
        const state = await vault.read();
        const oldSlots = structuredClone(state.slots);
        state.slots = {};
        await vault.write(state);
        await assert.rejects(
          () => lifecycle.withLease(lease, async () => 'forbidden'),
          /CREDENTIAL_STALE/,
        );
        vault = await new SyntheticLifecycleVault(vault.file).initialize();
        lifecycle = createAccountLifecycle(registry, vault, 'broker-test', sessions);
        assert.deepEqual((await lifecycle.recover()).pending, [enrolled.accountRef]);
        await assert.rejects(() => runtime.revalidate(pinned));
        await assert.rejects(() =>
          runtime.launch({ session: pinned, profile: 'default', cwd: root }),
        );
        assert.equal(legacyLaunches, 0);
        assert(closed.includes(enrolled.accountRef));
        const denied = (await registry.snapshot()).accounts.find(
          (row: { accountRef: string }) => row.accountRef === enrolled.accountRef,
        );
        assert.equal(denied.status, 'reauthentication-required');
        assert.equal(denied.principalRef, lease.principalRef);
        assert(denied.sessionEpoch > lease.sessionEpoch);
        const restored = await vault.read();
        restored.slots = oldSlots;
        await vault.write(restored);
        await assert.rejects(() => lifecycle.lease(enrolled.accountRef), /REVOKED/);
        // Only a new, explicit authentication through the real lifecycle recovers access.
        assert.equal((await lifecycle.replace(enrolled.accountRef)).local, 'active');
        const recovered = await lifecycle.lease(enrolled.accountRef);
        assert.equal(recovered.accountRef, lease.accountRef);
        assert.equal(recovered.principalRef, lease.principalRef);
        assert.equal(recovered.sessionEpoch, lease.sessionEpoch + 2);
        assert.equal(recovered.credentialGeneration, lease.credentialGeneration + 2);
        const resumed = await runtime.revalidate(pinned);
        assert.equal(resumed.threadId, pinned.threadId);
        assert.equal(resumed.account?.mode, 'managed');
        assert(resumed.account?.mode === 'managed');
        assert.equal(resumed.account.binding.principalRef, lease.principalRef);
        assert.equal(resumed.account.binding.sessionEpoch, recovered.sessionEpoch);
        assert.equal(legacyLaunches, 0);
        lifecycle.releaseLease(recovered);
        // Loss of protected authority is different: old references are retired.
        const lost = await vault.read();
        lost.controls = {};
        lost.floors = {};
        lost.slots = {};
        await vault.write(lost);
        vault = await new SyntheticLifecycleVault(vault.file).initialize();
        lifecycle = createAccountLifecycle(registry, vault, 'broker-test', sessions);
        assert.deepEqual((await lifecycle.recover()).pending, [enrolled.accountRef]);
        await assert.rejects(() => lifecycle.replace(enrolled.accountRef), /REVOKED/);
        const fresh = await lifecycle.enroll({
          principalRef: lease.principalRef,
          kind: 'codex',
          label: 'Synthetic lifecycle',
        });
        assert.notEqual(fresh.accountRef, enrolled.accountRef);
        const freshLease = await lifecycle.lease(fresh.accountRef);
        assert.equal(freshLease.principalRef, lease.principalRef);
        lifecycle.releaseLease(freshLease);
        await assert.rejects(() => runtime.revalidate(resumed));
        assert.equal(repository.find('lifecycle')?.threadId, pinned.threadId);
        assert.equal(legacyLaunches, 0);
      } finally {
        await registry.close();
      }
    },
  );
  for (const [managerName, environment] of [
    ['old', oldEnvironment],
    ['new', newEnvironment],
  ] as const) {
    for (const [relayName, Repository] of [
      ['old', OldRepository],
      ['new', SqliteSessionRepository],
    ] as const) {
      for (const [pluginName, pluginRoot] of [
        ['old', oldAgents],
        ['new', agents],
      ] as const) {
        await check(
          `source compatibility manager=${managerName} relay=${relayName} plugin=${pluginName}`,
          async () => {
            const env = environment(
              { HOME: home, PATH: '/usr/bin:/bin' },
              {
                codexHome: join(home, '.codex'),
                gestaltHome: join(home, '.gestalt'),
              },
            );
            assert.equal(env.CODEX_HOME, join(home, '.codex'));
            const profileRoot = join(root, `profiles-${managerName}-${relayName}-${pluginName}`);
            const command = [
              join(pluginRoot, 'plugins/gestalt/skills/org-plan/scripts/org-plan'),
              'prepare-executor',
              '--agents-dir',
              profileRoot,
              '--model',
              'gpt-6.1-sol',
              '--reasoning-effort',
              'medium',
            ];
            const generated = execFileSync('bash', command, {
              encoding: 'utf8',
              env,
              timeout: 10000,
            });
            assert(generated.includes('executor='));
            const profile = readFileSync(join(profileRoot, 'org-plan-executor.toml'), 'utf8');
            assert(profile.includes('model = "gpt-6.1-sol"'));
            assert(profile.includes('model_reasoning_effort = "medium"'));
            assert(profile.includes('only code writer'));
            execFileSync('bash', command, { encoding: 'utf8', env, timeout: 10000 });
            assert.equal(
              readFileSync(join(profileRoot, 'org-plan-executor.toml'), 'utf8'),
              profile,
            );
            const reader = new Repository(db);
            assert.equal(reader.find('legacy')?.threadId, 'original-thread');
            assert.equal(reader.find('legacy')?.model, legacy.model);
            assert.deepEqual(reader.find('legacy')?.modelSettings, legacy.modelSettings);
            assert.equal(
              reader.find('managed')?.threadId ?? null,
              relayName === 'old' ? null : 'managed-thread',
            );
            // Both generated instruction versions encounter the same enforced
            // relay admission. Historical manager source has no account host.
            assert.equal(existsSync(join(oldManager, 'src/cli/accounts/runtime.ts')), false);
            let legacyLaunches = 0;
            const runtime = new AccountRuntime(
              new SqliteSessionRepository(db),
              () => {
                legacyLaunches++;
                throw Error('Legacy fallback forbidden');
              },
              join(registryOptions.directory, 'configured'),
            );
            await assert.rejects(() => runtime.revalidate(managedSession), /MANAGED_UNSUPPORTED/);
            await assert.rejects(() => runtime.assertLegacy(), /DOWNGRADE_DENIED/);
            assert.equal(legacyLaunches, 0);
            let staleHostDispatches = 0;
            const staleHost: AccountHostConnection = {
              inspect: async () => 'managed',
              hello: async () => ({
                version: 0,
                capabilities: [],
                installationRef: 'old-installation',
                runtimeRef: 'old-runtime',
              }),
              createBinding: async () => {
                staleHostDispatches++;
                throw Error('Forbidden');
              },
              validateBinding: async () => {
                staleHostDispatches++;
                throw Error('Forbidden');
              },
              launch: async () => {
                staleHostDispatches++;
                throw Error('Forbidden');
              },
            };
            const incompatible = new AccountRuntime(
              new SqliteSessionRepository(db),
              () => {
                legacyLaunches++;
                throw Error('Legacy fallback forbidden');
              },
              join(registryOptions.directory, 'configured'),
              staleHost,
            );
            await assert.rejects(
              () => incompatible.revalidate(managedSession),
              /MANAGED_UNSUPPORTED/,
            );
            assert.equal(staleHostDispatches, 0);
            assert.equal(legacyLaunches, 0);
            if (managerName === 'new') {
              const status = await createAccountVaultReadiness().status({
                principalRef: 'principal-a',
              });
              assert.equal(status.available, false);
              assert.equal(status.code, 'ISOLATION_UNPROVEN');
            }
            // Exercise the real historical/current passkey adapters on a
            // disposable downgrade home, preserving RP-ID and public identity.
            const rollbackHome = join(root, `rollback-${managerName}-${relayName}-${pluginName}`);
            const authDir = join(rollbackHome, '.codex-gestalt/gestalt-mobile');
            mkdirSync(authDir, { recursive: true, mode: 0o700 });
            copyFileSync(
              join(home, '.codex-gestalt/gestalt-mobile/auth.sqlite'),
              join(authDir, 'auth.sqlite'),
            );
            chmodSync(join(authDir, 'auth.sqlite'), 0o600);
            const AuthStore =
              relayName === 'old' ? OldAuthorizationStore : SqliteAuthorizationStore;
            const store = new AuthStore(rollbackHome, {
              publicOrigin: 'https://synthetic.example.invalid',
              rpId: 'synthetic.example.invalid',
              rpName: 'Gestalt Mobile',
            });
            try {
              assert.deepEqual(store.readOwner(), originalOwner);
              assert.deepEqual(store.listAuthorizedDevices(), originalDevices);
            } finally {
              store.close();
            }
            assert.throws(
              () => checkAuthorizationHostname(rollbackHome, 'foreign.example.invalid'),
              /hostname changed/,
            );
          },
        );
      }
    }
  }
  await check(
    'all read-only legacy login, gh, SSH, passkey, signing and settings bytes survive',
    () => {
      checkAuthorizationHostname(home, 'synthetic.example.invalid');
      assert.throws(
        () => checkAuthorizationHostname(home, 'different.example.invalid'),
        /hostname changed/,
      );
      assert.deepEqual(
        Object.fromEntries(files(home).map((path) => [path, digest(path)])),
        original,
      );
      for (const path of files(registryOptions.directory)) {
        assert(!readFileSync(path, 'utf8').includes('SYNTHETIC_UPGRADE_'));
      }
    },
  );
} finally {
  db.close();
  const report = {
    observedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    source: {
      mobile: {
        path: mobile,
        old: old.mobile,
        preGuard: preGuardSha,
        current: git(mobile, 'rev-parse', 'HEAD'),
      },
      manager: { path: manager, old: old.manager, current: git(manager, 'rev-parse', 'HEAD') },
      agents: { path: agents, old: old.agents, current: git(agents, 'rev-parse', 'HEAD') },
    },
    root,
    archives: { oldMobile, preGuardMobile, oldManager, oldAgents },
    expectedChecks: 18,
    completeness:
      observations.length === 18 && observations.every((item) => item.status === 'passed')
        ? 'complete'
        : 'partial',
    observations,
    original,
    limitations: [
      'Source-level compatibility: manager environment builder, relay SQLite/passkey adapters, generated plugin profiles and host admission; not installed binary adoption.',
      'Stop all old consumers before migration. An already-running old process with a cached session cannot be retroactively revoked by SQLite.',
      'The provider guard constrains cooperative old relay readers, not arbitrary same-user SQL or filesystem access.',
      'Stock native vault/isolation remains unavailable. No managed login enrollment, credential restoration or live provider action is claimed.',
      'Vault loss/recovery uses production lifecycle/authority with synthetic storage/native primitives. Native protected vault loss/recovery, macOS/Windows, signed transfer and live provider outcomes remain open gates.',
    ],
  };
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(
    JSON.stringify({
      passed: observations.filter((item) => item.status === 'passed').length,
      failed: observations.filter((item) => item.status === 'failed').length,
      report: join(root, 'report.json'),
    }),
  );
}
