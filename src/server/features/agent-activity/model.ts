/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { parseOrgPlanAgentIdentity } from '../../../shared/org-plan-position.js';

export type AgentActivityState =
  'working' | 'idle' | 'awaitingAgent' | 'awaitingHuman' | 'blocked' | 'disconnected';
export type AgentActivityConfidence = 'fresh' | 'stale' | 'reconciling';
export type AgentActivityReason =
  | 'turnActive'
  | 'turnCompleted'
  | 'pendingInteraction'
  | 'planChange'
  | 'hardBlock'
  | 'missingDependency'
  | 'permissionRequired'
  | 'externalState'
  | 'materialAmbiguity'
  | 'collaborationWait'
  | 'agentError'
  | 'processExited'
  | 'missingCollaborationMetadata'
  | 'unknown';

export type RootAgentActivity = Readonly<{
  state: AgentActivityState;
  reason: AgentActivityReason;
  contextUsedPercent?: number;
  observedAt: string;
  lastActivityAt: string;
}>;
export type SubagentActivity = Readonly<{
  createdAt?: string;
  id: string;
  threadId?: string;
  nickname?: string;
  role?: string;
  model?: string;
  taskPath?: string;
  canonicalTaskName?: string;
  canonicalPosition?: string;
  continuationGeneration?: number;
  outcome?: 'partial' | 'cancelled' | 'failed';
  contextUsedPercent?: number;
  ownedProcesses?: readonly AgentOwnedProcess[];
  latestProgress?: Readonly<{ text: string; occurredAt: string }>;
  state: AgentActivityState;
  reason: AgentActivityReason;
  observedAt: string;
  lastActivityAt: string;
}>;
export type AgentOwnedProcess = Readonly<{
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
export type AgentActivitySnapshot = Readonly<{
  sessionId: string;
  rootThreadId?: string;
  root: RootAgentActivity;
  subagents: readonly SubagentActivity[];
  aggregateSubagents: AgentActivityState;
  confidence: AgentActivityConfidence;
}>;

/** Narrow, transport-neutral facts. Duplicates and older facts are intentionally harmless. */
export type AgentActivityFact = Readonly<{
  sessionId: string;
  occurredAt: string;
  kind:
    | 'threadStarted'
    | 'threadStatus'
    | 'turnStarted'
    | 'turnCompleted'
    | 'interactionPending'
    | 'interactionResolved'
    | 'collaboration'
    | 'contextUsage'
    | 'progress'
    | 'processExited'
    | 'observed';
  threadId?: string;
  turnId?: string;
  status?: string;
  childId?: string;
  childCreatedAt?: string;
  childThreadId?: string;
  childNickname?: string;
  childRole?: string;
  childModel?: string;
  childTaskPath?: string;
  childOwnedProcesses?: readonly AgentOwnedProcess[];
  childStatus?: string;
  collaborationAction?: string;
  contextUsedPercent?: number;
  progressText?: string;
  attentionReason?: Extract<
    AgentActivityReason,
    | 'planChange'
    | 'hardBlock'
    | 'missingDependency'
    | 'permissionRequired'
    | 'externalState'
    | 'materialAmbiguity'
  >;
  hasPendingInteraction?: boolean;
}>;

const states: readonly AgentActivityState[] = [
  'blocked',
  'awaitingHuman',
  'working',
  'awaitingAgent',
  'idle',
  'disconnected',
];

export function createAgentActivitySnapshot(
  sessionId: string,
  observedAt: string,
): AgentActivitySnapshot {
  return Object.freeze({
    sessionId,
    root: Object.freeze({
      state: 'disconnected',
      reason: 'unknown',
      observedAt,
      lastActivityAt: observedAt,
    }),
    subagents: Object.freeze([]),
    aggregateSubagents: 'idle',
    confidence: 'stale',
  });
}

/** Pure reducer: authoritative facts win; an observed heartbeat never makes an active actor idle. */
export function projectAgentActivity(
  current: AgentActivitySnapshot,
  fact: AgentActivityFact,
): AgentActivitySnapshot {
  if (fact.sessionId !== current.sessionId || !validTimestamp(fact.occurredAt)) return current;
  if (fact.kind === 'progress') {
    const child = current.subagents.find(
      (candidate) => fact.threadId && candidate.threadId === fact.threadId,
    );
    const text = fact.progressText?.trim();
    if (!child || !text || text.length > 512) return current;
    if (
      child.latestProgress &&
      (Date.parse(fact.occurredAt) < Date.parse(child.latestProgress.occurredAt) ||
        (fact.occurredAt === child.latestProgress.occurredAt && text === child.latestProgress.text))
    )
      return current;
    // Progress is display evidence, never a lifecycle or freshness signal.
    return Object.freeze({
      ...current,
      subagents: Object.freeze(
        current.subagents.map((candidate) =>
          candidate === child
            ? Object.freeze({
                ...child,
                latestProgress: Object.freeze({ text, occurredAt: fact.occurredAt }),
                lastActivityAt: later(child.lastActivityAt, fact.occurredAt),
              })
            : candidate,
        ),
      ),
    });
  }
  // Notifications can replay or arrive out of order. Never let an older fact
  // regress an actor's authoritative state.
  if (Date.parse(fact.occurredAt) < Date.parse(current.root.observedAt)) return current;
  // A shared app-server stream includes spawned threads. Only a known root
  // thread may change root state; child-thread facts are mapped to that child.
  if (fact.threadId && current.rootThreadId && fact.threadId !== current.rootThreadId) {
    const child = current.subagents.find((candidate) => candidate.threadId === fact.threadId);
    if (!child) return current;
    if (fact.kind === 'contextUsage' && validPercent(fact.contextUsedPercent)) {
      const subagents = Object.freeze(
        current.subagents.map((candidate) =>
          candidate.id === child.id
            ? Object.freeze({ ...candidate, contextUsedPercent: fact.contextUsedPercent })
            : candidate,
        ),
      );
      return Object.freeze({ ...current, subagents });
    }
    const childFact = { ...fact };
    delete childFact.threadId;
    return projectAgentActivity(current, {
      ...childFact,
      childId: child.id,
      kind: 'collaboration',
      childStatus: fact.status,
    });
  }
  const observedAt = later(current.root.observedAt, fact.occurredAt);
  const root = {
    ...current.root,
    observedAt,
    lastActivityAt:
      fact.kind === 'contextUsage'
        ? current.root.lastActivityAt
        : later(current.root.lastActivityAt, fact.occurredAt),
  };
  const children = new Map(current.subagents.map((child) => [child.id, child]));
  if (fact.kind === 'turnStarted') Object.assign(root, { state: 'working', reason: 'turnActive' });
  if (fact.kind === 'threadStarted') applyStatus(root, fact.status);
  if (fact.kind === 'turnCompleted' && root.state !== 'awaitingHuman')
    Object.assign(root, { state: 'idle', reason: 'turnCompleted' });
  if (fact.kind === 'interactionPending')
    Object.assign(root, {
      state: 'awaitingHuman',
      reason: fact.attentionReason ?? 'pendingInteraction',
    });
  if (fact.kind === 'interactionResolved' && root.state === 'awaitingHuman')
    Object.assign(
      root,
      fact.hasPendingInteraction
        ? { state: 'awaitingHuman', reason: fact.attentionReason ?? 'pendingInteraction' }
        : { state: 'working', reason: 'turnActive' },
    );
  if (fact.kind === 'processExited')
    Object.assign(root, { state: 'disconnected', reason: 'processExited' });
  if (fact.kind === 'threadStatus') applyStatus(root, fact.status);
  if (fact.kind === 'contextUsage' && validPercent(fact.contextUsedPercent))
    root.contextUsedPercent = fact.contextUsedPercent;
  if (fact.kind === 'collaboration') {
    // Older servers may omit experimental child metadata. That is a capability
    // downgrade, not evidence that the root process disappeared.
    if (!fact.childId) root.reason = 'missingCollaborationMetadata';
    else {
      const before = children.get(fact.childId);
      const taskPath = fact.childTaskPath ?? before?.taskPath;
      const identity = taskPath ? parseOrgPlanAgentIdentity(taskPath) : null;
      const terminalReviewer =
        taskPath?.split('/').filter(Boolean).at(-1) === 'final_review' ||
        before?.canonicalTaskName === 'final_review' ||
        fact.childRole === 'org-plan-reviewer';
      const outcome = childOutcome(fact.childStatus, fact.collaborationAction, before?.outcome);
      const createdAt =
        fact.childCreatedAt ??
        before?.createdAt ??
        (fact.collaborationAction === 'spawn_agent' ? fact.occurredAt : undefined);
      const child: SubagentActivity = Object.freeze({
        ...(createdAt ? { createdAt } : {}),
        id: fact.childId,
        ...(fact.childThreadId
          ? { threadId: fact.childThreadId }
          : before?.threadId
            ? { threadId: before.threadId }
            : {}),
        ...(fact.childNickname
          ? { nickname: fact.childNickname }
          : before?.nickname
            ? { nickname: before.nickname }
            : {}),
        ...(fact.childRole ? { role: fact.childRole } : before?.role ? { role: before.role } : {}),
        ...(fact.childModel
          ? { model: fact.childModel }
          : before?.model
            ? { model: before.model }
            : {}),
        ...(taskPath ? { taskPath } : {}),
        ...(identity
          ? {
              canonicalTaskName: identity.canonicalTaskName,
              canonicalPosition: identity.canonicalPosition,
              continuationGeneration: identity.generation,
            }
          : terminalReviewer
            ? { canonicalTaskName: 'final_review' }
            : {}),
        ...(outcome ? { outcome } : {}),
        ...(validPercent(fact.contextUsedPercent)
          ? { contextUsedPercent: fact.contextUsedPercent }
          : validPercent(before?.contextUsedPercent)
            ? { contextUsedPercent: before.contextUsedPercent }
            : {}),
        ...(fact.childOwnedProcesses
          ? { ownedProcesses: Object.freeze([...fact.childOwnedProcesses]) }
          : before?.ownedProcesses
            ? { ownedProcesses: before.ownedProcesses }
            : {}),
        ...(before?.latestProgress ? { latestProgress: before.latestProgress } : {}),
        state: childState(fact.childStatus, fact.collaborationAction, before?.state),
        reason: childReason(fact.childStatus, fact.collaborationAction),
        observedAt: fact.occurredAt,
        lastActivityAt: later(before?.lastActivityAt ?? fact.occurredAt, fact.occurredAt),
      });
      children.set(fact.childId, child);
      if (fact.collaborationAction === 'wait' && root.state === 'working')
        Object.assign(root, { state: 'awaitingAgent', reason: 'collaborationWait' });
    }
  }
  const subagents = Object.freeze([...children.values()].sort((a, b) => a.id.localeCompare(b.id)));
  const next: AgentActivitySnapshot = Object.freeze({
    sessionId: current.sessionId,
    ...(current.rootThreadId || (fact.kind === 'threadStarted' && fact.threadId)
      ? { rootThreadId: current.rootThreadId ?? fact.threadId }
      : {}),
    root: Object.freeze(root),
    subagents,
    aggregateSubagents: aggregate(subagents),
    confidence: current.confidence,
  });
  return same(current, next) ? current : next;
}

export function withActivityConfidence(
  snapshot: AgentActivitySnapshot,
  confidence: AgentActivityConfidence,
): AgentActivitySnapshot {
  return snapshot.confidence === confidence ? snapshot : Object.freeze({ ...snapshot, confidence });
}

/**
 * A process disconnect makes the roster stale, but is not evidence that its
 * children ceased to exist. Keep their authoritative identity and present the
 * last known physical generation as disconnected until disposal or a later
 * reconciliation replaces it.
 */
export function clearAgentActivityChildren(snapshot: AgentActivitySnapshot): AgentActivitySnapshot {
  if (snapshot.subagents.length === 0 && snapshot.aggregateSubagents === 'idle') return snapshot;
  const subagents = Object.freeze(
    snapshot.subagents.map((child) =>
      Object.freeze({ ...child, state: 'disconnected' as const, reason: 'processExited' as const }),
    ),
  );
  return Object.freeze({
    ...snapshot,
    subagents,
    aggregateSubagents: aggregate(subagents),
  });
}

function applyStatus(
  root: { state: AgentActivityState; reason: AgentActivityReason },
  status?: string,
): void {
  if (status === 'error' || status === 'systemError' || status === 'failed')
    Object.assign(root, { state: 'blocked', reason: 'agentError' });
  else if (status === 'notLoaded')
    Object.assign(root, { state: 'disconnected', reason: 'processExited' });
  else if (status === 'idle' || status === 'completed')
    Object.assign(root, { state: 'idle', reason: 'turnCompleted' });
  else if (status === 'active' || status === 'working')
    Object.assign(root, { state: 'working', reason: 'turnActive' });
}
function childOutcome(
  status?: string,
  action?: string,
  previous?: SubagentActivity['outcome'],
): SubagentActivity['outcome'] | undefined {
  if (status === 'error' || status === 'failed' || status === 'systemError' || status === 'errored')
    return 'failed';
  if (status === 'shutdown' || action === 'close_agent') return 'cancelled';
  // Interrupt ends the current turn; unlike close_agent it leaves this writer resumable.
  if (status === 'interrupted') return 'partial';
  if (status === 'completed' || status === 'idle') return 'partial';
  // A follow-up reopens the same physical child. Do not keep presenting its
  // previous boundary completion while its new turn is running.
  if (
    action === 'resume_agent' ||
    status === 'working' ||
    status === 'active' ||
    status === 'running' ||
    status === 'pendingInit'
  )
    return undefined;
  return previous;
}
function childState(
  status?: string,
  action?: string,
  previous: AgentActivityState = 'working',
): AgentActivityState {
  if (status === 'error' || status === 'failed' || status === 'systemError' || status === 'errored')
    return 'blocked';
  if (
    status === 'completed' ||
    status === 'idle' ||
    status === 'interrupted' ||
    action === 'close_agent'
  )
    return 'idle';
  // `wait` belongs to the caller/root; it does not rewrite the child which may
  // still be working.  A child can explicitly report its own waiting status.
  if (
    status === 'disconnected' ||
    status === 'notLoaded' ||
    status === 'shutdown' ||
    status === 'notFound'
  )
    return 'disconnected';
  return previous === 'idle' && action === 'resume_agent'
    ? 'working'
    : status === 'working' ||
        status === 'active' ||
        status === 'running' ||
        status === 'pendingInit'
      ? 'working'
      : previous;
}
function childReason(status?: string, action?: string): AgentActivityReason {
  if (status === 'error' || status === 'failed' || status === 'systemError' || status === 'errored')
    return 'agentError';
  if (
    status === 'disconnected' ||
    status === 'notLoaded' ||
    status === 'shutdown' ||
    status === 'notFound'
  )
    return 'processExited';
  if (action === 'wait') return 'collaborationWait';
  if (
    status === 'completed' ||
    status === 'idle' ||
    status === 'interrupted' ||
    action === 'close_agent'
  )
    return 'turnCompleted';
  return 'turnActive';
}
function aggregate(children: readonly SubagentActivity[]): AgentActivityState {
  return states.find((state) => children.some((child) => child.state === state)) ?? 'idle';
}
function validTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}
function validPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}
function later(left: string, right: string): string {
  return Date.parse(right) > Date.parse(left) ? right : left;
}
function same(left: AgentActivitySnapshot, right: AgentActivitySnapshot): boolean {
  return JSON.stringify(semantic(left)) === JSON.stringify(semantic(right));
}
function semantic(snapshot: AgentActivitySnapshot): unknown {
  return {
    sessionId: snapshot.sessionId,
    rootThreadId: snapshot.rootThreadId,
    confidence: snapshot.confidence,
    root: {
      state: snapshot.root.state,
      reason: snapshot.root.reason,
      contextUsedPercent: snapshot.root.contextUsedPercent,
    },
    subagents: snapshot.subagents.map((child) => ({
      id: child.id,
      threadId: child.threadId,
      createdAt: child.createdAt,
      nickname: child.nickname,
      role: child.role,
      contextUsedPercent: child.contextUsedPercent,
      model: child.model,
      taskPath: child.taskPath,
      canonicalTaskName: child.canonicalTaskName,
      canonicalPosition: child.canonicalPosition,
      continuationGeneration: child.continuationGeneration,
      outcome: child.outcome,
      ownedProcesses: child.ownedProcesses,
      state: child.state,
      reason: child.reason,
    })),
    aggregateSubagents: snapshot.aggregateSubagents,
  };
}
