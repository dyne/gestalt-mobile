/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export function orgPlanGoal(path: string): string {
  return `Supervise the existing Org plan at ${JSON.stringify(path)} through terminal acceptance. Load $gestalt:org-plan and follow its supervised execution, evidence and review contracts. Resume from the recorded state. At each turn check the plan, live agents and owned processes. Keep one depth-one executor as sole writer per L1, named l1, l2 and so on, using its assigned skills. Resolve executor and terminal reviewer models and thinking depths with org-plan role-settings (plan first, then Gestalt defaults). Reuse that executor for its L2s and review corrections. Start the next fresh executor only after the previous writer stops. Independently verify each L2 and review the full L1 and its tests. On acceptance have the executor commit the scoped changes and record REVIEWED as the skill directs. Continue across milestone reports. Respect attention, permissions, model policy and user pauses. Report genuine blockers and the action needed. With Mobile, check the native goal status and use its checkpoint tools. Codex schedules the next root turn after each report. In the CLI, use the skill’s standalone supervision procedure. Complete the goal only after fresh final_review and terminal whole-plan acceptance.`;
}

type Selection = { threadId: string; path: string; identity: string };
type Binding = { threadId: string; path: string; objective: string; status: string };
type Ports = {
  store: {
    binding(id: string): Binding | undefined;
    reserve(id: string, threadId: string, path: string, objective: string): boolean;
    status(id: string, status: string): void;
  };
  selection(id: string): Selection | null;
  admit(id: string, selection: Selection, enabled: boolean): void;
  bind(id: string, identity: string): void;
  update(
    id: string,
    selection: Selection,
    objective: string,
    status: 'active' | 'paused',
    automatic: boolean,
    admitted: () => boolean,
  ): Promise<string>;
  publish(id: string): void;
};

/** A repeated start signal can never resume a paused goal. Explicit controls are serialized per thread. */
export class PlanGoalSupervision {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly ports: Ports) {}
  async change(id: string, enabled: boolean, automatic = false): Promise<void> {
    const { store } = this.ports;
    const binding = store.binding(id);
    if (automatic && enabled && binding) return;
    const selected = this.ports.selection(id);
    const selection = !enabled && binding ? { ...binding, identity: '' } : selected;
    if (
      !selection ||
      (binding && (binding.threadId !== selection.threadId || binding.path !== selection.path))
    )
      throw new Error('GOAL_UNAVAILABLE');
    this.ports.admit(id, selection, enabled);
    const objective = binding?.objective ?? orgPlanGoal(selection.path);
    if (!store.reserve(id, selection.threadId, selection.path, objective) && automatic && enabled)
      return;
    const previous = this.pending.get(id);
    const operation = (async () => {
      await previous?.catch(() => {});
      try {
        this.ports.admit(id, selection, enabled);
        if (enabled) this.ports.bind(id, selection.identity);
        const status = await this.ports.update(
          id,
          selection,
          objective,
          enabled ? 'active' : 'paused',
          automatic,
          () => {
            this.ports.admit(id, selection, enabled);
            return true;
          },
        );
        store.status(id, status);
      } catch (error) {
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
      await this.change(id, false, true);
  }

  notify(id: string): void {
    this.ports.publish(id);
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.pending.values());
  }
}
