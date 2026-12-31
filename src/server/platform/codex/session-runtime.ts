/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { isDeepStrictEqual } from 'node:util';
import { gitCommitTool, githubRouteTool } from '../../../shared/contracts/git-commit.js';
import { githubOperationTool } from '../../../shared/contracts/github-operation.js';
import { sessionAccountKey } from '../../features/sessions/model/account-binding.js';
import { resolvePolicyModel } from '../../../shared/model-class.js';
import { ORG_PLAN_CAPABILITIES } from '../plans/org-plan-capabilities.js';
import { matchesGoal } from '../../features/plans/application/org-plan-goal.js';
import { WorkspaceSessionConflict } from '../../features/sessions/application/workspace-conflict.js';
import type { RuntimeReleaseStore } from '../../features/sessions/application/runtime-release-store.js';
import { readExecutorConfiguration } from './executor-configuration.js';
import type {
  SessionScratch,
  ServiceScratchLease,
} from '../../features/sessions/application/session-scratch.js';
import { readCodexPolicyCatalog } from './codex-model-catalog.js';
import type { RuntimePolicyCatalogRead } from '../../features/plans/application/executor-launch-validation.js';

import {
  RelaySession,
  type RelaySessionSnapshot,
} from '../../features/sessions/model/relay-session.js';
import { randomUUID } from 'node:crypto';
import { decodeWeeklyWindow, decodeWeeklyResetCandidate } from './codex-allowance.js';
import type { WeeklyResetAccount } from '../../features/catalog/application/codex-auto-reset.js';
import {
  createPlanMeasurementSnapshot,
  type RateLimitWindow,
  type ThreadTokenBreakdown,
} from '../../features/plans/application/measurement-snapshot.js';
import type { HistoryTurn } from '../../features/sessions/get-history/history-mapper.js';
import type { PlanStatusLease, PlanStatusSource } from '../../features/plans/application/ports.js';
import {
  canRebindMissingRollout,
  rebindMissingRollout,
  type MissingRolloutRecovery,
} from '../../features/sessions/restore-session/use-case.js';
import { gestaltQuizDynamicTool } from '../../../shared/contracts/quiz.js';
import { gestaltOrgPlanAttentionDynamicTool } from '../../../shared/contracts/org-plan-attention.js';
import { gestaltOrgPlanCheckpointDynamicTool } from '../../../shared/contracts/org-plan-checkpoint.js';
import { recordHandoffTool } from '../../../shared/contracts/org-plan-record.js';
import { gestaltOrgPlanHealthDynamicTool } from '../../../shared/contracts/org-plan-health.js';
import { gestaltTestRunnerDynamicTool } from '../../../shared/contracts/host-tests.js';
import { gestaltAutopilotWaitLeaseDynamicTool } from '../../../shared/contracts/autopilot-wait-lease.js';
import { gestaltAgentCapacityRecoveryDynamicTool } from '../../../shared/contracts/agent-capacity-recovery.js';
import { gestaltOrgPlanTakeoverDynamicTool } from '../../../shared/contracts/org-plan-takeover.js';
import { gestaltOrgPlanReplaceExecutorDynamicTool } from '../../../shared/contracts/org-plan-replace-executor.js';
import { gestaltManagedPlaywrightDynamicTool } from '../../../shared/contracts/managed-playwright.js';
import { countDiffLines } from '../../../shared/contracts/file-change.js';
import { threadPlanName } from './thread-plan-name.js';
import type { SupervisedPlan } from '../../features/plans/domain/supervised-plan.js';
import {
  WriterAcquisitionError,
  type WriterAcquisition,
} from '../../features/sessions/application/writer-acquisition.js';
import {
  CodexJsonRpcError,
  isCodexThreadWriterBusy,
  isMissingCodexThreadRollout,
} from './json-rpc-client.js';
import { resolvedServerRequestId } from './server-request.js';
import type { CodexCapabilityState } from './capability-contracts.js';
import { capabilityDeadline } from './capability-deadline.js';
import { McpStartupTracker } from './mcp-startup-failure.js';
import type { McpStartupStatus } from '../../../shared/contracts/mcp-startup-failure.js';

export type AppServer = {
  rpc: {
    request(method: string, params: unknown, current?: () => boolean): Promise<unknown>;
    onNotification(
      listener: (notification: { method: string; params: unknown }) => void,
    ): () => void;
    onServerRequest(
      listener: (request: {
        id: number;
        method: string;
        params: unknown;
        instance?: symbol;
      }) => Promise<unknown>,
    ): () => void;
    onServerResponseSettled?(
      listener: (settlement: {
        id: number;
        outcome: 'resultWritten' | 'errorWritten' | 'writeFailed';
        instance?: symbol;
      }) => void,
    ): () => void;
  };
  close(): void;
  closeAndWait?(): Promise<void>;
  onExit?(listener: () => void): () => void;
};

export type AppServerLaunchInput = {
  session?: RelaySessionSnapshot;
  purpose?: 'catalog';
  profile: string;
  cwd: string;
  environment?: Readonly<Record<string, string>>;
};

/** Sticky thread config keeps skill paths out of the app-server process argv. */
export function threadSkillConfig(
  skillsConfig?: readonly { path: string; enabled: boolean }[],
  modelConfig: Record<string, unknown> = {},
): Record<string, unknown> {
  const conditional = (modelConfig.skills as { config?: unknown[] } | undefined)?.config ?? [];
  return {
    config: {
      ...modelConfig,
      'tools.update_plan.enabled': true,
      ...(skillsConfig === undefined
        ? {}
        : { skills: { config: [...skillsConfig, ...conditional] } }),
    },
  };
}

export type RestoreSessionResult =
  | { session: RelaySessionSnapshot; historyUnavailable: false; replacementCreated: false }
  | MissingRolloutRecovery;

type PendingRequest = {
  abort: AbortController;
  transportInstance?: symbol;
  resolve(result: unknown): void;
  reject(reason: Error): void;
  settling?: boolean;
};

export type DirectChildThread = Readonly<{
  createdAt?: string;
  id: string;
  status?: string;
  /** `thread/list` omitted or changed its documented status shape. */
  qualified?: boolean;
  nickname?: string;
  role?: string;
  model?: string;
  taskPath?: string;
}>;

/** Bounded provenance supplied before shared notifications lose thread context. */
export type NotificationOrigin = Readonly<{
  kind: 'root' | 'child' | 'unknown';
  /** Local resource lifetime; separates measurements across restarts. */
  runtimeId?: string;
  physicalTurnId?: string;
  physicalThreadId?: string;
}>;

export type OwnedChildProcess = Readonly<{
  processId: string;
  itemId: string;
  ownerThreadId: string;
  ownerTaskPath: string;
  ownership: 'executor' | 'supervisor';
  state:
    | 'running'
    | 'detached-active'
    | 'exited-awaiting-result'
    | 'result-consumed'
    | 'terminated-for-budget';
  observedAt: string;
  elapsedMs: number;
  cpuPercent: number | null;
  rssBytes: number | null;
  osPid?: number;
  exitStatus?: number;
  resultArtifact?: string;
}>;

/** One private owner for every resource acquired for a live Codex child. */
class SessionResource {
  gitEnvironment?: Record<string, string>;
  gitSettingsChanged = false;
  accountKey = '';
  sessionSnapshot?: RelaySessionSnapshot;
  scratchLease?: ServiceScratchLease;
  private disposed = false;
  private explicitShutdown = false;
  readonly pendingRequests = new Map<string, PendingRequest>();
  threadId: string | undefined;
  rootUsage?: { threadId: string; total: ThreadTokenBreakdown | undefined };
  /** Only locally created roots are known empty, until any root turn is attempted or observed. */
  historyKnownEmpty = false;
  pendingThreadName: string | undefined;
  writtenThreadName: string | undefined;
  readonly capabilities = new Map<string, boolean>();
  readonly spawnedAgentModels = new Map<string, string>();
  readonly attemptedAgentModelRecovery = new Set<string>();
  /** Local race fence only; never presented as a runtime-issued settings revision. */
  readonly configurationChanges = new Map<string, number>();
  readonly ownedChildProcesses = new Map<string, OwnedChildProcess>();
  /** Retries from a durable Autopilot issued command reuse this opaque action id. */
  readonly completedProcessActions = new Map<string, boolean>();
  readonly turnThreads = new Map<string, string>();
  readonly childThreads = new Set<string>();
  readonly mcpStartup = new McpStartupTracker();

  constructor(
    readonly sessionId: string,
    readonly process: AppServer,
    public skillsConfig: readonly { path: string; enabled: boolean }[] | undefined,
    public modelConfig: Record<string, unknown>,
    readonly planStatusLease: PlanStatusLease | undefined,
    readonly planMeasurementToken: string,
    private unregister: readonly (() => void)[],
    private readonly onDisposed: () => void,
  ) {}

  retrieval: CodexCapabilityState | undefined;
  readonly capabilityFailuresReported = new Set<string>();
  readonly readinessPublished = new Map<string, string>();
  readinessDeadline = capabilityDeadline();

  dispose(): boolean {
    if (this.disposed) return false;
    this.disposed = true;
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error('CODEX_SERVER_REQUEST_CANCELLED'));
    }
    this.pendingRequests.clear();
    for (const unsubscribe of this.unregister) unsubscribe();
    this.process.close();
    this.planStatusLease?.close();
    this.onDisposed();
    return true;
  }

  beginExplicitShutdown(): void {
    this.explicitShutdown = true;
  }

  get exitedUnexpectedly(): boolean {
    return !this.explicitShutdown;
  }

  get active(): boolean {
    return !this.disposed;
  }
  get executionActive(): boolean {
    return !this.disposed && !this.explicitShutdown;
  }
  attach(unregister: readonly (() => void)[]): void {
    this.unregister = unregister;
  }
}

export class CodexSessionRuntime {
  /** Trusted read-only port for the current controller-bound child on its owning process. */
  async readExecutorConfiguration(
    input: Readonly<{
      sessionId: string;
      rootThreadId: string;
      threadId: string;
      taskPath: string;
    }>,
  ) {
    const resource = this.sessions.get(input.sessionId);
    if (!resource || !resource.active || resource.threadId !== input.rootThreadId)
      return { kind: 'unavailable', code: 'RUNTIME_UNAVAILABLE' } as const;
    if (!resource.configurationChanges.has(input.threadId)) {
      if (resource.configurationChanges.size >= 256)
        return { kind: 'unavailable', code: 'RUNTIME_UNAVAILABLE' } as const;
      resource.configurationChanges.set(input.threadId, 0);
    }
    const changes = resource.configurationChanges.get(input.threadId);
    return readExecutorConfiguration(
      resource.process.rpc,
      input,
      () =>
        resource.active &&
        this.sessions.get(input.sessionId) === resource &&
        resource.threadId === input.rootThreadId &&
        resource.configurationChanges.get(input.threadId) === changes,
    );
  }
  private readonly serverResponseListeners = new Set<
    (
      sessionId: string,
      requestId: string,
      outcome: 'resultWritten' | 'errorWritten' | 'writeFailed',
    ) => void
  >();
  constructor(
    private readonly launch: (input: AppServerLaunchInput) => AppServer | Promise<AppServer>,
    // Kept as an ignored compatibility slot while callers migrate from the old
    // correlated-map constructor shape.  Live ownership is `sessions` only.
    _legacyProcesses: Map<string, AppServer> | undefined = undefined,
    private readonly onNotification?: (
      sessionId: string,
      notification: { method: string; params: unknown },
      origin: NotificationOrigin,
    ) => void,
    private readonly onServerRequest?: (
      sessionId: string,
      request: { id: number; method: string; params: unknown },
      origin: NotificationOrigin,
      respond: (result: unknown) => boolean,
      requestSignal: AbortSignal,
    ) => boolean | Promise<boolean>,
    private readonly onProcessExit?: (sessionId: string) => void,
    private readonly resolveSkills?: (
      session: RelaySessionSnapshot,
    ) => Promise<readonly { path: string; enabled: boolean }[] | undefined>,
    private readonly planStatusSource?: PlanStatusSource,
    private readonly onPlanStatus?: (
      sessionId: string,
      update: import('../../features/plans/application/ports.js').PlanStatusUpdate,
    ) => void,
    private readonly planMeasurementBaseUrl?: string,
    // Compatibility slot: blocking app-server requests wait for explicit input.
    _legacyRequestTimeoutMs: number | undefined = undefined,
    private readonly maxPendingRequests = 64,
    private readonly readerCwd?: string,
    private readonly resolveModelConfig?: (
      session: RelaySessionSnapshot,
    ) => Promise<Record<string, unknown>>,
    private readonly retrieval?: {
      prepare(
        session: RelaySessionSnapshot,
        rpc: AppServer['rpc'],
        config: Record<string, unknown>,
        deadline: number,
      ): Promise<CodexCapabilityState>;
      verify(
        rpc: AppServer['rpc'],
        threadId: string,
        state: CodexCapabilityState,
      ): Promise<boolean>;
      needsResume?(session: RelaySessionSnapshot): boolean | Promise<boolean>;
      release?(sessionId: string): void;
      observe?(sessionId: string, notification: { method: string; params: unknown }): void;
      bound?(state: CodexCapabilityState, threadId: string): void;
    },
    private readonly requireExecutorAdmission?: (
      sessionId: string,
      threadId: string,
    ) => void | Promise<void | { model: string; reasoningEffort: string; assertCurrent(): void }>,
    private readonly scratch?: SessionScratch,
    private readonly runtimeReleases?: RuntimeReleaseStore,
    private readonly goalDriver: (id: string) => boolean = () => false,
    private readonly gitEnvironment?: (sessionId: string) => Promise<Record<string, string>>,
    private readonly accountBoundary?: {
      revalidate(session: RelaySessionSnapshot): Promise<RelaySessionSnapshot>;
      key?(session: RelaySessionSnapshot): string;
      weeklyResetAccount?(
        session: RelaySessionSnapshot,
        allowed: () => boolean,
      ): WeeklyResetAccount | null;
    },
  ) {
    void _legacyProcesses;
    void _legacyRequestTimeoutMs;
  }
  private readonly sessions = new Map<string, SessionResource>();
  private gitRevision = 0;
  reconcileGitEnvironment(id: string, expected: Record<string, string>) {
    const current = this.sessions.get(id)?.gitEnvironment;
    const refreshPending = !!current && !isDeepStrictEqual(current, expected);
    if (refreshPending) this.invalidateGitSettings(id);
    return { refreshPending, environment: current ?? expected };
  }
  invalidateGitSettings(id?: string): void {
    this.gitRevision++;
    for (const resource of this.sessions.values()) {
      if (id === undefined || id === resource.sessionId) resource.gitSettingsChanged = true;
    }
  }
  private readonly historyShutdown = new AbortController();
  private readonly historyReads = new Map<
    string,
    Promise<{ turns: HistoryTurn[]; activeTurnId: string | null }>
  >();
  private readonly childTopologyReads = new Map<string, Promise<readonly DirectChildThread[]>>();
  private readonly writerAcquisitions = new Map<string, Promise<WriterAcquisition>>();
  private readonly writerAcquisitionTasks = new Map<string, Set<Promise<WriterAcquisition>>>();
  private readonly releaseEpochs = new Map<string, number>();
  private readonly releasingSessions = new Set<string>();
  private readonly forgetReleases = new Map<string, Promise<void>>();
  private readonly liveResources = new Map<string, Set<SessionResource>>();
  private readonly confirmedWorkspaceReleases = new Set<string>();
  private readonly resourceCreations = new Map<string, Set<Promise<SessionResource>>>();
  private readonly resourceReleases = new Map<SessionResource, Promise<void>>();

  private async accountSession(session: RelaySessionSnapshot): Promise<RelaySessionSnapshot> {
    if (!this.accountBoundary && session.account && session.account.mode !== 'legacy')
      throw new Error('MANAGED_UNSUPPORTED');
    let current: RelaySessionSnapshot;
    try {
      current = (await this.accountBoundary?.revalidate(session)) ?? session;
    } catch (error) {
      const owner = this.sessions.get(session.id)?.sessionSnapshot;
      if (owner && sessionAccountKey(owner) === sessionAccountKey(session)) this.stop(session.id);
      throw error;
    }
    const resource = this.sessions.get(session.id);
    if (resource && resource.accountKey !== this.accountKey(current)) {
      resource.dispose();
      await this.confirmResourceRelease(resource);
    }
    return current;
  }
  revalidateSession(session: RelaySessionSnapshot): Promise<RelaySessionSnapshot> {
    return this.accountSession(session);
  }
  private accountKey(session: RelaySessionSnapshot): string {
    return this.accountBoundary?.key?.(session) ?? sessionAccountKey(session);
  }
  private creationFence(id: string): () => void {
    const epoch = this.releaseEpochs.get(id) ?? 0;
    return () => {
      if (this.releasingSessions.has(id) || (this.releaseEpochs.get(id) ?? 0) !== epoch)
        throw new Error('CODEX_SESSION_START_FENCED');
    };
  }

  /** Current runtime observations only; durable workspace selection is never rewritten. */
  async readRetrievalReadiness(sessionId: string) {
    const owner = this.sessions.get(sessionId)?.sessionSnapshot;
    if (owner) await this.accountSession(owner);
    const resource = this.sessions.get(sessionId);
    if (!resource?.active || !resource.threadId || !resource.retrieval) return null;
    const current = () => resource.active && this.sessions.get(sessionId) === resource;
    const repositories =
      (await resource.retrieval.repositories?.snapshot(
        resource.process.rpc,
        resource.threadId,
        current,
      )) ?? [];
    if (!current()) return null;
    return {
      runtimeId: resource.retrieval.repositories?.runtimeId ?? null,
      observedAt: new Date().toISOString(),
      connections: (resource.retrieval.capabilities ?? []).map(({ serverName, readiness }) => ({
        serverName,
        readiness,
      })),
      repositories,
    };
  }

  async start(
    session: RelaySessionSnapshot,
    now: string,
    fence?: { assertCurrent(): void; beforeThreadStart(): void },
  ): Promise<RelaySessionSnapshot> {
    const releaseFence = this.creationFence(session.id);
    session = await this.accountSession(session);
    releaseFence();
    fence?.assertCurrent();
    const resource = await this.createResource(session, 'execution', releaseFence);
    const assertCurrent = () => {
      releaseFence();
      fence?.assertCurrent();
      if (fence && !resource.active) throw new Error('CODEX_SESSION_START_FENCED');
    };
    const beforeThreadStart = () => {
      assertCurrent();
      fence?.beforeThreadStart();
    };
    try {
      assertCurrent();
      await resource.process.rpc.request('initialize', {
        clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      await this.prepareRetrieval(resource, session);
      const startedThreadId = await this.startThread(
        resource.process,
        session,
        resource.skillsConfig,
        resource.modelConfig,
        beforeThreadStart,
      );
      resource.threadId = startedThreadId;
      if (resource.retrieval) this.retrieval?.bound?.(resource.retrieval, startedThreadId);
      await this.verifyRetrieval(resource, session, true, beforeThreadStart);
      resource.historyKnownEmpty = true;
      await this.scratch?.associateProviderThread(session, 'codex', resource.threadId!);
      assertCurrent();
      this.sessions.set(session.id, resource);
      await this.writePendingThreadName(session.id);
      assertCurrent();
      return this.withEffectiveRetrieval(
        RelaySession.rehydrate(session)
          .bindThread(resource.threadId!, now)
          .supportsAttentionTool(now).snapshot,
        resource,
      );
    } catch (error) {
      resource.dispose();
      throw error;
    }
  }

  stop(sessionId: string): void {
    const resource = this.sessions.get(sessionId);
    resource?.beginExplicitShutdown();
    resource?.dispose();
    if (resource) void this.confirmResourceRelease(resource).catch(() => undefined);
  }

  /** Confirm only resources opened for this failed recovery. Each captured
   * resource owns its process/lease; no session-wide cancellation crosses waits.
   */
  async releaseFailedRestore(
    recovery: RelaySessionSnapshot,
    stillCurrent: () => boolean,
  ): Promise<void> {
    const belongsToRecovery = (resource: SessionResource) => {
      const source = resource.sessionSnapshot;
      return (
        source?.id === recovery.id &&
        source.provider === recovery.provider &&
        source.workspaceId === recovery.workspaceId &&
        source.workspacePath === recovery.workspacePath &&
        source.threadId === recovery.threadId &&
        source.state === recovery.state &&
        source.updatedAt === recovery.updatedAt &&
        source.failureCount === recovery.failureCount
      );
    };
    const hasActiveMatch = () =>
      [...(this.liveResources.get(recovery.id) ?? [])].some(
        (resource) => resource.active && belongsToRecovery(resource),
      );
    // A marker can identify recovery metadata, never prove that a live handle
    // failed. Runtime failure disposal is the additional ownership evidence.
    if (stillCurrent() && hasActiveMatch()) throw new Error('SESSION_RELEASE_UNCONFIRMED');
    const resources = [...(this.liveResources.get(recovery.id) ?? [])].filter(
      (resource) => !resource.active && belongsToRecovery(resource),
    );
    for (const resource of resources) {
      resource.beginExplicitShutdown();
      resource.dispose();
      await this.confirmResourceRelease(resource, true);
    }
    if (stillCurrent() && hasActiveMatch()) throw new Error('SESSION_RELEASE_UNCONFIRMED');
    // Shared session services/release evidence belong to the current owner.
    // Recheck after every awaited process release before touching them.
    if (
      stillCurrent() &&
      !this.sessions.has(recovery.id) &&
      !this.liveResources.get(recovery.id)?.size &&
      !this.resourceCreations.get(recovery.id)?.size &&
      !this.writerAcquisitionTasks.get(recovery.id)?.size
    ) {
      this.retrieval?.release?.(recovery.id);
      if (resources.length) {
        this.runtimeReleases?.confirm(recovery);
        this.confirmedWorkspaceReleases.add(recovery.id);
      }
    }
  }

  /** Forget requires actual release, including resources still starting or already closing. */
  async releaseForForget(session: RelaySessionSnapshot): Promise<void> {
    const existing = this.forgetReleases.get(session.id);
    if (existing) return existing;
    this.releasingSessions.add(session.id);
    this.releaseEpochs.set(session.id, (this.releaseEpochs.get(session.id) ?? 0) + 1);
    const task = Promise.resolve().then(() => this.releaseSessionResources(session));
    this.forgetReleases.set(session.id, task);
    try {
      await task;
    } finally {
      if (this.forgetReleases.get(session.id) === task) this.forgetReleases.delete(session.id);
      this.releasingSessions.delete(session.id);
    }
  }
  private async releaseSessionResources(session: RelaySessionSnapshot): Promise<void> {
    let observedResource = false;
    for (const resource of this.liveResources.get(session.id) ?? []) {
      observedResource = true;
      resource.beginExplicitShutdown();
      if (resource.active) {
        if (session.activeTurnId) await this.interruptTurn(session, session.activeTurnId);
        if (resource.childThreads.size > 64) throw new Error('SESSION_RELEASE_UNCONFIRMED');
        for (const threadId of resource.childThreads)
          await this.interruptExecutor(session, threadId);
        for (const claim of [...resource.ownedChildProcesses.values()]) {
          if (!['running', 'detached-active'].includes(claim.state)) continue;
          const present = async () => {
            const result = asRecord(
              await resource.process.rpc.request('thread/backgroundTerminals/list', {
                threadId: claim.ownerThreadId,
                limit: 64,
              }),
            );
            if (
              !Array.isArray(result?.data) ||
              result.data.length > 64 ||
              result.nextCursor ||
              result.data.some(
                (item) =>
                  !boundedString(asRecord(item)?.processId, 256) ||
                  !boundedString(asRecord(item)?.itemId, 256),
              )
            )
              throw new Error('SESSION_RELEASE_UNCONFIRMED');
            return result.data.some(
              (item) =>
                asRecord(item)?.processId === claim.processId &&
                asRecord(item)?.itemId === claim.itemId,
            );
          };
          if (await present()) {
            const stopped = asRecord(
              await resource.process.rpc.request('thread/backgroundTerminals/terminate', {
                threadId: claim.ownerThreadId,
                processId: claim.processId,
              }),
            );
            if (stopped?.terminated !== true || (await present()))
              throw new Error('SESSION_RELEASE_UNCONFIRMED');
          }
          resource.ownedChildProcesses.delete(
            childProcessKey(claim.ownerThreadId, claim.processId),
          );
        }
      }
      resource.dispose();
    }
    await Promise.allSettled([
      ...(this.resourceCreations.get(session.id) ?? []),
      ...(this.writerAcquisitionTasks.get(session.id) ?? []),
    ]);
    while (this.writerAcquisitionTasks.get(session.id)?.size)
      await Promise.allSettled([...(this.writerAcquisitionTasks.get(session.id) ?? [])]);
    for (const resource of this.liveResources.get(session.id) ?? []) {
      observedResource = true;
      resource.beginExplicitShutdown();
      resource.dispose();
      await this.confirmResourceRelease(resource, true);
    }
    this.retrieval?.release?.(session.id);
    if (observedResource && !this.liveResources.get(session.id)?.size) {
      this.runtimeReleases?.confirm(session);
      this.confirmedWorkspaceReleases.add(session.id);
    }
  }

  private confirmResourceRelease(resource: SessionResource, strict = false): Promise<void> {
    const prior = this.resourceReleases.get(resource);
    if (prior) return prior;
    const task = (async () => {
      if (!resource.process.closeAndWait) {
        if (strict || resource.scratchLease) throw new Error('SESSION_RELEASE_UNCONFIRMED');
        return;
      }
      await resource.process.closeAndWait();
      if (
        [...resource.ownedChildProcesses.values()].some((claim) =>
          ['running', 'detached-active'].includes(claim.state),
        )
      )
        throw new Error('SESSION_RELEASE_UNCONFIRMED');
      await resource.scratchLease?.release();
      const live = this.liveResources.get(resource.sessionId);
      live?.delete(resource);
      if (!live?.size) this.liveResources.delete(resource.sessionId);
    })();
    this.resourceReleases.set(resource, task);
    void task
      .finally(() => {
        this.resourceReleases.delete(resource);
      })
      .catch(() => undefined);
    return task;
  }

  async release(sessionId: string): Promise<void> {
    const resource = this.sessions.get(sessionId);
    // Mark intent before the await below: a process-exit callback can race the
    // unsubscribe response, but it must not turn an explicit close into recovery.
    resource?.beginExplicitShutdown();
    if (resource?.threadId) {
      try {
        await resource.process.rpc.request('thread/unsubscribe', { threadId: resource.threadId });
      } catch {
        // Closing the child still releases relay ownership if Codex has already exited.
      }
    }
    this.stop(sessionId);
    this.retrieval?.release?.(sessionId);
  }

  /** Replaces only this session's app-server while retaining its durable root thread. */
  async recycle(session: RelaySessionSnapshot, now: string): Promise<RelaySessionSnapshot> {
    const current = this.sessions.get(session.id);
    // Stock legacy checkpoint cancellation is synchronous. Only its exact
    // existing resource may close before the asynchronous admission check.
    if (
      session.account?.mode !== 'managed' &&
      current?.accountKey === this.accountKey(session) &&
      current.threadId === session.threadId
    )
      this.stop(session.id);
    session = await this.accountSession(session);
    this.stop(session.id);
    return this.restore(session, now);
  }

  /** Releases all relay-owned app-server children during graceful shutdown. */
  stopAll(): void {
    this.cancelHistoryReads();
    // Exit delivery can already be queued when shutdown begins. Declare the
    // shared intent for every owner before closing any process.
    const resources = [...this.sessions.values()];
    for (const resource of resources) resource.beginExplicitShutdown();
    for (const resource of resources) {
      resource.dispose();
      void this.confirmResourceRelease(resource).catch(() => undefined);
    }
    for (const resource of resources) this.retrieval?.release?.(resource.sessionId);
  }

  async drainReleases(): Promise<void> {
    if (this.historyShutdown.signal.aborted)
      await Promise.allSettled([...this.historyReads.values()]);
    await Promise.allSettled(
      [...this.liveResources.values()].flatMap((resources) =>
        [...resources].map((resource) => {
          resource.beginExplicitShutdown();
          resource.dispose();
          return this.confirmResourceRelease(resource);
        }),
      ),
    );
  }

  /** Keeps a detached session's supervised-plan status observable without launching Codex. */
  async watchPlanStatus(session: RelaySessionSnapshot): Promise<void> {
    if (!this.planStatusSource) return;
    await this.planStatusSource.open(
      { id: session.id, workspacePath: session.workspacePath },
      (update) => this.onPlanStatus?.(session.id, update),
    );
  }

  resolveServerRequest(
    sessionId: string,
    requestId: string,
    result: unknown,
    runtimeId?: string,
    expectedSignal?: AbortSignal,
  ): boolean {
    const resource = this.sessions.get(sessionId);
    if (runtimeId && resource?.mcpStartup.runtimeId !== runtimeId) return false;
    const pending = resource?.pendingRequests.get(requestId);
    if (!resource || !pending || pending.settling) return false;
    if (expectedSignal && (pending.abort.signal !== expectedSignal || expectedSignal.aborted))
      return false;
    pending.settling = true;
    pending.resolve(result);
    return true;
  }
  rejectServerRequest(sessionId: string, requestId: string, error: Error): boolean {
    const resource = this.sessions.get(sessionId);
    const pending = resource?.pendingRequests.get(requestId);
    if (!pending || pending.settling) return false;
    pending.settling = true;
    pending.reject(error);
    return true;
  }
  /**
   * A response may already be queued in a blocked writable stream.  Release
   * the local holder without accepting any eventual late write as success.
   */
  abandonServerRequest(sessionId: string, requestId: string): boolean {
    const resource = this.sessions.get(sessionId);
    const pending = resource?.pendingRequests.get(requestId);
    if (!pending) return false;
    resource!.pendingRequests.delete(requestId);
    pending.abort.abort();
    return true;
  }
  onServerResponseSettled(
    listener: (
      sessionId: string,
      requestId: string,
      outcome: 'resultWritten' | 'errorWritten' | 'writeFailed',
    ) => void,
  ): () => void {
    this.serverResponseListeners.add(listener);
    return () => this.serverResponseListeners.delete(listener);
  }

  /** Distinguishes an offline relay writer from a live writer that cleared a request. */
  attentionWriterState(
    sessionId: string,
    requestId: string,
  ): 'available' | 'cleared' | 'unavailable' {
    const resource = this.sessions.get(sessionId);
    if (!resource || !resource.active) return 'unavailable';
    const pending = resource.pendingRequests.get(requestId);
    return pending && !pending.settling ? 'available' : 'cleared';
  }

  async startTurn(
    session: RelaySessionSnapshot,
    text: string,
    clientUserMessageId: string | undefined,
    now: string,
    mayStart?: () => boolean,
  ): Promise<RelaySessionSnapshot> {
    if (this.accountBoundary || session.account?.mode === 'managed')
      session = await this.accountSession(session);
    this.scratch?.assertAvailable?.(session.id);
    const writer = this.sessions.get(session.id);
    let gitChanged = false;
    if (writer?.gitSettingsChanged && this.gitEnvironment) {
      const revision = this.gitRevision;
      gitChanged = !isDeepStrictEqual(writer.gitEnvironment, await this.gitEnvironment(session.id));
      // Keep the refresh pending until it is safe to replace this writer.
      if (!gitChanged && revision === this.gitRevision) writer.gitSettingsChanged = false;
    }
    const resumeRequested = this.retrieval?.needsResume?.(session);
    if (resumeRequested === true || (resumeRequested && (await resumeRequested)) || gitChanged) {
      // The same root resumes only at an idle boundary. Never recycle a writer
      // with outstanding child work or held host requests to refresh its environment.
      const current = this.sessions.get(session.id);
      const topology = await this.readExecutorTopology(session);
      if (
        current &&
        !session.activeTurnId &&
        current.pendingRequests.size === 0 &&
        topology.kind === 'observed' &&
        !topology.rootActive &&
        topology.children.every(
          (child) =>
            child.qualified !== false &&
            ['idle', 'notLoaded', 'systemError'].includes(child.status ?? ''),
        )
      ) {
        session = await this.recycle(session, now);
      }
    }
    const resource = this.sessions.get(session.id);
    if (!resource || !session.threadId) throw new Error('CODEX_SESSION_NOT_RUNNING');
    const current = () =>
      resource.executionActive &&
      this.sessions.get(session.id) === resource &&
      resource.threadId === session.threadId &&
      resource.accountKey === this.accountKey(session) &&
      mayStart?.() !== false;
    if (!current()) throw new Error('CODEX_TURN_START_CANCELLED');
    // Fence before the RPC: an uncertain or failed response may still have started a turn.
    resource.historyKnownEmpty = false;
    const result = decodeTurnStart(
      await resource.process.rpc.request(
        'turn/start',
        {
          threadId: session.threadId,
          input: [
            ...(resource.retrieval?.turnInstructions
              ? [{ type: 'text', text: resource.retrieval.turnInstructions, text_elements: [] }]
              : []),
            { type: 'text', text, text_elements: [] },
          ],
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
          ...(session.model ? { model: session.model } : {}),
          ...(session.modelSettings?.reasoningEffort
            ? { effort: session.modelSettings.reasoningEffort }
            : {}),
        },
        current,
      ),
    );
    resource.turnThreads.set(result, session.threadId);
    return RelaySession.rehydrate(session).startTurn(result, now).snapshot;
  }

  async startExecutorTurn(
    session: RelaySessionSnapshot,
    childThreadId: string,
    text: string,
    clientUserMessageId: string,
    mayStart?: () => boolean,
  ): Promise<string> {
    session = await this.accountSession(session);
    const policy = await this.requireExecutorAdmission?.(session.id, childThreadId);
    const resource = this.sessions.get(session.id);
    if (!resource) throw new Error('CODEX_SESSION_NOT_RUNNING');
    const current = () => {
      policy?.assertCurrent();
      return (
        resource.executionActive &&
        this.sessions.get(session.id) === resource &&
        resource.accountKey === this.accountKey(session) &&
        resource.threadId === session.threadId &&
        mayStart?.() !== false
      );
    };
    const params = {
      threadId: childThreadId,
      input: [{ type: 'text', text, text_elements: [] }],
      clientUserMessageId,
      // Defaults apply at launch. Without an explicit L1 policy, preserve the
      // existing child's choices rather than repinning it on every follow-up.
      ...(policy?.model ? { model: policy.model } : {}),
      ...(policy?.reasoningEffort ? { effort: policy.reasoningEffort } : {}),
    };
    let response: unknown;
    try {
      policy?.assertCurrent();
      if (!current()) throw new Error('EXECUTOR_AUTHORITY_CHANGED');
      response = await resource.process.rpc.request('turn/start', params, current);
    } catch (error) {
      // Codex 0.160 rejects a durable child absent from this writer's live
      // registry. Load that same thread without overriding its role/config.
      // Only this exact rejection permits one retry; transport loss may hide
      // accepted work and must retain the durable issued fence.
      if (
        !(error instanceof CodexJsonRpcError) ||
        error.code !== -32600 ||
        error.message !== `thread not found: ${childThreadId}`
      )
        throw error;
      const resumePolicy = await this.requireExecutorAdmission?.(session.id, childThreadId);
      resumePolicy?.assertCurrent();
      if (!current()) throw new Error('EXECUTOR_AUTHORITY_CHANGED');
      await resource.process.rpc.request('thread/resume', { threadId: childThreadId }, current);
      const refreshed = await this.requireExecutorAdmission?.(session.id, childThreadId);
      policy?.assertCurrent();
      if (JSON.stringify(refreshed) !== JSON.stringify(policy))
        throw new Error('EXECUTOR_POLICY_CHANGED');
      refreshed?.assertCurrent();
      if (!current()) throw new Error('EXECUTOR_AUTHORITY_CHANGED');
      response = await resource.process.rpc.request('turn/start', params, current);
    }
    const result = decodeTurnStart(response);
    if (resource.turnThreads.has(result) || resource.turnThreads.size < 256)
      resource.turnThreads.set(result, childThreadId);
    return result;
  }

  /** The same session-owned catalog source for health and pre-dispatch validation. */
  async readExecutorPolicyCatalog(input: {
    sessionId: string;
    rootThreadId: string;
  }): Promise<RuntimePolicyCatalogRead> {
    const resource = this.sessions.get(input.sessionId);
    if (!resource?.active) return { kind: 'unavailable', code: 'RUNTIME_UNAVAILABLE' };
    if (!input.rootThreadId || resource.threadId !== input.rootThreadId)
      return { kind: 'unavailable', code: 'ROOT_BINDING_MISMATCH' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let catalog;
    try {
      catalog = await Promise.race([
        readCodexPolicyCatalog((method, params) => resource.process.rpc.request(method, params)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('EXECUTOR_CATALOG_UNAVAILABLE')), 5_000);
        }),
      ]);
    } catch {
      return { kind: 'unavailable', code: 'CATALOG_UNAVAILABLE' };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (
      this.sessions.get(input.sessionId) !== resource ||
      !resource.active ||
      resource.threadId !== input.rootThreadId
    )
      return { kind: 'unavailable', code: 'CONTEXT_CHANGED' };
    if (!catalog) return { kind: 'unavailable', code: 'CATALOG_UNAVAILABLE' };
    return {
      kind: 'observed',
      source: 'runtime-model-list',
      observedAt: new Date().toISOString(),
      catalog,
    };
  }

  /** Uses the active writer's catalog; never upgrades requested settings to observations. */
  async validateExecutorPolicy(
    sessionId: string,
    policy: { model: string; reasoningEffort: string },
  ): Promise<string> {
    const resource = this.sessions.get(sessionId);
    const result = await this.readExecutorPolicyCatalog({
      sessionId,
      rootThreadId: resource?.threadId ?? '',
    });
    if (result.kind !== 'observed') throw new Error('EXECUTOR_CATALOG_UNAVAILABLE');
    const catalog = result.catalog;
    const model = resolvePolicyModel(policy.model, catalog.models);
    if (!model) throw new Error('EXECUTOR_MODEL_UNAVAILABLE');
    if (!model.reasoningEfforts.includes(policy.reasoningEffort))
      throw new Error('EXECUTOR_EFFORT_UNSUPPORTED');
    return model.id;
  }

  /** The sole authoritative in-process ownership probe.  It never launches a child. */
  ownsWriter(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.active === true;
  }
  /** Capture before caller-owned asynchronous preparation, not after Stop. */
  writerAdmissionFence(sessionId: string): () => void {
    if (this.releasingSessions.has(sessionId)) throw new Error('CODEX_SESSION_START_FENCED');
    return this.creationFence(sessionId);
  }

  ensureWriter(session: RelaySessionSnapshot, now: string): Promise<WriterAcquisition> {
    if (this.releasingSessions.has(session.id))
      return Promise.reject(new Error('CODEX_SESSION_START_FENCED'));
    const assertCurrent = this.creationFence(session.id);
    const tasks =
      this.writerAcquisitionTasks.get(session.id) ?? new Set<Promise<WriterAcquisition>>();
    const task = Promise.resolve()
      .then(() => this.ensureWriterCurrent(session, now, assertCurrent))
      .finally(() => {
        tasks.delete(task);
        if (!tasks.size) this.writerAcquisitionTasks.delete(session.id);
      });
    tasks.add(task);
    this.writerAcquisitionTasks.set(session.id, tasks);
    return task;
  }
  private async ensureWriterCurrent(
    session: RelaySessionSnapshot,
    now: string,
    assertCurrent: () => void,
  ): Promise<WriterAcquisition> {
    assertCurrent();
    session = await this.accountSession(session);
    assertCurrent();
    this.scratch?.assertAvailable?.(session.id);
    if (this.ownsWriter(session.id)) return { session, replacementCreated: false };
    const key = this.accountKey(session);
    const inflight = this.writerAcquisitions.get(key);
    if (inflight) return inflight;
    const acquisition = this.acquireWriter(session, now, assertCurrent);
    this.writerAcquisitions.set(key, acquisition);
    try {
      return await acquisition;
    } finally {
      if (this.writerAcquisitions.get(key) === acquisition) this.writerAcquisitions.delete(key);
    }
  }

  private async acquireWriter(
    session: RelaySessionSnapshot,
    now: string,
    assertCurrent: () => void,
  ): Promise<WriterAcquisition> {
    try {
      const restored = await this.restoreWithOutcome(session, now, assertCurrent);
      assertCurrent();
      return { session: restored.session, replacementCreated: restored.replacementCreated };
    } catch (error) {
      if (error instanceof WorkspaceSessionConflict) throw error;
      throw classifyWriterAcquisitionFailure(error);
    }
  }

  async interruptTurn(session: RelaySessionSnapshot, turnId: string): Promise<void> {
    session = await this.accountSession(session);
    const resource = this.sessions.get(session.id);
    if (!resource || !session.threadId) throw new Error('CODEX_SESSION_NOT_RUNNING');
    await resource.process.rpc.request('turn/interrupt', { threadId: session.threadId, turnId });
  }

  async interruptExecutor(session: RelaySessionSnapshot, threadId: string): Promise<boolean> {
    session = await this.accountSession(session);
    const resource = this.sessions.get(session.id);
    if (!resource) throw new Error('CODEX_SESSION_NOT_RUNNING');
    const history = await this.decodeHistory(resource.process, threadId, resource);
    if (!history.activeTurnId) return false;
    await resource.process.rpc.request('turn/interrupt', {
      threadId,
      turnId: history.activeTurnId,
    });
    return true;
  }

  /** Stops the previous root's actor tree without transferring its native collaboration namespace. */
  async quiesceForTakeover(
    session: RelaySessionSnapshot,
    recordedProcesses: readonly {
      ownerThreadId: string;
      processId: string;
      itemId?: string;
      state: string;
    }[] = [],
    executor?: { threadId: string; taskPath: string },
  ): Promise<boolean> {
    session = await this.accountSession(session);
    // A user-confirmed Close already quiesced this root. Reopening it solely
    // for takeover would conflict with the incoming workspace's running slot.
    if (
      session.desiredState === 'stopped' &&
      (this.confirmedWorkspaceReleases.has(session.id) ||
        this.runtimeReleases?.confirmed(session)) &&
      !this.liveResources.get(session.id)?.size &&
      !recordedProcesses.some((claim) => ['running', 'detached-active'].includes(claim.state))
    )
      return true;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.quiesceTakeoverActors(session, recordedProcesses, executor, () => !expired),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            expired = true;
            this.stop(session.id);
            resolve(false);
          }, 30_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async quiesceTakeoverActors(
    session: RelaySessionSnapshot,
    recordedProcesses: readonly {
      ownerThreadId: string;
      processId: string;
      itemId?: string;
      state: string;
    }[],
    executor: { threadId: string; taskPath: string } | undefined,
    allowed: () => boolean,
  ): Promise<boolean> {
    const writer = await this.acquireTakeoverControl(session, allowed);
    if (!allowed()) {
      await this.release(session.id);
      return false;
    }
    if (writer.replacementCreated || writer.session.threadId !== session.threadId) return false;
    const resource = this.sessions.get(session.id);
    const topology = await this.readExecutorTopology(writer.session);
    if (!resource || !allowed() || topology.kind !== 'observed') return false;
    const current = () =>
      allowed() &&
      this.sessions.get(session.id) === resource &&
      resource.active &&
      resource.threadId === session.threadId;
    const threads = [
      {
        id: topology.rootThreadId,
        status: topology.rootActive ? 'active' : 'idle',
        taskPath: '/root',
        qualified: true,
      },
      ...topology.children,
      ...(executor
        ? [
            {
              id: executor.threadId,
              taskPath: executor.taskPath,
              status: 'unknown',
              qualified: true,
            },
          ]
        : []),
    ];
    const seen = new Set<string>();
    for (let index = 0; index < threads.length; index++) {
      if (!current()) return false;
      const thread = { ...threads[index]! };
      if (seen.has(thread.id)) continue;
      if (seen.size >= 64) return false;
      seen.add(thread.id);
      if (index > 0)
        threads.push(
          ...(await this.listDirectChildrenFromProcess(
            resource.process,
            thread.id,
            () =>
              this.sessions.get(session.id) === resource &&
              resource.active &&
              resource.threadId === session.threadId,
          )),
        );
      if (thread.qualified === false) return false;
      if (thread.status === 'unknown') {
        const metadata = await resource.process.rpc.request('thread/read', {
          threadId: thread.id,
          includeTurns: false,
        });
        const observed = asRecord(asRecord(metadata)?.thread);
        const status = String(asRecord(observed?.status)?.type);
        if (
          observed?.id !== thread.id ||
          observed.parentThreadId !== topology.rootThreadId ||
          !['active', 'idle', 'notLoaded'].includes(status)
        )
          return false;
        thread.status = status;
      }
      const processes = await this.inspectChildProcesses(writer.session, thread);
      if (!current()) return false;
      if (thread.status === 'notLoaded') {
        const unresolved = recordedProcesses.filter(
          (p) => p.ownerThreadId === thread.id && ['running', 'detached-active'].includes(p.state),
        );
        // Closing the old runtime can leave a stale running projection. Unloaded
        // alone is not exit evidence; require the exact durable command result.
        if (unresolved.length) {
          if (unresolved.some((p) => !p.itemId)) return false;
          const result = await resource.process.rpc.request('thread/read', {
            threadId: thread.id,
            includeTurns: true,
          });
          const history = asRecord(asRecord(result)?.thread);
          if (!current() || history?.id !== thread.id) return false;
          const turns = history.turns;
          if (!Array.isArray(turns) || turns.length > 10_000) return false;
          const completed = new Map<string, string>();
          for (const turn of turns) {
            const items = asRecord(turn)?.items;
            if (!Array.isArray(items) || items.length > 10_000) return false;
            for (const candidate of items) {
              const item = asRecord(candidate);
              const itemId = boundedString(item?.id, 256);
              const processId = boundedString(item?.processId, 256);
              if (
                item?.type === 'commandExecution' &&
                itemId &&
                processId &&
                ['completed', 'failed', 'declined'].includes(String(item.status))
              )
                completed.set(itemId, processId);
            }
          }
          if (unresolved.some((p) => completed.get(p.itemId!) !== p.processId)) return false;
        }
      }
      if (thread.status !== 'notLoaded') await this.interruptExecutor(writer.session, thread.id);
      for (const process of processes) {
        if (!current()) return false;
        if (
          ['running', 'detached-active'].includes(process.state) &&
          !(await this.terminateChildProcess(
            writer.session,
            thread.id,
            process.processId,
            `takeover:${thread.id}:${process.itemId}`,
            process,
          ))
        )
          return false;
      }
    }
    if (
      recordedProcesses.some(
        (process) =>
          ['running', 'detached-active'].includes(process.state) &&
          !seen.has(process.ownerThreadId),
      )
    )
      return false;
    for (const threadId of seen) {
      if (!current()) return false;
      const result = await resource.process.rpc.request('thread/read', {
        threadId,
        includeTurns: false,
      });
      const thread = asRecord(asRecord(result)?.thread);
      if (
        thread?.id !== threadId ||
        !['idle', 'notLoaded'].includes(String(asRecord(thread.status)?.type))
      )
        return false;
      const processes = await this.inspectChildProcesses(writer.session, {
        id: threadId,
        status: String(asRecord(thread.status)?.type),
        qualified: true,
      });
      if (processes.some((p) => ['running', 'detached-active'].includes(p.state))) return false;
    }
    if (!current()) return false;
    resource.beginExplicitShutdown();
    resource.dispose();
    return true;
  }

  /** A fenced predecessor needs a stop-only connection, never execution admission.
   * thread/resume loads its existing identity without starting a model turn.
   * No missing-rollout replacement, capability preparation or plan watcher is allowed here.
   */
  private async acquireTakeoverControl(
    session: RelaySessionSnapshot,
    allowed: () => boolean,
  ): Promise<WriterAcquisition> {
    if (this.ownsWriter(session.id)) return { session, replacementCreated: false };
    if (!session.threadId) throw new Error('CODEX_THREAD_ID_MISSING');
    const resource = await this.createResource(session, 'takeover');
    try {
      if (!allowed()) throw new Error('TAKEOVER_CANCELLED');
      await resource.process.rpc.request(
        'initialize',
        {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
        () => allowed() && resource.active,
      );
      if (!allowed()) throw new Error('TAKEOVER_CANCELLED');
      await resource.process.rpc.request(
        'thread/resume',
        {
          threadId: session.threadId,
          cwd: session.workspacePath,
          ...this.permissionParams(session),
        },
        () => allowed() && resource.active,
      );
      if (!allowed()) throw new Error('TAKEOVER_CANCELLED');
      resource.threadId = session.threadId;
      this.sessions.set(session.id, resource);
      return { session, replacementCreated: false };
    } catch (error) {
      resource.dispose();
      throw error;
    }
  }

  async queueTurnInput(
    session: RelaySessionSnapshot,
    turnId: string,
    text: string,
    clientUserMessageId?: string,
    maySteer?: () => boolean,
  ): Promise<void> {
    session = await this.accountSession(session);
    this.scratch?.assertAvailable?.(session.id);
    const resource = this.sessions.get(session.id);
    if (!resource || !session.threadId) throw new Error('CODEX_SESSION_NOT_RUNNING');
    const current = () =>
      resource.executionActive &&
      this.sessions.get(session.id) === resource &&
      resource.threadId === session.threadId &&
      resource.accountKey === this.accountKey(session) &&
      maySteer?.() !== false;
    if (!current()) throw new Error('CODEX_TURN_START_CANCELLED');
    await resource.process.rpc.request(
      'turn/steer',
      {
        threadId: session.threadId,
        expectedTurnId: turnId,
        input: [{ type: 'text', text, text_elements: [] }],
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
      },
      current,
    );
  }

  weeklyResetAccount(
    sessionId: string,
    runtimeId: string,
    allowed: () => boolean,
  ): WeeklyResetAccount | null {
    const resource = this.sessions.get(sessionId);
    if (!resource?.active || resource.mcpStartup.runtimeId !== runtimeId) return null;
    const owner = resource.sessionSnapshot;
    if (!owner) return null;
    const current = () => allowed() && resource.active && this.sessions.get(sessionId) === resource;
    if (owner.account?.mode === 'managed')
      return this.accountBoundary?.weeklyResetAccount?.(owner, current) ?? null;
    const request = async (method: string, params: unknown, active = () => true) => {
      await this.accountSession(owner);
      if (!current() || !active()) throw new Error('CODEX_RESET_SESSION_CHANGED');
      const result = await resource.process.rpc.request(
        method,
        params,
        () => current() && active(),
      );
      // A confirmed debit is recorded even if Stop happened after dispatch.
      // Its controller generation still prevents subsequent automatic recovery.
      if (method !== 'account/rateLimitResetCredit/consume' && !current())
        throw new Error('CODEX_RESET_SESSION_CHANGED');
      return result;
    };
    return {
      ...(owner.account?.mode === 'local'
        ? { principal: owner.account.accountRef, generation: owner.account.accountRef }
        : {}),
      current,
      readCandidate: async (now) =>
        decodeWeeklyResetCandidate(await request('account/rateLimits/read', {}), now),
      redeem: async (creditId, idempotencyKey, active) => {
        const result = asRecord(
          await request(
            'account/rateLimitResetCredit/consume',
            {
              creditId,
              idempotencyKey,
            },
            active,
          ),
        );
        return result?.outcome === 'reset' || result?.outcome === 'alreadyRedeemed';
      },
    };
  }

  rootSample(id: string) {
    const resource = this.sessions.get(id);
    const usage = resource?.rootUsage;
    return resource?.active && usage?.total && usage.threadId === resource.threadId
      ? { threadId: usage.threadId, total: usage.total }
      : null;
  }
  async readPlanMeasurement(session: RelaySessionSnapshot) {
    session = await this.accountSession(session);
    const resource = this.sessions.get(session.id);
    if (!resource?.active || !session.threadId || resource.threadId !== session.threadId)
      throw new Error('CODEX_SESSION_NOT_RUNNING');
    const rateLimits = await resource.process.rpc
      .request('account/rateLimits/read', {})
      .catch(() => undefined);
    if (
      !resource.active ||
      this.sessions.get(session.id) !== resource ||
      resource.threadId !== session.threadId
    )
      throw new Error('CODEX_SESSION_NOT_RUNNING');
    return createPlanMeasurementSnapshot({
      capturedAt: new Date().toISOString(),
      rateLimits: rateLimitWindows(rateLimits),
      tokenUsage:
        resource.rootUsage?.threadId === session.threadId ? resource.rootUsage.total : undefined,
    });
  }

  authorizePlanMeasurement(sessionId: string, authorization: string | undefined): boolean {
    const token = this.sessions.get(sessionId)?.planMeasurementToken;
    return Boolean(token && authorization === `Bearer ${token}`);
  }

  /** Activity needs status, not turn history (untouched threads may not support list_turns). */
  async readActivity(session: RelaySessionSnapshot): Promise<{ active: boolean }> {
    session = await this.accountSession(session);
    if (!session.threadId) throw new Error('CODEX_THREAD_ID_MISSING');
    const owned = this.sessions.get(session.id);
    const process =
      owned?.process ??
      (await this.launch({
        ...(this.accountBoundary ? { session } : {}),
        profile: session.profile,
        cwd:
          session.account?.mode === 'managed'
            ? session.workspacePath
            : (this.readerCwd ?? session.workspacePath),
      }));
    try {
      if (!owned)
        await process.rpc.request('initialize', {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        });
      const response = (await process.rpc.request('thread/read', {
        threadId: session.threadId,
        includeTurns: false,
      })) as { thread?: { id?: string; status?: { type?: string } } };
      if (response?.thread?.id !== session.threadId)
        throw new Error('CODEX_ACTIVITY_STATUS_UNAVAILABLE');
      const status = response.thread.status?.type;
      if (status !== 'idle' && status !== 'active')
        throw new Error('CODEX_ACTIVITY_STATUS_UNAVAILABLE');
      return { active: status === 'active' };
    } finally {
      if (!owned) process.close();
    }
  }

  /** Unblock HTTP history requests before the server waits for them to drain. */
  cancelHistoryReads(): void {
    this.historyShutdown.abort(new Error('CODEX_APP_SERVER_CLOSED'));
  }

  private async historyUntilShutdown<T>(read: () => Promise<T>): Promise<T> {
    const signal = this.historyShutdown.signal;
    signal.throwIfAborted();
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      return await Promise.race([read(), cancelled]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async readHistory(session: RelaySessionSnapshot): Promise<{
    turns: HistoryTurn[];
    activeTurnId: string | null;
  }> {
    session = await this.accountSession(session);
    if (!session.threadId) throw new Error('CODEX_THREAD_ID_MISSING');
    this.historyShutdown.signal.throwIfAborted();
    const owned = this.sessions.get(session.id);
    if (owned)
      return this.historyUntilShutdown(() =>
        this.decodeHistory(owned.process, session.threadId!, owned),
      );
    const key = this.accountKey(session);
    const existing = this.historyReads.get(key);
    if (existing) return existing;
    const read = this.readDetachedHistory(session);
    this.historyReads.set(key, read);
    try {
      return await read;
    } finally {
      if (this.historyReads.get(key) === read) this.historyReads.delete(key);
    }
  }

  /** Read-only ownership observation: no detached reader, model turn, resume or interruption. */
  async readExecutorTopology(session: RelaySessionSnapshot) {
    session = await this.accountSession(session);
    const resource = this.sessions.get(session.id);
    if (!resource?.active || !session.threadId || resource.threadId !== session.threadId)
      return { kind: 'unavailable' as const, code: 'ROOT_BINDING_MISMATCH' };
    const rootThreadId = session.threadId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const current = () =>
      !expired &&
      this.sessions.get(session.id) === resource &&
      resource.active &&
      resource.threadId === rootThreadId;
    try {
      const observation = await Promise.race([
        (async () => {
          const result = await resource.process.rpc.request('thread/read', {
            threadId: rootThreadId,
            includeTurns: false,
          });
          const value = asRecord(asRecord(result)?.thread);
          const status = asRecord(value?.status)?.type;
          if (
            !current() ||
            value?.id !== rootThreadId ||
            !['active', 'idle'].includes(String(status))
          )
            throw new Error('EXECUTOR_TOPOLOGY_UNAVAILABLE');
          const children = await this.listDirectChildrenFromProcess(
            resource.process,
            rootThreadId,
            current,
          );
          if (children.some((child) => child.qualified === false))
            throw new Error('EXECUTOR_TOPOLOGY_INCOMPLETE');
          return { children, rootActive: status === 'active' };
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error('EXECUTOR_TOPOLOGY_TIMEOUT'));
          }, 5_000);
        }),
      ]);
      if (
        this.sessions.get(session.id) !== resource ||
        !resource.active ||
        resource.threadId !== rootThreadId
      )
        return { kind: 'unavailable' as const, code: 'CONTEXT_CHANGED' };
      return {
        kind: 'observed' as const,
        ...observation,
        observedAt: new Date().toISOString(),
        rootThreadId,
      };
    } catch {
      return { kind: 'unavailable' as const, code: 'ROSTER_UNAVAILABLE' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Bounded reconciliation port for direct spawned children only. */
  async listDirectChildren(session: RelaySessionSnapshot): Promise<readonly DirectChildThread[]> {
    session = await this.accountSession(session);
    if (!session.threadId) throw new Error('CODEX_THREAD_ID_MISSING');
    const owned = this.sessions.get(session.id);
    if (!owned) return [];
    const [liveChildren, topologyChildren] = await Promise.all([
      this.listDirectChildrenFromProcess(owned.process, session.threadId),
      this.readDetachedChildTopology(session),
    ]);
    return this.withResolvedChildModels(owned, mergeDirectChildren(topologyChildren, liveChildren));
  }

  private async readDetachedChildTopology(
    session: RelaySessionSnapshot,
  ): Promise<readonly DirectChildThread[]> {
    const key = this.accountKey(session);
    const existing = this.childTopologyReads.get(key);
    if (existing) return existing;
    const read = this.readDetachedChildTopologyOnce(session);
    this.childTopologyReads.set(key, read);
    try {
      return await read;
    } finally {
      if (this.childTopologyReads.get(key) === read) this.childTopologyReads.delete(key);
    }
  }

  private async readDetachedChildTopologyOnce(
    session: RelaySessionSnapshot,
  ): Promise<readonly DirectChildThread[]> {
    const process = await this.launch({
      ...(this.accountBoundary ? { session } : {}),
      profile: session.profile,
      cwd:
        session.account?.mode === 'managed'
          ? session.workspacePath
          : (this.readerCwd ?? session.workspacePath),
    });
    try {
      await process.rpc.request('initialize', {
        clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      return await this.listDirectChildrenFromProcess(process, session.threadId!);
    } finally {
      process.close();
    }
  }

  private async listDirectChildrenFromProcess(
    process: AppServer,
    parentThreadId: string,
    current?: () => boolean,
  ): Promise<readonly DirectChildThread[]> {
    const children: DirectChildThread[] = [];
    const childIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4 && childIds.size < 64; page += 1) {
      if (current && !current()) throw new Error('EXECUTOR_TOPOLOGY_CHANGED');
      const result = await process.rpc.request('thread/list', {
        parentThreadId,
        ...(cursor ? { cursor } : {}),
      });
      const response =
        result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      const data = response && Array.isArray(response.data) ? response.data : [];
      // The parent filter is a query, not proof of ownership. In the binding
      // recovery path verify provenance before allowing a row into the registry.
      const verified: unknown[] = [];
      for (const candidate of data) {
        if (!current) {
          verified.push(candidate);
          continue;
        }
        if (!current()) throw new Error('EXECUTOR_TOPOLOGY_CHANGED');
        const row = asRecord(candidate);
        if (typeof row?.id !== 'string') continue;
        let parent = row.parentThreadId;
        if (typeof parent !== 'string') {
          if (!decodeAgentTaskPath(row.source)) throw new Error('CHILD_PARENT_UNVERIFIED');
          const response = await process.rpc.request('thread/read', {
            threadId: row.id,
            includeTurns: false,
          });
          const thread = asRecord(asRecord(response)?.thread);
          if (!current() || thread?.id !== row.id) throw new Error('EXECUTOR_TOPOLOGY_CHANGED');
          parent = thread.parentThreadId;
          if (typeof parent !== 'string') throw new Error('CHILD_PARENT_UNVERIFIED');
          if (
            parent === parentThreadId &&
            decodeAgentTaskPath(thread.source) !== decodeAgentTaskPath(row.source)
          )
            throw new Error('CHILD_IDENTITY_CHANGED');
        }
        if (parent === parentThreadId) {
          if (!decodeAgentTaskPath(row.source)) throw new Error('CHILD_IDENTITY_UNVERIFIED');
          verified.push(candidate);
        }
      }
      children.push(
        ...verified.flatMap((candidate) => {
          if (!candidate || typeof candidate !== 'object') return [];
          const value = candidate as Record<string, unknown>;
          if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 256)
            return [];
          const rawStatus =
            value.status && typeof value.status === 'object'
              ? (value.status as Record<string, unknown>).type
              : undefined;
          // `thread/list` is our bounded child-authority read. A row without
          // one of its documented statuses cannot prove a child is healthy.
          const status =
            rawStatus === 'active' ||
            rawStatus === 'idle' ||
            rawStatus === 'notLoaded' ||
            rawStatus === 'systemError'
              ? rawStatus
              : undefined;
          // Codex thread creation is in Unix seconds, independent of roster refresh time.
          const createdAt = boundedNonNegativeInteger(value.createdAt);
          childIds.add(value.id);
          return [
            {
              id: value.id,
              ...(createdAt !== null && createdAt > 0 && createdAt <= 253402300799
                ? { createdAt: new Date(createdAt * 1000).toISOString() }
                : {}),
              ...(status ? { status } : { status: 'notLoaded', qualified: false }),
              ...(typeof value.agentNickname === 'string' && value.agentNickname.length <= 128
                ? { nickname: value.agentNickname }
                : {}),
              ...(typeof value.agentRole === 'string' && value.agentRole.length <= 128
                ? { role: value.agentRole }
                : {}),
              ...(decodeAgentTaskPath(value.source)
                ? { taskPath: decodeAgentTaskPath(value.source)! }
                : {}),
            },
          ];
        }),
      );
      if (childIds.size > 64) throw new Error('CODEX_CHILD_LIST_UNSUPPORTED');
      const next =
        typeof response?.nextCursor === 'string' && response.nextCursor.length <= 256
          ? response.nextCursor
          : undefined;
      if (!next) return uniqueDirectChildren(children);
      if (cursors.has(next) || childIds.size >= 64) throw new Error('CODEX_CHILD_LIST_UNSUPPORTED');
      cursors.add(next);
      cursor = next;
    }
    if (cursor) throw new Error('CODEX_CHILD_LIST_UNSUPPORTED');
    return uniqueDirectChildren(children);
  }

  private async withResolvedChildModels(
    resource: SessionResource,
    children: readonly DirectChildThread[],
  ): Promise<readonly DirectChildThread[]> {
    for (const child of children) {
      if (
        child.model ||
        resource.spawnedAgentModels.has(child.id) ||
        resource.attemptedAgentModelRecovery.has(child.id)
      )
        continue;
      // Roster reconciliation must not load historical children. Resuming them
      // just to read a model consumes agent slots (including pending_init slots
      // after a runtime recycle). Read metadata and leave missing models unknown.
      resource.attemptedAgentModelRecovery.add(child.id);
      try {
        const response = await resource.process.rpc.request('thread/read', {
          threadId: child.id,
          includeTurns: false,
        });
        const thread = asRecord(asRecord(response)?.thread);
        const model = thread?.id === child.id ? boundedString(thread.model, 256) : undefined;
        if (model) resource.spawnedAgentModels.set(child.id, model);
      } catch {
        // A live settings notification can still provide the model later.
      }
    }
    return children.map((child) => {
      const model = child.model ?? resource.spawnedAgentModels.get(child.id);
      return model && model !== child.model ? { ...child, model } : child;
    });
  }

  /** Reads only bounded process metadata; command text and output never enter lifecycle state. */
  async inspectChildProcesses(
    session: RelaySessionSnapshot,
    child: Pick<DirectChildThread, 'id' | 'taskPath' | 'status' | 'qualified'>,
  ): Promise<readonly OwnedChildProcess[]> {
    session = await this.accountSession(session);
    const owned = this.sessions.get(session.id);
    if (!owned) return [];
    let active: readonly OwnedChildProcess[];
    try {
      active = await this.listChildBackgroundTerminals(owned, child);
    } catch (error) {
      // Durable topology includes children absent from this app-server's live
      // registry. Its process RPC then reports "thread not found"; that does
      // not invalidate the roster or prove that previously observed work exited.
      if (
        child.status !== 'notLoaded' ||
        child.qualified === false ||
        !(error instanceof CodexJsonRpcError) ||
        error.code !== -32600 ||
        error.message !== `thread not found: ${child.id}`
      )
        throw error;
      return this.childProcessBatch(owned, child.id);
    }
    const activeIds = new Set(active.map((process) => process.processId));
    for (const process of active)
      owned.ownedChildProcesses.set(childProcessKey(child.id, process.processId), process);

    const prior = [...owned.ownedChildProcesses.values()].filter(
      (process) => process.ownerThreadId === child.id && !activeIds.has(process.processId),
    );
    if (
      prior.some((process) => process.state === 'running' || process.state === 'detached-active')
    ) {
      const results = await this.readChildProcessResults(owned, child.id);
      for (const process of prior) {
        if (process.state !== 'running' && process.state !== 'detached-active') continue;
        const result = results.get(process.itemId);
        owned.ownedChildProcesses.set(childProcessKey(child.id, process.processId), {
          ...process,
          state: 'exited-awaiting-result',
          cpuPercent: 0,
          rssBytes: 0,
          ...(result?.exitStatus === undefined ? {} : { exitStatus: result.exitStatus }),
          resultArtifact: `${child.id}:${process.itemId}`,
        });
      }
    }
    return this.childProcessBatch(owned, child.id);
  }

  private childProcessBatch(
    owned: SessionResource,
    childThreadId: string,
  ): readonly OwnedChildProcess[] {
    // The active RPC is bounded, but exited results accumulate across reads.
    // Keep that backlog until explicit consumption; only the lifecycle batch is
    // bounded. Active work must remain visible even when older results fill it.
    return [...owned.ownedChildProcesses.values()]
      .filter(
        (process) =>
          process.ownerThreadId === childThreadId &&
          process.state !== 'result-consumed' &&
          process.state !== 'terminated-for-budget',
      )
      .sort(
        (left, right) =>
          Number(right.state === 'running' || right.state === 'detached-active') -
          Number(left.state === 'running' || left.state === 'detached-active'),
      )
      .slice(0, 64);
  }

  consumeChildProcessResult(
    sessionId: string,
    childThreadId: string,
    processId: string,
    actionId?: string,
  ): void {
    const owned = this.sessions.get(sessionId);
    if (!owned || (actionId && owned.completedProcessActions.has(actionId))) return;
    owned.ownedChildProcesses.delete(childProcessKey(childThreadId, processId));
    if (actionId) owned.completedProcessActions.set(actionId, true);
  }

  async terminateChildProcess(
    session: RelaySessionSnapshot,
    childThreadId: string,
    processId: string,
    actionId?: string,
    expected?: Pick<OwnedChildProcess, 'itemId' | 'osPid'>,
  ): Promise<boolean> {
    session = await this.accountSession(session);
    const owned = this.sessions.get(session.id);
    if (!owned) return false;
    if (actionId && owned.completedProcessActions.has(actionId))
      return owned.completedProcessActions.get(actionId)!;
    // The action journal is deliberately runtime-local.  After an app-server
    // restart, reconcile the live terminal list before repeating termination:
    // a process id (and OS pid) can already name a later command instance.
    // Absence of this exact instance means the target has already converged;
    // never send a second terminate RPC merely to rediscover that fact.
    if (expected) {
      const active = await this.listChildBackgroundTerminals(owned, { id: childThreadId });
      const current = active.find(
        (candidate) =>
          candidate.processId === processId &&
          candidate.itemId === expected.itemId &&
          (expected.osPid === undefined || candidate.osPid === expected.osPid),
      );
      if (!current) {
        if (actionId) owned.completedProcessActions.set(actionId, true);
        return true;
      }
    }
    const result = await owned.process.rpc.request('thread/backgroundTerminals/terminate', {
      threadId: childThreadId,
      processId,
    });
    const terminated = asRecord(result)?.terminated === true;
    if (terminated) {
      const key = childProcessKey(childThreadId, processId);
      const process = owned.ownedChildProcesses.get(key);
      if (process)
        owned.ownedChildProcesses.set(key, { ...process, state: 'terminated-for-budget' });
    }
    if (actionId) owned.completedProcessActions.set(actionId, terminated);
    return terminated;
  }

  private async listChildBackgroundTerminals(
    owned: SessionResource,
    child: Pick<DirectChildThread, 'id' | 'taskPath'>,
  ): Promise<readonly OwnedChildProcess[]> {
    const processes: OwnedChildProcess[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4 && processes.length < 64; page += 1) {
      const result = await owned.process.rpc.request('thread/backgroundTerminals/list', {
        threadId: child.id,
        limit: 64,
        ...(cursor ? { cursor } : {}),
      });
      const response = asRecord(result);
      const data = Array.isArray(response?.data) ? response.data : [];
      for (const candidate of data) {
        const value = asRecord(candidate);
        const itemId = boundedString(value?.itemId, 256);
        const processId = boundedString(value?.processId, 256);
        if (!itemId || !processId || processes.length >= 64) continue;
        const key = childProcessKey(child.id, processId);
        const before = owned.ownedChildProcesses.get(key);
        const observedAt = before?.observedAt ?? new Date().toISOString();
        const rssKb = boundedNonNegativeNumber(value?.rssKb);
        processes.push({
          processId,
          itemId,
          ownerThreadId: child.id,
          ownerTaskPath: child.taskPath ?? child.id,
          ownership: before?.ownership ?? 'executor',
          state: before?.state === 'detached-active' ? 'detached-active' : 'running',
          observedAt,
          elapsedMs: Math.max(0, Date.now() - Date.parse(observedAt)),
          cpuPercent: boundedNonNegativeNumber(value?.cpuPercent),
          rssBytes: rssKb === null ? null : Math.min(Number.MAX_SAFE_INTEGER, rssKb * 1024),
          ...(boundedNonNegativeInteger(value?.osPid) === null
            ? {}
            : { osPid: boundedNonNegativeInteger(value?.osPid)! }),
        });
      }
      const next = boundedString(response?.nextCursor, 256);
      if (!next) return processes;
      if (cursors.has(next) || processes.length >= 64)
        throw new Error('CODEX_BACKGROUND_TERMINAL_LIST_UNSUPPORTED');
      cursors.add(next);
      cursor = next;
    }
    if (cursor) throw new Error('CODEX_BACKGROUND_TERMINAL_LIST_UNSUPPORTED');
    return processes;
  }

  private async readChildProcessResults(
    owned: SessionResource,
    childThreadId: string,
  ): Promise<ReadonlyMap<string, Readonly<{ exitStatus?: number }>>> {
    const result = await owned.process.rpc.request('thread/read', {
      threadId: childThreadId,
      includeTurns: true,
    });
    const decoded = new Map<string, Readonly<{ exitStatus?: number }>>();
    const turns = asRecord(asRecord(result)?.thread)?.turns;
    if (!Array.isArray(turns) || turns.length > 10_000) return decoded;
    for (const turn of turns) {
      const items = asRecord(turn)?.items;
      if (!Array.isArray(items) || items.length > 10_000) continue;
      for (const candidate of items) {
        const item = asRecord(candidate);
        const itemId = boundedString(item?.id, 256);
        if (
          item?.type !== 'commandExecution' ||
          !itemId ||
          !['completed', 'failed', 'declined'].includes(String(item.status))
        )
          continue;
        const exitStatus = boundedInteger(item.exitCode);
        decoded.set(itemId, exitStatus === null ? {} : { exitStatus });
      }
    }
    return decoded;
  }

  private async readDetachedHistory(session: RelaySessionSnapshot): Promise<{
    turns: HistoryTurn[];
    activeTurnId: string | null;
  }> {
    // A reader is intentionally not a SessionResource: it owns no subscriptions,
    // runtime registration, plan lease, or writer state and is closed on every path.
    const process = await this.launch({
      ...(this.accountBoundary ? { session } : {}),
      profile: session.profile,
      cwd:
        session.account?.mode === 'managed'
          ? session.workspacePath
          : (this.readerCwd ?? session.workspacePath),
    });
    try {
      return await this.historyUntilShutdown(async () => {
        await process.rpc.request('initialize', {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        });
        return this.decodeHistory(process, session.threadId!);
      });
    } finally {
      if (this.historyShutdown.signal.aborted && process.closeAndWait) await process.closeAndWait();
      else process.close();
    }
  }

  private async decodeHistory(
    process: AppServer,
    threadId: string,
    resource?: SessionResource,
  ): Promise<{
    turns: HistoryTurn[];
    activeTurnId: string | null;
  }> {
    let response: unknown;
    try {
      response = await process.rpc.request('thread/read', { threadId, includeTurns: true });
    } catch (error) {
      // Untouched roots may not have a rollout yet. Never infer empty history
      // from a generic provider failure, a restored thread, or a thread's age.
      const unmaterialized =
        error instanceof CodexJsonRpcError &&
        ((error.code === -32601 && error.message === 'list_turns is not supported yet') ||
          (error.code === -32600 &&
            error.message ===
              `thread ${threadId} is not materialized yet; includeTurns is unavailable before first user message`));
      const knownEmpty = () =>
        resource?.historyKnownEmpty === true &&
        resource.active &&
        resource.threadId === threadId &&
        this.sessions.get(resource.sessionId) === resource;
      if (!unmaterialized || !knownEmpty()) throw error;
      const metadata = await process.rpc.request('thread/read', { threadId, includeTurns: false });
      const thread = asRecord(asRecord(metadata)?.thread);
      if (!knownEmpty() || thread?.id !== threadId || asRecord(thread.status)?.type !== 'idle')
        throw error;
      return { turns: [], activeTurnId: null };
    }
    if (resource) {
      resource.historyKnownEmpty = false;
      for (const [childId, model] of decodeSpawnedAgentModels(response))
        resource.spawnedAgentModels.set(childId, model);
    }
    const result = decodeThreadRead(response);
    const rawTurns = result;
    const activeTurn = rawTurns.find(
      (turn) => turn.status === 'inProgress' && typeof turn.id === 'string',
    );
    return {
      turns: rawTurns.map((turn) => ({
        ...(typeof turn.id === 'string' ? { id: turn.id } : {}),
        items: turn.items ?? [],
        startedAt: typeof turn.startedAt === 'number' ? turn.startedAt : null,
        completedAt: typeof turn.completedAt === 'number' ? turn.completedAt : null,
      })),
      activeTurnId: typeof activeTurn?.id === 'string' ? activeTurn.id : null,
    };
  }

  async restore(session: RelaySessionSnapshot, now: string): Promise<RelaySessionSnapshot> {
    return (await this.restoreWithOutcome(session, now)).session;
  }

  async restoreWithOutcome(
    session: RelaySessionSnapshot,
    now: string,
    admission?: () => void,
    eligibility: Pick<RelaySessionSnapshot, 'id' | 'threadId' | 'state'> = session,
  ): Promise<RestoreSessionResult> {
    const releaseFence = this.creationFence(session.id);
    const assertCurrent = () => {
      releaseFence();
      admission?.();
    };
    session = await this.accountSession(session);
    assertCurrent();
    if (eligibility.id !== session.id || eligibility.threadId !== session.threadId)
      throw new Error('CODEX_SESSION_START_FENCED');
    // Eligibility predates the durable recovering marker; all grant, policy and
    // other operational fields still come from current admission above.
    const recoverySource = { ...session, state: eligibility.state };
    if (!session.threadId) throw new Error('CODEX_THREAD_ID_MISSING');
    const resource = await this.createResource(session, 'execution', assertCurrent);
    try {
      assertCurrent();
      await resource.process.rpc.request('initialize', {
        clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      await this.prepareRetrieval(resource, session);
      assertCurrent();
      let result: RestoreSessionResult;
      let missingRollout: unknown;
      try {
        await resource.process.rpc.request(
          'thread/resume',
          {
            threadId: session.threadId,
            cwd: session.workspacePath,
            ...threadSkillConfig(resource.skillsConfig, resource.modelConfig),
            ...(session.executionPolicy?.approvalPolicy
              ? { approvalPolicy: session.executionPolicy.approvalPolicy }
              : {}),
            ...this.permissionParams(session),
            dynamicTools: sessionTools(this.goalDriver(session.id)),
          },
          () => {
            assertCurrent();
            return resource.executionActive;
          },
        );
        result = {
          session: RelaySession.rehydrate(session).restore(now).supportsAttentionTool(now).snapshot,
          historyUnavailable: false,
          replacementCreated: false,
        };
      } catch (error) {
        assertCurrent();
        if (!canRebindMissingRollout(recoverySource, error)) throw error;
        missingRollout = error;
        // The retained rollout is absent: this authorized replacement is a
        // fresh instruction boundary, using the already-owned capability state.
        // Do not replay provider preparation, leases or scratch allocation.
        if (resource.retrieval?.prepareFreshStartup) {
          await resource.retrieval.prepareFreshStartup();
          resource.modelConfig = resource.retrieval.config;
        }
        const replacementThreadId = await this.startThread(
          resource.process,
          session,
          resource.skillsConfig,
          resource.modelConfig,
          assertCurrent,
        );
        result = rebindMissingRollout(recoverySource, error, replacementThreadId, now);
        resource.historyKnownEmpty = true;
      }
      resource.threadId = result.session.threadId!;
      assertCurrent();
      if (resource.retrieval) this.retrieval?.bound?.(resource.retrieval, resource.threadId);
      await this.verifyRetrieval(resource, session, result.replacementCreated, assertCurrent);
      await this.scratch?.associateProviderThread(session, 'codex', resource.threadId!);
      assertCurrent();
      if (result.replacementCreated && resource.threadId !== result.session.threadId)
        result = rebindMissingRollout(recoverySource, missingRollout, resource.threadId!, now);
      this.sessions.get(session.id)?.dispose();
      this.sessions.set(session.id, resource);
      await this.writePendingThreadName(session.id);
      assertCurrent();
      return { ...result, session: this.withEffectiveRetrieval(result.session, resource) };
    } catch (error) {
      resource.dispose();
      void this.confirmResourceRelease(resource).catch(() => undefined);
      throw error;
    }
  }

  async updatePlanGoal(
    sessionId: string,
    threadId: string,
    objective: string,
    status: 'active' | 'paused',
    automatic: boolean,
    admitted: () => boolean,
    link?: (objective: string, status: 'active' | 'paused' | 'blocked') => void,
  ): Promise<string> {
    const resource = this.sessions.get(sessionId);
    if (!resource?.active || resource.threadId !== threadId)
      throw new Error('GOAL_WRITER_UNAVAILABLE');
    const rpc = resource.process.rpc;
    const result = asRecord(await rpc.request('thread/goal/get', { threadId }));
    if (!result || !('goal' in result)) throw new Error('GOAL_UNAVAILABLE');
    const goal = asRecord(result.goal);
    if (result.goal !== null && goal?.threadId !== threadId) throw new Error('GOAL_CONFLICT');
    if (
      !resource.active ||
      resource !== this.sessions.get(sessionId) ||
      resource.threadId !== threadId ||
      !admitted()
    )
      throw new Error('GOAL_WRITER_UNAVAILABLE');
    if (link) {
      if (
        (goal?.status !== 'active' && goal?.status !== 'paused' && goal?.status !== 'blocked') ||
        typeof goal.objective !== 'string' ||
        !goal.objective.trim()
      )
        throw new Error('GOAL_UNAVAILABLE');
      link(goal.objective, goal.status);
      return goal.status;
    }
    if (goal && !matchesGoal(objective, goal.objective)) throw new Error('GOAL_CONFLICT');
    if (
      goal &&
      ((automatic && status === 'active') || goal.status === status || goal.status === 'complete')
    )
      return String(goal.status);
    if (!goal && status === 'paused') return 'paused';
    if (!goal && objective.startsWith('sha256:')) throw new Error('GOAL_CONFLICT');
    const response = asRecord(
      await rpc.request(
        'thread/goal/set',
        {
          threadId,
          ...(goal ? {} : { objective }),
          status,
          origin: automatic ? 'automatic' : 'user',
        },
        () =>
          resource.active &&
          this.sessions.get(sessionId) === resource &&
          resource.threadId === threadId &&
          admitted(),
      ),
    );
    const saved = asRecord(response?.goal);
    if (
      saved?.threadId !== threadId ||
      !matchesGoal(objective, saved.objective) ||
      typeof saved.status !== 'string'
    )
      throw new Error('GOAL_UNAVAILABLE');
    return saved.status;
  }

  async syncThreadPlanName(sessionId: string, plan: SupervisedPlan): Promise<void> {
    const resource = this.sessions.get(sessionId);
    if (!resource) return;
    resource.pendingThreadName = threadPlanName(plan);
    await this.writePendingThreadName(sessionId);
  }

  private async writePendingThreadName(sessionId: string): Promise<void> {
    const resource = this.sessions.get(sessionId);
    const threadId = resource?.threadId;
    const name = resource?.pendingThreadName;
    if (
      !resource ||
      !threadId ||
      !name ||
      resource.writtenThreadName === name ||
      resource.capabilities.get('thread/name/set') === false
    )
      return;
    try {
      await resource.process.rpc.request('thread/name/set', { threadId, name });
      if (resource.active) {
        resource.capabilities.set('thread/name/set', true);
        resource.writtenThreadName = name;
      }
    } catch (error) {
      if (isMethodNotFound(error)) resource.capabilities.set('thread/name/set', false);
      // Unsupported servers and transient failures are bounded metadata failures.
    }
  }

  hasActiveChildTurn(sessionId: string, threadId: string, turnId: string): boolean {
    const resource = this.sessions.get(sessionId);
    return (
      !!resource?.active &&
      resource.childThreads.has(threadId) &&
      resource.turnThreads.get(turnId) === threadId
    );
  }

  hasRuntime(sessionId: string, runtimeId: string): boolean {
    const resource = this.sessions.get(sessionId);
    return !!resource?.active && resource.mcpStartup.runtimeId === runtimeId;
  }

  private holdServerRequest(
    resource: SessionResource,
    request: { id: number; method: string; params: unknown; instance?: symbol },
  ): Promise<unknown> {
    if (!resource.active) return Promise.reject(new Error('CODEX_SERVER_REQUEST_CANCELLED'));
    if (resource.pendingRequests.size >= this.maxPendingRequests)
      return Promise.reject(new Error('CODEX_SERVER_REQUEST_LIMIT'));
    const requestId = String(request.id);
    if (resource.pendingRequests.has(requestId))
      return Promise.reject(new Error('CODEX_SERVER_REQUEST_DUPLICATE'));
    return new Promise((resolve, reject) => {
      const abort = new AbortController();
      const pending: PendingRequest = {
        abort,
        transportInstance: request.instance,
        resolve,
        reject: (error) => {
          abort.abort();
          reject(error);
        },
      };
      resource.pendingRequests.set(requestId, pending);
      const unsupported = () => {
        if (resource.pendingRequests.get(requestId) !== pending) return;
        resource.pendingRequests.delete(requestId);
        pending.reject(new Error('CODEX_SERVER_REQUEST_UNSUPPORTED'));
      };
      try {
        const accepted = this.onServerRequest?.(
          resource.sessionId,
          request,
          {
            ...this.resolveNotificationOrigin(resource, request),
            runtimeId: resource.mcpStartup.runtimeId,
          },
          (result) =>
            this.resolveServerRequest(
              resource.sessionId,
              requestId,
              result,
              resource.mcpStartup.runtimeId,
              abort.signal,
            ),
          abort.signal,
        );
        void Promise.resolve(accepted).then((value) => {
          if (value !== true) unsupported();
        }, unsupported);
      } catch {
        // Publication failures are protocol failures, not permission to retain
        // an unreachable app-server request.
        unsupported();
      }
    });
  }

  private async startThread(
    process: AppServer,
    session: RelaySessionSnapshot,
    skillsConfig?: readonly { path: string; enabled: boolean }[],
    modelConfig: Record<string, unknown> = {},
    beforeRequest?: () => void,
  ): Promise<string> {
    beforeRequest?.();
    return decodeThreadStart(
      await process.rpc.request(
        'thread/start',
        this.threadStartParams(session, skillsConfig, modelConfig),
        () => {
          beforeRequest?.();
          return true;
        },
      ),
    );
  }

  private threadStartParams(
    session: RelaySessionSnapshot,
    skillsConfig?: readonly { path: string; enabled: boolean }[],
    modelConfig: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      cwd: session.workspacePath,
      ...threadSkillConfig(skillsConfig, modelConfig),
      approvalPolicy: session.executionPolicy?.approvalPolicy ?? 'on-request',
      dynamicTools: sessionTools(this.goalDriver(session.id)),
      ...(session.model ? { model: session.model } : {}),
      ...this.permissionParams(session),
    };
  }

  private permissionParams(session: RelaySessionSnapshot): Record<string, string> {
    const selection = session.executionPolicy?.sandbox;
    if (!selection) return {};
    return selection === 'workspace-git'
      ? { permissions: 'workspace-git' }
      : { sandbox: selection };
  }

  private createResource(
    session: RelaySessionSnapshot,
    purpose: 'execution' | 'takeover' = 'execution',
    assertCurrent: () => void = this.creationFence(session.id),
  ): Promise<SessionResource> {
    assertCurrent();
    this.scratch?.assertAvailable?.(session.id);
    const task = this.createResourceInner(session, purpose, assertCurrent);
    const pending = this.resourceCreations.get(session.id) ?? new Set();
    pending.add(task);
    this.resourceCreations.set(session.id, pending);
    void task
      .finally(() => {
        pending.delete(task);
        if (!pending.size) this.resourceCreations.delete(session.id);
      })
      .catch(() => undefined);
    return task;
  }

  private async createResourceInner(
    session: RelaySessionSnapshot,
    purpose: 'execution' | 'takeover',
    assertCurrent: () => void,
  ): Promise<SessionResource> {
    assertCurrent();
    this.runtimeReleases?.invalidate(session.id);
    if (purpose === 'execution') this.scratch?.reserveRuntime?.(session);
    this.confirmedWorkspaceReleases.delete(session.id);
    const deadline = capabilityDeadline();
    const lease =
      purpose === 'execution' && this.planStatusSource
        ? await this.planStatusSource.open(
            { id: session.id, workspacePath: session.workspacePath },
            (update) => this.onPlanStatus?.(session.id, update),
          )
        : undefined;
    let borrowed: ServiceScratchLease | undefined;
    let launched = false;
    try {
      const token = randomUUID();
      const skillsConfig =
        purpose === 'execution' ? await this.resolveSkills?.(session) : undefined;
      const gitRevision = this.gitRevision;
      const gitEnv = purpose === 'execution' ? await this.gitEnvironment?.(session.id) : undefined;
      const modelConfig =
        purpose === 'execution' ? ((await this.resolveModelConfig?.(session)) ?? {}) : {};
      const scratch = await this.scratch?.allocate(session);
      const scratchLease = (borrowed = await this.scratch?.borrow?.(session));
      this.scratch?.assertAvailable?.(session.id);
      assertCurrent();
      const process = await this.launch({
        ...(this.accountBoundary ? { session } : {}),
        profile: session.profile,
        cwd: session.workspacePath,
        ...(lease ||
        this.planMeasurementBaseUrl ||
        scratch ||
        (gitEnv && Object.keys(gitEnv).length)
          ? {
              environment: {
                ...gitEnv,
                ...scratch?.environment,
                ...(lease
                  ? {
                      GESTALT_MOBILE_ORG_PLAN_STATUS_DIRECTORY: lease.statusDirectory,
                      GESTALT_MOBILE_ORG_PLAN_CAPABILITIES: ORG_PLAN_CAPABILITIES,
                    }
                  : {}),
                ...(this.planMeasurementBaseUrl
                  ? {
                      GESTALT_MOBILE_ORG_PLAN_MEASUREMENT_URL: `${this.planMeasurementBaseUrl}/api/sessions/${session.id}/plan-measurement`,
                      GESTALT_MOBILE_ORG_PLAN_MEASUREMENT_TOKEN: token,
                    }
                  : {}),
              },
            }
          : {}),
      });
      const resource = new SessionResource(
        session.id,
        process,
        skillsConfig,
        modelConfig,
        lease,
        token,
        [],
        () => {
          if (this.sessions.get(session.id) === resource) this.sessions.delete(session.id);
        },
      );
      launched = true;
      resource.gitEnvironment = gitEnv;
      resource.gitSettingsChanged = gitRevision !== this.gitRevision;
      resource.accountKey = this.accountKey(session);
      resource.sessionSnapshot = session;
      resource.scratchLease = scratchLease;
      const live = this.liveResources.get(session.id) ?? new Set();
      live.add(resource);
      this.liveResources.set(session.id, live);
      resource.readinessDeadline = deadline;
      // Own process exit before resume/initialization can make this resource appear healthy.
      // A short-lived child could otherwise leave a durable ready session without a writer.
      const exitUnsubscribe =
        process.onExit?.(() => {
          if (resource.dispose() && resource.exitedUnexpectedly) this.onProcessExit?.(session.id);
          void this.confirmResourceRelease(resource).catch(() => undefined);
        }) ?? (() => {});
      resource.attach([exitUnsubscribe]);
      if (!resource.active) {
        exitUnsubscribe();
        throw new Error('CODEX_SESSION_PROCESS_EXITED');
      }
      const notificationUnsubscribe = process.rpc.onNotification((notification) => {
        if (!resource.active) return;
        // Codex publishes cumulative counters separately from turn history.
        if (notification.method === 'thread/tokenUsage/updated') {
          const params = asRecord(notification.params);
          if (resource.threadId && params?.threadId === resource.threadId) {
            resource.rootUsage = {
              threadId: resource.threadId,
              total: threadTokenUsage(asRecord(params.tokenUsage)?.total),
            };
          }
        }
        if (
          notification.method === 'turn/started' &&
          asRecord(notification.params)?.threadId === resource.threadId
        )
          resource.historyKnownEmpty = false;
        this.retrieval?.observe?.(session.id, notification);
        // Internal evidence may only be constructed by this resource's tracker.
        if (notification.method === 'gestalt/mcpStartup') return;
        this.publishMcpStartup(resource, notification);
        // Current Codex renamed the legacy notification without adding child telemetry.
        if (notification.method === 'mcpServer/startupStatus/updated')
          notification = { ...notification, method: 'mcpServer/statusUpdated' };
        if (resource.retrieval?.repositories) {
          void resource.retrieval.repositories
            .observe(
              resource.process.rpc,
              resource.threadId ?? '',
              notification,
              () => resource.active && this.sessions.get(session.id) === resource,
            )
            .then(() => {
              if (
                !resource.active ||
                this.sessions.get(session.id) !== resource ||
                !['item/completed', 'thread/settings/updated', 'mcpServer/statusUpdated'].includes(
                  notification.method,
                )
              )
                return;
              for (const observed of resource.retrieval?.repositories?.peek() ?? []) {
                const repository = observed.readiness.repository;
                if (!repository) continue;
                const key = `${observed.threadId}:${repository.id}`;
                const state = JSON.stringify([
                  observed.readiness.symbols.state,
                  observed.readiness.references.state,
                ]);
                if (resource.readinessPublished.get(key) === state) continue;
                resource.readinessPublished.set(key, state);
                this.onNotification?.(
                  session.id,
                  {
                    method: 'gestalt/retrievalReadiness',
                    params: { ...observed, runtimeId: resource.retrieval?.repositories?.runtimeId },
                  },
                  {
                    kind: observed.threadId === resource.threadId ? 'root' : 'child',
                    physicalThreadId: observed.threadId,
                  },
                );
              }
            })
            .catch(() => {
              /* Optional observations must not interrupt the owning turn. */
            });
        }
        if (
          notification.method === 'thread/settings/updated' ||
          notification.method === 'turn/started'
        ) {
          const threadId = boundedString(asRecord(notification.params)?.threadId, 256);
          if (
            threadId &&
            (resource.configurationChanges.has(threadId) ||
              resource.configurationChanges.size < 256)
          )
            resource.configurationChanges.set(
              threadId,
              (resource.configurationChanges.get(threadId) ?? 0) + 1,
            );
        }
        if (notification.method === 'mcpServer/statusUpdated') {
          const status = notification.params as { name?: string; status?: string } | null;
          if (
            !asRecord(notification.params)?.threadId &&
            status?.name === 'gestalt-serena' &&
            ['failed', 'cancelled'].includes(status.status ?? '')
          ) {
            if (resource.capabilityFailuresReported.has(status.name)) return;
            resource.capabilityFailuresReported.add(status.name);
          }
        }
        const childModel = decodeThreadSettingsModel(notification);
        if (
          childModel &&
          (resource.spawnedAgentModels.has(childModel.threadId) ||
            resource.spawnedAgentModels.size < 256)
        )
          resource.spawnedAgentModels.set(childModel.threadId, childModel.model);
        const resolvedRequestId = resolvedServerRequestId(notification);
        if (resolvedRequestId) {
          const pending = resource.pendingRequests.get(resolvedRequestId);
          resource.pendingRequests.delete(resolvedRequestId);
          // App-server has already cleared the request, so settle the local handler too.
          // The transport suppresses a cleared instance's late wire response;
          // rejecting its holder also cancels private operations immediately.
          // The notification callback reconciles the durable interaction record.
          pending?.reject(new Error('CODEX_SERVER_REQUEST_CLEARED'));
        }
        this.onNotification?.(session.id, notification, {
          ...this.resolveNotificationOrigin(resource, notification),
          runtimeId: resource.mcpStartup.runtimeId,
        });
      });
      const requestUnsubscribe = process.rpc.onServerRequest((request) =>
        this.holdServerRequest(resource, request),
      );
      const responseUnsubscribe = process.rpc.onServerResponseSettled?.((settlement) => {
        if (!resource.active || this.sessions.get(resource.sessionId) !== resource) return;
        const requestId = String(settlement.id);
        const pending = resource.pendingRequests.get(requestId);
        if (!pending || settlement.instance !== pending.transportInstance) return;
        if (!resource.pendingRequests.delete(requestId)) return;
        pending.abort.abort();
        this.serverResponseListeners.forEach((listener) =>
          listener(resource.sessionId, requestId, settlement.outcome),
        );
      });
      if (!resource.active) {
        notificationUnsubscribe();
        requestUnsubscribe();
        responseUnsubscribe?.();
        throw new Error('CODEX_SESSION_PROCESS_EXITED');
      }
      // The resource's private unsubscribe list is populated before it is published.
      resource.attach([
        notificationUnsubscribe,
        requestUnsubscribe,
        ...(responseUnsubscribe ? [responseUnsubscribe] : []),
        exitUnsubscribe,
      ]);
      return resource;
    } catch (error) {
      if (borrowed && !launched) await borrowed.release();
      lease?.close();
      throw error;
    }
  }

  private withEffectiveRetrieval(
    session: RelaySessionSnapshot,
    resource: SessionResource,
  ): RelaySessionSnapshot {
    if (!resource.retrieval || !session.effectiveSkillSelection) return session;
    const serena = resource.retrieval.capabilities?.find(
      (capability) => capability.skillName === 'gestalt:serena',
    );
    const warning =
      'Serena is unavailable in this session. Use native code tools. Connection availability will be checked when the runtime resumes.';
    const warnings =
      session.effectiveSkillSelection.warnings?.filter((message) => message !== warning) ?? [];
    if (serena?.diagnostic) warnings.push(warning);
    return {
      ...session,
      effectiveSkillSelection: {
        ...session.effectiveSkillSelection,
        ...(serena &&
        (serena.diagnostic || session.effectiveSkillSelection.warnings?.includes(warning))
          ? { warnings }
          : {}),
        skills: session.effectiveSkillSelection.skills.map((skill) =>
          resource.retrieval!.capabilities?.some(
            (capability) => capability.skillName === skill.name,
          )
            ? {
                ...skill,
                enabled: Boolean(
                  resource.retrieval!.capabilities.find(
                    (capability) => capability.skillName === skill.name,
                  )?.ready,
                ),
              }
            : skill,
        ),
      },
    };
  }

  private async prepareRetrieval(
    resource: SessionResource,
    session: RelaySessionSnapshot,
  ): Promise<void> {
    if (!this.retrieval) return;
    const state = await this.retrieval.prepare(
      session,
      resource.process.rpc,
      resource.modelConfig,
      resource.readinessDeadline,
    );
    resource.retrieval = state;
    resource.skillsConfig = state.skillsConfig;
    resource.modelConfig = state.config;
    this.reportCapabilityFailures(resource, session);
  }

  private reportCapabilityFailures(resource: SessionResource, session: RelaySessionSnapshot): void {
    for (const capability of resource.retrieval?.capabilities ?? []) {
      if (!capability.diagnostic || resource.capabilityFailuresReported.has(capability.serverName))
        continue;
      resource.capabilityFailuresReported.add(capability.serverName);
      this.publishMcpStartup(resource, {
        method: 'mcpServer/statusUpdated',
        params: { name: capability.serverName, status: 'failed' },
      });
      this.onNotification?.(
        session.id,
        {
          method: 'mcpServer/statusUpdated',
          params: { name: capability.serverName, status: 'failed' },
        },
        { kind: 'root' },
      );
    }
  }

  private async verifyRetrieval(
    resource: SessionResource,
    session: RelaySessionSnapshot,
    fresh = false,
    beforeThreadStart?: () => void,
  ): Promise<void> {
    const state = resource.retrieval;
    if (!state?.ready || !resource.threadId || !this.retrieval) return;
    if (await this.retrieval.verify(resource.process.rpc, resource.threadId, state)) {
      if (
        state.capabilities?.some(
          (capability) => capability.serverName === 'gestalt-serena' && capability.ready,
        )
      ) {
        this.publishMcpStartup(resource, {
          method: 'mcpServer/statusUpdated',
          params: { name: 'gestalt-serena', status: 'connected' },
        });
        this.onNotification?.(
          session.id,
          {
            method: 'mcpServer/statusUpdated',
            params: { name: 'gestalt-serena', status: 'connected' },
          },
          { kind: 'root' },
        );
      }
      return;
    }
    state.fallback();
    this.reportCapabilityFailures(resource, session);
    resource.skillsConfig = state.skillsConfig;
    resource.modelConfig = state.config;
    // A fresh Codex thread has no durable rollout until its first turn, so it
    // cannot be resumed. Release its connection and create the fallback root
    // before publishing a thread ID. Persisted resumes retain their identity.
    if (fresh) {
      await resource.process.rpc.request('thread/unsubscribe', { threadId: resource.threadId });
      resource.threadId = await this.startThread(
        resource.process,
        session,
        resource.skillsConfig,
        resource.modelConfig,
        beforeThreadStart,
      );
      this.retrieval.bound?.(state, resource.threadId);
      return;
    }
    await resource.process.rpc.request(
      'thread/resume',
      {
        threadId: resource.threadId,
        cwd: session.workspacePath,
        ...threadSkillConfig(resource.skillsConfig, resource.modelConfig),
        ...(session.executionPolicy?.approvalPolicy
          ? { approvalPolicy: session.executionPolicy.approvalPolicy }
          : {}),
        ...this.permissionParams(session),
      },
      () => {
        beforeThreadStart?.();
        return resource.executionActive;
      },
    );
  }

  private publishMcpStartup(
    resource: SessionResource,
    notification: { method: string; params: unknown },
  ): void {
    const status = resource.mcpStartup.observe(notification);
    this.publishStartupStatus(resource, status);
  }

  private publishStartupStatus(
    resource: SessionResource,
    status: McpStartupStatus | undefined,
  ): void {
    if (!status) return;
    this.onNotification?.(
      resource.sessionId,
      { method: 'gestalt/mcpStartup', params: status },
      {
        kind:
          status.threadId === resource.threadId
            ? 'root'
            : status.threadId && resource.childThreads.has(status.threadId)
              ? 'child'
              : 'unknown',
        ...(status.threadId ? { physicalThreadId: status.threadId } : {}),
      },
    );
  }

  private resolveNotificationOrigin(
    resource: SessionResource,
    notification: { method: string; params: unknown },
  ): NotificationOrigin {
    const params = asRecord(notification.params);
    if (!params) return { kind: 'unknown' };
    const item = asRecord(params.item);
    if (item?.type === 'collabAgentToolCall' || item?.type === 'collabToolCall') {
      for (const value of [item.receiverThreadId, item.newThreadId])
        if (boundedString(value, 256) && resource.childThreads.size < 64)
          resource.childThreads.add(boundedString(value, 256)!);
      if (Array.isArray(item.receiverThreadIds))
        for (const value of item.receiverThreadIds)
          if (boundedString(value, 256) && resource.childThreads.size < 64)
            resource.childThreads.add(boundedString(value, 256)!);
      const states = asRecord(item.agentsStates);
      if (states)
        for (const childId of Object.keys(states))
          if (boundedString(childId, 256) && resource.childThreads.size < 64)
            resource.childThreads.add(childId);
    }
    const turn = asRecord(params.turn);
    const turnId =
      boundedString(params.turnId, 256) ??
      boundedString(turn?.id, 256) ??
      boundedString(item?.turnId, 256);
    if (notification.method === 'turn/started' && turnId && boundedString(params.threadId, 256)) {
      if (resource.turnThreads.has(turnId) || resource.turnThreads.size < 256)
        resource.turnThreads.set(turnId, boundedString(params.threadId, 256)!);
    }
    const resolvedThreadId =
      boundedString(params.threadId, 256) ??
      (turnId ? resource.turnThreads.get(turnId) : undefined);
    const origin: NotificationOrigin = {
      kind:
        resolvedThreadId && resolvedThreadId === resource.threadId
          ? 'root'
          : resolvedThreadId && resource.childThreads.has(resolvedThreadId)
            ? 'child'
            : 'unknown',
      ...(turnId ? { physicalTurnId: turnId } : {}),
      ...(resolvedThreadId ? { physicalThreadId: resolvedThreadId } : {}),
    };
    if (notification.method === 'turn/completed' && turnId) resource.turnThreads.delete(turnId);
    return origin;
  }
}

/** `thread/list` pages can replay an id while a child transitions. Keep its newest row. */
function uniqueDirectChildren(
  children: readonly DirectChildThread[],
): readonly DirectChildThread[] {
  const result = new Map<string, DirectChildThread>();
  for (const child of children) result.set(child.id, child);
  return [...result.values()].slice(0, 64);
}

/** Detached topology repairs a stale owned index; owned rows retain the live status. */
function mergeDirectChildren(
  topology: readonly DirectChildThread[],
  live: readonly DirectChildThread[],
): readonly DirectChildThread[] {
  const result = new Map(live.map((child) => [child.id, child]));
  for (const child of topology) result.set(child.id, { ...child, ...result.get(child.id) });
  if (result.size > 64) throw new Error('CODEX_CHILD_LIST_UNSUPPORTED');
  return [...result.values()];
}

function isMethodNotFound(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { code?: unknown }).code === -32601,
  );
}

function classifyWriterAcquisitionFailure(error: unknown): WriterAcquisitionError {
  if (isCodexThreadWriterBusy(error)) return new WriterAcquisitionError('writerBusy');
  if (isMissingCodexThreadRollout(error)) return new WriterAcquisitionError('rolloutMissing');
  if (isMethodNotFound(error)) return new WriterAcquisitionError('protocolIncompatible');
  const code = error instanceof Error ? error.message : '';
  if (code === 'ENOENT' || code === 'CODEX_THREAD_ID_MISSING')
    return new WriterAcquisitionError('workspaceUnavailable');
  if (/MCP|DEPENDENCY|SKILL/i.test(code))
    return new WriterAcquisitionError('runtimeDependencyFailed');
  return new WriterAcquisitionError('runtimeUnavailable');
}

function rateLimitWindows(value: unknown): readonly RateLimitWindow[] | undefined {
  const weekly = decodeWeeklyWindow(value);
  if (weekly) return [weekly];
  // Older providers supplied a flat list of windows.
  const limits = asRecord(value)?.rateLimits;
  if (!Array.isArray(limits) || limits.length > 32) return undefined;
  const decoded = limits.flatMap((limit) => {
    const record = asRecord(limit);
    return typeof record?.windowDurationMins === 'number' &&
      Number.isFinite(record.windowDurationMins) &&
      typeof record.usedPercent === 'number' &&
      Number.isFinite(record.usedPercent)
      ? [{ durationSeconds: record.windowDurationMins * 60, usedPercent: record.usedPercent }]
      : [];
  });
  return decoded.length === limits.length ? decoded : undefined;
}

function threadTokenUsage(value: unknown): ThreadTokenBreakdown | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  if (
    typeof inputTokens !== 'number' ||
    typeof cachedInputTokens !== 'number' ||
    typeof outputTokens !== 'number'
  )
    return undefined;
  return { inputTokens, cachedInputTokens, outputTokens };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function decodeAgentTaskPath(value: unknown): string | undefined {
  const source = asRecord(value);
  // Codex 0.153 renamed this source discriminator from `subagent` to
  // `subAgent`. Accept both spellings because the task path is the durable
  // correlation between a physical child thread and its Org Plan executor.
  const subagent = asRecord(source?.subAgent) ?? asRecord(source?.subagent);
  const spawn = asRecord(subagent?.thread_spawn);
  const path = boundedString(spawn?.agent_path, 256);
  return path?.startsWith('/') && !path.includes('..') ? path : undefined;
}

/** Captures the resolved model that Codex applies after spawning a child thread. */
function decodeThreadSettingsModel(
  notification: Readonly<{ method: string; params: unknown }>,
): { threadId: string; model: string } | undefined {
  if (notification.method !== 'thread/settings/updated') return undefined;
  const params = asRecord(notification.params);
  const threadId = boundedString(params?.threadId, 256);
  const model = boundedString(asRecord(params?.threadSettings)?.model, 256);
  return threadId && model ? { threadId, model } : undefined;
}

function childProcessKey(childThreadId: string, processId: string): string {
  return `${childThreadId}:${processId}`;
}

function boundedNonNegativeNumber(value: unknown): number | null {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : null;
}

function boundedInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function boundedNonNegativeInteger(value: unknown): number | null {
  const number = boundedInteger(value);
  return number !== null && number >= 0 ? number : null;
}

function decodeThreadStart(value: unknown): string {
  const id = asRecord(asRecord(value)?.thread)?.id;
  if (typeof id !== 'string' || !id || id.length > 256) throw new Error('CODEX_THREAD_ID_MISSING');
  return id;
}
function decodeTurnStart(value: unknown): string {
  const id = asRecord(asRecord(value)?.turn)?.id;
  if (typeof id !== 'string' || !id || id.length > 256) throw new Error('CODEX_TURN_ID_MISSING');
  return id;
}
function decodeThreadRead(value: unknown): Array<{
  id?: string;
  status?: string;
  startedAt?: number;
  completedAt?: number;
  items?: Array<Record<string, unknown>>;
}> {
  const turns = asRecord(asRecord(value)?.thread)?.turns;
  if (!Array.isArray(turns) || turns.length > 10_000)
    throw new Error('CODEX_THREAD_READ_MALFORMED');
  return turns.map((turn) => {
    const record = asRecord(turn);
    if (!record) throw new Error('CODEX_THREAD_READ_MALFORMED');
    return {
      id: boundedString(record.id),
      status: boundedString(record.status),
      startedAt: typeof record.startedAt === 'number' ? record.startedAt : undefined,
      completedAt: typeof record.completedAt === 'number' ? record.completedAt : undefined,
      items: Array.isArray(record.items) ? record.items.flatMap(decodeHistoryItem) : undefined,
    };
  });
}
function boundedString(value: unknown, max = 64_000): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}
function decodeHistoryItem(value: unknown): Array<Record<string, unknown>> {
  const item = asRecord(value);
  const id = boundedString(item?.id, 256);
  const type = boundedString(item?.type, 64);
  if (!item || !id || !type) return [];
  if (type === 'userMessage') {
    const content = decodeUserMessageContent(item.content);
    if (!content.length) return [];
    const clientId = boundedString(item.clientId, 256);
    return [{ id, type, content, ...(clientId ? { clientId } : {}) }];
  }
  if (type === 'agentMessage')
    return [
      {
        id,
        type,
        ...(boundedString(item.text) ? { text: boundedString(item.text)! } : {}),
        ...(boundedString(item.phase, 64) ? { phase: boundedString(item.phase, 64)! } : {}),
      },
    ];
  if (type === 'reasoning') {
    const summary = decodeReasoningSummary(item.summary);
    return summary.length ? [{ id, type, summary }] : [];
  }
  if (type === 'plan' && boundedString(item.text))
    return [{ id, type, text: boundedString(item.text)! }];
  if (type === 'commandExecution' && boundedString(item.command) && boundedString(item.status, 64))
    return [
      {
        id,
        type,
        command: boundedString(item.command)!,
        status: boundedString(item.status, 64)!,
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
      },
    ];
  if (type === 'fileChange') {
    const changes = decodeFileChanges(item.changes);
    const status = boundedString(item.status, 64);
    return changes.length && status ? [{ id, type, changes, status }] : [];
  }
  if ((type === 'mcpToolCall' || type === 'dynamicToolCall') && boundedString(item.tool)) {
    const status = boundedString(item.status, 64);
    return status ? [{ id, type, tool: boundedString(item.tool)!, status }] : [];
  }
  return [];
}

/** Recovers optional spawn metadata without exposing collaboration prompts to chat history. */
function decodeSpawnedAgentModels(value: unknown): ReadonlyMap<string, string> {
  const models = new Map<string, string>();
  const turns = asRecord(asRecord(value)?.thread)?.turns;
  if (!Array.isArray(turns) || turns.length > 10_000) return models;
  for (const turn of turns) {
    const items = asRecord(turn)?.items;
    if (!Array.isArray(items) || items.length > 10_000) continue;
    for (const candidate of items) {
      const item = asRecord(candidate);
      const model = boundedString(item?.model, 256);
      if (
        item?.type !== 'collabAgentToolCall' ||
        (item.tool !== 'spawnAgent' && item.tool !== 'spawn_agent') ||
        !model ||
        !Array.isArray(item.receiverThreadIds) ||
        item.receiverThreadIds.length > 64
      )
        continue;
      for (const receiver of item.receiverThreadIds) {
        const childId = boundedString(receiver, 256);
        if (childId) models.set(childId, model);
        if (models.size >= 64) return models;
      }
    }
  }
  return models;
}

function decodeUserMessageContent(value: unknown): Array<{ type: 'text'; text: string }> {
  if (!Array.isArray(value) || value.length > 1_000) return [];
  return value.flatMap((part) => {
    const record = asRecord(part);
    const text = boundedString(record?.text);
    return record?.type === 'text' && text ? [{ type: 'text' as const, text }] : [];
  });
}

function decodeReasoningSummary(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1_000) return [];
  return value.flatMap((part) => {
    if (boundedString(part)) return [boundedString(part)!];
    const record = asRecord(part);
    const text = boundedString(record?.text);
    return record?.type === 'summary_text' && text ? [text] : [];
  });
}

function decodeFileChanges(
  value: unknown,
): Array<{ path: string; additions?: number; deletions?: number }> {
  if (!Array.isArray(value) || value.length > 1_000) return [];
  return value.flatMap((change) => {
    const candidate = asRecord(change);
    const path = boundedString(candidate?.path);
    const diff = boundedString(candidate?.diff);
    if (!path) return [];
    if (!diff) return [{ path }];
    return [{ path, ...countDiffLines(diff) }];
  });
}

export function sessionTools(goal: boolean) {
  return [
    githubRouteTool,
    gitCommitTool,
    githubOperationTool,
    gestaltQuizDynamicTool,
    gestaltOrgPlanAttentionDynamicTool,
    gestaltOrgPlanCheckpointDynamicTool,
    gestaltOrgPlanHealthDynamicTool,
    recordHandoffTool,
    gestaltTestRunnerDynamicTool,
    ...(goal ? [] : [gestaltAutopilotWaitLeaseDynamicTool]),
    gestaltAgentCapacityRecoveryDynamicTool,
    gestaltOrgPlanTakeoverDynamicTool,
    gestaltOrgPlanReplaceExecutorDynamicTool,
    gestaltManagedPlaywrightDynamicTool,
  ];
}
