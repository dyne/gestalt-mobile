/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { JsonRpcClient } from '../../src/server/platform/codex/json-rpc-client.js';
import type { AppServer } from '../../src/server/platform/codex/session-runtime.js';
import type { AccountBinding } from '../../src/server/features/sessions/model/account-binding.js';
import type { AccountHostConnection } from '../../src/server/platform/accounts/account-host.js';
import {
  bounded,
  clean,
  JsonStore,
  scanOwnedProcess,
  sha256,
  type Lifecycle,
  type Registry,
} from './primitives.js';

type Binding = AccountBinding & { accountEpochFloor: number };
type Context = {
  workspaceRef: string;
  workspacePath: string;
  sessionRef: string;
  sourceSessionRef: string | null;
};
type BindingState = {
  bindings: Record<string, Binding>;
  revoked: Record<string, true>;
  used: Record<string, true>;
};
export async function runtimeFixture(
  root: string,
  manager: string,
  registry: Registry,
  lifecycle: Lifecycle,
) {
  const load = (path: string) => import(pathToFileURL(join(manager, path)).href);
  const { createCodexRuntimeGate, createRuntimeBindingStore } = await load(
    'src/cli/accounts/runtime.ts',
  );
  const { appServerHandler } = await load('src/cli/runtime/app-server.ts');
  const { NativeOwnedProcesses } = await load('src/cli/platform/processes.ts');
  const { buildOwnedProcess } = await load('scripts/build-owned-process.mjs');
  const bindingFile = join(root, 'bindings.json');
  const storage = await new JsonStore<BindingState>(bindingFile).initialize({
    bindings: {},
    revoked: {},
    used: {},
  });
  let store = createRuntimeBindingStore(storage);
  const context = new AsyncLocalStorage<Context>();
  const legacy = join(root, 'original-homes');
  for (const name of ['home', 'codex', 'gestalt'])
    await mkdir(join(legacy, name), { recursive: true, mode: 0o700 });
  await writeFile(join(legacy, 'codex/config.toml'), 'model="original"\n');
  const originalHash = sha256(await readFile(join(legacy, 'codex/config.toml')));
  const engine = join(root, 'trusted-engine.mjs');
  await writeFile(
    engine,
    await readFile(join(manager, 'tests/fixtures/account-management/codex-runtime-engine.mjs')),
    { mode: 0o700 },
  );
  const helper = await buildOwnedProcess(manager, join(root, 'native-owner'));
  const helperHash = sha256(await readFile(helper));
  const nativePort = new NativeOwnedProcesses(helper);
  const prepares: Array<{ binding: Binding; environment: Record<string, string> }> = [];
  let admitted = true;
  let released = 0;
  const host = {
    inspect: async () => 'managed',
    context: async () => {
      const current = context.getStore();
      assert(current, 'Missing trusted fixture launch context');
      return {
        workspaceRef: current.workspaceRef,
        sessionRef: current.sessionRef,
        sourceSessionRef: current.sourceSessionRef,
      };
    },
    readBinding: (id: string) => store.readBinding(id),
    reserveBinding: (binding: Binding) => store.reserveBinding(binding),
    assertAdmitted: async () => {
      if (!admitted) throw Error('Synthetic native admission denied');
    },
    validateThread: async (binding: Binding, method: string, params: { threadId?: string }) => {
      if (method !== 'thread/start')
        assert.equal(params.threadId, 'thread-' + binding.principalRef);
    },
    validateThreadOutput: async (
      binding: Binding,
      output: { threadId: string; method: string },
    ) => {
      assert.equal(
        output.threadId,
        'thread-' + binding.principalRef + (output.method === 'thread/fork' ? '-fork' : ''),
      );
    },
    authorizeProtocol: async () => {
      throw Error('Unrequested protocol extension denied');
    },
    settings: async () => ({ model: 'approved' }),
    prepare: async (binding: Binding, settings: string) => {
      const base = await mkdtemp(join(root, 'process-'));
      const environment: Record<string, string> = {
        PATH: '/usr/bin:/bin',
        GESTALT_HOME: join(legacy, 'gestalt'),
      };
      for (const key of [
        'HOME',
        'CODEX_HOME',
        'XDG_CACHE_HOME',
        'XDG_STATE_HOME',
        'XDG_DATA_HOME',
        'XDG_CONFIG_HOME',
        'XDG_RUNTIME_DIR',
        'TMPDIR',
      ]) {
        environment[key] = join(base, key.toLowerCase());
        await mkdir(environment[key]!, { mode: 0o700 });
      }
      await writeFile(join(environment.CODEX_HOME!, 'config.toml'), settings);
      await writeFile(
        join(environment.CODEX_HOME!, 'synthetic-identity.json'),
        JSON.stringify({
          accountRef: binding.accountRef,
          principalRef: binding.principalRef,
        }),
      );
      await mkdir(join(environment.CODEX_HOME!, 'bin'));
      const runtime = join(environment.GESTALT_HOME!, 'runtime/context-mode');
      await mkdir(runtime, { recursive: true, mode: 0o700 });
      await writeFile(
        join(runtime, '.context-mode-prepared.json'),
        JSON.stringify({
          packageVersion: '1.0.0',
          platform: process.platform,
          arch: process.arch,
          nodeModulesAbi: process.versions.modules,
        }),
      );
      prepares.push({ binding, environment });
      return {
        executable: engine,
        environment,
        async close(ownership: string) {
          assert.equal(ownership, 'released');
          released++;
        },
      };
    },
  };
  const gate = createCodexRuntimeGate(registry, lifecycle, host);
  const invocation = (scope: Context, argv: string[]) => ({
    argv,
    cwd: scope.workspacePath,
    environment: {
      HOME: join(legacy, 'home'),
      CODEX_HOME: join(legacy, 'codex'),
      GESTALT_HOME: join(legacy, 'gestalt'),
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'SYNTHETIC_L142_AMBIENT',
      NODE_OPTIONS: 'SYNTHETIC_L142_AMBIENT',
    },
  });
  const empty = async function* () {};
  const quiet = {
    stdin: empty(),
    stdout: async (bytes: Uint8Array) => clean(bytes, 'manager stdout'),
    stderr: async (bytes: Uint8Array) => {
      clean(bytes, 'manager stderr');
      await appendFile(
        join(root, 'manager-stderr.jsonl'),
        JSON.stringify({
          observedAt: new Date().toISOString(),
          text: Buffer.from(bytes).toString('utf8'),
        }) + '\n',
        { mode: 0o600 },
      );
    },
  };
  const jobs = new Set<Promise<number>>();
  const connections = new Set<AppServer>();
  async function launch(scope: Context): Promise<AppServer> {
    const input = new PassThrough(),
      output = new PassThrough();
    const rpc = new JsonRpcClient(output, input);
    const result = context.run(scope, () =>
      appServerHandler(nativePort, gate)(invocation(scope, [engine, '--listen', 'stdio://']), {
        stdin: input,
        stdout: async (bytes: Uint8Array) => {
          clean(bytes, 'managed protocol output');
          output.write(bytes);
        },
        stderr: quiet.stderr,
      }),
    );
    jobs.add(result);
    void result
      .finally(() => {
        jobs.delete(result);
        rpc.fail(Error('Managed fixture process exited'));
        output.end();
      })
      .catch(() => {});
    const process: AppServer = {
      rpc,
      close: () => {
        rpc.fail(Error('Managed fixture process closed'));
        input.end();
      },
      closeAndWait: async () => {
        rpc.fail(Error('Managed fixture process closed'));
        input.end();
        const status = await bounded(result, 'Managed native shutdown did not settle', 20000);
        assert.equal(status, 0, 'Managed app-server exited unsuccessfully');
        connections.delete(process);
      },
      onExit: (listener) => {
        void result.then(listener, listener);
        return () => {};
      },
    };
    connections.add(process);
    return process;
  }
  const installationRef = (await registry.snapshot()).installationRef;
  const accountHost: AccountHostConnection = {
    inspect: async () => 'managed',
    hello: async () => ({
      version: 1,
      capabilities: ['binding-v1', 'codex-runtime-v1'],
      installationRef,
      runtimeRef: 'matrix-runtime',
    }),
    createBinding: async () => {
      throw Error('Explicit fixture setup only');
    },
    validateBinding: async ({ binding }) => {
      const current = (await store.readBinding(binding.sessionRef)) as Binding | null;
      assert(current, 'Binding missing');
      const { accountEpochFloor, ...relayBinding } = current;
      assert.deepEqual(relayBinding, binding);
      const lease = await lifecycle.lease(binding.accountRef);
      try {
        assert.equal(lease.principalRef, binding.principalRef);
        assert.equal(lease.credentialGeneration, binding.credentialGeneration);
        assert.equal(lease.sessionEpoch, accountEpochFloor);
      } finally {
        lifecycle.releaseLease(lease);
      }
      return relayBinding;
    },
    launch: async ({ binding, cwd }) =>
      launch({
        workspaceRef: binding.workspaceRef,
        workspacePath: cwd,
        sessionRef: binding.sessionRef,
        sourceSessionRef: null,
      }),
    usage: {
      read: async ({ binding }) => {
        const lease = await lifecycle.lease(binding.accountRef);
        lifecycle.releaseLease(lease);
        return {
          weeklyRemainingPercent: binding.principalRef === 'codex-a' ? 0 : 35,
          resetsAvailable: 0,
          weeklyResetsAt: Math.floor(Date.now() / 1000) + 3600,
        };
      },
      resetCandidate: async () => null,
      consumeReset: async () => {
        throw Error('No quota rotation or automatic debit');
      },
    },
  };
  return {
    accountHost,
    prepares,
    helperHash,
    bindingFile,
    async reserve(scope: Context, accountRef: string, args = ['exec']) {
      await context.run(scope, () =>
        gate.run(invocation(scope, ['--account', accountRef, ...args]), quiet, async () => 0),
      );
      const binding = (await store.readBinding(scope.sessionRef)) as Binding;
      const { accountEpochFloor, ...relay } = binding;
      assert(accountEpochFloor > 0);
      return relay;
    },
    async denied(scope: Context, accountRef: string, args: string[]) {
      const before = prepares.length;
      await assert.rejects(() =>
        context.run(scope, () =>
          gate.run(invocation(scope, ['--account', accountRef, ...args]), quiet, async () => {
            throw Error('Unsafe dispatch reached');
          }),
        ),
      );
      assert.equal(prepares.length, before);
    },
    setAdmitted(value: boolean) {
      admitted = value;
    },
    restartBindings() {
      store = createRuntimeBindingStore(new JsonStore<BindingState>(bindingFile));
    },
    async revoke(id: string) {
      await store.revoke(id);
    },
    async scanProcesses() {
      let initialized = 0;
      for (const prepared of prepares) {
        try {
          const bytes = await readFile(
            join(prepared.environment.XDG_STATE_HOME!, 'engine-events.jsonl'),
            'utf8',
          );
          for (const line of bytes.trim().split('\n')) {
            const event = JSON.parse(line) as { kind: string; pid?: number; ambient?: boolean };
            if (event.kind === 'initialize') {
              assert.equal(event.ambient, false);
              if (event.pid) initialized++;
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      // Telemetry PIDs belong to the engine's private PID namespace. Traverse
      // this live controller's kernel children, verifying each command before
      // reading its environment; never reinterpret an inner PID in this /proc.
      const children = async (pid: number) =>
        (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8'))
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number);
      const trees = [];
      for (const pid of await children(process.pid)) {
        const command = await readFile(`/proc/${pid}/cmdline`);
        if (!command.includes(Buffer.from(helper))) continue;
        const nodes: Array<{ role: string } & Awaited<ReturnType<typeof scanOwnedProcess>>> = [];
        async function visit(current: number) {
          const argv = await readFile(`/proc/${current}/cmdline`);
          const words = argv.toString().split('\0').filter(Boolean);
          const ownerProcess = words[0] === helper;
          const engineProcess = !ownerProcess && words.includes(engine);
          assert(engineProcess || ownerProcess, 'Unknown owned process descendant');
          nodes.push({
            role: engineProcess ? 'engine' : 'owner',
            ...(await scanOwnedProcess(current)),
          });
          for (const child of await children(current)) await visit(child);
        }
        await visit(pid);
        assert.equal(nodes.filter((node) => node.role === 'engine').length, 1);
        trees.push({ controllerPid: process.pid, nodes });
      }
      assert.equal(
        trees.length,
        initialized,
        'Every initialized engine needs an observed ownership tree',
      );
      return trees;
    },
    async close() {
      await Promise.all([...connections].map((process) => process.closeAndWait!()));
      await Promise.allSettled([...jobs]);
      assert.equal(jobs.size, 0);
      assert.equal(released, prepares.length);
      assert.equal(sha256(await readFile(join(legacy, 'codex/config.toml'))), originalHash);
    },
  };
}
