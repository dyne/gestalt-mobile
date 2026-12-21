/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { validHandoff, type Handoff } from '../../../../shared/contracts/org-plan-record.js';
import type { SupervisedPlan } from '../domain/supervised-plan.js';
import { totalThreadTokens, type ThreadTokenBreakdown } from './measurement-snapshot.js';

type Sample = { threadId: string; total: ThreadTokenBreakdown };
type Grant = { repository: string; branch: string };
type Attention = { session: string; id: string; reason: string; since: number };
type Milestone = {
  id: string;
  start: Sample | null;
  note?: Handoff;
  blockedMs: number;
  accepted?: { at: number; uncachedInput: number | null; output: number | null };
};
export type ContinuityState = {
  milestones: Milestone[];
  grants: Grant[];
  pending: Attention[];
};
export interface ContinuityStore {
  read(key: string): ContinuityState | undefined;
  write(key: string, state: ContinuityState): void;
}

function difference(start: Sample | null, end: Sample | null) {
  if (
    start &&
    end &&
    start.threadId === end.threadId &&
    totalThreadTokens(start.total) !== null &&
    totalThreadTokens(end.total) !== null
  ) {
    const input = end.total.inputTokens - start.total.inputTokens;
    const cached = end.total.cachedInputTokens - start.total.cachedInputTokens;
    const output = end.total.outputTokens - start.total.outputTokens;
    if (input >= cached && cached >= 0 && output >= 0)
      return { uncachedInput: input - cached, output };
  }
  return { uncachedInput: null, output: null };
}

/** Synchronous read/modify/write on the relay owner. The key survives root replacement. */
export class PlanContinuity {
  constructor(
    private store: ContinuityStore,
    private key: string,
    private plan: SupervisedPlan,
  ) {}
  private read(): ContinuityState {
    return this.store.read(this.key) ?? { milestones: [], pending: [], grants: [] };
  }
  private active(state: ContinuityState) {
    const step =
      this.plan.steps.find((s) => s.state === 'DONE' && s.reviewStatus === 'UNREVIEWED') ??
      this.plan.steps.find((s) => s.state === 'WIP');
    return state.milestones.find((m) => m.id === step?.id && !m.accepted);
  }
  observe(sample: Sample | null, at: number) {
    const state = this.read();
    let changed = false;
    for (const step of this.plan.steps) {
      const m = state.milestones.find((entry) => entry.id === step.id);
      if (step.state === 'DONE' && step.reviewStatus === 'REVIEWED') {
        if (m && !m.accepted) {
          m.accepted = { at, ...difference(m.start, sample) };
          m.start = null;
          changed = true;
        }
      } else if ((step.state === 'WIP' || step.state === 'DONE') && (!m || m.accepted)) {
        if (m) state.milestones.splice(state.milestones.indexOf(m), 1);
        state.milestones.push({
          id: step.id,
          start: step.state === 'WIP' ? sample : null,
          blockedMs: 0,
        });
        changed = true;
      }
    }
    if (changed) this.store.write(this.key, state);
  }
  record(value: unknown) {
    const state = this.read(),
      m = this.active(state);
    if (
      !m ||
      !validHandoff(value) ||
      value.l1Id !== m.id ||
      value.reviewRounds < (m.note?.reviewRounds ?? 0)
    )
      return false;
    m.note = value;
    this.store.write(this.key, state);
    return true;
  }
  block(session: string, id: string, reason: string, at: number) {
    const state = this.read();
    if (state.pending.some((p) => p.id === id && p.session === session)) return;
    state.pending.push({ session, id, reason, since: at });
    this.store.write(this.key, state);
  }
  resolve(session: string, id: string, at: number, guidance?: string) {
    const state = this.read();
    const i = state.pending.findIndex((p) => p.id === id && p.session === session);
    if (i < 0) return;
    const since = Math.min(...state.pending.map((p) => p.since));
    const [request] = state.pending.splice(i, 1);
    const current = this.active(state);
    if (current) current.blockedMs += Math.max(0, at - since);
    for (const p of state.pending) p.since = at;
    // Only a human response to a matching permission request can change a grant.
    const match =
      request.reason === 'permissionRequired' &&
      guidance
        ?.trim()
        .match(
          /^\/ci (allow|revoke) ([A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}) (verify\/[A-Za-z0-9][A-Za-z0-9._-]{0,100})$/,
        );
    if (
      match &&
      !match[2].includes('..') &&
      !match[3].includes('..') &&
      !/\.lock$|\.$/.test(match[3])
    ) {
      const repository = match[2].toLowerCase(),
        branch = match[3];
      state.grants = state.grants.filter((g) => g.repository !== repository || g.branch !== branch);
      if (match[1] === 'allow') state.grants.push({ repository, branch });
    }
    this.store.write(this.key, state);
  }
  snapshot(compact: boolean) {
    const state = this.read();
    const accepted = state.milestones
      .filter((m) => m.accepted)
      .sort((a, b) => a.accepted!.at - b.accepted!.at);
    return {
      githubVerification: state.grants,
      pending: state.pending.map(({ id, reason }) => ({ id, reason })),
      current: this.active(state)?.note ?? null,
      acceptedCount: accepted.length,
      accepted: (compact ? accepted.slice(-3) : accepted).map((m) => ({
        l1Id: m.id,
        title: this.plan.steps.find((s) => s.id === m.id)?.title.slice(0, 100),
        ...m.accepted,
        blockedMs: m.blockedMs,
        reviewRounds: m.note?.reviewRounds ?? null,
        evidence: m.note?.evidence ?? [],
      })),
    };
  }
}
