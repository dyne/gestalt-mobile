/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createHash } from 'node:crypto';

// Generated objectives are stored verbatim. Linked objectives are comparison-only.
export function linkedGoalKey(objective: string): string {
  return 'sha256:' + createHash('sha256').update(objective).digest('hex');
}

export function matchesGoal(key: string, objective: unknown): boolean {
  return (
    typeof objective === 'string' &&
    (key.startsWith('sha256:') ? linkedGoalKey(objective) === key : objective === key)
  );
}

export function orgPlanGoal(path: string): string {
  return `Supervise the existing Org plan at ${JSON.stringify(path)} through terminal acceptance. Load $gestalt:org-plan and follow its supervised execution, evidence and review contracts. Resume from recorded state. Only while this plan goal is active, use references/codex-goal.md from that skill when bundled. When available check compact health on actionable wakes and reuse its revision. Keep one depth-one writer per L1 (l1, l2, ...) with assigned skills. Use org-plan role-settings for executor and terminal reviewer models and effort, plan before defaults. Reuse the writer across L2s and corrections. While it works with no pending decision, use a long supported same-turn wait_agent if available. After progress or timeout, recheck actionable changes and wait again only if the writer is still working and no decision is due, without nudging the writer or inspecting an unstable diff. Defer diff inspection until a stable handoff. Handle blockers, failures, user input and unknown or mixed events immediately. Never enable Autopilot as a goal-mode fallback. Use Context Mode for large results, reuse unchanged evidence and retrieve changed sections. Independently verify each L2 and review the full L1 and its tests. Batch findings into one correction request per round to the same executor. After acceptance have it commit scoped changes and record REVIEWED as directed. Confirm writer closure before the next L1. Respect attention, permissions, model policy and user pauses. In Mobile check goal status and use checkpoints. Codex continues after reports. In CLI use standalone supervision. Complete only after fresh final_review and terminal whole-plan acceptance.`;
}

type Selection = { threadId: string; path: string; identity: string };
type LinkableStatus = 'active' | 'paused' | 'blocked';
type Binding = { threadId: string; path: string; objective: string; status: string };
type Ports = {
  store: {
    binding(id: string): Binding | undefined;
    reserve(id: string, threadId: string, path: string, objective: string): boolean;
    status(id: string, status: string): void;
    link(id: string, key: string, status: LinkableStatus): void;
  };
  selection(id: string): Selection | null;
  admit(id: string, selection: Selection, enabled: boolean, linking: boolean): void;
  bind(id: string, identity: string, linking: boolean): void;
  update(
    id: string,
    selection: Selection,
    objective: string,
    status: 'active' | 'paused',
    automatic: boolean,
    admitted: () => boolean,
    link?: (objective: string, status: LinkableStatus) => void,
  ): Promise<string>;
  publish(id: string): void;
};

/** A repeated start signal can never resume a paused goal. Explicit controls are serialized per thread. */
export class PlanGoalSupervision {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly ports: Ports) {}
  async change(
    id: string,
    enabled: boolean,
    mode: 'manual' | 'automatic' | 'link' = 'manual',
  ): Promise<void> {
    const { store } = this.ports;
    const automatic = mode === 'automatic';
    const linking = mode === 'link';
    const binding = store.binding(id);
    if (linking && (!enabled || binding?.status !== 'conflict' || this.pending.has(id)))
      throw new Error('GOAL_UNAVAILABLE');
    if (automatic && enabled && binding) return;
    const selected = this.ports.selection(id);
    const selection = !enabled && binding ? { ...binding, identity: '' } : selected;
    if (
      !selection ||
      (binding && (binding.threadId !== selection.threadId || binding.path !== selection.path))
    )
      throw new Error('GOAL_UNAVAILABLE');
    this.ports.admit(id, selection, enabled, linking);
    const objective = binding?.objective ?? orgPlanGoal(selection.path);
    if (!store.reserve(id, selection.threadId, selection.path, objective) && automatic && enabled)
      return;
    const previous = this.pending.get(id);
    const operation = (async () => {
      await previous?.catch(() => {});
      try {
        this.ports.admit(id, selection, enabled, linking);
        if (enabled && !linking) this.ports.bind(id, selection.identity, false);
        const status = await this.ports.update(
          id,
          selection,
          store.binding(id)?.objective ?? objective,
          enabled ? 'active' : 'paused',
          automatic,
          () => {
            this.ports.admit(id, selection, enabled, linking);
            return true;
          },
          linking
            ? (existingObjective, currentStatus) => {
                if (store.binding(id)?.status !== 'conflict') throw new Error('GOAL_UNAVAILABLE');
                this.ports.bind(id, selection.identity, true);
                store.link(id, linkedGoalKey(existingObjective), currentStatus);
              }
            : undefined,
        );
        if (!linking) store.status(id, status);
      } catch (error) {
        if (linking) throw error;
        store.status(
          id,
          error instanceof Error && error.message === 'GOAL_CONFLICT' ? 'conflict' : 'unavailable',
        );
        throw error;
      } finally {
        this.notify(id);
      }
    })();
    this.pending.set(id, operation);
    try {
      await operation;
    } finally {
      if (this.pending.get(id) === operation) this.pending.delete(id);
    }
  }

  async pause(id: string): Promise<void> {
    const binding = this.ports.store.binding(id);
    if (
      binding &&
      (this.pending.has(id) || ['active', 'pending', 'unavailable'].includes(binding.status))
    )
      await this.change(id, false, 'automatic');
  }

  notify(id: string): void {
    this.ports.publish(id);
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.pending.values());
  }
}
