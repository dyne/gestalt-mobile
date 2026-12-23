/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  createAgentActivitySnapshot,
  clearAgentActivityChildren,
  projectAgentActivity,
  withActivityConfidence,
  type AgentActivityFact,
  type AgentActivitySnapshot,
  type AgentOwnedProcess,
} from './model.js';

export type ActivityReconcileDiagnostic = Readonly<{
  rpcCode?: number;
  errorCode?: 'AUTOPILOT_STATE_INVALID';
  attempt: number;
}>;

/** Session-local read model. Scheduling and reconciliation are injected ports. */
export class AgentActivityRegistry {
  readonly #snapshots = new Map<string, AgentActivitySnapshot>();
  readonly #timers = new Map<string, () => void>();
  readonly #generation = new Map<string, number>();
  readonly #acceptedRosters = new Map<string, number>();
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #disposed = new Set<string>();
  constructor(
    private readonly publish: (
      snapshot: AgentActivitySnapshot,
      occurredAt: string,
      kind?: 'progress',
    ) => void,
    private readonly options: {
      now?: () => string;
      schedule?: (callback: () => void, delayMs: number) => () => void;
      staleAfterMs?: number;
      /** Durable session ownership supersedes provisional thread/started notifications. */
      rootThreadId?: (sessionId: string) => string | null;
      retryDelaysMs?: readonly number[];
      maxReconcileAttempts?: number;
      diagnostic?: (
        sessionId: string,
        code: 'reconcileExhausted',
        detail?: ActivityReconcileDiagnostic,
      ) => void;
      /** True only when an authoritative runtime read published actor evidence. */
      reconcile?: (sessionId: string) => Promise<boolean>;
    } = {},
  ) {}

  /** Fences asynchronous observations against newer runtime facts. */
  observationRevision(sessionId: string): number {
    return (this.#generation.get(sessionId) ?? 0) + (this.#acceptedRosters.get(sessionId) ?? 0);
  }
  snapshot(sessionId: string, now: string): AgentActivitySnapshot {
    return this.#snapshots.get(sessionId) ?? createAgentActivitySnapshot(sessionId, now);
  }
  observe(fact: AgentActivityFact): AgentActivitySnapshot {
    if (this.#disposed.has(fact.sessionId)) return this.snapshot(fact.sessionId, fact.occurredAt);
    const snapshot = this.snapshot(fact.sessionId, fact.occurredAt);
    const rootThreadId = this.options.rootThreadId?.(fact.sessionId);
    const current =
      rootThreadId && rootThreadId !== snapshot.rootThreadId
        ? Object.freeze({ ...snapshot, rootThreadId })
        : snapshot;
    if (fact.kind === 'progress') {
      const next = projectAgentActivity(current, fact);
      if (next !== current) {
        this.#snapshots.set(fact.sessionId, next);
        this.publish(next, fact.occurredAt, 'progress');
      }
      return next;
    }
    const next = withActivityConfidence(
      projectAgentActivity(current, fact),
      fact.kind === 'collaboration' && !fact.childId ? 'stale' : 'fresh',
    );
    if (next !== snapshot) {
      this.#snapshots.set(fact.sessionId, next);
    }
    this.#generation.set(fact.sessionId, (this.#generation.get(fact.sessionId) ?? 0) + 1);
    this.#armStaleness(fact.sessionId);
    // Publish only after the observation owns its timer and generation. A
    // synchronous lifecycle observer can then suspend or dispose both.
    if (next !== snapshot) this.publish(next, fact.occurredAt);
    return next;
  }
  reconciling(sessionId: string, occurredAt: string): AgentActivitySnapshot {
    return this.#qualify(sessionId, occurredAt, 'reconciling');
  }
  disconnected(sessionId: string, occurredAt: string): AgentActivitySnapshot {
    if (this.#disposed.has(sessionId)) return this.snapshot(sessionId, occurredAt);
    this.suspend(sessionId);
    const current = this.snapshot(sessionId, occurredAt);
    const next = withActivityConfidence(
      clearAgentActivityChildren(
        projectAgentActivity(current, { sessionId, occurredAt, kind: 'processExited' }),
      ),
      'stale',
    );
    if (next !== current) {
      this.#snapshots.set(sessionId, next);
      this.publish(next, occurredAt);
    }
    return next;
  }
  suspend(sessionId: string): void {
    this.#cancelTimer(sessionId);
    this.#generation.set(sessionId, (this.#generation.get(sessionId) ?? 0) + 1);
    // The RPC cannot be cancelled, but a restart must not coalesce onto its
    // obsolete promise. Generation guards suppress its eventual result.
    this.#inFlight.delete(sessionId);
  }
  reconciled(sessionId: string, occurredAt: string): AgentActivitySnapshot {
    return this.#qualify(sessionId, occurredAt, 'fresh');
  }
  refresh(sessionId: string): Promise<void> {
    if (this.#disposed.has(sessionId) || !this.options.reconcile) return Promise.resolve();
    const existing = this.#inFlight.get(sessionId);
    if (existing) return existing;
    const generation = (this.#generation.get(sessionId) ?? 0) + 1;
    this.#generation.set(sessionId, generation);
    const completion = Promise.withResolvers<void>();
    const running = completion.promise.finally(() => {
      if (this.#inFlight.get(sessionId) === running) this.#inFlight.delete(sessionId);
    });
    // Publishing "reconciling" synchronously notifies Autopilot, which can
    // request this refresh again. Install the shared promise before publishing
    // so that reentrant observers cannot launch a second authoritative read
    // and supersede the generation of the first one.
    this.#inFlight.set(sessionId, running);
    void this.#attempt(sessionId, generation, 1).then(completion.resolve, completion.reject);
    return running;
  }
  /** Replaces the observed direct-child set; absent children are disconnected. */
  childrenReconciled(
    sessionId: string,
    occurredAt: string,
    children: readonly {
      id: string;
      createdAt?: string;
      status?: string;
      qualified?: boolean;
      nickname?: string;
      role?: string;
      model?: string;
      taskPath?: string;
      processes?: readonly AgentOwnedProcess[];
    }[],
  ): AgentActivitySnapshot {
    if (this.#disposed.has(sessionId)) return this.snapshot(sessionId, occurredAt);
    this.#acceptedRosters.set(sessionId, (this.#acceptedRosters.get(sessionId) ?? 0) + 1);
    let next = this.snapshot(sessionId, occurredAt);
    const seen = new Set(children.map((child) => child.id));
    for (const child of children)
      next = projectAgentActivity(next, {
        sessionId,
        occurredAt,
        kind: 'collaboration',
        childId: child.id,
        childThreadId: child.id,
        ...(child.createdAt ? { childCreatedAt: child.createdAt } : {}),
        ...(child.status ? { childStatus: child.status } : {}),
        ...(child.nickname ? { childNickname: child.nickname } : {}),
        ...(child.role ? { childRole: child.role } : {}),
        ...(child.model ? { childModel: child.model } : {}),
        ...(child.taskPath ? { childTaskPath: child.taskPath } : {}),
        ...(child.processes ? { childOwnedProcesses: child.processes } : {}),
      });
    for (const child of next.subagents)
      if (!seen.has(child.id))
        next = projectAgentActivity(next, {
          sessionId,
          occurredAt,
          kind: 'collaboration',
          childId: child.id,
          childStatus: 'notLoaded',
          // The bounded roster/process read is authoritative as a unit. If a
          // child disappeared, its previous runtime-local process projection
          // cannot remain eligible as live work after this reconciliation.
          childOwnedProcesses: [],
        });
    // A malformed/unknown `thread/list` row is not proof that a child is
    // healthy. Preserve it as disconnected but keep the aggregate qualified
    // only as stale until a later authoritative read succeeds.
    next = withActivityConfidence(
      next,
      children.some((child) => child.qualified === false) ? 'stale' : 'fresh',
    );
    // The complete authoritative read is new observation evidence even when
    // the semantic projector deduplicates an unchanged idle root and roster.
    // Keep liveness separate from activity: a read must not manufacture work
    // progress, but its old timestamp must not force Autopilot to reconcile
    // the same successfully refreshed snapshot forever.
    if (Date.parse(occurredAt) > Date.parse(next.root.observedAt))
      next = Object.freeze({
        ...next,
        root: Object.freeze({ ...next.root, observedAt: occurredAt }),
      });
    const current = this.snapshot(sessionId, occurredAt);
    if (next !== current) {
      this.#snapshots.set(sessionId, next);
      this.publish(next, occurredAt);
    }
    return next;
  }
  transferProcessOwnership(
    sessionId: string,
    childThreadId: string,
    processId: string,
    occurredAt: string,
  ): AgentActivitySnapshot {
    const current = this.snapshot(sessionId, occurredAt);
    const child = current.subagents.find((candidate) => candidate.id === childThreadId);
    if (!child?.ownedProcesses?.some((process) => process.processId === processId)) return current;
    const next = withActivityConfidence(
      projectAgentActivity(current, {
        sessionId,
        occurredAt,
        kind: 'collaboration',
        childId: child.id,
        childThreadId: child.threadId,
        childTaskPath: child.taskPath,
        childOwnedProcesses: child.ownedProcesses.map((process) =>
          process.processId === processId
            ? { ...process, ownership: 'supervisor', state: 'detached-active' }
            : process,
        ),
      }),
      'fresh',
    );
    if (next !== current) {
      this.#snapshots.set(sessionId, next);
      this.publish(next, occurredAt);
    }
    return next;
  }
  dispose(sessionId: string): void {
    this.#disposed.add(sessionId);
    this.#snapshots.delete(sessionId);
    this.#cancelTimer(sessionId);
    this.#generation.delete(sessionId);
    this.#inFlight.delete(sessionId);
  }

  #armStaleness(sessionId: string): void {
    if (this.#disposed.has(sessionId) || !this.options.schedule || !this.options.reconcile) return;
    this.#schedule(
      sessionId,
      () => void this.refresh(sessionId),
      this.options.staleAfterMs ?? 30_000,
    );
  }

  #cancelTimer(sessionId: string): void {
    const cancel = this.#timers.get(sessionId);
    this.#timers.delete(sessionId);
    cancel?.();
  }

  #schedule(sessionId: string, callback: () => void, delayMs: number, onCancel?: () => void): void {
    this.#cancelTimer(sessionId);
    let active = true;
    const cancelScheduled = this.options.schedule!(() => {
      // Cancellation cannot retract an already-dispatched callback. Slot
      // identity prevents it from consuming a newer observation's timer.
      if (!active || this.#timers.get(sessionId) !== cancel) return;
      active = false;
      this.#timers.delete(sessionId);
      callback();
    }, delayMs);
    const cancel = () => {
      if (!active) return;
      active = false;
      cancelScheduled();
      onCancel?.();
    };
    this.#timers.set(sessionId, cancel);
  }

  async #attempt(sessionId: string, generation: number, attempt: number): Promise<void> {
    if (this.#generation.get(sessionId) !== generation) return;
    // A foreground refresh must cancel the observed staleness timeout, not
    // merely forget its handle. Fired retry callbacks already consumed theirs.
    this.#cancelTimer(sessionId);
    const now = this.options.now?.() ?? new Date().toISOString();
    this.reconciling(sessionId, now);
    if (this.#generation.get(sessionId) !== generation) return;
    try {
      const observed = await this.options.reconcile?.(sessionId);
      if (observed !== true) throw new Error('AGENT_ACTIVITY_RECONCILE_NO_EVIDENCE');
      if (this.#generation.get(sessionId) === generation)
        this.reconciled(sessionId, this.options.now?.() ?? now);
    } catch (error) {
      if (this.#generation.get(sessionId) !== generation) return;
      const delays = this.options.retryDelaysMs ?? [1_000, 5_000, 15_000];
      if (
        attempt >=
        Math.min(this.options.maxReconcileAttempts ?? delays.length + 1, delays.length + 1)
      ) {
        const rpcCode =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          typeof error.code === 'number' &&
          Number.isSafeInteger(error.code)
            ? error.code
            : undefined;
        this.options.diagnostic?.(sessionId, 'reconcileExhausted', {
          attempt,
          ...(rpcCode !== undefined ? { rpcCode } : {}),
          // Fixed controller code only; arbitrary exception text stays private.
          ...(error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'AUTOPILOT_STATE_INVALID'
            ? { errorCode: 'AUTOPILOT_STATE_INVALID' as const }
            : {}),
        });
        this.disconnected(sessionId, this.options.now?.() ?? now);
        return;
      }
      // Keep the shared refresh pending until retry evidence or exhaustion.
      // Otherwise a caller treats the intermediate reconciling projection as
      // failure and can launch a new refresh that supersedes this retry.
      await new Promise<void>((resolve, reject) => {
        this.#schedule(
          sessionId,
          () => void this.#attempt(sessionId, generation, attempt + 1).then(resolve, reject),
          delays[attempt - 1]!,
          // Suspension, disposal, or newer live evidence retires this read.
          resolve,
        );
      });
    }
  }

  #qualify(
    sessionId: string,
    occurredAt: string,
    confidence: 'fresh' | 'reconciling' | 'stale',
    fact?: Pick<AgentActivityFact, 'kind'>,
  ): AgentActivitySnapshot {
    if (this.#disposed.has(sessionId)) return this.snapshot(sessionId, occurredAt);
    const current = this.snapshot(sessionId, occurredAt);
    const next = fact
      ? withActivityConfidence(
          projectAgentActivity(current, { sessionId, occurredAt, ...fact }),
          confidence,
        )
      : withActivityConfidence(current, confidence);
    if (next !== current) {
      this.#snapshots.set(sessionId, next);
      this.publish(next, occurredAt);
    }
    return next;
  }
}
