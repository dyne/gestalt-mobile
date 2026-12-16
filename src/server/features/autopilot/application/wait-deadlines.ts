/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AutopilotSession } from '../domain/autopilot-session.js';
import {
  consumeWaitDeadline,
  type ObservableWakeCondition,
} from '../domain/supervision-protocol.js';
import type { AutopilotAuditEvent } from './ports.js';

type WaitClock = {
  schedule(callback: () => void, delayMs: number): () => void;
  now(): string;
  find(id: string): AutopilotSession | null;
  expire(
    next: AutopilotSession,
    previous: AutopilotSession,
    event: AutopilotAuditEvent & { payload: Record<string, unknown> },
  ): void;
};

export function processWaitDecision(
  report: { runId?: string; wakeConditions: readonly ObservableWakeCondition[] },
  run: 'running' | 'completed' | 'missing' | undefined,
  pending: () => boolean | undefined,
) {
  const observesProcess = report.wakeConditions.some(
    (condition) => condition === 'processExited' || condition === 'processResultAvailable',
  );
  if (report.runId && (!observesProcess || !run || run === 'missing')) return 'reject';
  return observesProcess && (report.runId ? run === 'completed' : pending()) ? 'wake' : 'park';
}

/** Live timers only. Every wake rechecks the authoritative persisted lease. */
export class WaitDeadlines {
  private readonly timers = new Map<string, () => void>();
  constructor(private readonly deps: WaitClock) {}

  cancel(sessionId: string) {
    const cancel = this.timers.get(sessionId);
    this.timers.delete(sessionId);
    cancel?.();
  }

  arm(sessionId: string, leaseId: string, resumeAt: string) {
    this.cancel(sessionId);
    const fire = () => {
      // A late callback from a cancelled timer cannot consume its replacement.
      if (this.timers.get(sessionId) !== cancel) return;
      this.timers.delete(sessionId);
      const state = this.deps.find(sessionId);
      if (!state?.requestedEnabled || !state.supervision) return;
      const lease = state.supervision.waitLease;
      if (
        state.supervision.outcome !== 'parked' ||
        !lease ||
        lease.id !== leaseId ||
        lease.resumeAt !== resumeAt
      )
        return;
      const protocol = consumeWaitDeadline(state.supervision, leaseId, this.deps.now());
      if (protocol === state.supervision) {
        this.arm(sessionId, leaseId, resumeAt);
        return;
      }

      const observedAt = this.deps.now();
      this.deps.expire(
        {
          ...state,
          supervision: {
            ...protocol,
            wakeCause: {
              condition: 'deadline',
              leaseId,
              ...(lease.runId ? { runId: lease.runId } : {}),
            },
          },
          updatedAt: observedAt,
        },
        state,
        {
          sessionId,
          type: 'autopilot.wait-expired',
          occurredAt: observedAt,
          payload: {
            wakeReason: 'deadline',
            leaseId,
            ...(lease.runId ? { runId: lease.runId } : {}),
            reportId: state.supervision.lastReportId,
            resumeAt,
            observedAt,
          },
        },
      );
    };
    const stop = this.deps.schedule(
      fire,
      Math.max(0, Date.parse(resumeAt) - Date.parse(this.deps.now())),
    );
    const cancel = () => stop();
    this.timers.set(sessionId, cancel);
  }
}
