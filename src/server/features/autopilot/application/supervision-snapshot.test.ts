/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, it } from 'vitest';
import {
  compactSupervisionSnapshot,
  nativeGoalControl,
  SupervisionSnapshots,
} from './supervision-snapshot.js';
import { autopilotSnapshot, disabledAutopilot } from '../domain/autopilot-session.js';
import { createAgentActivitySnapshot, projectAgentActivity } from '../../agent-activity/model.js';
import type { SupervisedPlan } from '../../plans/domain/supervised-plan.js';
import { decodeAgentActivityFacts } from '../../../platform/codex/activity-facts.js';
import sender from '../../../platform/codex/fixtures/goal-wait-sender-v1.json' with { type: 'json' };

const input = () => ({
  autopilot: autopilotSnapshot(disabledAutopilot('s', '2026-10-28T00:00:00Z'), 3),
  plan: null,
  planIdentity: null,
  activity: createAgentActivitySnapshot('s', '2026-10-28T00:00:00Z'),
  pendingInteractions: 0,
  tests: { enabled: true, running: 0, unread: 0, runs: [], omitted: 0 },
  wait: null,
  binding: null,
  modelPolicy: null,
  launch: null,
});

it.each([
  ['conflict', '/goal link'],
  ['blocked', '/goal resume'],
  ['paused', '/goal resume'],
])('reports the recovery command for a %s goal without enabling a scheduler', (status, command) => {
  expect(nativeGoalControl(status)).toMatchObject({
    enabled: false,
    autopilotEnabled: false,
    next: expect.stringContaining(command),
  });
});

it.each(['active', 'paused'])('reports the native %s goal to the supervisor', (status) => {
  const original = input();
  const report = compactSupervisionSnapshot({
    ...original,
    autopilot: { ...original.autopilot, goalStatus: status },
  });
  expect(report.control).toMatchObject({
    driver: 'codexGoal',
    enabled: status === 'active',
    state: status,
    autopilotEnabled: false,
  });
});

it.each([false, true])(
  'preserves Autopilot (enabled=%s) and selects goal instructions only while active',
  (enabled) => {
    const original = input();
    const a = autopilotSnapshot(
      {
        ...disabledAutopilot('s', '2026-10-28T00:00:00Z'),
        requestedEnabled: enabled,
        state: enabled ? 'monitoring' : 'disabled',
      },
      3,
    );
    const legacy = compactSupervisionSnapshot({ ...original, autopilot: a });
    expect(legacy.control.enabled).toBe(enabled);
    expect(legacy.control).toStrictEqual({
      state: a.state,
      enabled: a.enabled,
      healthy: a.health.healthy,
      phase: a.health.phase,
      supervision: a.health.supervision,
      reason: a.reason ?? null,
      next: a.health.nextExpectedAction,
      pendingInteractions: 0,
    });
    const cache = new SupervisionSnapshots();
    let revision = cache.read('s', legacy).revision;
    for (const status of [
      'off',
      'pending',
      'active',
      'paused',
      'active',
      'blocked',
      'conflict',
      'budgetLimited',
      'usageLimited',
      'complete',
      'unavailable',
    ]) {
      const snapshot = compactSupervisionSnapshot({
        ...original,
        autopilot: { ...original.autopilot, goalStatus: status },
      });
      const result = cache.read('s', snapshot, revision);
      expect(result.changes?.control).toEqual(snapshot.control);
      expect(snapshot.control.next).toBe(nativeGoalControl(status).next);
      expect(snapshot.control.next.includes('references/codex-goal.md')).toBe(status === 'active');
      expect(snapshot.control).toMatchObject({ driver: 'codexGoal', autopilotEnabled: false });
      revision = result.revision;
    }
    expect(cache.read('s', legacy, revision).changes?.control).toEqual(legacy.control);
  },
);

it('advises an event wait only for a confirmed working goal executor and withdraws it on change', () => {
  const original = input();
  const worker = {
    id: 'writer',
    threadId: 'writer',
    canonicalPosition: 'L1',
    state: 'working',
    reason: 'turnActive',
    observedAt: 't',
    lastActivityAt: 't',
  } as const;
  const active = {
    ...original,
    binding: { status: 'ready', code: 'BINDING_MATCH' },
    activity: { ...original.activity, confidence: 'fresh', subagents: [worker] },
    autopilot: {
      ...original.autopilot,
      goalStatus: 'active',
      executor: {
        canonicalPosition: 'L1',
        canonicalTaskName: 'l1',
        taskPath: '/root/l1',
        threadId: 'writer',
        l1State: 'WIP',
        l2State: 'WIP',
        lastActivityAt: 't',
        ownedProcesses: [],
        outcome: 'partial',
        continuationGeneration: 1,
        continuationCount: 0,
      },
    },
  } as const;
  const cache = new SupervisionSnapshots();
  const working = compactSupervisionSnapshot(active);
  expect(working.control.next).toContain('wait_agent');
  expect(working.control.next).toContain('references/codex-goal.md');
  const first = cache.read('s', working);
  expect(cache.read('s', working, first.revision)).toEqual({
    revision: first.revision,
    unchanged: true,
  });
  // Progress reaches Mobile, but its text/clock is not a new supervision decision.
  for (let n = 0; n < 8; n++) {
    const progress = compactSupervisionSnapshot({
      ...active,
      activity: {
        ...active.activity,
        subagents: [
          {
            ...worker,
            latestProgress: { text: `Step ${n}`, occurredAt: `t-${n}` },
            lastActivityAt: `t-${n}`,
          },
        ],
      },
    });
    expect(cache.read('s', progress, first.revision)).toEqual({
      revision: first.revision,
      unchanged: true,
    });
  }
  // Progress cannot hide an actionable change while the writer remains active.
  const note = sender.visibleProgress.find((progress) => progress.id === 'p3')!.note;
  const updatedActivity = decodeAgentActivityFacts('s', '2026-10-28T00:00:01Z', {
    method: 'item/completed',
    params: {
      threadId: 'writer',
      item: { type: 'agentMessage', phase: 'commentary', text: note },
    },
  }).reduce(projectAgentActivity, active.activity);
  expect(updatedActivity.subagents[0]?.latestProgress?.text).toBe(note);
  expect(updatedActivity.subagents[0]?.state).toBe('working');
  const unreadResult = {
    ...active.tests,
    unread: 1,
    runs: [
      {
        runId: '00000000-0000-4000-8000-000000000001',
        suite: 'L2-completion',
        state: 'passed' as const,
        evidenceEligible: true,
      },
    ],
  };
  for (const actionable of [{ pendingInteractions: 1 }, { tests: unreadResult }]) {
    const snapshot = compactSupervisionSnapshot({
      ...active,
      ...actionable,
      activity: updatedActivity,
    });
    const delta = cache.read('s', snapshot, first.revision);
    expect(delta.changes?.control).toEqual(snapshot.control);
    expect(snapshot.control.next).not.toContain('wait_agent');
    expect(delta.changes?.activity).toBeUndefined();
    if ('tests' in actionable) {
      expect(delta.changes?.tests).toEqual(unreadResult);
      expect(cache.read('s', snapshot, delta.revision)).toMatchObject({ unchanged: true });
      expect(snapshot.tests.unread).toBe(1);
    } else {
      expect(delta.changes?.control).toMatchObject({ pendingInteractions: 1 });
    }
  }
  // A timeout has no state transition and grants no dispatch or replacement.
  expect(cache.read('s', compactSupervisionSnapshot(active), first.revision)).toMatchObject({
    unchanged: true,
  });
  const idle = compactSupervisionSnapshot({
    ...active,
    activity: {
      ...active.activity,
      subagents: [{ ...worker, state: 'idle', reason: 'turnCompleted' }],
    },
  });
  const change = cache.read('s', idle, first.revision);
  expect(change.changes?.control).toEqual(idle.control);
  expect(idle.control.next).not.toContain('wait_agent');
  for (const other of [
    { ...active, pendingInteractions: 1 },
    { ...active, tests: { ...active.tests, unread: 1 } },
    { ...active, binding: null },
    { ...active, activity: { ...active.activity, confidence: 'stale' as const } },
    { ...active, activity: { ...active.activity, subagents: [{ ...worker, threadId: 'other' }] } },
    { ...active, autopilot: { ...active.autopilot, goalStatus: 'paused' } },
    { ...active, autopilot: { ...active.autopilot, goalStatus: 'conflict' } },
    { ...active, autopilot: { ...active.autopilot, goalStatus: 'blocked' } },
    { ...active, autopilot: { ...active.autopilot, goalStatus: undefined } },
    {
      ...active,
      activity: {
        ...active.activity,
        subagents: [{ ...worker, state: 'blocked' as const, reason: 'agentError' as const }],
      },
    },
  ])
    expect(compactSupervisionSnapshot(other).control.next).not.toContain('wait_agent');

  // Completion before the first read, after a baseline, or across cache loss
  // stays observable. Reading a snapshot never consumes the completion.
  expect(new SupervisionSnapshots().read('s', idle).snapshot).toEqual(idle);
  expect(cache.read('s', idle, first.revision).changes?.activity).toEqual(idle.activity);
  expect(new SupervisionSnapshots().read('s', idle, first.revision)).toMatchObject({
    reset: true,
    snapshot: idle,
  });
  expect(working.control).toMatchObject({ driver: 'codexGoal', autopilotEnabled: false });
});

it('publishes a durable replacement identity as a compact delta without exposing its evidence', () => {
  const cache = new SupervisionSnapshots();
  const original = input();
  const first = cache.read('s', compactSupervisionSnapshot(original));
  const identity = {
    canonicalPosition: 'L3',
    canonicalTaskName: 'l3',
    taskName: 'l3_g2',
    generation: 2,
  };
  const next = cache.read(
    's',
    compactSupervisionSnapshot({ ...original, executorReplacement: identity }),
    first.revision,
  );
  expect(next.changes).toEqual({ executorReplacement: identity });
  expect(cache.read('s', compactSupervisionSnapshot(original), next.revision).changes).toEqual({
    executorReplacement: null,
  });
});

it('preserves suspension, unreviewed completion and denied execution admission', () => {
  const original = input();
  const plan: SupervisedPlan = {
    title: 'fixture',
    totalSteps: 1,
    doneSteps: 1,
    allDone: true,
    currentStepId: 'parent',
    steps: [
      {
        id: 'parent',
        title: 'fixture',
        level: 1,
        state: 'DONE',
        reviewStatus: 'UNREVIEWED',
        priority: 'A',
        description: {},
        children: [],
      },
    ],
  };
  const denied = compactSupervisionSnapshot({
    ...original,
    plan,
    autopilot: {
      ...original.autopilot,
      executionAdmission: {
        allowed: false,
        code: 'AUTOPILOT_MODEL_POLICY_UNAVAILABLE',
        reason: 'POLICY_PROJECTION_UNAVAILABLE',
        action: 'Repair policy',
      },
    },
  });
  expect(denied.plan?.complete).toBe(false);
  expect(denied.admission).toMatchObject({
    allowed: false,
    reason: 'POLICY_PROJECTION_UNAVAILABLE',
  });
  expect(
    compactSupervisionSnapshot({
      ...original,
      plan: { ...plan, steps: [{ ...plan.steps[0]!, state: 'SUSPENDED' }] },
    }).plan,
  ).toMatchObject({
    l1: null,
    complete: false,
    barrier: { id: 'parent', state: 'SUSPENDED' },
  });
});

it('invalidates the plan section for changed instructions but ignores measurement updates', () => {
  const original = input();
  const plan: SupervisedPlan = {
    title: 'fixture',
    currentStepId: 'parent',
    totalSteps: 1,
    doneSteps: 0,
    allDone: false,
    steps: [
      {
        id: 'parent',
        title: 'fixture',
        state: 'WIP',
        level: 1,
        priority: 'A',
        reviewStatus: 'UNREVIEWED',
        description: { goal: 'First goal' },
        children: [],
      },
    ],
  };
  const cache = new SupervisionSnapshots();
  const first = cache.read('s', compactSupervisionSnapshot({ ...original, plan }));
  const heartbeat = { ...plan, steps: [{ ...plan.steps[0]!, measurement: { tokensUsed: 1234 } }] };
  expect(
    cache.read('s', compactSupervisionSnapshot({ ...original, plan: heartbeat }), first.revision),
  ).toMatchObject({ unchanged: true });
  const changed = {
    ...plan,
    steps: [{ ...plan.steps[0]!, description: { goal: 'Revised goal' } }],
  };
  const response = cache.read(
    's',
    compactSupervisionSnapshot({ ...original, plan: changed }),
    first.revision,
  );
  expect(Object.keys(response.changes!)).toEqual(['plan']);
  expect(JSON.stringify(response)).not.toContain('Revised goal');
});

it('ignores heartbeat timestamps, returns a small unchanged response and only changed sections', () => {
  const cache = new SupervisionSnapshots();
  const original = input();
  const first = cache.read('s', compactSupervisionSnapshot(original));
  const later = structuredClone(original);
  later.autopilot = {
    ...later.autopilot,
    updatedAt: '2026-10-28T01:00:00Z',
    health: { ...later.autopilot.health, observedAt: '2026-10-28T01:00:00Z' },
  };
  const unchanged = cache.read('s', compactSupervisionSnapshot(later), first.revision);
  expect(unchanged).toEqual({ revision: first.revision, unchanged: true });
  expect(Buffer.byteLength(JSON.stringify(unchanged))).toBeLessThan(120);
  const changed = cache.read(
    's',
    compactSupervisionSnapshot({
      ...later,
      tests: {
        enabled: true,
        running: 1,
        unread: 0,
        omitted: 0,
        runs: [
          { runId: '00000000-0000-4000-8000-000000000001', suite: 'focused', state: 'running' },
        ],
      },
    }),
    first.revision,
  );
  expect(Object.keys(changed.changes!)).toEqual(['tests']);
  expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThan(400);
});

it('represents removals explicitly and falls back to a full view for unknown or evicted revisions', () => {
  const cache = new SupervisionSnapshots();
  const snapshot = compactSupervisionSnapshot(input());
  const first = cache.read('s', { ...snapshot, binding: { status: 'ready', code: 'BOUND' } });
  const removal = cache.read('s', snapshot, first.revision);
  expect(removal.changes).toEqual({ binding: null });
  expect(cache.read('another-session', snapshot, first.revision)).toMatchObject({
    reset: true,
    snapshot,
  });
  for (let pendingInteractions = 1; pendingInteractions < 12; pendingInteractions++) {
    cache.read('s', { ...snapshot, control: { ...snapshot.control, pendingInteractions } });
  }
  expect(cache.read('s', snapshot, first.revision)).toMatchObject({ reset: true, snapshot });
  expect(new SupervisionSnapshots().read('s', snapshot, first.revision)).toMatchObject({
    reset: true,
    snapshot,
  });
});

it('bounds roster output and excludes task prose, process histories and source paths', () => {
  const original = input();
  const snapshot = compactSupervisionSnapshot({
    ...original,
    activity: {
      ...original.activity,
      subagents: Array.from({ length: 100 }, (_, n) => ({
        id: `agent-${n}`,
        nickname: 'private prose',
        taskPath: '/private/workspace/task',
        state: 'idle' as const,
        reason: 'turnCompleted' as const,
        observedAt: 't',
        lastActivityAt: 't',
      })),
    },
  });
  expect(snapshot.activity).toMatchObject({ total: 100, omitted: 92 });
  expect(snapshot.activity.agents).toHaveLength(8);
  expect(JSON.stringify(snapshot)).not.toMatch(/private prose|private\/workspace|observedAt/);
  const reversed = compactSupervisionSnapshot({
    ...original,
    activity: {
      ...original.activity,
      subagents: Array.from({ length: 100 }, (_, n) => ({
        id: `agent-${99 - n}`,
        state: 'idle' as const,
        reason: 'turnCompleted' as const,
        observedAt: 'later',
        lastActivityAt: 'later',
      })),
    },
  });
  expect(reversed).toEqual(snapshot);
});
