/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeRelayApp } from './composition.js';
import { ProcessHostTestTarget } from './platform/host-tests/process-target.fixture.js';
import { visualArtifacts } from './platform/host-tests/visual-artifacts.fixture.js';
import { AutopilotCoordinator } from './features/autopilot/application/service.js';
import { LocalHostTestRunner } from './platform/host-tests/runner.js';
import type { HostTestResult } from '../shared/contracts/host-tests.js';
import {
  planStatusDirectoryPath,
  planStatusFilePath,
} from './platform/plans/filesystem-plan-status-source.js';
const exec = promisify(execFile);

it.each([
  { disabled: false, target: false },
  { disabled: true, target: false },
  { disabled: false, target: true },
])(
  'uses runtime suites and host target bindings with opt-out (%j)',
  async ({ disabled, target }) => {
    const base = await mkdtemp(join(tmpdir(), 'composed-host-tests-'));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const root = base,
      repository = join(root, 'workspace');
    await mkdir(repository, { recursive: true });
    await writeFile(join(repository, 'test.cjs'), "console.log('host fixture');");
    await writeFile(join(repository, '.gitignore'), '.gestalt/\n');
    await exec('git', ['init', '-q', repository]);
    await exec('git', ['add', '.'], { cwd: repository });
    await exec(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qm',
        'fixture',
      ],
      { cwd: repository },
    );
    const config = join(repository, '.gestalt/host-tests.json');
    const transport = new ProcessHostTestTarget(join(base, 'target'));
    const visual = await visualArtifacts();
    if (target) {
      transport.artifacts = visual.artifacts;
      transport.artifactContent = visual.content;
    }
    let assigned = true;
    let activeTurnId: string | undefined;
    let coordinator!: AutopilotCoordinator;
    const writeConfig = async () => {
      await mkdir(join(repository, '.gestalt'), { recursive: true });
      await writeFile(
        config,
        JSON.stringify({
          version: 1,
          suites: [
            {
              id: 'full',
              repository,
              ...(target
                ? { target: 'synthetic' }
                : { command: process.execPath, args: ['test.cjs'] }),
              timeoutMs: 5000,
              maxOutputBytes: 4096,
            },
          ],
        }),
        { mode: 0o600 },
      );
    };
    type Request = { id: number; method: string; params: unknown };
    let dispatch: ((request: Request) => Promise<unknown>) | undefined;
    let tools: Array<{ name: string }> = [];
    const app = await composeRelayApp({
      root,
      dataDir: join(base, 'state'),
      homeDirectory: join(base, 'home'),
      ...(disabled ? { testRunnerEnabled: false } : {}),
      ...(target
        ? {
            autopilotSchedule: () => () => {},
            onAutopilotCoordinator: (value: AutopilotCoordinator) => {
              coordinator = value;
            },
            autopilotActivity: (sessionId: string) => {
              const observedAt = new Date().toISOString();
              return {
                sessionId,
                rootThreadId: 'host-root',
                confidence: 'fresh' as const,
                root: {
                  state: activeTurnId ? ('working' as const) : ('idle' as const),
                  reason: activeTurnId ? ('turnActive' as const) : ('turnCompleted' as const),
                  observedAt,
                  lastActivityAt: observedAt,
                },
                aggregateSubagents: 'idle' as const,
                subagents: assigned
                  ? [
                      {
                        id: 'writer',
                        threadId: 'writer',
                        taskPath: '/root/l1',
                        canonicalTaskName: 'l1',
                        canonicalPosition: 'L1',
                        continuationGeneration: 1,
                        state: 'idle' as const,
                        reason: 'turnCompleted' as const,
                        outcome: 'partial' as const,
                        observedAt,
                        lastActivityAt: observedAt,
                        ownedProcesses: [],
                      },
                    ]
                  : [],
              };
            },
            hostTestTargets: [
              {
                id: 'synthetic',
                suite: 'full',
                repository,
                sourceFiles: ['.gitignore', 'test.cjs'],
                configurationSha256: transport.configurationSha256,
                runtimeIdentity: 'synthetic-process-v1',
                checkoutRoot: transport.root,
                retentionMs: 60_000,
                transport,
              },
            ],
          }
        : {}),
      passkeyAuthEnabled: false,
      relyingParty: {
        publicOrigin: 'http://localhost:3000',
        rpId: 'localhost',
        rpName: 'Gestalt Mobile',
      },
      installedCodexVersion: 'codex-cli 0.164.0',
      startAppServers: true,
      profiles: {
        list: async () => [],
        require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
      },
      launchAppServer: () => ({
        rpc: {
          request: async (method, params) => {
            if (method === 'thread/start') {
              tools = (params as { dynamicTools: typeof tools }).dynamicTools;
              return { thread: { id: 'host-root' } };
            }
            if (method === 'model/list') return { data: [{ id: 'fixture' }] };
            if (method === 'turn/start')
              return { turn: { id: 'host-turn', status: 'inProgress', items: [] } };
            if (method === 'skills/list')
              return { data: [{ cwd: repository, skills: [], errors: [] }] };
            if (method === 'thread/read')
              return { thread: { id: 'host-root', status: { type: 'idle' }, turns: [] } };
            return {};
          },
          onNotification: () => () => {},
          onServerRequest: (listener) => {
            dispatch = listener;
            return () => {};
          },
        },
        close: () => {},
        onExit: () => () => {},
      }),
    });
    onTestFinished(() => app.close());
    const bootstrap = (await app.inject('/api/bootstrap')).json();
    const workspace = bootstrap.workspaces[0].children.find(
      (entry: { name: string }) => entry.name === 'workspace',
    );
    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { origin: 'http://localhost:3000' },
      payload: { workspaceId: workspace.id, profile: 'default', provider: 'codex' },
    });
    expect(created.statusCode).toBe(202);
    const sessionId = created.json().id;
    await vi.waitFor(async () =>
      expect((await app.inject('/api/sessions/' + sessionId)).json().state).toBe('ready'),
    );
    expect(tools.some((tool) => tool.name === 'gestalt_test_runner')).toBe(true);
    let id = 0;
    const toolCall = async (tool: string, args: unknown, threadId = 'host-root') => {
      const response = (await dispatch!({
        id: ++id,
        method: 'item/tool/call',
        params: { threadId, turnId: activeTurnId, tool, arguments: args },
      })) as { contentItems: Array<{ text: string }> };
      return JSON.parse(response.contentItems[0].text);
    };
    const call = (args: unknown, threadId = 'host-root') =>
      toolCall('gestalt_test_runner', args, threadId);
    if (disabled) {
      await writeConfig();
      expect(await call({ operation: 'list' })).toEqual({ error: 'hostTestRunnerDisabled' });
      return;
    }
    expect(await call({ operation: 'list' })).toEqual({ suites: [] });
    await writeConfig();
    expect(await call({ operation: 'list' })).toMatchObject({ suites: [{ id: 'full' }] });
    expect(
      await call({
        operation: 'start',
        suite: 'full',
        requestId: randomUUID(),
        command: 'override',
      }),
    ).toEqual({ error: 'invalidRequest' });
    const run = await call({
      operation: 'start',
      suite: 'full',
      requestId: randomUUID(),
    });
    expect(run.state).toBe('running');
    await vi.waitFor(
      async () =>
        expect((await call({ operation: 'status', runId: run.runId })).state).toBe('passed'),
      { timeout: 5000 },
    );
    if (target) {
      const result = await call({ operation: 'status', runId: run.runId });
      expect(result.target).toMatchObject({
        id: 'synthetic',
        outcome: 'completed',
        runtime: { platform: process.platform },
      });
      expect(transport.executions).toBe(1);
      expect(await call({ operation: 'artifacts', runId: run.runId })).toMatchObject({
        artifacts: [
          { id: visual.originalId },
          { id: visual.previewId },
          { id: visual.regionId },
          { id: visual.findingsId },
        ],
      });
      expect(
        await call({
          operation: 'retrieveArtifact',
          runId: run.runId,
          artifactId: visual.previewId,
        }),
      ).toEqual({ error: 'writerUnavailable' });
      const planPath = join(repository, '.gestalt/artifact-access.org');
      await writeFile(
        planPath,
        '#+TITLE: Artifact assignment\n* WIP [#A] Work\n:PROPERTIES:\n:ID: work\n:SKILLS: $gestalt:org-plan\n:REVIEW_STATUS: UNREVIEWED\n:END:\n- Effort :: Small\n- Goal :: Inspect scoped artifacts.\n- Notes :: Synthetic assignment.\n** WIP [#A] Child\n:PROPERTIES:\n:ID: child\n:END:\n- Why :: Verify access.\n- Change :: Inspect the approved image.\n- Tests :: Exercise the host.\n- Done when :: Ownership is verified.\n',
      );
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/sessions/${sessionId}/plan`,
            headers: { origin: 'http://localhost:3000' },
            payload: { planName: '.gestalt/artifact-access.org' },
          })
        ).statusCode,
      ).toBe(200);
      const directory = planStatusDirectoryPath(repository, sessionId);
      await mkdir(directory, { recursive: true });
      await writeFile(
        planStatusFilePath(directory, planPath),
        JSON.stringify({
          schemaVersion: 1,
          planPath,
          reason: 'supervision-start',
          updatedAt: new Date().toISOString(),
        }),
      );
      await vi.waitFor(async () =>
        expect((await app.inject(`/api/sessions/${sessionId}/plan`)).statusCode).toBe(200),
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/sessions/${sessionId}/restore`,
            headers: { origin: 'http://localhost:3000' },
          })
        ).statusCode,
      ).toBe(200);
      expect(coordinator.reconcileExecutorBinding(sessionId).status).toBe('ready');
      const staged = await call({
        operation: 'retrieveArtifact',
        runId: run.runId,
        artifactId: visual.previewId,
      });
      expect(staged).toMatchObject({ verified: true, artifact: { id: visual.previewId } });
      expect(await readFile(staged.path)).toEqual(visual.content.get(visual.previewId));
      for (const operation of ['start', 'cancel', 'status', 'artifacts', 'retrieveArtifact'])
        expect(
          await call(
            {
              operation,
              runId: run.runId,
              suite: 'full',
              requestId: randomUUID(),
              artifactId: visual.previewId,
            },
            'writer',
          ),
        ).toEqual({ error: 'rootSupervisorRequired' });
      expect(
        await call({ operation: 'verifyArtifact', runId: run.runId, artifactId: visual.previewId }),
      ).toMatchObject({ verified: true });
      assigned = false;
      expect(
        await call({
          operation: 'retrieveArtifact',
          runId: run.runId,
          artifactId: visual.regionId,
        }),
      ).toEqual({ error: 'writerUnavailable' });
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/sessions/${sessionId}/turns`,
            headers: { origin: 'http://localhost:3000' },
            payload: { text: 'Synthetic target completion wait' },
          })
        ).statusCode,
      ).toBe(202);
      activeTurnId = (await app.inject(`/api/sessions/${sessionId}`)).json().activeTurnId;
      expect(activeTurnId).toBe('host-turn');
      const database = new DatabaseSync(join(base, 'state/relay.sqlite'));
      onTestFinished(() => database.close());
      const count = (type: string) =>
        database
          .prepare('SELECT COUNT(*) AS count FROM session_events WHERE session_id=? AND type=?')
          .get(sessionId, type)?.count as number;
      let release!: () => void;
      let entered!: () => void;
      let ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      transport.beforeExecute = async () => {
        entered();
        await gate;
      };
      const held = await call({ operation: 'start', suite: 'full', requestId: randomUUID() });
      try {
        await ready;
        const wakes = count('autopilot.wait-woken');
        const registrations = count('autopilot.wait-registered');
        expect(await call({ operation: 'wait', runId: held.runId, maxWaitMs: 60_000 })).toEqual({
          accepted: true,
          runId: held.runId,
        });
        expect(await call({ operation: 'wait', runId: held.runId, maxWaitMs: 60_000 })).toEqual({
          accepted: true,
          runId: held.runId,
        });
        expect(count('autopilot.wait-registered')).toBe(registrations + 1);
        expect(coordinator.rootProcessCompleted(sessionId, run.runId)).toBe(false);
        expect(count('autopilot.wait-woken')).toBe(wakes);
        release();
        await vi.waitFor(() => expect(count('autopilot.wait-woken')).toBe(wakes + 1));
        // A reconnected client reads session and compact health without consuming the result.
        expect((await app.inject(`/api/sessions/${sessionId}`)).statusCode).toBe(200);
        const health = await toolCall('gestalt_org_plan_health', { view: 'compact' });
        expect(health.snapshot.tests).toMatchObject({
          running: 0,
          unread: 1,
          runs: [{ runId: held.runId, state: 'passed', evidenceEligible: false }],
        });
        expect(
          await toolCall('gestalt_org_plan_health', {
            view: 'compact',
            sinceRevision: health.revision,
          }),
        ).toEqual({ revision: health.revision, unchanged: true });
        expect(coordinator.rootProcessCompleted(sessionId, held.runId)).toBe(false);
        expect(count('autopilot.wait-woken')).toBe(wakes + 1);
        expect(await call({ operation: 'wait', runId: held.runId })).toMatchObject({
          accepted: false,
          reason: 'runCompleted',
          result: {
            runId: held.runId,
            state: 'passed',
            counts: null,
            evidence: { eligible: false },
          },
        });
        expect(
          (await toolCall('gestalt_org_plan_health', { view: 'compact' })).snapshot.tests.unread,
        ).toBe(0);
      } finally {
        release();
        await vi.waitFor(() => expect(transport.pendingExecutions).toBe(0));
      }

      ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const racing = await call({ operation: 'start', suite: 'full', requestId: randomUUID() });
      await ready;
      const originalRequest = LocalHostTestRunner.prototype.request;
      let intercepted = false;
      const completedBefore = count('host-test.completed');
      const registrationsBefore = count('autopilot.wait-registered');
      const request = vi
        .spyOn(LocalHostTestRunner.prototype, 'request')
        .mockImplementation(async function (this: LocalHostTestRunner, owner, input) {
          const response = await originalRequest.call(this, owner, input);
          if (!intercepted && input.operation === 'status' && input.runId === racing.runId) {
            intercepted = true;
            expect((response as HostTestResult).state).toBe('running');
            release();
            await vi.waitFor(() => expect(count('host-test.completed')).toBe(completedBefore + 1));
          }
          return response;
        });
      try {
        expect(await call({ operation: 'wait', runId: racing.runId })).toMatchObject({
          accepted: false,
          reason: 'runCompleted',
          result: { state: 'passed', runId: racing.runId },
        });
        expect(intercepted).toBe(true);
        expect(count('autopilot.wait-registered')).toBe(registrationsBefore);
        expect(transport.executions).toBe(3);
      } finally {
        release();
        request.mockRestore();
        await vi.waitFor(() => expect(transport.pendingExecutions).toBe(0));
      }
    }
  },
  15000,
);
