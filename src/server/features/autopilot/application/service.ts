/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AgentActivitySnapshot } from '../../agent-activity/model.js';
import { parseOrgPlanAgentIdentity } from '../../../../shared/org-plan-position.js';
import { assessModelPolicyAdmission } from '../../plans/domain/model-policy-admission.js';
import {
  isTransientProviderFailure,
  providerRetryDelayMs,
  providerRetryLimit,
  type ProviderFailure,
} from '../../../../shared/contracts/provider-failure.js';
import { requirePlanFingerprint } from '../domain/plan-fingerprint.js';
import { AutopilotStateError } from '../domain/persisted-state-error.js';
import {
  canTransitionExecutorCommand,
  retainExecutorCommands,
} from '../domain/executor-commands.js';
import { deriveSessionStatus } from '../../sessions/session-status.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  currentExecutableL1Index,
  type SupervisedPlan,
} from '../../plans/domain/supervised-plan.js';
import type {
  OrgPlanCheckpoint,
  OrgPlanCheckpointRecordStatus,
} from '../../../../shared/contracts/org-plan-checkpoint.js';
import {
  AUTOPILOT_WAIT_MAX_MS,
  AUTOPILOT_WAIT_MIN_MS,
} from '../../../../shared/contracts/autopilot-wait-lease.js';
import {
  autopilotSnapshot,
  disabledAutopilot,
  type AutopilotSession,
  type AutopilotSnapshot,
} from '../domain/autopilot-session.js';
import {
  classifyExecutorOutcome,
  decideSupervisedLifecycle,
  executorIdentity,
  type ExecutorCommand,
  type ExecutorIdentity,
  type ExecutorLifecycle,
  type OwnedExecutorProcess,
  type StructuredBlock,
  type SupervisedLifecycleEvent,
  validStructuredBlock,
  checkpointTarget,
  executorAssignment,
} from '../domain/supervised-lifecycle.js';
import {
  classifyAgentActivity,
  decideAutopilot,
  executionComplete,
  type AutopilotPolicy,
} from './policy.js';
import {
  consumeCheckpointBoundary,
  consumeObsoleteWait,
  consumeObservableWake,
  recordAutomaticContinuation,
  recoverSafetyPause,
  registerProactiveWait as registerProtocolWait,
  reportProbe,
  semanticProgressKey,
  startSupervisionProtocol,
  type ObservableWake,
  type ObservableWakeCondition,
  type ProbeReport,
  type SupervisionProtocolState,
} from '../domain/supervision-protocol.js';
import type {
  AutopilotAuditEvent,
  AutopilotControl,
  AutopilotStore,
  AutopilotTurnStarter,
  SupervisedExecutorController,
} from './ports.js';

import { WaitDeadlines, processWaitDecision } from './wait-deadlines.js';

export type ExecutorBindingReconciliation = Readonly<{
  authorizesExecution: false;
  status: 'ready' | 'pending' | 'conflict' | 'unavailable';
  code: string;
  canonicalPosition: string | null;
  action: string;
}>;

export type AutopilotDependencies = Readonly<{
  planGoalStatus?(sessionId: string): string | undefined;
  changePlanGoal?(sessionId: string, enabled: boolean, linkActiveGoal: boolean): Promise<void>;
  supervisorOwnership?(sessionId: string): 'owned' | 'replaced' | 'transferring';
  modelPolicyStatus?(
    sessionId: string,
  ): import('../../plans/domain/model-policy-admission.js').ModelPolicyStatus;
  store: AutopilotStore;
  now(): string;
  policy: AutopilotPolicy;
  plan(sessionId: string): Readonly<{ plan: SupervisedPlan; identity: string }> | null;
  session(sessionId: string): Readonly<{
    state: string;
    threadId: string | null;
    activeTurnId: string | null;
    desiredState?: string;
  }> | null;
  activity(sessionId: string): AgentActivitySnapshot | null;
  pendingInteraction(sessionId: string): boolean;
  /** Ordinary turn submission or an unresolved durable acceptance fence is still in flight. */
  pendingTurn?(sessionId: string): boolean;
  pendingProcessResult?(sessionId: string): boolean;
  processResultState?(sessionId: string, runId: string): 'running' | 'completed' | 'missing';
  attention?(sessionId: string): StructuredBlock | null;
  schedule(callback: () => void, delayMs: number): () => void;
  nextControlId(sessionId: string, generation: number): string;
  turnStarter: AutopilotTurnStarter;
  executorController?: SupervisedExecutorController;
  reconcile(sessionId: string): Promise<{ compatible: boolean }>;
  publish(
    sessionId: string,
    type: string,
    payload: unknown,
    occurredAt: string,
    outboxId?: number,
  ): void;
  diagnostic?(sessionId: string, decision: string): void;
}>;

export class AutopilotCoordinator {
  private readonly providerTimers = new Map<string, () => void>();
  private readonly timers = new Map<string, () => void>();
  private readonly completionTimers = new Map<string, () => void>();
  private readonly executorTimers = new Map<string, () => void>();
  private readonly waits: WaitDeadlines;
  private readonly publishedSnapshots = new Map<string, string>();
  private readonly planEventKeys = new Map<string, string>();
  private readonly activityEventKeys = new Map<string, string>();
  /** Durable wait data is not proof that this process has a live subscription. */
  private readonly parkedSubscriptions = new Map<string, string>();
  /** One reconciliation owns a session until it has published its next wake. */
  private readonly reconciling = new Set<string>();
  /** Serializes asynchronous watchdog and timer work per relay session. */
  private readonly operations = new Map<string, Promise<void>>();
  private readonly storeRecoveryAttempts = new Map<string, number>();
  constructor(private readonly deps: AutopilotDependencies) {
    this.waits = new WaitDeadlines({
      now: () => deps.now(),
      schedule: (callback, delay) => deps.schedule(callback, delay),
      find: (id) => deps.store.find(id),
      expire: (next, previous, event) => {
        this.parkedSubscriptions.delete(next.sessionId);
        this.persist(next, undefined, [
          {
            ...event,
            payload: { ...this.wakeAttribution(previous), ...event.payload },
          },
        ]);
        this.evaluate(next.sessionId);
      },
    });
  }

  /** Observe ownership independently of execution permission. Never dispatches or clears attention. */
  reconcileExecutorBinding(sessionId: string): ExecutorBindingReconciliation {
    const state = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    const index = retained ? currentExecutableL1Index(retained.plan) : -1;
    const position = index < 0 ? null : `L${index + 1}`;
    const result = (
      status: ExecutorBindingReconciliation['status'],
      code: string,
      action: string,
    ): ExecutorBindingReconciliation => ({
      status,
      code,
      canonicalPosition: position,
      action,
      authorizesExecution: false,
    });
    if (!state || !retained || index < 0 || retained.plan.executionComplete === true)
      return result(
        'pending',
        'NO_EXECUTABLE_BINDING',
        'No current supervised executor is expected.',
      );
    if (!this.modelPolicyAdmission(sessionId).allowed)
      return result(
        'unavailable',
        'EXECUTION_POLICY_UNAVAILABLE',
        'Resolve the separate executionAdmission denial; do not invent ownership.',
      );
    if (state.planIdentity !== retained.identity)
      return result(
        'conflict',
        'PLAN_IDENTITY_MISMATCH',
        'Reconcile the retained plan identity before adopting any executor.',
      );
    const activity = this.deps.activity(sessionId);
    const root = this.deps.session(sessionId)?.threadId;
    if (!activity || activity.confidence !== 'fresh')
      return result(
        'unavailable',
        'ROSTER_UNAVAILABLE',
        'Refresh the owning runtime roster once; do not replace or resume a writer from stale evidence.',
      );
    if (activity.sessionId !== sessionId || !root || activity.rootThreadId !== root)
      return result(
        'unavailable',
        'ROOT_BINDING_MISMATCH',
        'Read topology from the current owning root/session.',
      );
    const plan = retained.plan;
    if (
      plan.steps
        .slice(0, index)
        .some(
          (step) =>
            step.state !== 'DONE' ||
            step.reviewStatus !== 'REVIEWED' ||
            step.children.some((child) => child.state !== 'DONE'),
        )
    )
      return result(
        'conflict',
        'PREVIOUS_MILESTONE_UNREVIEWED',
        'Complete the preceding milestone review gates before handing off ownership.',
      );
    const live = (child: AgentActivitySnapshot['subagents'][number]) =>
      ['working', 'awaitingAgent', 'awaitingHuman'].includes(child.state) ||
      child.ownedProcesses?.some(
        (process) => process.state === 'running' || process.state === 'detached-active',
      );
    if (
      activity.subagents.some(
        (child) => child.canonicalPosition && child.canonicalPosition !== position && live(child),
      )
    )
      return result(
        'conflict',
        'PREVIOUS_WRITER_ACTIVE',
        'Stop the previous milestone writer through the normal lifecycle, then refresh ownership; do not start another writer.',
      );
    const taskName = `l${index + 1}`;
    const samePosition = state.executor?.canonicalPosition === position;
    const assigned =
      samePosition && state.executor
        ? (state.executor.assignment ?? executorAssignment(state.executor))
        : undefined;
    const replacement =
      samePosition &&
      state.executor?.replacement &&
      this.validReplacement(sessionId, state.executor.replacement)
        ? state.executor.replacement
        : undefined;
    const candidates = activity.subagents.filter(
      (child) =>
        child.canonicalPosition === position ||
        (child.taskPath &&
          parseOrgPlanAgentIdentity(child.taskPath)?.canonicalPosition === position),
    );
    let eligible = candidates.filter((child) => {
      const generation = child.continuationGeneration ?? 1;
      return !(assigned && generation < assigned.generation && !live(child));
    });
    if (!eligible.length)
      return result(
        'pending',
        'EXECUTOR_NOT_OBSERVED',
        'The current executor is not yet observed. Refresh topology; do not replace an existing writer to repair a projection.',
      );
    if (eligible.length > 1) {
      const replacementChildren = replacement
        ? eligible.filter(
            (child) =>
              child.taskPath?.split('/').at(-1) === replacement.taskName &&
              (child.continuationGeneration ?? 1) === replacement.generation,
          )
        : [];
      const predecessor = (child: (typeof eligible)[number]) =>
        assigned &&
        (child.threadId ?? child.id) === assigned.threadId &&
        child.taskPath === assigned.taskPath &&
        (child.continuationGeneration ?? 1) === assigned.generation;
      if (
        replacementChildren.length === 1 &&
        eligible.every((child) => child === replacementChildren[0] || predecessor(child))
      ) {
        const replacementChild = replacementChildren[0]!;
        if (eligible.some((child) => child !== replacementChild && live(child)))
          return result(
            'pending',
            'AUTHORIZED_REPLACEMENT_PENDING',
            'The already-authorized replacement handoff must settle before work resumes.',
          );
        eligible = [replacementChild];
      } else
        return result(
          'conflict',
          'EXECUTOR_AMBIGUOUS',
          'Multiple physical executors occupy this canonical position. Preserve the assigned owner; never choose a winner by recency.',
        );
    }
    const child = eligible[0]!;
    const identity = child.taskPath ? parseOrgPlanAgentIdentity(child.taskPath) : null;
    if (
      !identity ||
      child.canonicalTaskName !== taskName ||
      child.canonicalPosition !== position ||
      identity.canonicalTaskName !== taskName ||
      identity.generation !== (child.continuationGeneration ?? 1) ||
      (child.threadId ?? child.id) === root
    )
      return result(
        'conflict',
        'EXECUTOR_IDENTITY_INVALID',
        'Repair contradictory runtime topology; do not guess executor identity.',
      );
    const exactAssigned =
      assigned &&
      assigned.threadId === (child.threadId ?? child.id) &&
      assigned.taskPath === child.taskPath &&
      assigned.generation === identity.generation;
    const exactReplacement =
      replacement &&
      replacement.generation === identity.generation &&
      replacement.taskName === child.taskPath?.split('/').at(-1);
    if (
      (assigned && !exactAssigned && !exactReplacement) ||
      (!assigned && identity.generation !== 1 && !exactReplacement)
    )
      return result(
        'conflict',
        'REPLACEMENT_NOT_AUTHORIZED',
        'Resume the assigned physical executor or obtain the existing typed replacement authorization; observation alone cannot authorize replacement.',
      );
    if (exactAssigned && assigned.state !== 'resumable')
      return result(
        'conflict',
        'ASSIGNMENT_CLOSED',
        'A closed/unavailable assignment cannot be silently reopened. Use the normal lifecycle.',
      );
    if (child.outcome === 'cancelled' || child.state === 'disconnected')
      return result(
        'pending',
        'EXECUTOR_UNAVAILABLE',
        'The physical executor is unavailable. Preserve its identity and diagnose before replacement.',
      );
    let executor = this.currentExecutor(
      sessionId,
      plan,
      0,
      samePosition ? state.executor : undefined,
      activity,
    );
    if (!executor)
      return result(
        'pending',
        'EXECUTOR_NOT_OBSERVED',
        'Refresh the existing executor topology before continuing.',
      );
    // Preserve retired command evidence, but no predecessor retry/replacement state can authorize this slot.
    const changedWriter =
      !samePosition ||
      state.executor?.threadId !== executor.threadId ||
      state.executor?.taskPath !== executor.taskPath;
    if (changedWriter) executor = { ...executor, continuationCount: 0 };
    if (changedWriter && state.executor?.commands?.length)
      executor = {
        ...executor,
        commands: state.executor.commands.map((command) =>
          ['scheduled', 'issued'].includes(command.status)
            ? {
                ...command,
                status: 'superseded' as const,
                ...(command.status === 'scheduled' ? { supersededBeforeIssue: true as const } : {}),
                updatedAt: this.deps.now(),
              }
            : command,
        ),
      };
    const bindingState = (value: ExecutorLifecycle | undefined) =>
      value
        ? {
            ...value,
            lastActivityAt: undefined,
            resumeFailures: value.resumeFailures || undefined,
            ownedProcesses: value.ownedProcesses.map((process) => ({
              ...process,
              observedAt: undefined,
              elapsedMs: undefined,
              cpuPercent: undefined,
              rssBytes: undefined,
            })),
          }
        : null;
    // SQLite hydration reconstructs property order (notably assignment and
    // commands). Object insertion order is not a change in executor ownership.
    const changed = !isDeepStrictEqual(bindingState(state.executor), bindingState(executor));
    if (changed)
      this.persist({ ...state, executor, updatedAt: this.deps.now() }, undefined, [
        {
          sessionId,
          type: 'autopilot.executor-binding-reconciled',
          occurredAt: this.deps.now(),
          payload: {
            canonicalPosition: position,
            previousThreadId: state.executor?.threadId ?? null,
            threadId: executor.threadId,
          },
        },
      ]);
    return result(
      'ready',
      changed ? 'BINDING_RECONCILED' : 'BINDING_MATCH',
      'Current canonical executor ownership is reconciled. Respect admission, Manual Off, attention and observed settings before resuming the same writer.',
    );
  }

  snapshot(sessionId: string): AutopilotSnapshot {
    let state: AutopilotSession;
    try {
      state = this.deps.store.find(sessionId) ?? disabledAutopilot(sessionId, this.deps.now());
    } catch (error) {
      if (!(error instanceof AutopilotStateError)) throw error;
      const snapshot = autopilotSnapshot(
        {
          ...disabledAutopilot(sessionId, this.deps.now()),
          state: 'safetyPaused',
          stopReason: 'reconcileFailed',
        },
        this.deps.policy.retryLimit,
      );
      return {
        ...snapshot,
        health: {
          ...snapshot.health,
          phase: 'degraded',
          degradationReason: 'controllerUnavailable',
          nextExpectedAction:
            'Controller state is unreadable (AUTOPILOT_STATE_INVALID). Set Autopilot Off to preserve the damaged record and recover a disabled controller; review the Org Plan before enabling.',
        },
      };
    }
    const control = state.lastControlId
      ? this.deps.store.findControl(sessionId, state.lastControlId)
      : null;
    return this.snapshotFor(state, control ?? undefined);
  }
  controlIds(sessionId: string): ReadonlySet<string> {
    return this.deps.store.controlIds(sessionId);
  }
  acceptedControlTurns(sessionId: string): ReadonlyMap<string, string> {
    return this.deps.store.acceptedControlTurns?.(sessionId) ?? new Map();
  }
  /** Rehydrates only actionable durable state; terminal rows intentionally create no work. */
  restore(sessionId: string): void {
    this.flushOutbox(sessionId);
    let state: AutopilotSession | null;
    try {
      state = this.deps.store.find(sessionId);
    } catch (error) {
      if (!(error instanceof AutopilotStateError)) throw error;
      return; // snapshot exposes controllerUnavailable; only explicit Off repairs it.
    }
    if (state?.providerRetry?.pending) {
      // A restart loses the live reconciliation context. Retain the used budget
      // and require explicit recovery instead of manufacturing fresh authority.
      this.persist({
        ...state,
        providerRetry: { ...state.providerRetry, pending: false },
        nextEvaluationAt: null,
        updatedAt: this.deps.now(),
      });
    }
    const session = this.deps.session(sessionId);
    if (
      !state ||
      !session ||
      !session.threadId ||
      !state.requestedEnabled ||
      ['disabled', 'attentionRequired', 'completed', 'safetyPaused'].includes(state.state)
    )
      return;
    // A relay restart deliberately drops its writer before rehydrating the
    // coordinator. The plan-status watcher is authoritative and asynchronous,
    // so retaining enabled durable state until it supplies the projection is
    // safer than interpreting this short bootstrap gap as plan removal.
    if (this.rejectModelPolicyExecution(sessionId)) return;
    const retained = this.deps.plan(sessionId);
    if (!retained) return;
    if (state.supervision?.outcome === 'parked') {
      if (retained.identity !== state.planIdentity) {
        this.parkedSubscriptions.delete(sessionId);
        return;
      }
      const validated = autopilotSnapshot(state, this.deps.policy.retryLimit, {
        activeTurn: Boolean(session.activeTurnId),
        executorActive: false,
        control: 'none',
        timerArmed: false,
        reconciling: false,
        planMatches: true,
        parkedSubscriptionActive: true,
        transitionFresh: true,
        observedAt: this.deps.now(),
      });
      if (state.supervision.waitLease && validated.health.wait.wakeCategories.length > 0) {
        this.parkedSubscriptions.set(sessionId, state.supervision.waitLease.id);
        const runId = state.supervision.waitLease.runId;
        if (runId && this.deps.processResultState?.(sessionId, runId) === 'completed') {
          this.rootProcessCompleted(sessionId, runId);
          return;
        }
        if (state.supervision.waitLease.resumeAt)
          this.waits.arm(
            sessionId,
            state.supervision.waitLease.id,
            state.supervision.waitLease.resumeAt,
          );
        return;
      }
      this.parkedSubscriptions.delete(sessionId);
    }
    const control = state.lastControlId
      ? this.deps.store.findControl(sessionId, state.lastControlId)
      : null;
    // An issued command may have crossed the app-server acceptance boundary
    // immediately before process loss. Replaying it risks a second logical turn.
    if (control?.status === 'issued') {
      // The runtime persists the accepted active turn before returning from its
      // start capability. Recover that durable acceptance as a single audited
      // control result; the outbox/journal key makes a crash before ack replay
      // the same event rather than manufacture a second turn or audit record.
      if (session.activeTurnId) {
        this.updateControl(
          sessionId,
          control.controlId,
          'started',
          null,
          session.activeTurnId,
          'autopilot.turn-started',
        );
        return;
      }
      this.persist({
        ...state,
        state: 'monitoring',
        requestedEnabled: true,
        generation: state.generation + 1,
        nextEvaluationAt: null,
        stopReason: 'reconcileFailed',
        updatedAt: this.deps.now(),
      });
      this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
      return;
    }
    if (state.state === 'backoff' && state.nextEvaluationAt) {
      this.arm(sessionId, state.generation, state.nextEvaluationAt);
      return;
    }
    this.evaluate(sessionId);
  }
  dispose(sessionId: string): void {
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    this.planEventKeys.delete(sessionId);
    this.activityEventKeys.delete(sessionId);
    this.reconciling.delete(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    this.storeRecoveryAttempts.delete(sessionId);
  }
  /** Accepts a session-owned structured probe response; no transcript text is inspected. */
  reportProbe(sessionId: string, report: ProbeReport): boolean {
    const state = this.deps.store.find(sessionId);
    if (!state?.requestedEnabled) return false;
    const protocol = state.supervision ?? startSupervisionProtocol(this.progressKey(sessionId));
    const nextProtocol = reportProbe(protocol, report);
    if (nextProtocol === protocol) return false;
    const ownerTurnId = this.deps.session(sessionId)?.activeTurnId;
    const ownedProtocol =
      nextProtocol.waitLease && ownerTurnId
        ? { ...nextProtocol, waitLease: { ...nextProtocol.waitLease, turnId: ownerTurnId } }
        : nextProtocol;
    if (nextProtocol.outcome === 'parked' && nextProtocol.waitLease) {
      this.parkedSubscriptions.set(sessionId, nextProtocol.waitLease.id);
      this.activityEventKeys.set(sessionId, this.progressKey(sessionId, false));
    } else this.parkedSubscriptions.delete(sessionId);
    const now = this.deps.now();
    this.persist({
      ...state,
      supervision: ownedProtocol,
      ...(nextProtocol.outcome === 'attentionRequired'
        ? {
            state: 'attentionRequired',
            requestedEnabled: false,
            stopReason: 'attentionRequired' as const,
          }
        : {}),
      updatedAt: now,
    });
    if (nextProtocol.outcome === 'parked' || nextProtocol.outcome === 'attentionRequired')
      this.cancelTimer(sessionId);
    return true;
  }
  /** Parks one explicitly requested long wait without changing future pulse policy. */
  registerProactiveWait(
    sessionId: string,
    report: Readonly<{
      id: string;
      leaseId: string;
      runId?: string;
      wakeConditions: readonly ObservableWakeCondition[];
      maxWaitMs: number;
    }>,
  ): boolean | 'wakeAlreadySatisfied' {
    const state = this.deps.store.find(sessionId);
    if (
      !state?.requestedEnabled ||
      !Number.isSafeInteger(report.maxWaitMs) ||
      report.maxWaitMs < AUTOPILOT_WAIT_MIN_MS ||
      report.maxWaitMs > AUTOPILOT_WAIT_MAX_MS
    )
      return false;
    const now = this.deps.now();
    const runState = report.runId
      ? this.deps.processResultState?.(sessionId, report.runId)
      : undefined;
    const decision = processWaitDecision(report, runState, () =>
      this.deps.pendingProcessResult?.(sessionId),
    );
    if (decision === 'reject') return false;
    if (
      decision === 'wake' ||
      this.executorWakeAlreadySatisfied(sessionId, state, report.wakeConditions)
    ) {
      // The requested edge is already visible. Fence every pending automatic
      // callback before returning control to the still-active root; otherwise
      // a scheduled executor resume could race same-turn supervision.
      const cancelled = this.cancelScheduledControl(state, now);
      this.persist(
        {
          ...state,
          generation: state.generation + 1,
          ...(cancelled ? { lastControlId: null } : {}),
          nextEvaluationAt: null,
          updatedAt: now,
        },
        cancelled,
      );
      this.timers.get(sessionId)?.();
      this.timers.delete(sessionId);
      this.completionTimers.get(sessionId)?.();
      this.completionTimers.delete(sessionId);
      return 'wakeAlreadySatisfied';
    }
    const resumeAt = new Date(Date.parse(now) + report.maxWaitMs).toISOString();
    const protocol = state.supervision ?? startSupervisionProtocol(this.progressKey(sessionId));
    const nextProtocol = registerProtocolWait(protocol, { ...report, resumeAt });
    if (nextProtocol === protocol) return false;
    const ownerTurnId = this.deps.session(sessionId)?.activeTurnId;
    const ownedProtocol = ownerTurnId
      ? { ...nextProtocol, waitLease: { ...nextProtocol.waitLease!, turnId: ownerTurnId } }
      : nextProtocol;

    const cancelled = this.cancelScheduledControl(state, now);
    this.timers.get(sessionId)?.();
    this.timers.delete(sessionId);
    this.completionTimers.get(sessionId)?.();
    this.completionTimers.delete(sessionId);
    this.parkedSubscriptions.set(sessionId, report.leaseId);
    this.activityEventKeys.set(sessionId, this.progressKey(sessionId, false));
    this.persist(
      {
        ...state,
        state: 'monitoring',
        generation: state.generation + (cancelled ? 1 : 0),
        nextEvaluationAt: null,
        ...(cancelled ? { lastControlId: null } : {}),
        supervision: ownedProtocol,
        updatedAt: now,
      },
      cancelled,
    );
    this.waits.arm(sessionId, report.leaseId, resumeAt);
    return true;
  }

  /** Prevents an edge-triggered executor lease from parking after its edge. */
  private executorWakeAlreadySatisfied(
    sessionId: string,
    state: AutopilotSession,
    wakeConditions: readonly ObservableWakeCondition[],
  ): boolean {
    if (!wakeConditions.includes('executorChanged')) return false;
    if (this.completionTimers.has(sessionId)) return true;
    const retained = this.deps.plan(sessionId);
    const activity = this.deps.activity(sessionId);
    if (!retained || activity?.confidence !== 'fresh') return false;
    const executor = this.currentExecutor(
      sessionId,
      retained.plan,
      state.consecutiveNoProgress,
      state.executor,
      activity,
    );
    return Boolean(executor && !this.authoritativeExecutorActive(state, retained.plan, activity));
  }
  /** Fails closed only for the currently active bounded probe. */
  rejectProbe(sessionId: string): boolean {
    const state = this.deps.store.find(sessionId);
    if (!state?.requestedEnabled || state.supervision?.outcome !== 'probeRequired') return false;
    const now = this.deps.now();
    const cancelled = this.cancelScheduledControl(state, now);
    this.cancelTimer(sessionId);
    this.persist(
      {
        ...state,
        state: 'safetyPaused',
        requestedEnabled: false,
        generation: state.generation + 1,
        nextEvaluationAt: null,
        ...(cancelled ? { lastControlId: null } : {}),
        stopReason: 'safetyPaused',
        supervision: {
          ...state.supervision,
          outcome: 'safetyPaused',
          safetyPauseReason: 'invalidProbeReport',
        },
        updatedAt: now,
      },
      cancelled,
      [
        {
          sessionId,
          type: 'autopilot.safety-paused',
          payload: { reason: 'invalidProbeReport' },
          occurredAt: now,
        },
      ],
    );
    return true;
  }
  /** A durable matching wake grants the one retry and schedules no work by itself. */
  observableWake(sessionId: string, wake: ObservableWake): boolean {
    const state = this.deps.store.find(sessionId);
    if (!state?.requestedEnabled || !state.supervision) return false;
    const nextProtocol = consumeObservableWake(state.supervision, wake);
    if (nextProtocol === state.supervision) return false;
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    const now = this.deps.now();
    this.persist(
      {
        ...state,
        supervision: {
          ...nextProtocol,
          wakeCause: {
            condition: wake.condition,
            leaseId: wake.leaseId,
            ...(state.supervision.waitLease?.runId
              ? { runId: state.supervision.waitLease.runId }
              : {}),
          },
        },
        updatedAt: now,
      },
      undefined,
      [
        {
          sessionId,
          type: 'autopilot.wait-woken',
          occurredAt: now,
          payload: {
            ...this.wakeAttribution({
              ...state,
              supervision: {
                ...nextProtocol,
                wakeCause: { condition: wake.condition, leaseId: wake.leaseId },
              },
            }),
            leaseId: wake.leaseId,
            ...(state.supervision.waitLease?.runId
              ? { runId: state.supervision.waitLease.runId }
              : {}),
            reportId: state.supervision.lastReportId,
            wakeCondition: wake.condition,
            resumeAt: state.supervision.waitLease?.resumeAt ?? null,
          },
        },
      ],
    );
    this.evaluate(sessionId);
    return true;
  }
  /** Wakes a parked lease only when this semantic event was explicitly requested. */
  semanticEvent(sessionId: string, condition: ObservableWakeCondition): boolean {
    const lease = this.deps.store.find(sessionId)?.supervision?.waitLease;
    if (!lease || !lease.wakeConditions.includes(condition)) return false;
    return this.observableWake(sessionId, {
      leaseId: lease.id,
      condition,
      progressKey: this.progressKey(sessionId),
    });
  }
  /** Bridges a completed root-owned background command into its one active wait episode. */
  rootProcessCompleted(sessionId: string, processId: string): boolean {
    if (!processId || processId.length > 256) return false;
    const state = this.deps.store.find(sessionId);
    if (!state) return false;
    const lease = state.supervision?.waitLease;
    const observedAt = this.deps.now();
    // Record receipt even when an earlier deadline already consumed the lease.
    // This is relay observation time, not an inferred process exit timestamp.
    this.commit({
      events: [
        {
          sessionId,
          type: 'autopilot.root-process-observed',
          occurredAt: observedAt,
          payload: {
            processId,
            observedAt,
            leaseId: lease?.id ?? null,
            reportId: state.supervision?.lastReportId ?? null,
            status: 'completed',
          },
        },
      ],
    });
    this.flushOutbox(sessionId);
    if (!lease) return false;
    const condition = lease.wakeConditions.includes('processResultAvailable')
      ? 'processResultAvailable'
      : lease.wakeConditions.includes('processExited')
        ? 'processExited'
        : null;
    if (!condition) return false;
    const progressKey = createHash('sha256')
      .update(`${this.progressKey(sessionId)}\0root-process\0${processId}`)
      .digest('hex');
    return this.observableWake(sessionId, {
      leaseId: lease.id,
      condition,
      progressKey,
      runId: processId,
    });
  }
  /** Keep executor ownership and checkpoint evidence available to the native goal driver. */
  bindGoalPlan(sessionId: string, identity: string): void {
    const prior = this.deps.store.find(sessionId);
    if (prior?.planIdentity === identity) return;
    if (prior?.requestedEnabled || prior?.planIdentity || !this.deps.planGoalStatus?.(sessionId))
      throw new Error('GOAL_UNAVAILABLE');
    const now = this.deps.now();
    this.persist({
      ...(prior ?? disabledAutopilot(sessionId, now)),
      planIdentity: identity,
      updatedAt: now,
    });
  }
  /** Codex owns continuation here. Retire only the answered interaction, never enable a second driver. */
  clearResolvedGoalAttention(sessionId: string): boolean {
    const prior = this.deps.store.find(sessionId);
    if (
      prior?.state !== 'attentionRequired' ||
      prior.stopReason !== 'attentionRequired' ||
      !prior.blocking ||
      prior.requestedEnabled ||
      !this.deps.planGoalStatus?.(sessionId) ||
      prior.planIdentity !== this.deps.plan(sessionId)?.identity ||
      this.deps.attention?.(sessionId)
    )
      return false;
    this.persist({
      ...prior,
      state: 'disabled',
      stopReason: null,
      blocking: undefined,
      generation: prior.generation + 1,
      updatedAt: this.deps.now(),
    });
    return true;
  }
  togglePlanGoal(
    sessionId: string,
    enabled: boolean,
    expectedPlan?: string,
    linkActiveGoal = false,
  ) {
    if (
      expectedPlan !== undefined &&
      (expectedPlan !== this.deps.plan(sessionId)?.identity ||
        !this.deps.planGoalStatus?.(sessionId))
    )
      return Promise.resolve({ code: 'GOAL_SELECTION_CHANGED' });
    if (!this.deps.planGoalStatus?.(sessionId) || !this.deps.changePlanGoal) return null;
    if (!expectedPlan) return Promise.resolve({ code: 'GOAL_SELECTION_CHANGED' });
    return this.deps.changePlanGoal(sessionId, enabled, linkActiveGoal).then(
      () => this.snapshot(sessionId),
      (error: unknown) => ({
        code:
          error instanceof Error && error.message === 'GOAL_CONFLICT'
            ? 'GOAL_CONFLICT'
            : 'GOAL_UNAVAILABLE',
      }),
    );
  }
  enable(
    sessionId: string,
  ): AutopilotSnapshot | { code: string; reason?: string; action?: string } {
    if (this.deps.planGoalStatus?.(sessionId)) return { code: 'PLAN_USES_CODEX_GOAL' };
    if (
      this.deps.supervisorOwnership?.(sessionId) &&
      this.deps.supervisorOwnership(sessionId) !== 'owned'
    )
      return { code: 'AUTOPILOT_SESSION_UNAVAILABLE' };
    const session = this.deps.session(sessionId);
    if (!session || !session.threadId || !['ready', 'turnActive'].includes(session.state))
      return { code: 'AUTOPILOT_SESSION_UNAVAILABLE' };
    const currentPlan = this.deps.plan(sessionId);
    const admission = this.modelPolicyAdmission(sessionId);
    if (!admission.allowed) return admission;
    if (!currentPlan) return { code: 'AUTOPILOT_PLAN_REQUIRED' };
    const now = this.deps.now();
    const prior = this.deps.store.find(sessionId) ?? disabledAutopilot(sessionId, now);
    if (
      executionComplete(currentPlan.plan) &&
      !this.terminalReviewPending(prior, currentPlan.identity)
    )
      return { code: 'AUTOPILOT_PLAN_COMPLETE' };
    const nextFingerprint = fingerprint(currentPlan.plan);
    const replacing = Boolean(prior.planIdentity && prior.planIdentity !== currentPlan.identity);
    if (replacing) {
      this.waits.cancel(sessionId);
      this.parkedSubscriptions.delete(sessionId);
    }
    if (
      prior.requestedEnabled &&
      prior.planIdentity === currentPlan.identity &&
      prior.state !== 'attentionRequired'
    )
      return this.snapshot(sessionId);
    const next: AutopilotSession = {
      ...prior,
      state: 'monitoring',
      requestedEnabled: true,
      planIdentity: currentPlan.identity,
      planFingerprint: nextFingerprint,
      generation: prior.generation + 1,
      consecutiveNoProgress: 0,
      nextEvaluationAt: null,
      stopReason: null,
      providerFailure: undefined,
      providerFailureTurnId: undefined,
      providerRetry: undefined,
      executor: !replacing ? prior.executor : undefined,
      blocking: undefined,
      supervision: recoverSafetyPause(
        consumeObsoleteWait(
          replacing || prior.supervision?.outcome === 'attentionRequired'
            ? startSupervisionProtocol(this.progressKey(sessionId))
            : (prior.supervision ?? startSupervisionProtocol(this.progressKey(sessionId))),
          this.progressKey(sessionId),
        ),
        this.progressKey(sessionId),
      ),
      updatedAt: now,
    };
    this.persist(next);
    this.evaluate(sessionId);
    return this.snapshot(sessionId);
  }
  /** Exposes only current, durable replacement authority, never a guessed generation. */
  executorReplacement(
    sessionId: string,
    snapshot = this.snapshot(sessionId),
  ): ExecutorIdentity | null {
    const replacement = snapshot.executor?.replacement;
    if (!replacement || !this.validReplacement(sessionId, replacement)) return null;
    const { canonicalPosition, canonicalTaskName, taskName, generation } = replacement;
    return { canonicalPosition, canonicalTaskName, taskName, generation };
  }
  /** Converts one typed human permission into one exact durable physical replacement. */
  authorizeExecutorReplacement(
    sessionId: string,
    canonicalTaskName: string,
    authorization: 'attention' | 'userInstruction' = 'attention',
  ):
    | { accepted: true; identity: ExecutorIdentity }
    | {
        accepted: false;
        reason:
          | 'attentionRequired'
          | 'executorNotAssigned'
          | 'executorStillActive'
          | 'planMismatch'
          | 'controlBlocked';
      } {
    const state = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    if (!state) return { accepted: false, reason: 'attentionRequired' };
    if (authorization === 'userInstruction') {
      const session = this.deps.session(sessionId);
      if (
        !state.requestedEnabled ||
        !['monitoring', 'backoff'].includes(state.state) ||
        state.blocking ||
        this.deps.pendingInteraction(sessionId) ||
        !session?.activeTurnId ||
        session.state !== 'turnActive' ||
        (this.deps.supervisorOwnership?.(sessionId) ?? 'owned') !== 'owned'
      )
        return { accepted: false, reason: 'controlBlocked' };
    } else if (
      state.state !== 'attentionRequired' ||
      state.blocking?.reason !== 'permissionRequired'
    )
      return { accepted: false, reason: 'attentionRequired' };
    if (
      !retained ||
      state.planIdentity !== retained.identity ||
      state.planFingerprint !== fingerprint(retained.plan)
    )
      return { accepted: false, reason: 'planMismatch' };
    const executor = state.executor;
    if (!executor || executor.canonicalTaskName !== canonicalTaskName || executor.l1State !== 'WIP')
      return { accepted: false, reason: 'executorNotAssigned' };
    const position = currentExecutableL1Index(retained.plan);
    if (
      position < 0 ||
      executor.canonicalPosition !== `L${position + 1}` ||
      retained.plan.steps[position]?.state !== 'WIP'
    )
      return { accepted: false, reason: 'planMismatch' };
    if (executor.replacement && this.validReplacement(sessionId, executor.replacement))
      return { accepted: true, identity: this.executorReplacement(sessionId)! };
    const activity = this.deps.activity(sessionId);
    if (activity?.confidence !== 'fresh' || this.executorTurnActive(executor, activity))
      return { accepted: false, reason: 'executorStillActive' };
    if (
      authorization === 'userInstruction' &&
      (activity.rootThreadId !== this.deps.session(sessionId)?.threadId ||
        activity.subagents.filter(
          (child) =>
            (child.threadId ?? child.id) === executor.threadId &&
            child.taskPath === executor.taskPath &&
            (child.continuationGeneration ?? 1) === executor.continuationGeneration,
        ).length !== 1)
    )
      return { accepted: false, reason: 'executorNotAssigned' };
    if (
      executor.ownedProcesses.some((process) =>
        ['running', 'detached-active', 'exited-awaiting-result'].includes(process.state),
      ) ||
      activity.subagents.some(
        (child) =>
          ['working', 'awaitingAgent', 'awaitingHuman', 'blocked'].includes(child.state) ||
          child.ownedProcesses?.some((process) =>
            ['running', 'detached-active', 'exited-awaiting-result'].includes(process.state),
          ),
      )
    )
      return { accepted: false, reason: 'executorStillActive' };

    const previous = executor.assignment ?? executorAssignment(executor);
    const identity = executorIdentity(canonicalTaskName, previous.generation + 1);
    const now = this.deps.now();
    this.persist(
      {
        ...state,
        executor: {
          ...executor,
          outcome: 'failed',
          assignment: { ...previous, state: 'unavailable' },
          replacement: {
            ...identity,
            planIdentity: retained.identity,
            planFingerprint: fingerprint(retained.plan),
            previous: { ...previous, state: 'unavailable' },
            reason: 'humanPermissionGranted',
            evidence:
              authorization === 'userInstruction'
                ? 'explicit-user-replacement'
                : 'typed-attention-approval',
          },
          commands: executor.commands?.map((command) =>
            ['scheduled', 'issued'].includes(command.status)
              ? { ...command, status: 'superseded' as const, updatedAt: now }
              : command,
          ),
        },
        updatedAt: now,
      },
      undefined,
      [
        {
          sessionId,
          type: 'autopilot.executor-replacement-authorized',
          payload: {
            canonicalTaskName,
            previousTaskName: previous.taskName,
            taskName: identity.taskName,
            generation: identity.generation,
            evidence:
              authorization === 'userInstruction'
                ? 'explicit-user-replacement'
                : 'typed-attention-approval',
          },
          occurredAt: now,
        },
      ],
    );
    return { accepted: true, identity };
  }
  disable(sessionId: string): AutopilotSnapshot {
    this.deps.store.recoverInvalid?.(sessionId, this.deps.now());
    const now = this.deps.now();
    const prior = this.deps.store.find(sessionId) ?? disabledAutopilot(sessionId, now);
    // Retain the current plan identity even when Autopilot has not previously
    // been enabled.  That makes an explicit Off a durable, plan-scoped choice
    // instead of a generic disabled default that a later supervision signal
    // could not distinguish from never having been configured.
    const currentPlan = this.deps.plan(sessionId);
    const cancelled = this.cancelScheduledControl(prior, now);
    if (
      !prior.requestedEnabled &&
      prior.state === 'disabled' &&
      prior.stopReason === 'manualDisabled' &&
      prior.generation > 0 &&
      !cancelled &&
      !prior.supervision?.waitLease &&
      !prior.providerFailure &&
      (!currentPlan || prior.planIdentity === currentPlan.identity)
    )
      return this.snapshot(sessionId);
    const next: AutopilotSession = {
      ...prior,
      state: 'disabled',
      requestedEnabled: false,
      ...(currentPlan ? { planIdentity: currentPlan.identity } : {}),
      generation: prior.generation + 1,
      nextEvaluationAt: null,
      ...(cancelled ? { lastControlId: null } : {}),
      stopReason: 'manualDisabled',
      providerFailure: undefined,
      providerFailureTurnId: undefined,
      providerRetry: undefined,
      blocking: undefined,
      supervision: consumeObsoleteWait(
        prior.supervision ?? startSupervisionProtocol(this.progressKey(sessionId)),
        this.progressKey(sessionId),
      ),
      updatedAt: now,
    };
    this.persist(next, cancelled);
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    return this.snapshot(sessionId);
  }
  cancel(sessionId: string, reason: 'planRemoved' | 'planReplaced' | 'sessionEnded'): void {
    const prior = this.deps.store.find(sessionId);
    if (!prior) return;
    const now = this.deps.now();
    const cancelled = this.cancelScheduledControl(prior, now);
    this.persist(
      {
        ...prior,
        state: 'disabled',
        requestedEnabled: false,
        generation: prior.generation + 1,
        nextEvaluationAt: null,
        ...(cancelled ? { lastControlId: null } : {}),
        stopReason: reason,
        blocking: undefined,
        supervision: consumeObsoleteWait(
          prior.supervision ?? startSupervisionProtocol(this.progressKey(sessionId)),
          this.progressKey(sessionId),
        ),
        updatedAt: now,
      },
      cancelled,
    );
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
  }
  evaluate(sessionId: string): AutopilotSnapshot {
    if (this.deps.pendingTurn?.(sessionId)) return this.snapshot(sessionId);
    const binding = this.reconcileExecutorBinding(sessionId);
    const prior = this.deps.store.find(sessionId);
    if (!prior) return this.snapshot(sessionId);
    if (this.rejectModelPolicyExecution(sessionId)) return this.snapshot(sessionId);
    const session = this.deps.session(sessionId);
    const decision = this.decision(sessionId, prior);
    const now = this.deps.now();
    this.deps.diagnostic?.(sessionId, decision.kind);
    let next = prior;
    switch (decision.kind) {
      case 'observe':
        break;
      case 'reconcile':
        // Refreshing evidence does not start a new backoff episode. Retain the
        // durable deadline so frequent reconciling/fresh observations cannot
        // continually postpone the same scheduled control.
        next = { ...prior, state: 'monitoring', updatedAt: now };
        if (!this.reconciling.has(sessionId)) {
          this.reconciling.add(sessionId);
          this.enqueue(sessionId, async () => {
            try {
              await this.reconcile(sessionId, prior.generation);
            } finally {
              this.reconciling.delete(sessionId);
            }
          });
        }
        break;
      case 'scheduleContinuation':
        if (session?.activeTurnId || this.deps.pendingInteraction(sessionId)) break;
        const plan = this.deps.plan(sessionId)?.plan;
        if (
          this.deps.executorController &&
          plan &&
          !this.requiresRootBoundary(prior, plan) &&
          !this.executorDiagnosisRequired(prior) &&
          (plan.modelPolicyVersion !== 1 ||
            binding.status === 'ready' ||
            binding.code === 'AUTHORIZED_REPLACEMENT_PENDING') &&
          this.currentExecutor(sessionId, plan, prior.consecutiveNoProgress, prior.executor)
        ) {
          this.enqueue(sessionId, async () => {
            await this.enforceSupervisedLifecycle(sessionId, 'stateChanged');
          });
          break;
        }
        const existingControl = prior.lastControlId
          ? this.deps.store.findControl(sessionId, prior.lastControlId)
          : null;
        if (existingControl?.status === 'scheduled') {
          const evaluationAt = prior.nextEvaluationAt ?? decision.at;
          if (prior.state !== 'backoff' || prior.nextEvaluationAt !== evaluationAt)
            this.persist({
              ...prior,
              state: 'backoff',
              nextEvaluationAt: evaluationAt,
              updatedAt: now,
            });
          this.arm(sessionId, prior.generation, evaluationAt);
          break;
        }
        const scheduledControlId = this.deps.nextControlId(sessionId, prior.generation);
        next = {
          ...prior,
          state: 'backoff',
          nextEvaluationAt: decision.at,
          lastControlId: scheduledControlId,
          ...(prior.supervision?.diagnosticRecovery
            ? {
                supervision: {
                  ...prior.supervision,
                  diagnosticRecovery: {
                    ...prior.supervision.diagnosticRecovery,
                    controlId: scheduledControlId,
                  },
                },
              }
            : {}),
          updatedAt: now,
        };
        const control: AutopilotControl = {
          sessionId,
          controlId: scheduledControlId,
          status: 'scheduled',
          createdAt: now,
          updatedAt: now,
          failureCode: null,
          turnId: null,
        };
        // The durable event must describe an actually armed future wake, not
        // merely a control row that is about to receive one.
        this.arm(sessionId, prior.generation, decision.at);
        this.persist(next, control, [
          {
            sessionId,
            type: 'autopilot.continuation-scheduled',
            payload: {
              controlId: scheduledControlId,
              ...(next.supervision?.diagnosticRecovery
                ? { ...next.supervision.diagnosticRecovery, disposition: 'executorResumeRecovery' }
                : {}),
              ...this.wakeAttribution(next),
              reportId: prior.supervision?.lastReportId ?? null,
              nextEvaluationAt: decision.at,
              ...(prior.checkpoints?.activeHandoffId
                ? { traceId: prior.checkpoints.activeHandoffId }
                : {}),
            },
            occurredAt: now,
          },
        ]);
        next = prior;
        break;
      case 'requestAttention': {
        const blocking = this.deps.attention?.(sessionId) ?? undefined;
        if (!validStructuredBlock(blocking)) break;
        next = {
          ...prior,
          state: 'attentionRequired',
          requestedEnabled: false,
          generation: prior.generation + 1,
          nextEvaluationAt: null,
          stopReason: decision.reason,
          blocking,
          updatedAt: now,
        };
        break;
      }
      case 'complete':
        next = {
          ...prior,
          state: 'completed',
          requestedEnabled: false,
          generation: prior.generation + 1,
          nextEvaluationAt: null,
          stopReason: 'planComplete',
          blocking: undefined,
          updatedAt: now,
        };
        break;
      case 'safetyPause':
        next = {
          ...prior,
          state: 'safetyPaused',
          requestedEnabled: false,
          generation: prior.generation + 1,
          nextEvaluationAt: null,
          stopReason: 'safetyPaused',
          updatedAt: now,
        };
        break;
      case 'disable':
        // Observing an already idle disabled controller is not a new user Off.
        // Keep its epoch stable so unrelated opted-in Chat billing checks can
        // finish; explicit disable() still advances the durable generation.
        if (
          prior.state === 'disabled' &&
          prior.stopReason === decision.reason &&
          !prior.nextEvaluationAt &&
          !prior.lastControlId &&
          !prior.supervision?.waitLease
        )
          break;
        next = {
          ...prior,
          state: 'disabled',
          requestedEnabled: false,
          generation: prior.generation + 1,
          nextEvaluationAt: null,
          stopReason: decision.reason,
          blocking: undefined,
          updatedAt: now,
        };
        break;
    }
    if (
      decision.kind === 'requestAttention' ||
      decision.kind === 'complete' ||
      decision.kind === 'disable' ||
      decision.kind === 'safetyPause'
    )
      this.cancelTimer(sessionId);
    if (next !== prior) {
      const cancelled =
        decision.kind === 'requestAttention' ||
        decision.kind === 'complete' ||
        decision.kind === 'disable' ||
        decision.kind === 'safetyPause'
          ? this.cancelScheduledControl(prior, now)
          : undefined;
      this.persist(cancelled ? { ...next, lastControlId: null } : next, cancelled);
    }
    return this.snapshot(sessionId);
  }
  /** Retain structured failures without turning manual Off into an automatic pause. */
  providerFailed(
    sessionId: string,
    failure: ProviderFailure,
    origin?: {
      actor: 'root' | 'child';
      turnId?: string;
      settled: boolean;
      awaitAllowanceReset?: boolean;
    },
  ): boolean {
    const now = this.deps.now();
    const state = this.deps.store.find(sessionId) ?? disabledAutopilot(sessionId, now);
    const retry = state.providerRetry;
    // A confirmed reset may arrive between error and turn/completed. The
    // retained turn ID prevents the second notification reopening the warning.
    if (
      origin?.turnId &&
      state.providerFailureTurnId === origin.turnId &&
      !state.providerFailure &&
      failure.code === 'usageLimitExceeded'
    )
      return false;
    if (
      retry &&
      !retry.pending &&
      retry.turnId === origin?.turnId &&
      (isTransientProviderFailure(failure) || failure.code === 'usageLimitExceeded')
    )
      return false;
    if (retry && retry.turnId === origin?.turnId && state.providerFailure?.code === failure.code) {
      if (origin?.settled && !retry.settled)
        this.persist({ ...state, providerRetry: { ...retry, settled: true }, updatedAt: now });
      return false;
    }
    if (
      !state.requestedEnabled &&
      !retry?.pending &&
      state.providerFailureTurnId === origin?.turnId &&
      state.providerFailure?.code === failure.code &&
      state.providerFailure.httpStatusCode === failure.httpStatusCode
    )
      return false;
    const enabled = state.requestedEnabled || Boolean(retry?.pending);
    const activeRoot =
      enabled &&
      origin?.actor === 'root' &&
      origin.turnId &&
      origin.turnId === this.deps.session(sessionId)?.activeTurnId;
    const awaitingReset =
      activeRoot && failure.code === 'usageLimitExceeded' && origin?.awaitAllowanceReset;
    const attempt = awaitingReset ? 1 : (retry?.attempt ?? 0) + 1;
    const timedRetry =
      activeRoot && isTransientProviderFailure(failure) && attempt <= providerRetryLimit;
    const recoverable = timedRetry || awaitingReset;
    const notBefore = timedRetry
      ? new Date(Date.parse(now) + providerRetryDelayMs).toISOString()
      : null;
    const event: AutopilotAuditEvent = {
      sessionId,
      type: 'autopilot.provider-failed',
      occurredAt: now,
      payload: {
        providerFailure: failure,
        requestedEnabled: enabled,
        actor: origin?.actor ?? 'unknown',
        turnId: origin?.turnId ?? null,
        retryAttempt: recoverable ? attempt : null,
      },
    };
    if (!enabled) {
      this.persist(
        {
          ...state,
          providerFailure: failure,
          providerFailureTurnId: origin?.turnId,
          updatedAt: now,
        },
        undefined,
        [event],
      );
      return true;
    }
    const cancelled = this.cancelScheduledControl(state, now);
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    const next: AutopilotSession = {
      ...(this.deps.store.find(sessionId) ?? state),
      state: 'safetyPaused',
      requestedEnabled: false,
      generation: state.generation + 1,
      nextEvaluationAt: notBefore,
      ...(cancelled ? { lastControlId: null } : {}),
      stopReason: failure.code === 'usageLimitExceeded' ? 'usageLimitExceeded' : 'providerError',
      providerFailure: failure,
      providerFailureTurnId: origin?.turnId,
      providerRetry: recoverable
        ? {
            turnId: origin!.turnId!,
            attempt,
            notBefore,
            settled: origin!.settled,
            pending: true,
            resumeRoot: false,
          }
        : retry
          ? { ...retry, pending: false, resumeRoot: false }
          : undefined,
      supervision: undefined,
      updatedAt: now,
    };
    this.persist(next, cancelled, [event]);
    if (timedRetry) this.scheduleProviderRetry(sessionId, next.generation);
    return true;
  }

  allowanceResetFinished(
    sessionId: string,
    turnId: string,
    generation: number,
    confirmed: boolean,
  ): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const state = this.deps.store.find(sessionId);
      const retry = state?.providerRetry;
      // Manual turn settlement can advance the generation. Only clear the
      // matching diagnostic here, without authorizing any automatic retry.
      if (
        confirmed &&
        state?.providerFailureTurnId === turnId &&
        state.providerFailure?.code === 'usageLimitExceeded' &&
        (state.state === 'disabled' || state.state === 'completed')
      ) {
        this.persist({ ...state, providerFailure: undefined, updatedAt: this.deps.now() });
        return;
      }
      if (
        state?.stopReason !== 'usageLimitExceeded' ||
        state.generation !== generation ||
        !retry?.pending ||
        retry.turnId !== turnId ||
        retry.notBefore !== null
      )
        return;
      const now = this.deps.now();
      const notBefore = confirmed
        ? new Date(Date.parse(now) + providerRetryDelayMs).toISOString()
        : null;
      this.persist(
        {
          ...state,
          providerRetry: { ...retry, pending: confirmed, notBefore },
          nextEvaluationAt: notBefore,
          updatedAt: now,
        },
        undefined,
        confirmed
          ? [
              {
                sessionId,
                type: 'autopilot.provider-retry-scheduled',
                occurredAt: now,
                payload: { turnId, retryAttempt: retry.attempt, reason: 'allowanceReset' },
              },
            ]
          : [],
      );
      if (confirmed) this.scheduleProviderRetry(sessionId, state.generation);
    });
  }

  private scheduleProviderRetry(sessionId: string, generation: number): void {
    this.providerTimers.set(
      sessionId,
      this.deps.schedule(() => {
        this.providerTimers.delete(sessionId);
        this.enqueue(sessionId, () => this.retryProvider(sessionId, generation));
      }, providerRetryDelayMs),
    );
  }

  private async retryProvider(sessionId: string, generation: number): Promise<void> {
    const initial = this.deps.store.find(sessionId);
    if (!initial?.providerRetry?.pending || initial.generation !== generation) return;
    let compatible = false;
    try {
      compatible = (await this.deps.reconcile(sessionId)).compatible;
    } catch {
      /* fail closed */
    }
    const current = this.deps.store.find(sessionId),
      session = this.deps.session(sessionId),
      activity = this.deps.activity(sessionId),
      retained = this.deps.plan(sessionId);
    if (
      !current?.providerRetry?.pending ||
      !current.providerRetry.notBefore ||
      current.generation !== generation
    )
      return;
    const safe =
      Date.parse(this.deps.now()) >= Date.parse(current.providerRetry.notBefore) &&
      compatible &&
      current.providerRetry.settled &&
      session?.state === 'ready' &&
      !session.activeTurnId &&
      activity?.confidence === 'fresh' &&
      activity.root.state === 'idle' &&
      Date.parse(this.deps.now()) - Date.parse(activity.root.observedAt) <=
        this.deps.policy.staleAfterMs &&
      activity.subagents.every(
        (agent) =>
          agent.state === 'idle' &&
          !agent.ownedProcesses?.some((process) =>
            ['running', 'detached-active'].includes(process.state),
          ),
      ) &&
      !this.deps.pendingInteraction(sessionId) &&
      retained?.identity === current.planIdentity &&
      fingerprint(retained.plan) === current.planFingerprint &&
      (!executionComplete(retained.plan) || this.terminalReviewPending(current, retained.identity));
    const now = this.deps.now();
    this.persist(
      {
        ...current,
        providerRetry: { ...current.providerRetry, pending: false, resumeRoot: safe },
        nextEvaluationAt: null,
        ...(safe
          ? {
              state: 'monitoring' as const,
              requestedEnabled: true,
              stopReason: null,
              providerFailure: undefined,
              providerFailureTurnId: undefined,
              supervision: startSupervisionProtocol(this.progressKey(sessionId)),
            }
          : {}),
        updatedAt: now,
      },
      undefined,
      [
        {
          sessionId,
          type: safe ? 'autopilot.provider-retry-ready' : 'autopilot.provider-retry-abandoned',
          occurredAt: now,
          payload: {
            turnId: current.providerRetry.turnId,
            retryAttempt: current.providerRetry.attempt,
            reason: safe ? 'settledRoot' : 'unsafeOrUnconfirmed',
          },
        },
      ],
    );
    if (safe) this.evaluate(sessionId);
  }
  /** Returns whether an incomplete supervised plan may be treated as terminal by the relay. */
  turnCompleted(sessionId: string, turnId?: string, succeeded = false): boolean {
    let state = this.deps.store.find(sessionId);
    // A later successful request resolves the manual warning. Keep the failure
    // in the audit history and leave automatic recovery to its own policy.
    if (
      succeeded &&
      turnId &&
      state?.providerFailure &&
      turnId !== state.providerFailureTurnId &&
      (state.state === 'disabled' || state.state === 'completed')
    ) {
      state = {
        ...state,
        providerFailure: undefined,
        providerFailureTurnId: undefined,
        updatedAt: this.deps.now(),
      };
      this.persist(state);
    }
    if (state?.providerRetry?.resumeRoot && turnId && turnId !== state.providerRetry.turnId) {
      state = { ...state, providerRetry: { ...state.providerRetry, resumeRoot: false } };
      this.persist(state);
    }
    if (turnId && state?.checkpoints?.pendingTurnId && state.checkpoints.pendingTurnId !== turnId)
      return false;
    const plan = this.deps.plan(sessionId)?.plan;
    const explicitlyStopped =
      state?.stopReason === 'manualDisabled' ||
      state?.stopReason === 'planRemoved' ||
      state?.stopReason === 'planReplaced' ||
      state?.stopReason === 'sessionEnded';
    const checkpointBoundary = Boolean(
      state?.checkpoints?.pendingTurnId &&
      state.checkpoints.planIdentity === this.deps.plan(sessionId)?.identity,
    );
    const finalAllowed =
      !state ||
      !plan ||
      explicitlyStopped ||
      checkpointBoundary ||
      (!state.checkpoints && executionComplete(plan)) ||
      validStructuredBlock(state.blocking);
    if (checkpointBoundary && state?.checkpoints) {
      const occurredAt = this.deps.now();
      const pendingKind =
        state.checkpoints.pendingKind ??
        (state.checkpoints.terminalReviewAccepted ? 'terminalReviewAccepted' : 'l1Accepted');
      this.persist(
        {
          ...state,
          // The failure audit is durable history, but it is not a permanent
          // health condition. A matching final or reconstructed runtime has
          // completed the bounded recovery, so clear the live indicator.
          checkpoints: {
            ...state.checkpoints,
            pendingTurnId: null,
            pendingTarget: undefined,
            pendingKind: null,
            checkpointHandoffFailed: false,
            rootContinuationFromTurnId:
              pendingKind !== 'terminalReviewAccepted'
                ? state.checkpoints.pendingTurnId!
                : undefined,
          },
          updatedAt: occurredAt,
        },
        undefined,
        [
          {
            sessionId,
            type:
              pendingKind === 'l2Completed'
                ? 'org-plan.step-reported'
                : pendingKind === 'terminalReviewAccepted'
                  ? 'org-plan.terminal-review-reported'
                  : 'org-plan.milestone-reported',
            payload: {
              turnId: state.checkpoints.pendingTurnId,
              ...(state.checkpoints.activeHandoffId
                ? { traceId: state.checkpoints.activeHandoffId }
                : {}),
            },
            occurredAt,
          },
        ],
      );
    }
    if (!finalAllowed) {
      const occurredAt = this.deps.now();
      const lease = state?.supervision?.waitLease;
      const currentTurnId = turnId ?? this.deps.session(sessionId)?.activeTurnId;
      const activeLease =
        state?.supervision?.outcome === 'parked' &&
        lease &&
        (!lease.resumeAt || Date.parse(lease.resumeAt) > Date.parse(occurredAt));
      const disposition =
        activeLease && !lease.turnId
          ? 'unknownWait'
          : activeLease && currentTurnId && lease.turnId === currentTurnId
            ? 'acceptedWait'
            : 'rejectedFinal';
      this.commit({
        events: [
          {
            sessionId,
            type: 'autopilot.final-rejected',
            payload: {
              reason: 'incompletePlan',
              disposition,
              ...(currentTurnId ? { turnId: currentTurnId } : {}),
              ...(disposition === 'acceptedWait' ? { leaseId: lease!.id } : {}),
            },
            occurredAt,
          },
        ],
      });
      this.flushOutbox(sessionId);
    }
    // The persisted checkpoint is the continuation trigger. It becomes
    // actionable only after the root final has closed its owning turn.
    if (checkpointBoundary) this.evaluate(sessionId);
    else this.activitySettled(sessionId, 'rootFinalAttempt');
    return finalAllowed;
  }
  /** Records an already validated root-only checkpoint; it never changes Org state. */
  checkpointAccepted(
    sessionId: string,
    checkpoint: OrgPlanCheckpoint,
    turnId: string | null,
    occurredAt: string,
  ): OrgPlanCheckpointRecordStatus {
    const prior = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    if (!prior || !retained || !turnId || checkpoint.planIdentity !== retained.identity)
      return 'failed';
    const previous = prior.checkpoints;
    if (previous && previous.planIdentity !== retained.identity) return 'failed';
    const reportedL1Ids = previous?.reportedL1Ids ?? [];
    const reportedL2Ids = previous?.reportedL2Ids ?? [];
    const target =
      checkpoint.kind === 'l2Completed'
        ? checkpointTarget('l2', checkpoint.l1Id, checkpoint.l2Id)
        : checkpoint.kind === 'l1Accepted'
          ? checkpointTarget('l1', checkpoint.l1Id)
          : checkpointTarget('terminal');
    const completionEpoch = previous?.completionEpochs?.find((entry) => entry.target === target);
    const epoch = completionEpoch?.epoch ?? 0;
    const key = createHash('sha256')
      .update(JSON.stringify([retained.identity, target, epoch]))
      .digest('hex');
    const acceptedKeys = previous?.acceptedKeys ?? [];
    if (acceptedKeys.includes(key)) return 'alreadyRecorded';
    const l2Key =
      checkpoint.kind === 'l2Completed' ? JSON.stringify([checkpoint.l1Id, checkpoint.l2Id]) : null;
    if (checkpoint.kind === 'terminalReviewAccepted' && previous?.terminalReviewAccepted)
      return 'alreadyRecorded';
    if (completionEpoch?.completed && !completionEpoch.reopened) return 'alreadyRecorded';
    // One turn owns one pending boundary. Retried acknowledgements above are
    // idempotent; a distinct boundary must not overwrite its handoff slot.
    if (previous?.pendingTurnId) return 'failed';
    const completionEpochs = [
      ...(previous?.completionEpochs ?? []).filter((entry) => entry.target !== target),
      { target, epoch, reopened: false, completed: true },
    ];
    const handoffId = `handoff-${key.slice(0, 24)}`;
    const checkpoints = {
      protocolVersion: 1 as const,
      planIdentity: retained.identity,
      completionEpochs: boundEpochs(completionEpochs, target),
      reportedL2Ids: l2Key ? boundedUnique([...reportedL2Ids, l2Key], 512) : reportedL2Ids,
      reportedL1Ids:
        checkpoint.kind === 'l1Accepted'
          ? boundedUnique([...reportedL1Ids, checkpoint.l1Id], 128)
          : reportedL1Ids,
      acceptedKeys: boundedUnique([...acceptedKeys, key], 768),
      pendingTurnId: turnId,
      pendingTarget: target,
      activeHandoffId: handoffId,
      pendingKind: checkpoint.kind,
      checkpointHandoffFailed: false,
      terminalReviewAccepted:
        checkpoint.kind === 'terminalReviewAccepted' || previous?.terminalReviewAccepted === true,
      ...(checkpoint.kind === 'terminalReviewAccepted'
        ? { terminalReviewFingerprint: fingerprint(retained.plan) }
        : previous?.terminalReviewFingerprint
          ? { terminalReviewFingerprint: previous.terminalReviewFingerprint }
          : {}),
    };
    const checkpointed = {
      ...prior,
      ...(checkpoint.kind === 'l1Accepted' && prior.executor?.assignment
        ? {
            executor: {
              ...prior.executor,
              assignment: { ...prior.executor.assignment, state: 'closed' as const },
            },
          }
        : {}),
      checkpoints,
      updatedAt: occurredAt,
    };
    this.persist(
      {
        ...checkpointed,
        supervision: checkpointed.supervision
          ? consumeCheckpointBoundary(
              checkpointed.supervision,
              this.progressKeyFor(sessionId, checkpointed, retained),
            )
          : checkpointed.supervision,
      },
      undefined,
      [
        {
          sessionId,
          type:
            checkpoint.kind === 'l2Completed'
              ? 'org-plan.step-checkpointed'
              : checkpoint.kind === 'l1Accepted'
                ? 'org-plan.milestone-checkpointed'
                : 'org-plan.terminal-review-checkpointed',
          payload:
            checkpoint.kind === 'l2Completed'
              ? {
                  l1Id: checkpoint.l1Id,
                  l2Id: checkpoint.l2Id,
                  position: checkpoint.position,
                  turnId,
                  traceId: handoffId,
                }
              : checkpoint.kind === 'l1Accepted'
                ? {
                    l1Id: checkpoint.l1Id,
                    position: checkpoint.position,
                    turnId,
                    traceId: handoffId,
                  }
                : { turnId, traceId: handoffId },
          occurredAt,
        },
      ],
    );
    // Persistence and acknowledgement stay on the short checkpoint path. Any
    // pre-boundary lease is already obsolete, but continuation is deliberately
    // deferred until the matching root final closes the turn.
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    this.cancelTimer(sessionId);
    return 'recorded';
  }
  /**
   * Records a failed checkpoint transport handoff without releasing its root
   * boundary. The matching final (or a runtime recovery) remains the only
   * authority allowed to schedule the next root continuation.
   */
  checkpointHandoffFailed(sessionId: string, requestTurnId: string | null): boolean {
    const prior = this.deps.store.find(sessionId);
    if (
      !prior?.checkpoints?.pendingTurnId ||
      prior.checkpoints.pendingTurnId !== requestTurnId ||
      prior.checkpoints.checkpointHandoffFailed
    )
      return false;
    this.persist({
      ...prior,
      checkpoints: { ...prior.checkpoints, checkpointHandoffFailed: true },
      updatedAt: this.deps.now(),
    });
    return true;
  }
  /** A replacement runtime is the explicit substitute for the lost root final. */
  recoverCheckpointHandoff(sessionId: string): boolean {
    const pendingTurnId = this.deps.store.find(sessionId)?.checkpoints?.pendingTurnId;
    if (!pendingTurnId) return false;
    this.checkpointHandoffFailed(sessionId, pendingTurnId);
    return this.turnCompleted(sessionId);
  }
  /** Handles only plan lifecycle safety; ordinary plan mutations are ignored. */
  planStatusChanged(sessionId: string): void {
    try {
      this.applyPlanStatusChanged(sessionId);
    } catch (error) {
      // Filesystem watchers invoke this synchronous boundary without a caller
      // that can handle rejection. Use the same durable recovery as queued work.
      this.containOperationFailure(sessionId, error);
    }
  }

  private applyPlanStatusChanged(sessionId: string): void {
    this.reconcileExecutorBinding(sessionId);
    const prior = this.deps.store.find(sessionId);
    if (!prior) return;
    if (this.rejectModelPolicyExecution(sessionId)) return;
    const plan = this.deps.plan(sessionId);
    if (!plan) {
      if (prior.requestedEnabled) this.cancel(sessionId, 'planRemoved');
      return;
    }
    if (prior.planIdentity && prior.planIdentity !== plan.identity) {
      if (!prior.requestedEnabled) return;
      this.supersedeExecutorCommands(sessionId, plan.identity, plan.plan);
      this.cancel(sessionId, 'planReplaced');
      return;
    }
    this.supersedeExecutorCommands(sessionId, plan.identity, plan.plan);
    const retainedExecutor = this.deps.store.find(sessionId)?.executor;
    const assignedStep = retainedExecutor
      ? plan.plan.steps[Number(retainedExecutor.canonicalPosition.slice(1)) - 1]
      : undefined;
    if (
      retainedExecutor &&
      assignedStep?.state === 'SUSPENDED' &&
      retainedExecutor.l1State !== 'SUSPENDED'
    ) {
      const latest = this.deps.store.find(sessionId)!;
      this.persist({
        ...latest,
        executor: {
          ...retainedExecutor,
          l1State: 'SUSPENDED',
          ...(retainedExecutor.l2State === 'WIP' ? { l2State: 'SUSPENDED' } : {}),
        },
        updatedAt: this.deps.now(),
      });
    }
    // Supersession persists independently. Re-read before reopening epochs so
    // this update cannot restore commands from the stale pre-supersession row.
    const current = this.deps.store.find(sessionId) ?? prior;
    const checkpointEpochs = this.reopenCheckpointEpochs(current, plan.plan);
    const staleTerminalReview =
      current.checkpoints?.terminalReviewAccepted &&
      (current.checkpoints.terminalReviewFingerprint ?? current.planFingerprint) !==
        fingerprint(plan.plan);
    if (checkpointEpochs !== current.checkpoints?.completionEpochs || staleTerminalReview)
      this.persist({
        ...current,
        checkpoints: {
          ...current.checkpoints!,
          completionEpochs: staleTerminalReview
            ? checkpointEpochs?.map((entry) =>
                entry.target === checkpointTarget('terminal') && !entry.reopened
                  ? { ...entry, epoch: entry.epoch + 1, reopened: true, completed: false }
                  : entry,
              )
            : checkpointEpochs,
          ...(staleTerminalReview
            ? { terminalReviewAccepted: false, terminalReviewFingerprint: undefined }
            : {}),
        },
        updatedAt: this.deps.now(),
      });
    if (!prior.requestedEnabled) return;
    if (
      this.semanticEvent(sessionId, 'planChanged') ||
      this.semanticEvent(sessionId, 'reviewChanged')
    )
      return;
    // Plan and review changes are mandatory lifecycle inputs, not merely a
    // completion detector.  A parked lease consumes the event above; without
    // one, directly evaluate so an accepted L1 or a partial transition cannot
    // strand the root waiting for unrelated activity.
    const eventKey = `plan:${fingerprint(plan.plan)}`;
    if (this.planEventKeys.get(sessionId) === eventKey) return;
    this.planEventKeys.set(sessionId, eventKey);
    this.evaluate(sessionId);
  }

  /**
   * Plan refinements are not a new completion.  Only a completed target that
   * becomes ineligible opens its next reportable epoch.
   */
  private reopenCheckpointEpochs(
    state: AutopilotSession,
    plan: SupervisedPlan,
  ):
    | readonly Readonly<{ target: string; epoch: number; reopened: boolean; completed: boolean }>[]
    | undefined {
    const epochs = state.checkpoints?.completionEpochs;
    if (!epochs?.length) return epochs;
    let changed = false;
    const next = epochs.map((entry) => {
      const [kind, l1Id, l2Id] = JSON.parse(entry.target) as string[];
      const l1 = plan.steps.find((step) => step.id === l1Id);
      const eligible =
        kind === 'l2'
          ? Boolean(l1?.children.some((child) => child.id === l2Id && child.state === 'DONE'))
          : kind === 'l1'
            ? l1?.state === 'DONE' && l1.reviewStatus === 'REVIEWED'
            : plan.executionComplete === true;
      if (!eligible && !entry.reopened) {
        changed = true;
        return { ...entry, epoch: entry.epoch + 1, reopened: true, completed: false };
      }
      return entry;
    });
    return changed ? next : epochs;
  }
  /**
   * Records a validated, session-private supervision request.  It intentionally
   * does not discover plans: composition must first bind the update to this
   * relay session.  A manual Off is authoritative for the retained identity,
   * while a new identity can receive its own explicit supervision request.
   */
  supervisionStarted(sessionId: string): AutopilotSnapshot | { code: string } {
    if (this.deps.planGoalStatus?.(sessionId)) return this.snapshot(sessionId);
    const sessionIntent = this.deps.session(sessionId);
    if (
      sessionIntent?.desiredState === 'stopped' ||
      sessionIntent?.state === 'stopped' ||
      sessionIntent?.state === 'released'
    )
      return this.snapshot(sessionId);
    if (
      this.deps.supervisorOwnership?.(sessionId) &&
      this.deps.supervisorOwnership(sessionId) !== 'owned'
    )
      return { code: 'AUTOPILOT_SESSION_UNAVAILABLE' };
    const currentPlan = this.deps.plan(sessionId);
    const admission = this.modelPolicyAdmission(sessionId);
    if (!admission.allowed) return admission;
    if (!currentPlan) return { code: 'AUTOPILOT_PLAN_REQUIRED' };
    const now = this.deps.now();
    const prior = this.deps.store.find(sessionId) ?? disabledAutopilot(sessionId, now);
    if (
      executionComplete(currentPlan.plan) &&
      !this.terminalReviewPending(prior, currentPlan.identity)
    )
      return { code: 'AUTOPILOT_PLAN_COMPLETE' };
    if (
      prior.planIdentity === currentPlan.identity &&
      !prior.requestedEnabled &&
      prior.stopReason === 'manualDisabled'
    )
      return this.snapshot(sessionId);
    if (prior.requestedEnabled && prior.planIdentity === currentPlan.identity)
      return this.snapshot(sessionId);

    const replacing = Boolean(prior.planIdentity && prior.planIdentity !== currentPlan.identity);
    const cancelled = replacing ? this.cancelScheduledControl(prior, now) : undefined;
    if (replacing) {
      this.cancelTimer(sessionId);
      this.waits.cancel(sessionId);
      this.parkedSubscriptions.delete(sessionId);
    }
    const next: AutopilotSession = {
      ...prior,
      state: 'monitoring',
      requestedEnabled: true,
      planIdentity: currentPlan.identity,
      planFingerprint: fingerprint(currentPlan.plan),
      generation: prior.generation + 1,
      consecutiveNoProgress: 0,
      nextEvaluationAt: null,
      ...(cancelled ? { lastControlId: null } : {}),
      stopReason: null,
      executor: replacing ? undefined : prior.executor,
      blocking: undefined,
      supervision: recoverSafetyPause(
        consumeObsoleteWait(
          replacing
            ? startSupervisionProtocol(this.progressKey(sessionId))
            : (prior.supervision ?? startSupervisionProtocol(this.progressKey(sessionId))),
          this.progressKey(sessionId),
        ),
        this.progressKey(sessionId),
      ),
      updatedAt: now,
    };
    this.persist(next, cancelled);
    const session = this.deps.session(sessionId);
    if (session?.threadId && ['ready', 'turnActive'].includes(session.state))
      this.evaluate(sessionId);
    return this.snapshot(sessionId);
  }
  /** Reacts only to fresh actor status; plan mutations are not scheduling signals. */
  activityChanged(sessionId: string): void {
    if (this.deps.pendingTurn?.(sessionId)) return;
    this.reconcileExecutorBinding(sessionId);
    let prior = this.deps.store.find(sessionId);
    if (!prior?.requestedEnabled) return;
    if (this.deps.pendingInteraction(sessionId)) {
      if (prior.state !== 'attentionRequired') this.evaluate(sessionId);
      return;
    }
    const activity = this.deps.activity(sessionId);
    // A stale or absent activity projection is itself a mandatory wake input.
    // Do not require a probe lease to restore the authoritative topology.
    if (!activity || activity.confidence !== 'fresh') {
      this.evaluate(sessionId);
      return;
    }
    if (
      prior.checkpoints?.rootContinuationFromTurnId &&
      this.deps.session(sessionId)?.activeTurnId &&
      this.deps.session(sessionId)?.activeTurnId !== prior.checkpoints.rootContinuationFromTurnId &&
      activity.root.state === 'working'
    ) {
      this.persist({
        ...prior,
        checkpoints: { ...prior.checkpoints, rootContinuationFromTurnId: undefined },
        stopReason: null,
        updatedAt: this.deps.now(),
      });
      prior = this.deps.store.find(sessionId) ?? prior;
    }
    // Reuse the canonical semantic projection: child order, timestamps, and
    // activity prose cannot manufacture an extra wake, while a child-only
    // lifecycle transition remains visible with an unchanged root.
    // The root finishing the turn that registered a lease is not a new work event.
    // Keep child transitions observable without letting the waiter wake itself.
    const eventKey = this.progressKey(sessionId, prior.supervision?.outcome !== 'parked');
    if (this.activityEventKeys.get(sessionId) === eventKey) return;
    this.activityEventKeys.set(sessionId, eventKey);
    if (this.semanticEvent(sessionId, 'agentActivityChanged')) return;
    // `executorChanged` is an edge subscription, not a request to wait for a
    // later generic reconciliation pass. Consume it from the same fresh
    // activity snapshot that exposed the settled canonical executor.
    if (
      this.executorWakeAlreadySatisfied(sessionId, prior, ['executorChanged']) &&
      this.semanticEvent(sessionId, 'executorChanged')
    )
      return;
    const disposition = classifyAgentActivity(activity);
    if (disposition === 'attention') {
      this.evaluate(sessionId);
      return;
    }
    if (
      disposition === 'reconcile' ||
      (prior.supervision?.wakeCause?.condition === 'deadline' && activity.root.state === 'idle')
    ) {
      this.evaluate(sessionId);
      return;
    }
    if (disposition === 'active') {
      this.cancelTimer(sessionId);
      const now = this.deps.now();
      const cancelled = this.cancelScheduledControl(prior, now);
      const subagentsWorking =
        activity.aggregateSubagents === 'working' ||
        activity.aggregateSubagents === 'awaitingAgent';
      const supervision =
        subagentsWorking &&
        Boolean(this.deps.session(sessionId)?.activeTurnId) &&
        prior.supervision?.outcome === 'probeRequired'
          ? reportProbe(prior.supervision, {
              id: `executor-actionable:${createHash('sha256')
                .update(this.progressKey(sessionId))
                .digest('hex')}`,
              kind: 'actionable',
            })
          : prior.supervision;
      if (
        cancelled ||
        prior.state !== 'monitoring' ||
        prior.nextEvaluationAt ||
        (subagentsWorking && prior.consecutiveNoProgress > 0) ||
        supervision !== prior.supervision
      )
        this.persist(
          {
            ...prior,
            state: 'monitoring',
            ...(cancelled ? { generation: prior.generation + 1, lastControlId: null } : {}),
            ...(subagentsWorking ? { consecutiveNoProgress: 0 } : {}),
            ...(supervision ? { supervision } : {}),
            nextEvaluationAt: null,
            updatedAt: now,
          },
          cancelled,
        );
      return;
    }
    if (disposition === 'settled') this.activitySettled(sessionId, 'stateChanged');
  }
  activitySettled(sessionId: string, event: SupervisedLifecycleEvent = 'stateChanged'): void {
    const prior = this.deps.store.find(sessionId);
    if (!prior?.requestedEnabled || prior.state !== 'monitoring') return;
    this.completionTimers.get(sessionId)?.();
    this.completionTimers.set(
      sessionId,
      this.deps.schedule(() => {
        this.completionTimers.delete(sessionId);
        this.enqueue(sessionId, async () => {
          const current = this.deps.store.find(sessionId);
          if (!current?.requestedEnabled || current.state !== 'monitoring') return;
          if (!(await this.enforceSupervisedLifecycle(sessionId, event))) this.evaluate(sessionId);
        });
      }, this.deps.policy.quiescenceMs),
    );
  }
  manualSend(sessionId: string): void {
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    const prior = this.deps.store.find(sessionId);
    if (prior?.providerRetry?.pending)
      this.persist({
        ...prior,
        providerRetry: { ...prior.providerRetry, pending: false },
        nextEvaluationAt: null,
        generation: prior.generation + 1,
        updatedAt: this.deps.now(),
      });
    if (!prior || !prior.requestedEnabled) return;
    const now = this.deps.now();
    const cancelled = this.cancelScheduledControl(prior, now);
    this.persist(
      {
        ...prior,
        state: 'monitoring',
        generation: prior.generation + 1,
        nextEvaluationAt: null,
        lastControlId: null,
        supervision: {
          ...consumeObsoleteWait(
            prior.supervision ?? startSupervisionProtocol(this.progressKey(sessionId)),
            this.progressKey(sessionId),
          ),
          wakeCause: null,
          diagnosticRecovery: null,
        },
        updatedAt: now,
      },
      cancelled,
    );
  }
  recordControlIssued(sessionId: string, controlId: string): boolean {
    const prior = this.deps.store.find(sessionId);
    if (
      !prior ||
      !prior.requestedEnabled ||
      prior.lastControlId !== controlId ||
      prior.state !== 'backoff'
    )
      return false;
    const now = this.deps.now();
    const next: AutopilotSession = {
      ...prior,
      lastControlId: controlId,
      state: 'monitoring',
      nextEvaluationAt: null,
      consecutiveNoProgress: prior.consecutiveNoProgress + 1,
      updatedAt: now,
    };
    const priorControl = this.deps.store.findControl(sessionId, controlId);
    if (!priorControl || priorControl.status !== 'scheduled') return false;
    const issuedControl = { ...priorControl, status: 'issued' as const, updatedAt: now };
    const events = [
      ...this.snapshotEvents(next, issuedControl),
      {
        sessionId,
        type: 'autopilot.control-issued',
        payload: {
          controlId,
          ...this.wakeAttribution(prior),
          ...(prior.checkpoints?.activeHandoffId
            ? { traceId: prior.checkpoints.activeHandoffId }
            : {}),
        },
        occurredAt: now,
      },
    ];
    const control = this.deps.store.claimControlIssued
      ? this.deps.store.claimControlIssued(sessionId, controlId, now, next, events)
      : this.legacyClaim(sessionId, controlId, next, events);
    if (!control) return false;
    this.publishedSnapshots.set(sessionId, this.semanticSnapshot(next, control));
    this.flushOutbox(sessionId);
    return true;
  }
  private persist(
    next: AutopilotSession,
    control?: AutopilotControl,
    events: readonly AutopilotAuditEvent[] = [],
  ): void {
    const prior = this.deps.store.find(next.sessionId);
    // Protocol resets affect retry policy, not the last runtime acknowledgement.
    if (next.supervision && prior?.supervision)
      next = {
        ...next,
        supervision: {
          ...next.supervision,
          acknowledgedRevision:
            next.supervision.acknowledgedRevision ?? prior.supervision.acknowledgedRevision,
          diagnosticRecovery:
            !next.requestedEnabled ||
            (control?.status === 'cancelled' &&
              control.controlId === prior.supervision.diagnosticRecovery?.controlId)
              ? null
              : next.supervision.diagnosticRecovery === undefined
                ? prior.supervision.diagnosticRecovery
                : next.supervision.diagnosticRecovery,
          wakeCause:
            !next.requestedEnabled ||
            !prior.requestedEnabled ||
            next.planIdentity !== prior.planIdentity ||
            (next.supervision.waitLease &&
              next.supervision.waitLease.id !== prior.supervision.waitLease?.id)
              ? null
              : next.supervision.wakeCause === undefined
                ? prior.supervision.wakeCause
                : next.supervision.wakeCause,
        },
      };
    const previousLease = prior?.supervision?.waitLease;
    const nextLease = next.supervision?.waitLease;
    const diagnostics: AutopilotAuditEvent[] = [];
    if (nextLease && nextLease.id !== previousLease?.id)
      diagnostics.push({
        sessionId: next.sessionId,
        type: 'autopilot.wait-registered',
        occurredAt: next.updatedAt,
        payload: {
          ...this.wakeAttribution(next),
          leaseId: nextLease.id,
          ...(nextLease.turnId ? { turnId: nextLease.turnId } : {}),
          ...(nextLease.runId ? { runId: nextLease.runId } : {}),
          reportId: next.supervision?.lastReportId,
          resumeAt: nextLease.resumeAt ?? null,
          wakeConditions: nextLease.wakeConditions,
        },
      });
    if (
      previousLease &&
      previousLease.id !== nextLease?.id &&
      !events.some(
        (event) => event.type === 'autopilot.wait-expired' || event.type === 'autopilot.wait-woken',
      )
    )
      diagnostics.push({
        sessionId: next.sessionId,
        type: 'autopilot.wait-ended',
        occurredAt: next.updatedAt,
        payload: {
          leaseId: previousLease.id,
          reportId: prior?.supervision?.lastReportId,
          resumeAt: previousLease.resumeAt ?? null,
          reason: next.stopReason ?? 'superseded',
          state: next.state,
        },
      });
    if (
      control?.status === 'cancelled' &&
      this.deps.store.findControl(next.sessionId, control.controlId)?.status !== 'cancelled'
    )
      diagnostics.push({
        sessionId: next.sessionId,
        type: 'autopilot.control-cancelled',
        occurredAt: next.updatedAt,
        payload: {
          controlId: control.controlId,
          reportId: prior?.supervision?.lastReportId ?? null,
          reason: next.stopReason ?? 'superseded',
        },
      });
    const snapshotEvents = this.snapshotEvents(next, control);
    this.commit({
      state: next,
      ...(control ? { control } : {}),
      events: [...snapshotEvents, ...diagnostics, ...events],
    });
    this.storeRecoveryAttempts.delete(next.sessionId);
    if (snapshotEvents.length)
      this.publishedSnapshots.set(next.sessionId, this.semanticSnapshot(next, control));
    this.flushOutbox(next.sessionId);
  }
  private arm(sessionId: string, generation: number, at: string): void {
    this.cancelTimer(sessionId);
    this.timers.set(
      sessionId,
      this.deps.schedule(
        () => this.enqueue(sessionId, () => this.fire(sessionId, generation)),
        Math.max(0, Date.parse(at) - Date.parse(this.deps.now())),
      ),
    );
  }
  private async fire(sessionId: string, generation: number): Promise<void> {
    this.timers.delete(sessionId);
    if (this.deps.pendingTurn?.(sessionId)) return;
    const binding = this.reconcileExecutorBinding(sessionId);
    const current = this.deps.store.find(sessionId);
    if (!current || current.generation !== generation || !current.requestedEnabled) return;
    if (this.rejectModelPolicyExecution(sessionId)) return;
    if (
      current.executor?.replacement &&
      !this.validReplacement(sessionId, current.executor.replacement)
    ) {
      const now = this.deps.now();
      const cancelled = this.cancelScheduledControl(current, now);
      this.persist(
        {
          ...current,
          state: 'monitoring',
          executor: {
            ...current.executor,
            replacement: undefined,
            commands: current.executor.commands?.map((command) =>
              ['scheduled', 'issued'].includes(command.status)
                ? { ...command, status: 'superseded' as const, updatedAt: now }
                : command,
            ),
          },
          ...(cancelled ? { generation: current.generation + 1, lastControlId: null } : {}),
          nextEvaluationAt: null,
          updatedAt: now,
        },
        cancelled,
      );
      this.audit(sessionId, 'autopilot.executor-replacement-superseded', {});
      this.evaluate(sessionId);
      return;
    }
    const session = this.deps.session(sessionId);
    const decision = this.decision(sessionId, current);
    if (
      !session?.activeTurnId &&
      !this.deps.pendingInteraction(sessionId) &&
      decision.kind === 'reconcile'
    ) {
      // The deadline can coincide with a roster refresh. Reconcile before
      // dispatch, preserving this control and its elapsed backoff. A fresh
      // result re-arms it; unavailable evidence uses the bounded watchdog.
      this.evaluate(sessionId);
      return;
    }
    if (
      session?.activeTurnId ||
      this.deps.pendingInteraction(sessionId) ||
      decision.kind !== 'scheduleContinuation'
    ) {
      const now = this.deps.now();
      const cancelled = this.cancelScheduledControl(current, now);
      this.persist(
        {
          ...current,
          state: 'monitoring',
          ...(cancelled ? { generation: current.generation + 1, lastControlId: null } : {}),
          nextEvaluationAt: null,
          updatedAt: now,
        },
        cancelled,
      );
      this.evaluate(sessionId);
      return;
    }
    const retained = this.deps.plan(sessionId);
    if (
      this.deps.executorController &&
      retained &&
      !current.executor?.replacement &&
      !this.requiresRootBoundary(current, retained.plan) &&
      !this.executorDiagnosisRequired(current) &&
      (retained.plan.modelPolicyVersion !== 1 ||
        binding.status === 'ready' ||
        binding.code === 'AUTHORIZED_REPLACEMENT_PENDING') &&
      this.currentExecutor(
        sessionId,
        retained.plan,
        current.consecutiveNoProgress,
        current.executor,
      )
    ) {
      const now = this.deps.now();
      const cancelled = this.cancelScheduledControl(current, now);
      this.persist(
        {
          ...current,
          state: 'monitoring',
          generation: current.generation + 1,
          nextEvaluationAt: null,
          lastControlId: null,
          updatedAt: now,
        },
        cancelled,
      );
      await this.enforceSupervisedLifecycle(sessionId, 'stateChanged');
      return;
    }
    // Direct executor continuations account for their own accepted attempts.
    // Once that bounded loop requests diagnosis, preserve the probe state for
    // the root instead of counting the root control as another blind retry.
    const protocol = this.executorDiagnosisRequired(current)
      ? {
          ...(current.supervision ?? startSupervisionProtocol(this.progressKey(sessionId))),
          outcome: 'probeRequired' as const,
        }
      : recordAutomaticContinuation(
          current.supervision ?? startSupervisionProtocol(this.progressKey(sessionId)),
          this.progressKey(sessionId),
        );
    if (protocol.outcome === 'probeRequired') {
      this.persist({ ...current, supervision: protocol, updatedAt: this.deps.now() }, undefined, [
        {
          sessionId,
          type: 'autopilot.probe-required',
          payload: { progressKey: protocol.progressKey },
          occurredAt: this.deps.now(),
        },
      ]);
    }
    if (protocol.outcome === 'safetyPaused') {
      const now = this.deps.now();
      const cancelled = this.cancelScheduledControl(current, now);
      this.persist(
        {
          ...current,
          state: 'safetyPaused',
          requestedEnabled: false,
          stopReason: 'safetyPaused',
          ...(cancelled ? { generation: current.generation + 1, lastControlId: null } : {}),
          nextEvaluationAt: null,
          supervision: protocol,
          updatedAt: now,
        },
        cancelled,
        [
          {
            sessionId,
            type: 'autopilot.safety-paused',
            payload: { progressKey: protocol.progressKey },
            occurredAt: now,
          },
        ],
      );
      return;
    }
    const id = current.lastControlId;
    if (!id) return;
    if (!this.recordControlIssued(sessionId, id)) return;
    try {
      await this.deps.turnStarter.start(
        sessionId,
        id,
        generation,
        this.freshExecutorIdentity(sessionId),
      );
      this.updateControl(
        sessionId,
        id,
        'started',
        null,
        this.deps.session(sessionId)?.activeTurnId ?? null,
        'autopilot.turn-started',
      );
    } catch (error) {
      // The runtime persists an accepted turn before returning to this coordinator.
      // A process-loss/fault seam after that durability point is not a failed start:
      // promote the existing control and let its outbox audit replay exactly once.
      const acceptedTurnId = this.deps.session(sessionId)?.activeTurnId;
      if (acceptedTurnId) {
        this.updateControl(
          sessionId,
          id,
          'started',
          null,
          acceptedTurnId,
          'autopilot.turn-started',
        );
        return;
      }
      const failureCode = startFailureCode(error);
      this.updateControl(sessionId, id, 'failed', failureCode, null, 'autopilot.turn-failed');
      // A transport/runtime failure is not a decision-table blocker. Keep the
      // supervised lifecycle active and re-inspect explicit runtime state.
      if (failureCode === 'START_UNAVAILABLE') {
        const latest = this.deps.store.find(sessionId);
        if (latest?.requestedEnabled)
          this.persist({
            ...latest,
            state: 'monitoring',
            generation: latest.generation + 1,
            nextEvaluationAt: null,
            stopReason: 'startUnavailable',
            updatedAt: this.deps.now(),
          });
        this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
        return;
      }
      this.evaluate(sessionId);
    }
  }
  private cancelTimer(sessionId: string): void {
    this.providerTimers.get(sessionId)?.();
    this.providerTimers.delete(sessionId);
    this.timers.get(sessionId)?.();
    this.timers.delete(sessionId);
    this.completionTimers.get(sessionId)?.();
    this.completionTimers.delete(sessionId);
    this.executorTimers.get(sessionId)?.();
    this.executorTimers.delete(sessionId);
    this.cancelScheduledExecutorCommands(sessionId);
  }

  /** Cancels executor authority while allowing a delivered stale callback to audit itself. */
  private cancelScheduledExecutorCommands(sessionId: string): void {
    const state = this.deps.store.find(sessionId);
    const executor = state?.executor;
    if (state && executor?.commands?.some((command) => command.status === 'scheduled'))
      this.persist({
        ...state,
        executor: {
          ...executor,
          commands: executor.commands.map((command) =>
            command.status === 'scheduled'
              ? {
                  ...command,
                  status: 'cancelled' as const,
                  supersededBeforeIssue: true as const,
                  updatedAt: this.deps.now(),
                }
              : command,
          ),
        },
        updatedAt: this.deps.now(),
      });
  }

  private async enforceSupervisedLifecycle(
    sessionId: string,
    event: SupervisedLifecycleEvent,
  ): Promise<boolean> {
    if (this.deps.pendingTurn?.(sessionId)) return true;
    if (this.rejectModelPolicyExecution(sessionId)) return true;
    const binding = this.reconcileExecutorBinding(sessionId);
    if (
      this.deps.plan(sessionId)?.plan.modelPolicyVersion === 1 &&
      binding.status !== 'ready' &&
      binding.code !== 'AUTHORIZED_REPLACEMENT_PENDING'
    )
      return false;
    const controller = this.deps.executorController;
    const retained = this.deps.plan(sessionId);
    const state = this.deps.store.find(sessionId);
    if (
      !controller ||
      !retained ||
      !state?.requestedEnabled ||
      this.deps.pendingInteraction(sessionId)
    )
      return false;
    // Checkpoints are root-owned report boundaries. Once an executor has made
    // one eligible, never mechanically resume it past the unreported result.
    if (this.requiresRootBoundary(state, retained.plan)) return false;
    const executor = this.currentExecutor(
      sessionId,
      retained.plan,
      state.consecutiveNoProgress,
      state.executor,
    );
    const executorChanged = executor ? this.persistExecutor(sessionId, executor) : false;
    if (executor && (await this.reconcileSplitBrain(sessionId, executor))) return true;
    if (executor)
      this.supersedeExecutorCommands(sessionId, retained.identity, retained.plan, executor);
    if (executorChanged && this.wakeForExecutorChange(sessionId, executor!)) return true;
    if (executor && this.executorTurnActive(executor, this.deps.activity(sessionId))) {
      // A malformed root yield must not send a duplicate continuation into a
      // still-running executor. A valid parked lease already owns its wake;
      // otherwise retain one bounded reconciliation watchdog as the fallback.
      const parkedLease = state.supervision?.waitLease;
      const parkedWakeLive =
        state.supervision?.outcome === 'parked' &&
        parkedLease &&
        this.parkedSubscriptions.get(sessionId) === parkedLease.id;
      if (!parkedWakeLive)
        this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
      return true;
    }
    const decision = decideSupervisedLifecycle({
      plan: retained.plan,
      event,
      ...(executor ? { executor } : {}),
      now: this.deps.now(),
      policy: {
        continuationBaseDelayMs: this.deps.policy.executorContinuationBaseMs,
        continuationMaxDelayMs: this.deps.policy.executorContinuationMaxMs,
        processPollMs: this.deps.policy.processPollMs,
        processMaxElapsedMs: this.deps.policy.processMaxElapsedMs,
        processMaxRssBytes: this.deps.policy.processMaxRssBytes,
      },
    });
    switch (decision.action.kind) {
      case 'allowFinal':
      case 'invokeAttention':
      case 'continueSupervisor':
      case 'reinspect':
        return false;
      case 'resumeExecutor':
        if (this.executorDiagnosisRequired(this.deps.store.find(sessionId) ?? state)) return false;
        this.armExecutorContinuation(
          sessionId,
          decision.action.delayMs,
          decision.action.threadId,
          decision.action.generation,
          { kind: 'partial' },
        );
        return true;
      case 'monitorProcess': {
        const processId = decision.action.process.processId;
        const alreadyMonitoring = executor?.ownedProcesses.some(
          (process) =>
            process.processId === processId &&
            process.ownership === 'supervisor' &&
            process.state === 'detached-active',
        );
        const transferred =
          alreadyMonitoring || !executor
            ? alreadyMonitoring
            : await this.performProcessAction(
                sessionId,
                executor,
                decision.action.process,
                'transfer',
              );
        if (transferred && !alreadyMonitoring)
          this.audit(sessionId, 'autopilot.process-monitoring', {
            threadId: decision.action.process.ownerThreadId,
            processId,
          });
        this.armExecutorRefresh(sessionId, decision.action.pollAfterMs);
        return true;
      }
      case 'consumeProcessResult': {
        const processAction = decision.action;
        const processId = processAction.processId;
        const process = executor?.ownedProcesses.find(
          (candidate) =>
            candidate.processId === processId &&
            candidate.ownerThreadId === processAction.threadId &&
            candidate.state === 'exited-awaiting-result',
        );
        const consumed =
          process && executor
            ? await this.performProcessAction(sessionId, executor, process, 'consume')
            : false;
        if (consumed)
          this.audit(sessionId, 'autopilot.process-result-consumed', {
            threadId: processAction.threadId,
            processId,
            resultArtifact: processAction.resultArtifact,
          });
        if (consumed && executor)
          this.armExecutorContinuation(
            sessionId,
            this.deps.policy.executorContinuationBaseMs,
            executor.threadId,
            executor.continuationGeneration + executor.continuationCount + 1,
            {
              kind: 'processExited',
              processId,
              resultArtifact: processAction.resultArtifact,
            },
          );
        return true;
      }
      case 'terminateProcess': {
        const processAction = decision.action;
        const processId = processAction.processId;
        const process = executor?.ownedProcesses.find(
          (candidate) =>
            candidate.processId === processId && candidate.ownerThreadId === processAction.threadId,
        );
        const terminated =
          process && executor
            ? await this.performProcessAction(sessionId, executor, process, 'terminate')
            : false;
        if (terminated)
          this.audit(sessionId, 'autopilot.process-terminated', {
            threadId: processAction.threadId,
            processId,
            reason: 'resourceBudget',
          });
        if (terminated && executor)
          this.armExecutorContinuation(
            sessionId,
            this.deps.policy.executorContinuationBaseMs,
            executor.threadId,
            executor.continuationGeneration + executor.continuationCount + 1,
            { kind: 'processResourceLimit', processId },
          );
        else this.armExecutorRefresh(sessionId, this.deps.policy.processPollMs);
        return true;
      }
    }
  }

  private terminalReviewPending(state: AutopilotSession, planIdentity: string): boolean {
    return Boolean(
      state.planIdentity === planIdentity &&
      state.checkpoints?.planIdentity === planIdentity &&
      state.checkpoints.protocolVersion === 1 &&
      !state.checkpoints.terminalReviewAccepted,
    );
  }

  private requiresRootBoundary(state: AutopilotSession, plan: SupervisedPlan): boolean {
    // Host-test wakes and proactive deadlines belong to the supervisor. Keep
    // that ownership until the next root turn is accepted and consumes wakeCause.
    const wake = state.supervision?.wakeCause;
    if (wake?.runId || wake?.condition === 'deadline') return true;
    if (state.providerRetry?.resumeRoot) return true;
    // Completed milestone reports do not complete terminal review or its fixes.
    // Keep their continuation at root; a settled last executor cannot own it.
    if (executionComplete(plan) && this.terminalReviewPending(state, state.planIdentity ?? ''))
      return true;
    if (state.checkpoints?.rootContinuationFromTurnId) return true;
    const reportedL2 = new Set(state.checkpoints?.reportedL2Ids ?? []);
    const reportedL1 = new Set(state.checkpoints?.reportedL1Ids ?? []);
    const epochs = new Map(
      state.checkpoints?.completionEpochs?.map((entry) => [entry.target, entry]) ?? [],
    );
    const epochNeedsReport = (target: string) => {
      const epoch = epochs.get(target);
      return Boolean(epoch?.reopened || epoch?.completed === false);
    };
    return plan.steps.some(
      (l1) =>
        // A finished executor cannot review its own milestone. Even after all
        // L2 reports, the root must run the review before work can advance.
        (l1.state === 'DONE' && l1.reviewStatus !== 'REVIEWED') ||
        (l1.state !== 'SUSPENDED' &&
          l1.children.some(
            (l2) =>
              l2.state === 'DONE' &&
              (!reportedL2.has(JSON.stringify([l1.id, l2.id])) ||
                epochNeedsReport(checkpointTarget('l2', l1.id, l2.id))),
          )) ||
        (l1.state === 'DONE' &&
          l1.reviewStatus === 'REVIEWED' &&
          (!reportedL1.has(l1.id) || epochNeedsReport(checkpointTarget('l1', l1.id)))),
    );
  }

  private currentExecutor(
    sessionId: string,
    plan: SupervisedPlan,
    continuationCount: number,
    persisted?: ExecutorLifecycle,
    activity: AgentActivitySnapshot | null = this.deps.activity(sessionId),
  ): ExecutorLifecycle | undefined {
    const index = currentExecutableL1Index(plan);
    if (index < 0) return undefined;
    const step = plan.steps[index]!;
    const canonicalPosition = `L${index + 1}`;
    const candidates =
      activity?.subagents.filter(
        (candidate) => candidate.canonicalPosition === canonicalPosition,
      ) ?? [];
    const assigned =
      persisted?.assignment?.canonicalPosition === canonicalPosition
        ? persisted.assignment
        : undefined;
    const replacementChild = persisted?.replacement
      ? candidates.find(
          (candidate) =>
            candidate.canonicalTaskName === persisted.replacement!.canonicalTaskName &&
            (candidate.continuationGeneration ?? 1) === persisted.replacement!.generation &&
            candidate.taskPath?.split('/').filter(Boolean).at(-1) ===
              persisted.replacement!.taskName,
        )
      : undefined;
    const child =
      replacementChild ??
      (assigned
        ? candidates.find(
            (candidate) =>
              candidate.canonicalTaskName === assigned.canonicalTaskName &&
              candidate.taskPath === assigned.taskPath &&
              (candidate.threadId ?? candidate.id) === assigned.threadId &&
              (candidate.continuationGeneration ?? 1) === assigned.generation,
          )
        : candidates
            .filter((candidate) => candidate.canonicalPosition === canonicalPosition)
            .sort(
              (left, right) =>
                (right.continuationGeneration ?? 1) - (left.continuationGeneration ?? 1) ||
                Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt) ||
                (left.threadId ?? left.id).localeCompare(right.threadId ?? right.id),
            )[0]);
    if (!child) {
      if (persisted?.canonicalPosition !== canonicalPosition || persisted.outcome === 'cancelled')
        return undefined;
      return {
        ...persisted,
        l1State: step.state,
        continuationCount: persisted.continuationCount,
        ownedProcesses: refreshPersistedProcesses(persisted.ownedProcesses, [], this.deps.now()),
      };
    }
    // Once adopted, a persisted assignment outranks every unrelated roster
    // entry.  A new physical writer can enter only through the exact durable
    // replacement authorization above.
    if (!child.taskPath || !child.canonicalTaskName) return undefined;
    if (child.outcome === 'cancelled') return undefined;
    const activeL2 = step.children.find((candidate) => candidate.state === 'WIP');
    const active =
      child.state === 'working' ||
      child.state === 'awaitingAgent' ||
      Boolean(
        child.ownedProcesses?.some(
          (process) => process.state === 'running' || process.state === 'detached-active',
        ),
      );
    const outcome = classifyExecutorOutcome({
      objectiveComplete: step.state === 'DONE',
      active,
      reportedOutcome: child.outcome,
    });
    return {
      canonicalPosition,
      canonicalTaskName: child.canonicalTaskName,
      taskPath: child.taskPath,
      threadId: child.threadId ?? child.id,
      l1State: step.state,
      ...(activeL2 ? { l2State: activeL2.state } : {}),
      lastActivityAt: child.lastActivityAt,
      ownedProcesses: refreshPersistedProcesses(
        persisted?.canonicalPosition === canonicalPosition ? persisted.ownedProcesses : [],
        child.ownedProcesses ?? [],
        this.deps.now(),
      ),
      outcome: outcome.outcome,
      ...(outcome.blocking ? { blocking: outcome.blocking } : {}),
      // The roster value and assignment identify the physical l<a>_gN slot.
      // Logical follow-up attempts are tracked separately by continuationCount.
      continuationGeneration:
        replacementChild || !assigned ? (child.continuationGeneration ?? 1) : assigned.generation,
      continuationCount:
        persisted?.canonicalPosition === canonicalPosition
          ? persisted.continuationCount
          : continuationCount,
      ...(persisted?.replacement &&
      (child.continuationGeneration ?? 1) < persisted.replacement.generation
        ? { replacement: persisted.replacement }
        : {}),
      ...(persisted?.replacement &&
      (child.continuationGeneration ?? 1) >= persisted.replacement.generation
        ? { resumeFailures: 0 }
        : persisted?.resumeFailures
          ? { resumeFailures: persisted.resumeFailures }
          : {}),
      ...(persisted?.commands ? { commands: persisted.commands } : {}),
      assignment:
        replacementChild || !assigned
          ? executorAssignment({
              canonicalPosition,
              canonicalTaskName: child.canonicalTaskName,
              taskPath: child.taskPath,
              threadId: child.threadId ?? child.id,
              continuationGeneration: child.continuationGeneration ?? 1,
            })
          : assigned,
    };
  }

  /** A fresh roster may expose two physical writers for one canonical L1. */
  private async reconcileSplitBrain(
    sessionId: string,
    executor: ExecutorLifecycle,
  ): Promise<boolean> {
    const activity = this.deps.activity(sessionId);
    if (activity?.confidence !== 'fresh') return true;
    const candidates = activity.subagents.filter(
      (child) => child.canonicalPosition === executor.canonicalPosition,
    );
    if (candidates.length < 2) return false;
    if (
      candidates.some(
        (child) =>
          !child.threadId ||
          !child.taskPath ||
          child.canonicalTaskName !== executor.canonicalTaskName ||
          child.continuationGeneration === undefined,
      )
    ) {
      this.audit(sessionId, 'autopilot.executor-reconciliation-incomplete', {});
      return true;
    }
    const ordered = [...candidates].sort(
      (left, right) =>
        (right.continuationGeneration ?? 0) - (left.continuationGeneration ?? 0) ||
        Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt) ||
        (left.threadId ?? left.id).localeCompare(right.threadId ?? right.id),
    );
    const owner = ordered[0]!;
    const obsolete = ordered
      .slice(1)
      .filter(
        (child) =>
          child.state === 'working' ||
          child.state === 'awaitingAgent' ||
          child.ownedProcesses?.some(
            (process) => process.state === 'running' || process.state === 'detached-active',
          ),
      );
    const controller = this.deps.executorController;
    const ownerUnavailable =
      owner.state === 'disconnected' || owner.outcome === 'cancelled' || owner.outcome === 'failed';
    if (!obsolete.length) {
      if (!ownerUnavailable) return false;
      if (controller) await controller.refresh(sessionId);
      return true;
    }
    if (!controller) return true;
    for (const child of obsolete) {
      try {
        const interrupted = await controller.interrupt(sessionId, child.threadId!);
        this.audit(
          sessionId,
          interrupted ? 'autopilot.executor-superseded' : 'autopilot.executor-interrupt-failed',
          {
            ownerThreadId: owner.threadId,
            obsoleteThreadId: child.threadId,
          },
        );
      } catch {
        this.audit(sessionId, 'autopilot.executor-interrupt-failed', {
          ownerThreadId: owner.threadId,
          obsoleteThreadId: child.threadId,
        });
      }
    }
    await controller.refresh(sessionId);
    return true;
  }

  private executorCommand(
    fence: Readonly<{
      planIdentity: string;
      planFingerprint: string;
      canonicalPosition: string | null;
      executorThreadId: string;
      executorGeneration: number;
    }>,
    executor: ExecutorLifecycle,
    generation: number,
    trigger: Parameters<NonNullable<AutopilotDependencies['executorController']>['resume']>[3],
  ): ExecutorCommand {
    const unissued = (executor.commands ?? [])
      .filter(
        (command) =>
          command.supersededBeforeIssue &&
          !command.processAction &&
          command.planIdentity === fence.planIdentity &&
          command.planFingerprint === fence.planFingerprint &&
          command.threadId === fence.executorThreadId &&
          command.taskPath === executor.taskPath &&
          command.canonicalTaskName === executor.canonicalTaskName &&
          command.generation === generation &&
          command.trigger === trigger.kind,
      )
      .map((command) => command.commandId)
      .sort();
    const commandId = createHash('sha256')
      .update(
        JSON.stringify([
          fence.planIdentity,
          fence.planFingerprint,
          fence.canonicalPosition,
          executor.canonicalTaskName,
          executor.taskPath,
          fence.executorThreadId,
          generation,
          ...(executor.resumeFailures ? [executor.resumeFailures] : []),
          trigger.kind,
          ...(unissued.length ? [unissued] : []),
        ]),
      )
      .digest('hex');
    const now = this.deps.now();
    return {
      commandId,
      status: 'scheduled',
      planIdentity: fence.planIdentity,
      planFingerprint: fence.planFingerprint,
      canonicalPosition: fence.canonicalPosition ?? executor.canonicalPosition,
      canonicalTaskName: executor.canonicalTaskName,
      taskPath: executor.taskPath,
      threadId: fence.executorThreadId,
      generation,
      ...(executor.resumeFailures ? { attempt: executor.resumeFailures } : {}),
      trigger: trigger.kind,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** Process actions share the durable executor-command journal but carry a process-instance key. */
  private processActionCommand(
    sessionId: string,
    executor: ExecutorLifecycle,
    process: OwnedExecutorProcess,
    kind: 'transfer' | 'consume' | 'terminate',
  ): ExecutorCommand {
    const retained = this.deps.plan(sessionId);
    const processKey = executorProcessKey(process);
    const now = this.deps.now();
    return {
      commandId: createHash('sha256')
        .update(
          JSON.stringify([
            retained?.identity ?? 'none',
            retained ? fingerprint(retained.plan) : 'none',
            executor.canonicalPosition,
            executor.canonicalTaskName,
            executor.taskPath,
            executor.threadId,
            executor.continuationGeneration,
            kind,
            processKey,
          ]),
        )
        .digest('hex'),
      status: 'scheduled',
      planIdentity: retained?.identity ?? 'none',
      planFingerprint: retained ? fingerprint(retained.plan) : 'none',
      canonicalPosition: executor.canonicalPosition,
      canonicalTaskName: executor.canonicalTaskName,
      taskPath: executor.taskPath,
      threadId: executor.threadId,
      generation: executor.continuationGeneration,
      // Process work never launches a writer itself; this preserves the command
      // envelope without conflating it with a continuation prompt.
      trigger: 'partial',
      processAction: { kind, processKey },
      createdAt: now,
      updatedAt: now,
    };
  }

  /** Common ownership fence for process actions and executor continuations. */
  private executorCommandCurrent(
    sessionId: string,
    command: ExecutorCommand,
    physicalGeneration: number,
  ): AutopilotSession | null {
    const state = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    const executor = state?.executor;
    const child = this.deps
      .activity(sessionId)
      ?.subagents.find((candidate) => (candidate.threadId ?? candidate.id) === command.threadId);
    return state?.requestedEnabled &&
      retained &&
      executor &&
      (command.processAction ||
        currentExecutableL1Index(retained.plan) ===
          Number(command.canonicalPosition.slice(1)) - 1) &&
      executor.commands?.some(
        (entry) =>
          entry.commandId === command.commandId &&
          (['scheduled', 'issued'].includes(entry.status) ||
            (command.processAction && entry.status === 'failed')),
      ) &&
      retained.identity === command.planIdentity &&
      fingerprint(retained.plan) === command.planFingerprint &&
      executor.canonicalPosition === command.canonicalPosition &&
      executor.canonicalTaskName === command.canonicalTaskName &&
      executor.taskPath === command.taskPath &&
      executor.threadId === command.threadId &&
      (executor.assignment?.generation ?? executor.continuationGeneration) === physicalGeneration &&
      child?.canonicalPosition === command.canonicalPosition &&
      child.canonicalTaskName === command.canonicalTaskName &&
      (child.continuationGeneration ?? 1) === physicalGeneration
      ? state
      : null;
  }

  private processActionCurrent(
    sessionId: string,
    command: ExecutorCommand,
  ): {
    state: AutopilotSession;
    executor: ExecutorLifecycle;
    process: OwnedExecutorProcess;
  } | null {
    const state = this.executorCommandCurrent(sessionId, command, command.generation);
    const executor = state?.executor;
    if (!state || !executor || !command.processAction) return null;
    const process = executor.ownedProcesses.find(
      (candidate) => executorProcessKey(candidate) === command.processAction!.processKey,
    );
    return process ? { state, executor, process } : null;
  }

  /**
   * Records issued before crossing the external boundary. Repeating an issued
   * action passes the same command id to an idempotent adapter, so a process
   * loss after the external effect cannot duplicate ownership or consumption.
   */
  private async performProcessAction(
    sessionId: string,
    executor: ExecutorLifecycle,
    process: OwnedExecutorProcess,
    kind: 'transfer' | 'consume' | 'terminate',
  ): Promise<boolean> {
    const controller = this.deps.executorController;
    if (!controller) return false;
    const requested = this.processActionCommand(sessionId, executor, process, kind);
    const command = this.scheduleExecutorCommand(sessionId, requested);
    if (!command || ['cancelled', 'superseded'].includes(command.status)) return false;
    if (command.status === 'accepted') return true;
    const current = this.processActionCurrent(sessionId, command);
    if (!current) {
      this.executorCommandTransition(sessionId, command.commandId, 'superseded');
      return false;
    }
    const issued =
      command.status === 'issued'
        ? command
        : this.executorCommandTransition(sessionId, command.commandId, 'issued');
    if (!issued || issued.status !== 'issued') return false;
    try {
      const accepted =
        kind === 'transfer'
          ? (await controller.transferProcess(
              sessionId,
              current.process.ownerThreadId,
              current.process.processId,
              issued.commandId,
            ),
            true)
          : kind === 'consume'
            ? (await controller.consumeProcess(
                sessionId,
                current.process.ownerThreadId,
                current.process.processId,
                issued.commandId,
              ),
              true)
            : await controller.terminateProcess(
                sessionId,
                current.process.ownerThreadId,
                current.process.processId,
                issued.commandId,
                {
                  itemId: current.process.itemId,
                  ...(current.process.osPid === undefined ? {} : { osPid: current.process.osPid }),
                },
              );
      if (!accepted) {
        this.executorCommandTransition(sessionId, issued.commandId, 'failed');
        return false;
      }
    } catch (error) {
      // The command remains issued: the same idempotency key is the only retry.
      this.containOperationFailure(
        sessionId,
        error,
        kind === 'consume'
          ? 'processConsume'
          : kind === 'transfer'
            ? 'processTransfer'
            : 'processTerminate',
      );
      return false;
    }
    const latest = this.processActionCurrent(sessionId, issued);
    if (!latest) {
      this.executorCommandTransition(sessionId, issued.commandId, 'superseded');
      return false;
    }
    this.persist({
      ...latest.state,
      executor: {
        ...latest.executor,
        commands: latest.executor.commands!.map((candidate) =>
          candidate.commandId === issued.commandId
            ? { ...candidate, status: 'accepted' as const, updatedAt: this.deps.now() }
            : candidate,
        ),
        ownedProcesses: latest.executor.ownedProcesses.map((candidate) =>
          executorProcessKey(candidate) !== issued.processAction!.processKey
            ? candidate
            : kind === 'transfer'
              ? {
                  ...candidate,
                  ownership: 'supervisor' as const,
                  state: 'detached-active' as const,
                }
              : kind === 'consume'
                ? { ...candidate, state: 'result-consumed' as const }
                : { ...candidate, state: 'terminated-for-budget' as const },
        ),
      },
      updatedAt: this.deps.now(),
    });
    return true;
  }

  private executorCommandTransition(
    sessionId: string,
    commandId: string,
    status: ExecutorCommand['status'],
  ): ExecutorCommand | undefined {
    const state = this.deps.store.find(sessionId);
    const executor = state?.executor;
    const command = executor?.commands?.find((candidate) => candidate.commandId === commandId);
    if (
      !state ||
      !executor ||
      !command ||
      !canTransitionExecutorCommand(command.status, status, Boolean(command.processAction))
    )
      return undefined;
    const next = { ...command, status, updatedAt: this.deps.now() };
    this.persist({
      ...state,
      executor: {
        ...executor,
        commands: executor.commands!.map((candidate) =>
          candidate.commandId === commandId ? next : candidate,
        ),
      },
      updatedAt: this.deps.now(),
    });
    return next;
  }

  private scheduleExecutorCommand(
    sessionId: string,
    command: ExecutorCommand,
  ): ExecutorCommand | undefined {
    const state = this.deps.store.find(sessionId);
    const executor = state?.executor;
    if (!state || !executor) return undefined;
    const existing = executor.commands?.find(
      (candidate) => candidate.commandId === command.commandId,
    );
    if (existing) return existing;
    const commands = retainExecutorCommands(state, command);
    if (!commands) {
      this.deps.diagnostic?.(sessionId, 'executorCommandCapacityExhausted');
      return undefined;
    }
    this.persist({
      ...state,
      executor: { ...executor, commands },
      updatedAt: this.deps.now(),
    });
    return command;
  }

  private persistExecutor(sessionId: string, executor: ExecutorLifecycle): boolean {
    const current = this.deps.store.find(sessionId);
    if (!current || isDeepStrictEqual(current.executor, executor)) return false;
    this.persist({ ...current, executor, updatedAt: this.deps.now() });
    return true;
  }

  /** Retain stale commands as evidence; they can never regain writer authority. */
  private supersedeExecutorCommands(
    sessionId: string,
    planIdentity: string,
    plan: SupervisedPlan,
    current?: ExecutorLifecycle,
  ): boolean {
    const state = this.deps.store.find(sessionId);
    const executor = state?.executor;
    if (!state || !executor?.commands?.length) return false;
    const planFingerprint = fingerprint(plan);
    let changed = false;
    const commands = executor.commands.map((command) => {
      const ownershipMismatch =
        Boolean(current) &&
        (command.canonicalPosition !== current!.canonicalPosition ||
          command.canonicalTaskName !== current!.canonicalTaskName ||
          command.taskPath !== current!.taskPath ||
          command.threadId !== current!.threadId);
      const stale =
        command.planIdentity !== planIdentity ||
        command.planFingerprint !== planFingerprint ||
        ownershipMismatch;
      if (!stale || !['scheduled', 'issued'].includes(command.status)) return command;
      changed = true;
      return {
        ...command,
        status: 'superseded' as const,
        ...(command.status === 'scheduled' ? { supersededBeforeIssue: true as const } : {}),
        updatedAt: this.deps.now(),
      };
    });
    if (!changed) return false;
    this.persist({
      ...state,
      executor: { ...executor, commands },
      updatedAt: this.deps.now(),
    });
    this.audit(sessionId, 'autopilot.executor-command-superseded', {
      count: commands.filter((command) => command.status === 'superseded').length,
    });
    return true;
  }

  private wakeForExecutorChange(sessionId: string, executor: ExecutorLifecycle): boolean {
    const processes = executor.ownedProcesses;
    const state = this.deps.store.find(sessionId);
    const plan = this.deps.plan(sessionId)?.plan ?? null;
    const activity = this.deps.activity(sessionId);
    // Persisting a newly recovered executor identity is bookkeeping, not the
    // completion edge an executorChanged lease is waiting for. Keep the lease
    // parked while that canonical executor is still authoritatively active.
    const executorSettled =
      !state || !this.authoritativeExecutorActive(state, plan, activity ?? null);
    const conditions: ObservableWakeCondition[] = [
      ...(processes.some((process) => process.state === 'exited-awaiting-result')
        ? (['processExited', 'processResultAvailable'] as const)
        : []),
      ...(processes.some((process) => process.state === 'terminated-for-budget')
        ? (['processLimitBreached'] as const)
        : []),
      ...(executorSettled ? (['executorChanged'] as const) : []),
    ];
    return conditions.some((condition) => this.semanticEvent(sessionId, condition));
  }

  private freshExecutorIdentity(sessionId: string) {
    const state = this.deps.store.find(sessionId);
    const replacement = state?.executor?.replacement;
    if (replacement && this.validReplacement(sessionId, replacement)) return replacement;
    const plan = this.deps.plan(sessionId)?.plan;
    if (!plan) return undefined;
    const index = currentExecutableL1Index(plan);
    if (index < 0) return undefined;
    const canonicalTaskName = `l${index + 1}`;
    // A root boundary starts a root turn, not a replacement executor.  The
    // existing physical owner remains resumable through ordinary L2, review,
    // and completion boundaries, regardless of its most recently observed
    // continuation generation.  Only a durable replacement handoff above may
    // authorize a generated physical task name.
    if (
      state?.executor?.canonicalTaskName === canonicalTaskName &&
      state.executor.outcome !== 'cancelled'
    )
      return undefined;
    // Legacy roster observations establish a resumable owner but never
    // authorize a generated name.  Only scheduleExecutorReplacement creates
    // the exact durable replacement record consumed above.
    if (
      this.deps
        .activity(sessionId)
        ?.subagents.some((child) => child.canonicalTaskName === canonicalTaskName)
    )
      return undefined;
    return executorIdentity(canonicalTaskName, 1);
  }

  private validReplacement(
    sessionId: string,
    replacement: NonNullable<ExecutorLifecycle['replacement']>,
  ): boolean {
    const retained = this.deps.plan(sessionId);
    if (
      !retained ||
      retained.identity !== replacement.planIdentity ||
      fingerprint(retained.plan) !== replacement.planFingerprint
    )
      return false;
    const index = currentExecutableL1Index(retained.plan);
    return index >= 0 && replacement.canonicalPosition === `L${index + 1}`;
  }

  /** Converts an exhausted physical executor into one durable root-owned handoff. */
  private scheduleExecutorReplacement(sessionId: string, executor: ExecutorLifecycle): void {
    const current = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    if (!current?.requestedEnabled || !retained || current.executor?.replacement) return;
    const identity = executorIdentity(
      executor.canonicalTaskName,
      (executor.assignment?.generation ?? executor.continuationGeneration) + 1,
    );
    const now = this.deps.now();
    const controlId = this.deps.nextControlId(sessionId, current.generation);
    const replacement: ExecutorLifecycle = {
      ...executor,
      outcome: 'failed',
      ...(executor.assignment
        ? { assignment: { ...executor.assignment, state: 'unavailable' } }
        : {}),
      replacement: {
        ...identity,
        planIdentity: retained.identity,
        planFingerprint: fingerprint(retained.plan),
        previous: executor.assignment
          ? { ...executor.assignment, state: 'unavailable' }
          : executorAssignment(executor, 'unavailable'),
        reason: 'explicitExecutorRejection',
        evidence: 'retry-limit-exhausted',
      },
      commands: executor.commands?.map((command) =>
        ['scheduled', 'issued'].includes(command.status)
          ? { ...command, status: 'superseded' as const, updatedAt: now }
          : command,
      ),
    };
    this.arm(sessionId, current.generation, now);
    this.persist(
      {
        ...current,
        state: 'backoff',
        executor: replacement,
        nextEvaluationAt: now,
        lastControlId: controlId,
        updatedAt: now,
      },
      {
        sessionId,
        controlId,
        status: 'scheduled',
        createdAt: now,
        updatedAt: now,
        failureCode: null,
      },
      [
        {
          sessionId,
          type: 'autopilot.executor-replacement-scheduled',
          payload: {
            canonicalPosition: identity.canonicalPosition,
            taskName: identity.taskName,
            generation: identity.generation,
          },
          occurredAt: now,
        },
      ],
    );
  }

  private armExecutorRefresh(sessionId: string, delayMs: number): void {
    if (this.executorTimers.has(sessionId)) return;
    const state = this.deps.store.find(sessionId);
    const plan = this.deps.plan(sessionId);
    const executor =
      state && plan
        ? this.currentExecutor(sessionId, plan.plan, state.consecutiveNoProgress, state.executor)
        : undefined;
    const fence =
      state &&
      plan &&
      !this.deps.session(sessionId)?.activeTurnId &&
      !this.deps.pendingTurn?.(sessionId)
        ? {
            generation: state.generation,
            identity: plan.identity,
            fingerprint: fingerprint(plan.plan),
            state: state.state,
            supervision: state.supervision?.outcome ?? null,
            checkpoint: JSON.stringify(state.checkpoints ?? null),
            canonicalPosition: executor?.canonicalPosition ?? null,
            executorThreadId: executor?.threadId ?? null,
            executorGeneration: executor?.continuationGeneration ?? null,
          }
        : null;
    if (!fence) return;
    let delivered = false;
    this.executorTimers.set(
      sessionId,
      this.deps.schedule(() => {
        this.executorTimers.delete(sessionId);
        if (delivered) {
          this.audit(sessionId, 'autopilot.executor-refresh-stale', { fence });
          return;
        }
        delivered = true;
        this.enqueue(sessionId, async () => {
          const current = this.deps.store.find(sessionId);
          const currentPlan = this.deps.plan(sessionId);
          if (
            !current?.requestedEnabled ||
            this.deps.pendingInteraction(sessionId) ||
            current.generation !== fence.generation ||
            current.state !== fence.state ||
            (current.supervision?.outcome ?? null) !== fence.supervision ||
            JSON.stringify(current.checkpoints ?? null) !== fence.checkpoint ||
            currentPlan?.identity !== fence.identity ||
            !currentPlan ||
            fingerprint(currentPlan.plan) !== fence.fingerprint ||
            Boolean(this.deps.session(sessionId)?.activeTurnId) ||
            this.deps.pendingTurn?.(sessionId)
          ) {
            this.audit(sessionId, 'autopilot.executor-refresh-stale', { fence });
            return;
          }
          // Refresh restores evidence, not executor authority. A disconnected
          // roster may omit or replace the armed child; requiring that stale
          // identity here prevents the read that could recover it. Execution
          // is fenced independently against the refreshed state below.
          await this.deps.executorController?.refresh(sessionId);
          const refreshed = this.deps.store.find(sessionId);
          if (refreshed && this.decision(sessionId, refreshed).kind === 'reconcile') {
            this.evaluate(sessionId);
            return;
          }
          if (!(await this.enforceSupervisedLifecycle(sessionId, 'processObserved')))
            this.evaluate(sessionId);
        });
      }, delayMs),
    );
  }

  /**
   * A store read can fail after the timer that exposed it has already fired.
   * This retry deliberately needs no lifecycle read to arm; once the store is
   * available again, normal evaluation re-establishes a fully fenced timer.
   */
  private armStoreRecovery(sessionId: string): void {
    if (this.executorTimers.has(sessionId)) return;
    const attempts = this.storeRecoveryAttempts.get(sessionId) ?? 0;
    if (attempts >= this.deps.policy.retryLimit) {
      this.deps.diagnostic?.(sessionId, 'storeRecoveryExhausted');
      return;
    }
    this.storeRecoveryAttempts.set(sessionId, attempts + 1);
    let delivered = false;
    const cancel = this.deps.schedule(() => {
      this.executorTimers.delete(sessionId);
      if (delivered) return;
      delivered = true;
      this.enqueue(sessionId, async () => {
        const current = this.deps.store.find(sessionId);
        this.storeRecoveryAttempts.delete(sessionId);
        if (!current?.requestedEnabled) return;
        this.evaluate(sessionId);
      });
    }, this.deps.policy.executorContinuationMaxMs);
    this.executorTimers.set(sessionId, cancel);
  }

  private armExecutorContinuation(
    sessionId: string,
    delayMs: number,
    threadId: string,
    generation: number,
    trigger: Parameters<NonNullable<AutopilotDependencies['executorController']>['resume']>[3],
  ): void {
    if (this.executorTimers.has(sessionId)) return;
    const state = this.deps.store.find(sessionId);
    const retained = this.deps.plan(sessionId);
    const armedChild = this.deps
      .activity(sessionId)
      ?.subagents.find((child) => (child.threadId ?? child.id) === threadId);
    const commandExecutor = state?.executor;
    const fence =
      state && retained && commandExecutor
        ? {
            sessionGeneration: state.generation,
            planIdentity: retained.identity,
            planFingerprint: fingerprint(retained.plan),
            canonicalPosition:
              armedChild?.canonicalPosition ?? state.executor?.canonicalPosition ?? null,
            executorThreadId: threadId,
            // The roster generation identifies the physical l<a>_gN slot.
            // A canonical executor can accept many logical follow-up turns, so
            // never derive this ownership fence from the follow-up sequence.
            executorGeneration:
              commandExecutor.assignment?.generation ?? commandExecutor.continuationGeneration,
            supervisionOutcome: state.supervision?.outcome ?? null,
            checkpoint: JSON.stringify(state.checkpoints ?? null),
            boundaryState: state.state,
          }
        : null;
    if (
      !commandExecutor ||
      !fence ||
      this.deps.session(sessionId)?.activeTurnId ||
      this.deps.pendingTurn?.(sessionId)
    )
      return;
    const requested = this.executorCommand(fence, commandExecutor, generation, trigger);
    const command = this.scheduleExecutorCommand(sessionId, requested);
    // A command that crossed the durable issue boundary is deliberately not
    // replayed: app-server acceptance may have happened before a crash.
    if (!command || command.status !== 'scheduled') return;
    const diagnosticAttempt = {
      requestId: command.commandId,
      threadId: fence.executorThreadId,
      generation: fence.executorGeneration,
      ...(state?.checkpoints?.activeHandoffId
        ? { traceId: state.checkpoints.activeHandoffId }
        : {}),
    };
    let delivered = false;
    this.executorTimers.set(
      sessionId,
      this.deps.schedule(() => {
        this.executorTimers.delete(sessionId);
        if (delivered) {
          this.audit(sessionId, 'autopilot.executor-continuation-stale', {
            threadId,
            generation,
            trigger: trigger.kind,
            fence,
          });
          return;
        }
        delivered = true;
        this.enqueue(sessionId, async () => {
          if (this.rejectModelPolicyExecution(sessionId)) return;
          const current = this.deps.store.find(sessionId);
          const latestPlan = this.deps.plan(sessionId);
          const activity = this.deps.activity(sessionId);
          const currentChild = this.deps
            .activity(sessionId)
            ?.subagents.find((child) => (child.threadId ?? child.id) === fence.executorThreadId);
          const valid =
            this.executorCommandCurrent(sessionId, command, fence.executorGeneration) &&
            activity?.confidence === 'fresh' &&
            activity.root.state === 'idle' &&
            !activity.subagents.some(
              (child) =>
                child.canonicalPosition &&
                ['working', 'awaitingAgent', 'awaitingHuman'].includes(child.state),
            ) &&
            current?.requestedEnabled &&
            !this.deps.pendingTurn?.(sessionId) &&
            !this.deps.pendingInteraction(sessionId) &&
            current.generation === fence.sessionGeneration &&
            current.state === fence.boundaryState &&
            (current.supervision?.outcome ?? null) === fence.supervisionOutcome &&
            JSON.stringify(current.checkpoints ?? null) === fence.checkpoint &&
            !this.deps.session(sessionId)?.activeTurnId &&
            latestPlan?.identity === fence.planIdentity &&
            latestPlan &&
            fingerprint(latestPlan.plan) === fence.planFingerprint &&
            currentChild?.canonicalPosition === fence.canonicalPosition &&
            (currentChild.continuationGeneration ?? 1) === fence.executorGeneration;
          if (!valid) {
            const ownershipChanged =
              latestPlan?.identity !== fence.planIdentity ||
              !latestPlan ||
              fingerprint(latestPlan.plan) !== fence.planFingerprint ||
              currentChild?.canonicalPosition !== fence.canonicalPosition ||
              (currentChild.continuationGeneration ?? 1) !== fence.executorGeneration;
            if (current?.generation === fence.sessionGeneration) {
              if (ownershipChanged || !current.requestedEnabled)
                this.executorCommandTransition(
                  sessionId,
                  command.commandId,
                  ownershipChanged ? 'superseded' : 'cancelled',
                );
              else this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
            }
            this.audit(sessionId, 'autopilot.executor-continuation-stale', {
              threadId,
              generation,
              trigger: trigger.kind,
              fence,
            });
            return;
          }
          const issued = this.executorCommandTransition(sessionId, command.commandId, 'issued');
          if (issued?.status !== 'issued') return;
          try {
            await this.deps.executorController?.resume(sessionId, threadId, generation, trigger);
          } catch (error) {
            const current = this.executorCommandCurrent(
              sessionId,
              command,
              fence.executorGeneration,
            );
            if (!current || current.generation !== fence.sessionGeneration) {
              if (this.deps.store.find(sessionId)?.generation === fence.sessionGeneration)
                this.executorCommandTransition(sessionId, command.commandId, 'superseded');
              return;
            }
            // Only an explicit app-server rejection is safe to retry. A lost
            // response may conceal accepted work, so retain its issued fence.
            if (!explicitExecutorRejection(error)) {
              this.containOperationFailure(sessionId, error, 'executorResume', diagnosticAttempt);
              this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
              return;
            }
            this.executorCommandTransition(sessionId, command.commandId, 'failed');
            const latest = this.deps.store.find(sessionId);
            const failedExecutor = latest?.executor;
            if (!latest?.requestedEnabled || !failedExecutor) return;
            const resumeFailures = (failedExecutor.resumeFailures ?? 0) + 1;
            const next = {
              ...latest,
              executor: { ...failedExecutor, resumeFailures },
              updatedAt: this.deps.now(),
            };
            this.persist(next);
            if (resumeFailures >= this.deps.policy.retryLimit)
              this.scheduleExecutorReplacement(sessionId, next.executor);
            else this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
            return;
          }
          // Transport rejection and local persistence/publication failures have
          // different recovery semantics. Commit acceptance, counters and its
          // outbox event together; let the queue contain any local failure.
          const latest = this.executorCommandCurrent(sessionId, command, fence.executorGeneration);
          if (!latest || latest.generation !== fence.sessionGeneration) {
            if (this.deps.store.find(sessionId)?.generation === fence.sessionGeneration)
              this.executorCommandTransition(sessionId, command.commandId, 'superseded');
            return;
          }
          const executor = latest.executor!;
          if (
            executor.commands?.find((entry) => entry.commandId === command.commandId)?.status !==
            'issued'
          )
            return;
          const occurredAt = this.deps.now();
          const progressKey = this.progressKey(sessionId);
          this.persist(
            {
              ...latest,
              state: 'monitoring',
              supervision: recordAutomaticContinuation(
                latest.supervision ?? startSupervisionProtocol(progressKey),
                progressKey,
              ),
              consecutiveNoProgress: latest.consecutiveNoProgress + 1,
              executor: {
                ...executor,
                outcome: 'partial',
                continuationCount: executor.continuationCount + 1,
                lastActivityAt: occurredAt,
                commands: executor.commands!.map((entry) =>
                  entry.commandId === command.commandId
                    ? { ...entry, status: 'accepted' as const, updatedAt: occurredAt }
                    : entry,
                ),
              },
              nextEvaluationAt: null,
              updatedAt: occurredAt,
            },
            undefined,
            [
              {
                sessionId,
                type: 'autopilot.executor-resumed',
                payload: { threadId, generation, trigger: trigger.kind },
                occurredAt,
              },
            ],
          );
        });
      }, delayMs),
    );
  }
  private audit(sessionId: string, type: string, payload: unknown): void {
    const occurredAt = this.deps.now();
    this.commit({ events: [{ sessionId, type, payload, occurredAt }] });
    this.flushOutbox(sessionId);
  }
  private cancelScheduledControl(
    state: AutopilotSession,
    updatedAt: string,
  ): AutopilotControl | undefined {
    if (!state.lastControlId) return undefined;
    const control = this.deps.store.findControl(state.sessionId, state.lastControlId);
    return control?.status === 'scheduled'
      ? { ...control, status: 'cancelled', updatedAt }
      : undefined;
  }
  private updateControl(
    sessionId: string,
    controlId: string,
    status: AutopilotControl['status'],
    failureCode: AutopilotControl['failureCode'],
    turnId: string | null = null,
    eventType?: 'autopilot.turn-started' | 'autopilot.turn-failed',
  ): void {
    const control = this.deps.store.findControl(sessionId, controlId);
    if (!control) return;
    const updated = {
      ...control,
      status,
      failureCode,
      turnId,
      updatedAt: this.deps.now(),
    };
    const occurredAt = this.deps.now();
    const state = this.deps.store.find(sessionId);
    const accepted = status === 'started' && Boolean(turnId);
    const recovery = state?.supervision?.diagnosticRecovery;
    const acceptedRecovery = accepted && recovery?.controlId === controlId ? recovery : undefined;
    const acceptanceState =
      accepted && state
        ? {
            ...state,
            supervision: {
              ...(state.supervision ?? startSupervisionProtocol(this.progressKey(sessionId))),
              acknowledgedRevision: {
                revision: this.supervisionRevision(state),
                controlId,
                turnId: turnId!,
              },
              ...(acceptedRecovery ? { diagnosticRecovery: null } : {}),
              wakeCause: null,
            },
            updatedAt: occurredAt,
          }
        : undefined;
    this.commit({
      ...(acceptanceState ? { state: acceptanceState } : {}),
      ...(status === 'started' &&
      turnId &&
      state?.checkpoints?.rootContinuationFromTurnId &&
      turnId !== state.checkpoints.rootContinuationFromTurnId
        ? {
            state: {
              ...(acceptanceState ?? state),
              checkpoints: { ...state.checkpoints, rootContinuationFromTurnId: undefined },
              stopReason: null,
              updatedAt: occurredAt,
            },
          }
        : {}),
      control: updated,
      events: eventType
        ? [
            {
              sessionId,
              type: eventType,
              payload:
                eventType === 'autopilot.turn-failed'
                  ? {
                      controlId,
                      ...(state ? this.wakeAttribution(state) : {}),
                      trafficClass: 'control',
                      code: failureCode,
                      ...(this.deps.store.find(sessionId)?.checkpoints?.activeHandoffId
                        ? { traceId: this.deps.store.find(sessionId)!.checkpoints!.activeHandoffId }
                        : {}),
                    }
                  : {
                      controlId,
                      ...(state ? this.wakeAttribution(state) : {}),
                      trafficClass: accepted ? 'acceptedRootTurn' : 'unconfirmedStart',
                      turnId,
                      ...(acceptedRecovery
                        ? { ...acceptedRecovery, disposition: 'executorResumeRecovery' }
                        : {}),
                      ...(this.deps.store.find(sessionId)?.checkpoints?.activeHandoffId
                        ? { traceId: this.deps.store.find(sessionId)!.checkpoints!.activeHandoffId }
                        : {}),
                    },
              occurredAt,
            },
          ]
        : [],
    });
    this.flushOutbox(sessionId);
  }
  private authoritativeExecutorActive(
    next: AutopilotSession,
    plan: SupervisedPlan | null,
    activity: AgentActivitySnapshot | null,
  ): boolean {
    if (!plan || activity?.confidence !== 'fresh') return false;
    const index = currentExecutableL1Index(plan);
    if (index < 0) return false;
    const position = `L${index + 1}`;
    const taskName = `l${index + 1}`;
    const child = activity.subagents
      .filter(
        (candidate) =>
          candidate.canonicalPosition === position &&
          candidate.canonicalTaskName === taskName &&
          (!next.executor ||
            ((candidate.threadId ?? candidate.id) === next.executor.threadId &&
              candidate.taskPath === next.executor.taskPath)),
      )
      .sort(
        (left, right) => (right.continuationGeneration ?? 1) - (left.continuationGeneration ?? 1),
      )[0];
    return Boolean(
      child &&
      (child.state === 'working' ||
        child.state === 'awaitingAgent' ||
        child.ownedProcesses?.some(
          (process) => process.state === 'running' || process.state === 'detached-active',
        )),
    );
  }
  private executorDiagnosisRequired(state: AutopilotSession): boolean {
    if (state.supervision?.outcome === 'probeRequired') return true;
    const retained = this.deps.plan(state.sessionId);
    const executor = state.executor;
    if (!retained || !executor) return false;
    if (this.authoritativeExecutorActive(state, retained.plan, this.deps.activity(state.sessionId)))
      return false;
    const planFingerprint = fingerprint(retained.plan);
    // Issued is not accepted. A plan change can supersede that command, then
    // return to the same fingerprint after dependency repair. Neither that
    // transition nor a later wait resolves the original dispatch ambiguity.
    // Hand diagnosis back to root instead of selecting a command that replay
    // protection will refuse to issue again. Proven unissued commands remain
    // eligible for a new fenced attempt.
    return Boolean(
      executor.commands?.some(
        (command) =>
          (command.status === 'issued' ||
            (command.status === 'superseded' && !command.supersededBeforeIssue)) &&
          !command.processAction &&
          command.planIdentity === retained.identity &&
          command.planFingerprint === planFingerprint &&
          command.canonicalPosition === executor.canonicalPosition &&
          command.canonicalTaskName === executor.canonicalTaskName &&
          command.taskPath === executor.taskPath &&
          command.threadId === executor.threadId,
      ),
    );
  }
  private executorTurnActive(
    executor: ExecutorLifecycle,
    activity: AgentActivitySnapshot | null,
  ): boolean {
    if (activity?.confidence !== 'fresh') return false;
    const child = activity.subagents.find(
      (candidate) =>
        (candidate.threadId ?? candidate.id) === executor.threadId &&
        candidate.taskPath === executor.taskPath &&
        (candidate.continuationGeneration ?? 1) === executor.continuationGeneration,
    );
    return child?.state === 'working' || child?.state === 'awaitingAgent';
  }
  /** Builds both GET and pre-commit event payloads from the same prospective facts. */
  private snapshotFor(
    next: AutopilotSession,
    prospectiveControl?: AutopilotControl,
  ): AutopilotSnapshot {
    const session = this.deps.session(next.sessionId);
    const plan = this.deps.plan(next.sessionId);
    const activity = this.deps.activity(next.sessionId);
    const now = this.deps.now();
    const admission = this.modelPolicyAdmission(next.sessionId);
    const goalStatus = this.deps.planGoalStatus?.(next.sessionId);
    const control =
      prospectiveControl ??
      (next.lastControlId ? this.deps.store.findControl(next.sessionId, next.lastControlId) : null);
    return {
      ...autopilotSnapshot(next, this.deps.policy.retryLimit, {
        activeTurn: Boolean(session?.activeTurnId),
        executorActive: this.authoritativeExecutorActive(next, plan?.plan ?? null, activity),
        control: control?.status ?? 'none',
        timerArmed: this.timers.has(next.sessionId),
        reconciling: this.reconciling.has(next.sessionId),
        planMatches: Boolean(plan && plan.identity === next.planIdentity),
        parkedSubscriptionActive:
          Boolean(next.supervision?.waitLease) &&
          this.parkedSubscriptions.get(next.sessionId) === next.supervision?.waitLease?.id,
        transitionFresh: Date.parse(now) - Date.parse(next.updatedAt) <= 120_000,
        observedAt: now,
      }),
      ...(goalStatus && plan ? { goalStatus, goalPlan: plan.identity } : {}),
      supervisionDelta: this.supervisionDelta(next),
      ...(admission.allowed && admission.scope === 'legacy'
        ? {}
        : { executionAdmission: admission }),
    };
  }

  private modelPolicyAdmission(sessionId: string) {
    return assessModelPolicyAdmission(
      this.deps.plan(sessionId)?.plan ?? null,
      this.deps.modelPolicyStatus?.(sessionId),
    );
  }

  /** Retire future automatic authority without interrupting an already-running/manual turn. */
  private rejectModelPolicyExecution(sessionId: string): boolean {
    const admission = this.modelPolicyAdmission(sessionId);
    if (admission.allowed) return false;
    const prior = this.deps.store.find(sessionId);
    if (!prior?.requestedEnabled) return true;
    const now = this.deps.now();
    const cancelled = this.cancelScheduledControl(prior, now);
    this.cancelTimer(sessionId);
    this.waits.cancel(sessionId);
    this.parkedSubscriptions.delete(sessionId);
    const current = this.deps.store.find(sessionId) ?? prior;
    this.persist(
      {
        ...current,
        state: 'safetyPaused',
        requestedEnabled: false,
        generation: current.generation + 1,
        stopReason: 'safetyPaused',
        nextEvaluationAt: null,
        ...(cancelled ? { lastControlId: null } : {}),
        updatedAt: now,
      },
      cancelled,
      [{ sessionId, type: 'autopilot.model-policy-rejected', payload: admission, occurredAt: now }],
    );
    return true;
  }
  private supervisionRevision(state: AutopilotSession): string {
    return `sha256:${createHash('sha256')
      .update(this.progressKeyFor(state.sessionId, state, this.deps.plan(state.sessionId)))
      .digest('hex')}`;
  }
  private supervisionDelta(
    state: AutopilotSession,
  ): NonNullable<AutopilotSnapshot['supervisionDelta']> {
    const revision = this.supervisionRevision(state);
    const acknowledgement = state.supervision?.acknowledgedRevision;
    return {
      revision,
      acknowledgedRevision: acknowledgement?.revision ?? null,
      changed: acknowledgement ? acknowledgement.revision !== revision : null,
      acceptedControlId: acknowledgement?.controlId ?? null,
      acceptedTurnId: acknowledgement?.turnId ?? null,
    };
  }
  private wakeAttribution(state: AutopilotSession) {
    return {
      trafficClass: 'control',
      supervisionDelta: this.supervisionDelta(state),
      wakeReason: state.checkpoints?.rootContinuationFromTurnId
        ? 'checkpointContinuation'
        : (state.supervision?.wakeCause?.condition ??
          (state.supervision?.outcome === 'probeRequired'
            ? 'probeRequired'
            : 'continuationPolicy')),
      leaseId: state.supervision?.wakeCause?.leaseId ?? state.supervision?.waitLease?.id ?? null,
    };
  }
  private semanticSnapshot(next: AutopilotSession, control?: AutopilotControl): string {
    const snapshot = this.snapshotFor(next, control);
    return JSON.stringify({
      ...snapshot,
      // Diagnostic revisions are sampled on reads/existing publications. They
      // must not create status traffic or change the scheduling projection.
      supervisionDelta: undefined,
      updatedAt: '',
      health: { ...snapshot.health, observedAt: '', lastTransitionAt: '' },
    });
  }
  private snapshotEvents(
    next: AutopilotSession,
    control?: AutopilotControl,
  ): readonly AutopilotAuditEvent[] {
    const semantic = this.semanticSnapshot(next, control);
    if (this.publishedSnapshots.get(next.sessionId) === semantic) return [];
    const session = this.deps.session(next.sessionId);
    const plan = this.deps.plan(next.sessionId)?.plan ?? null;
    const activity = this.deps.activity(next.sessionId);
    const snapshot = this.snapshotFor(next, control);
    return [
      {
        sessionId: next.sessionId,
        type: 'autopilot.updated',
        // Status events are observation traffic; only turn-started with a
        // concrete turnId is evidence of an accepted automatic root turn.
        payload: snapshot,
        occurredAt: next.updatedAt,
      },
      ...(session
        ? [
            {
              sessionId: next.sessionId,
              type: 'session.status.updated',
              payload: deriveSessionStatus({
                session,
                plan,
                activity,
                autopilot: snapshot,
                pendingAttention: this.deps.pendingInteraction(next.sessionId),
                observedAt: next.updatedAt,
              }),
              occurredAt: next.updatedAt,
            } satisfies AutopilotAuditEvent,
          ]
        : []),
    ];
  }
  private flushOutbox(sessionId: string): void {
    for (const event of this.deps.store.drainOutbox?.(sessionId) ?? []) {
      this.deps.publish(event.sessionId, event.type, event.payload, event.occurredAt, event.id);
      this.deps.store.acknowledgeOutbox?.(event.id);
    }
  }
  private commit(
    input: Readonly<{
      state?: AutopilotSession;
      control?: AutopilotControl;
      events: readonly AutopilotAuditEvent[];
    }>,
  ): void {
    if (this.deps.store.commit) {
      this.deps.store.commit(input);
      return;
    }
    // Narrow in-memory test-double adapter. Real composition always supplies
    // the transactional implementation above; this path cannot be reached by SQLite.
    if (input.state) this.deps.store.save(input.state);
    if (input.control) this.deps.store.saveControl?.(input.control);
    for (const event of input.events)
      this.deps.publish(event.sessionId, event.type, event.payload, event.occurredAt);
  }
  private legacyClaim(
    sessionId: string,
    controlId: string,
    state: AutopilotSession,
    events: readonly AutopilotAuditEvent[],
  ): AutopilotControl | null {
    const control = this.deps.store.findControl(sessionId, controlId);
    if (!control || control.status !== 'scheduled') return null;
    this.commit({
      state,
      control: { ...control, status: 'issued', updatedAt: state.updatedAt },
      events,
    });
    return { ...control, status: 'issued', updatedAt: state.updatedAt };
  }
  private lastTurnOutcome(
    sessionId: string,
    controlId: string | null,
  ): 'completed' | 'failed' | 'unknown' | undefined {
    if (!controlId) return undefined;
    const control = this.deps.store.findControl(sessionId, controlId);
    if (control?.status === 'failed') return 'failed';
    if (control?.status === 'started') return 'completed';
    return 'unknown';
  }
  private decision(sessionId: string, state: AutopilotSession) {
    const ownership = this.deps.supervisorOwnership?.(sessionId);
    if (ownership === 'replaced')
      return { kind: 'disable' as const, reason: 'sessionUnavailable' as const };
    if (ownership === 'transferring') return { kind: 'observe' as const };
    if (state.supervision?.outcome === 'parked') return { kind: 'observe' as const };
    const plan = this.deps.plan(sessionId);
    const now = this.deps.now();
    const currentProgressKey = this.progressKey(sessionId);
    return decideAutopilot({
      state,
      plan: plan?.plan ?? null,
      activity: this.deps.activity(sessionId),
      hasPendingInteraction: this.deps.pendingInteraction(sessionId),
      hasActiveAttention: validStructuredBlock(this.deps.attention?.(sessionId) ?? state.blocking),
      lastTurnOutcome: this.lastTurnOutcome(sessionId, state.lastControlId),
      automaticActionCount:
        this.deps.store.automaticActionsSince?.(
          sessionId,
          new Date(Date.parse(now) - this.deps.policy.actionWindowMs).toISOString(),
        ) ?? 0,
      semanticProgressKey: currentProgressKey,
      now,
      policy: this.deps.policy,
    });
  }
  private progressKey(sessionId: string, includeRootActivity = true): string {
    const retained = this.deps.plan(sessionId);
    const state = this.deps.store.find(sessionId);
    return this.progressKeyFor(sessionId, state, retained, includeRootActivity);
  }
  private progressKeyFor(
    sessionId: string,
    state: AutopilotSession | null,
    retained: Readonly<{ plan: SupervisedPlan; identity: string }> | null,
    includeRootActivity = true,
  ): string {
    const activity = this.deps.activity(sessionId);
    const interactions = this.deps.pendingInteraction(sessionId)
      ? [{ id: 'pending', kind: 'session', state: 'pending' }]
      : [];
    return semanticProgressKey({
      plan: {
        identity: retained?.identity ?? 'none',
        fingerprint: retained ? fingerprint(retained.plan) : 'none',
        currentPosition: retained?.plan.currentStepId ?? null,
      },
      review: { status: null },
      checkpoint: {
        pendingTurnId: state?.checkpoints?.pendingTurnId ?? null,
        terminalReviewAccepted: state?.checkpoints?.terminalReviewAccepted ?? false,
      },
      pendingInteractions: interactions,
      executor: {
        generation: state?.executor?.continuationGeneration ?? 0,
        state: state?.executor?.outcome ?? null,
      },
      ownedProcesses: (state?.executor?.ownedProcesses ?? []).map((process) => ({
        id: process.processId,
        state: process.state,
        ownerGeneration: state?.executor?.continuationGeneration ?? 0,
      })),
      childActivity: (activity?.subagents ?? []).map((child) => ({
        id: child.id,
        threadId: child.threadId ?? null,
        taskName: child.canonicalTaskName ?? null,
        position: child.canonicalPosition ?? null,
        generation: child.continuationGeneration ?? 0,
        state: child.state,
        outcome: child.outcome ?? null,
        ownedProcesses: (child.ownedProcesses ?? []).map((process) => ({
          id: process.processId,
          state: process.state,
          ownership: process.ownership,
        })),
      })),
      agentActivity: [
        ...(activity && includeRootActivity
          ? [
              {
                agentId: 'root',
                // Activity time is liveness-only; semantic progress uses the
                // sequenced state projection, never the observation clock.
                sequence: 0,
                state: activity.root.state,
              },
            ]
          : []),
      ],
    });
  }
  private async reconcile(sessionId: string, generation: number): Promise<void> {
    try {
      const result = await this.deps.reconcile(sessionId);
      const current = this.deps.store.find(sessionId);
      if (!result.compatible || !current || current.generation !== generation)
        throw new Error('INCOMPATIBLE');
      // A compatible reconciliation normally refreshes the activity projection.
      // Do not feed a still-stale projection straight back into reconciliation:
      // that would create an unbounded microtask loop with no timer or event to
      // yield to. A later activity/watchdog event will evaluate it again.
      const activity = this.deps.activity(sessionId);
      if (
        activity?.confidence === 'fresh' &&
        Date.parse(this.deps.now()) - Date.parse(activity.root.observedAt) <=
          this.deps.policy.staleAfterMs &&
        this.decision(sessionId, current).kind !== 'reconcile'
      ) {
        if (current.stopReason === 'reconcileFailed')
          this.persist({ ...current, stopReason: null, updatedAt: this.deps.now() });
        this.evaluate(sessionId);
      } else {
        // A compatible read that did not yield fresh actor evidence is not a
        // healthy wait. Keep one bounded watchdog armed for missed activity or
        // late runtime recovery rather than silently settling the supervisor.
        this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
      }
    } catch {
      const current = this.deps.store.find(sessionId);
      if (!current || current.generation !== generation) return;
      this.persist({
        ...current,
        state: 'monitoring',
        generation: current.generation + 1,
        nextEvaluationAt: null,
        stopReason: 'reconcileFailed',
        updatedAt: this.deps.now(),
      });
      this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
    }
  }
  private enqueue(sessionId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.operations.get(sessionId);
    // Every asynchronous boundary settles locally. In particular, do not
    // discard the promise returned by finally(): that would turn a rejected
    // controller, store, or publisher call into an unhandled rejection and
    // poison the next serial operation.
    const run = async () => {
      try {
        await operation();
      } catch (error) {
        this.containOperationFailure(sessionId, error);
      }
    };
    const next = previous ? previous.then(run, run) : run();
    this.operations.set(sessionId, next);
    void next.then(
      () => {
        if (this.operations.get(sessionId) === next) this.operations.delete(sessionId);
      },
      () => {
        // run() contains failures, but retain a rejection observer as a final
        // guard if a future containment change itself becomes asynchronous.
        if (this.operations.get(sessionId) === next) this.operations.delete(sessionId);
      },
    );
    return next;
  }

  /**
   * Converts an unexpected queued-operation failure into one opaque durable
   * recovery outcome. The recovery path deliberately avoids publish(): an
   * outbox publication failure must not recursively manufacture another
   * rejected promise before a later journal flush can replay the event.
   */
  private containOperationFailure(
    sessionId: string,
    error: unknown,
    operation:
      | 'queuedOperation'
      | 'executorResume'
      | 'processConsume'
      | 'processTransfer'
      | 'processTerminate' = 'queuedOperation',
    attempt?: NonNullable<SupervisionProtocolState['diagnosticRecovery']>,
  ): void {
    const code = operationFailureCode(error);
    const rpcCode = operationRpcCode(error);
    try {
      this.deps.diagnostic?.(sessionId, `operationFailed:${code}`);
    } catch {
      // Diagnostics are advisory and cannot compromise queue liveness.
    }
    let current: AutopilotSession | null = null;
    try {
      current = this.deps.store.find(sessionId);
    } catch (readError) {
      if (readError instanceof AutopilotStateError) {
        this.executorTimers.get(sessionId)?.();
        this.executorTimers.delete(sessionId);
        return;
      }
      try {
        this.armStoreRecovery(sessionId);
      } catch {
        try {
          this.deps.diagnostic?.(sessionId, `operationRecoveryUnavailable:${code}`);
        } catch {
          // A later external lifecycle input may retry after both dependencies recover.
        }
      }
      return;
    }
    if (!current?.requestedEnabled) return;
    const now = this.deps.now();
    const protocol = current.supervision ?? startSupervisionProtocol(this.progressKey(sessionId));
    const requireRootRecovery =
      operation === 'executorResume' &&
      !['attentionRequired', 'safetyPaused'].includes(protocol.outcome);
    const recovery: AutopilotSession = {
      ...current,
      state: 'monitoring',
      generation: current.generation + 1,
      nextEvaluationAt: null,
      stopReason: 'reconcileFailed',
      ...(requireRootRecovery
        ? {
            supervision: {
              ...protocol,
              outcome: 'probeRequired' as const,
              probeKey: this.progressKey(sessionId),
              waitLease: null,
              retryKey: null,
              safetyPauseReason: null,
              diagnosticRecovery: attempt ?? null,
            },
          }
        : {}),
      updatedAt: now,
    };
    try {
      this.commit({
        state: recovery,
        events: [
          {
            sessionId,
            type: 'autopilot.operation-failed',
            payload: {
              code,
              kind: operation,
              reason: operationErrorKind(error),
              ...(rpcCode !== undefined ? { rpcCode } : {}),
              ...(attempt ?? {}),
            },
            occurredAt: now,
          },
        ],
      });
    } catch {
      // A failing persistence adapter has no durable surface available in this
      // process. Its observable diagnostic is deliberately independent of
      // that adapter; retain one bounded runtime recovery rather than treating
      // a failed write as if the operation had safely settled.
      try {
        this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
      } catch {
        try {
          this.deps.diagnostic?.(sessionId, `operationRecoveryUnavailable:${code}`);
        } catch {
          // The queue itself remains settled for a future external event.
        }
      }
      return;
    }
    try {
      if (requireRootRecovery) {
        // The issued executor command must stay fenced: a lost reply may hide
        // accepted work. Reinspection alone cannot resolve that uncertainty.
        // Give the root one diagnostic continuation through the normal gates
        // instead of mechanically retrying the same executor indefinitely.
        this.waits.cancel(sessionId);
        this.parkedSubscriptions.delete(sessionId);
        this.evaluate(sessionId);
        if (this.timers.has(sessionId)) return;
      }
      this.armExecutorRefresh(sessionId, this.deps.policy.executorContinuationMaxMs);
    } catch {
      // Scheduling is the last recovery capability. If it is unavailable,
      // leave a safe terminal state rather than claim enabled supervision with
      // no reachable continuation.
      try {
        this.commit({
          state: {
            ...recovery,
            state: 'safetyPaused',
            requestedEnabled: false,
            stopReason: 'safetyPaused',
            updatedAt: this.deps.now(),
          },
          events: [
            {
              sessionId,
              type: 'autopilot.operation-recovery-unavailable',
              payload: { code },
              occurredAt: this.deps.now(),
            },
          ],
        });
      } catch {
        // There is no additional in-process action that can safely restore a
        // failed store and scheduler; importantly the serial queue remains
        // settled for a future external recovery event.
      }
    }
  }
}

function explicitExecutorRejection(error: unknown): boolean {
  return (
    error instanceof Error &&
    ['AUTOPILOT_EXECUTOR_UNAVAILABLE', 'AUTOPILOT_EXECUTOR_REJECTED'].includes(error.message)
  );
}

function startFailureCode(error: unknown): AutopilotControl['failureCode'] {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : error instanceof Error
        ? error.message
        : '';
  return /(?:UNAVAILABLE|PERMISSION|DEPENDENCY|CODEX_SESSION_NOT_RUNNING|WRITER_)/.test(code)
    ? 'START_UNAVAILABLE'
    : 'START_FAILED';
}

/** Keep failure telemetry bounded and free of prompts, paths, and error prose. */
function operationFailureCode(error: unknown): 'PERSISTENCE' | 'PUBLICATION' | 'OPERATION' {
  if (error instanceof AutopilotStateError) return 'PERSISTENCE';
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : error instanceof Error
        ? error.message
        : '';
  if (/PERSIST|SQLITE|DATABASE|STORE/i.test(code)) return 'PERSISTENCE';
  if (/PUBLISH|OUTBOX|JOURNAL/i.test(code)) return 'PUBLICATION';
  return 'OPERATION';
}

/** Fixed protocol categories only; exception prose and arbitrary codes stay private. */
function operationRpcCode(error: unknown): number | undefined {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'number' &&
    Number.isSafeInteger(error.code)
  )
    return error.code;
  return undefined;
}

function operationErrorKind(error: unknown): string {
  if (error instanceof AutopilotStateError) return 'AUTOPILOT_STATE_INVALID';
  if (
    error &&
    typeof error === 'object' &&
    'kind' in error &&
    ['CODEX_THREAD_NOT_FOUND', 'CODEX_THREAD_WRITER_BUSY', 'CODEX_JSON_RPC_ERROR'].includes(
      String(error.kind),
    )
  )
    return String(error.kind);
  if (error instanceof TypeError) return 'TYPE_ERROR';
  if (error instanceof RangeError) return 'RANGE_ERROR';
  return 'UNKNOWN';
}

export function fingerprint(plan: SupervisedPlan): string {
  return requirePlanFingerprint(
    JSON.stringify(
      plan.steps.map((step) => [
        step.id,
        step.state,
        step.reviewStatus,
        step.children.map((child) => [child.id, child.state]),
        ...(plan.modelPolicyVersion
          ? [
              {
                version: plan.modelPolicyVersion,
                assurance: plan.modelPolicyAssurance ?? 'configured',
                model: step.modelPolicy?.model,
                reasoningEffort: step.modelPolicy?.reasoningEffort,
                necessity: step.modelPolicy?.necessity,
              },
            ]
          : []),
      ]),
    ),
  );
}

function boundedUnique(values: readonly string[], limit: number): readonly string[] {
  return [...new Set(values)].slice(-limit);
}

function boundEpochs(
  epochs: readonly Readonly<{
    target: string;
    epoch: number;
    reopened: boolean;
    completed: boolean;
  }>[],
  currentTarget: string,
): readonly Readonly<{ target: string; epoch: number; reopened: boolean; completed: boolean }>[] {
  const current = epochs.find((entry) => entry.target === currentTarget);
  const retained = epochs
    .filter((entry) => entry.target !== currentTarget)
    .sort((left, right) => left.target.localeCompare(right.target));
  return [...retained.slice(0, current ? 639 : 640), ...(current ? [current] : [])].sort(
    (left, right) => left.target.localeCompare(right.target),
  );
}

function refreshPersistedProcesses(
  persisted: readonly OwnedExecutorProcess[],
  observed: readonly OwnedExecutorProcess[],
  now: string,
): readonly OwnedExecutorProcess[] {
  if (!observed.length) return persisted;
  const priorById = new Map(persisted.map((process) => [executorProcessKey(process), process]));
  return observed.map((process) => {
    const prior = priorById.get(executorProcessKey(process));
    if (!prior) return process;
    const observedAt = prior.observedAt;
    return {
      ...process,
      observedAt,
      elapsedMs: Math.max(process.elapsedMs, Date.parse(now) - Date.parse(observedAt)),
      ownership: prior.ownership === 'supervisor' ? 'supervisor' : process.ownership,
      state:
        prior.state === 'result-consumed' || prior.state === 'terminated-for-budget'
          ? prior.state
          : prior.ownership === 'supervisor' && process.state === 'running'
            ? 'detached-active'
            : process.state,
    };
  });
}

/** A numeric OS PID or process id alone can be reused by a later child operation. */
function executorProcessKey(process: OwnedExecutorProcess): string {
  return JSON.stringify([
    process.ownerThreadId,
    process.ownerTaskPath,
    process.processId,
    process.itemId,
    process.osPid ?? null,
  ]);
}
