/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';

import { createAgentActivitySnapshot } from '../../agent-activity/model.js';
import type { AgentActivitySnapshot } from '../../agent-activity/model.js';
import type { SupervisedPlan } from '../../plans/domain/supervised-plan.js';
import { disabledAutopilot } from '../domain/autopilot-session.js';
import { startSupervisionProtocol } from '../domain/supervision-protocol.js';
import {
  AUTOPILOT_CONTINUATION_PROMPT,
  AUTOPILOT_EXECUTOR_CONTINUATION_PROMPT,
  AUTOPILOT_PROMPT_VERSION,
  autopilotExecutorLaunchPrompt,
  decideAutopilot,
  defaultAutopilotPolicy,
  executionComplete,
} from './policy.js';

const now = '2026-08-20T12:00:00.000Z';
const plan = (reviewStatus: 'REVIEWED' | 'UNREVIEWED' = 'UNREVIEWED'): SupervisedPlan => ({
  title: 'Plan',
  steps: [
    {
      id: 'l1',
      title: 'L1',
      level: 1,
      state: 'DONE',
      priority: 'A',
      reviewStatus,
      description: {},
      children: [
        {
          id: 'l2',
          title: 'L2',
          level: 2,
          state: 'DONE',
          priority: 'A',
          description: {},
          children: [],
        },
      ],
    },
  ],
  totalSteps: 2,
  doneSteps: 2,
  allDone: true,
  currentStepId: 'l1',
});

describe('autopilot policy', () => {
  it('continues a reopened milestone despite a completed later executor being unloaded', () => {
    const base = createAgentActivitySnapshot('s', now);
    const later = {
      id: 'later',
      taskPath: '/root/l2',
      canonicalPosition: 'L2',
      canonicalTaskName: 'l2',
      state: 'disconnected' as const,
      reason: 'processExited' as const,
      observedAt: now,
      lastActivityAt: now,
    };
    const input = {
      state: { ...disabledAutopilot('s', now), requestedEnabled: true },
      plan: {
        ...plan(),
        allDone: false,
        executionComplete: false,
        steps: [
          { ...plan().steps[0]!, state: 'WIP' as const },
          { ...plan('REVIEWED').steps[0]!, id: 'later' },
        ],
      },
      activity: {
        ...base,
        confidence: 'fresh' as const,
        root: { ...base.root, state: 'idle' as const },
        subagents: [later],
        aggregateSubagents: 'disconnected' as const,
      },
      hasPendingInteraction: false,
      now,
      policy: defaultAutopilotPolicy,
    };
    expect(decideAutopilot(input)).toMatchObject({ kind: 'scheduleContinuation' });
    for (const state of ['running', 'detached-active', 'exited-awaiting-result'] as const) {
      const ownedProcesses = [
        {
          processId: 'process',
          itemId: 'item',
          ownerThreadId: later.id,
          ownerTaskPath: later.taskPath,
          ownership: 'supervisor' as const,
          state,
          observedAt: now,
          elapsedMs: 0,
          cpuPercent: 0,
          rssBytes: 0,
        },
      ];
      expect(
        decideAutopilot({
          ...input,
          activity: { ...input.activity, subagents: [{ ...later, ownedProcesses }] },
        }),
      ).toMatchObject({
        kind: state === 'exited-awaiting-result' ? 'scheduleContinuation' : 'reconcile',
      });
    }
    expect(
      decideAutopilot({
        ...input,
        plan: {
          ...input.plan,
          steps: [input.plan.steps[0]!, { ...input.plan.steps[1]!, reviewStatus: 'UNREVIEWED' }],
        },
      }),
    ).toEqual({ kind: 'reconcile' });
    for (const state of ['working', 'awaitingHuman'] as const) {
      expect(
        decideAutopilot({
          ...input,
          activity: {
            ...input.activity,
            subagents: [{ ...later, state }],
            aggregateSubagents: state,
          },
        }),
      ).toEqual({ kind: 'observe' });
    }
    expect(decideAutopilot({ ...input, hasPendingInteraction: true })).toEqual({ kind: 'observe' });
    expect(
      decideAutopilot({ ...input, activity: { ...input.activity, confidence: 'stale' } }),
    ).toEqual({ kind: 'reconcile' });
  });
  it('continues an idle canonical executor despite an exited auxiliary helper', () => {
    const base = createAgentActivitySnapshot('s', now);
    const helper = {
      id: 'old-helper',
      taskPath: '/root/editorial_review',
      state: 'disconnected' as const,
      reason: 'processExited' as const,
      observedAt: now,
      lastActivityAt: now,
      ownedProcesses: [],
    };
    const activity: AgentActivitySnapshot = {
      ...base,
      confidence: 'fresh',
      root: { ...base.root, state: 'idle' },
      subagents: [
        helper,
        {
          id: 'previous-executor',
          taskPath: '/root/l1',
          canonicalPosition: 'L1',
          canonicalTaskName: 'l1',
          state: 'idle',
          reason: 'turnCompleted',
          observedAt: now,
          lastActivityAt: now,
        },
        {
          id: 'executor',
          taskPath: '/root/l2',
          canonicalPosition: 'L2',
          canonicalTaskName: 'l2',
          state: 'idle',
          reason: 'turnCompleted',
          observedAt: now,
          lastActivityAt: now,
        },
      ],
      aggregateSubagents: 'idle',
    };
    const input = {
      state: { ...disabledAutopilot('s', now), requestedEnabled: true },
      plan: {
        ...plan(),
        currentStepId: 'next',
        allDone: false,
        executionComplete: false,
        steps: [
          plan('REVIEWED').steps[0]!,
          { ...plan().steps[0]!, id: 'next', state: 'WIP' as const },
        ],
      },
      activity,
      hasPendingInteraction: false,
      now,
      policy: defaultAutopilotPolicy,
    };
    expect(decideAutopilot(input)).toMatchObject({ kind: 'scheduleContinuation' });
    expect(
      decideAutopilot({ ...input, activity: { ...activity, aggregateSubagents: 'disconnected' } }),
    ).toMatchObject({ kind: 'scheduleContinuation' });
    expect(decideAutopilot({ ...input, hasPendingInteraction: true })).toEqual({ kind: 'observe' });
    expect(decideAutopilot({ ...input, activity: { ...activity, confidence: 'stale' } })).toEqual({
      kind: 'reconcile',
    });
    for (const state of ['working', 'awaitingHuman'] as const) {
      expect(
        decideAutopilot({
          ...input,
          activity: {
            ...activity,
            subagents: [{ ...helper, state }, ...activity.subagents.slice(1)],
          },
        }),
      ).toEqual({ kind: 'observe' });
    }
    expect(
      decideAutopilot({
        ...input,
        activity: {
          ...activity,
          subagents: [{ ...helper, taskPath: undefined }, ...activity.subagents.slice(1)],
        },
      }),
    ).toEqual({ kind: 'reconcile' });
    for (const [state, ownership, expected] of [
      ['detached-active', 'supervisor', 'observe'],
      ['running', 'executor', 'reconcile'],
      ['exited-awaiting-result', 'executor', 'reconcile'],
      ['result-consumed', 'executor', 'scheduleContinuation'],
      ['terminated-for-budget', 'executor', 'scheduleContinuation'],
    ] as const) {
      expect(
        decideAutopilot({
          ...input,
          activity: {
            ...activity,
            subagents: [
              {
                ...helper,
                ownedProcesses: [
                  {
                    processId: 'owned-process',
                    itemId: 'item',
                    ownerThreadId: helper.id,
                    ownerTaskPath: helper.taskPath,
                    ownership,
                    state,
                    observedAt: now,
                    elapsedMs: 0,
                    cpuPercent: 0,
                    rssBytes: 0,
                  },
                ],
              },
              ...activity.subagents.slice(1),
            ],
          },
        }),
      ).toMatchObject({ kind: expected });
    }
  });
  it('retains safetyPaused when a late checkpoint final requests evaluation', () => {
    expect(
      decideAutopilot({
        state: {
          ...disabledAutopilot('s', now),
          state: 'safetyPaused',
          stopReason: 'safetyPaused',
        },
        plan: plan(),
        activity: null,
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'observe' });
  });
  it('allows a fresh canonical unloaded executor to resume while retaining freshness and interaction gates', () => {
    const base = createAgentActivitySnapshot('s', now);
    const activity: AgentActivitySnapshot = {
      ...base,
      confidence: 'fresh',
      root: { ...base.root, state: 'idle' },
      aggregateSubagents: 'disconnected',
      subagents: [
        {
          id: 'executor',
          threadId: 'executor',
          taskPath: '/root/l1',
          canonicalPosition: 'L1',
          canonicalTaskName: 'l1',
          state: 'disconnected',
          reason: 'processExited',
          observedAt: now,
          lastActivityAt: now,
        },
      ],
    };
    const input = {
      state: {
        ...disabledAutopilot('s', now),
        state: 'monitoring' as const,
        requestedEnabled: true,
      },
      plan: plan(),
      activity,
      hasPendingInteraction: false,
      now,
      policy: defaultAutopilotPolicy,
    };
    expect(decideAutopilot(input)).toMatchObject({ kind: 'scheduleContinuation' });
    expect(decideAutopilot({ ...input, hasPendingInteraction: true })).toEqual({ kind: 'observe' });
    expect(decideAutopilot({ ...input, activity: { ...activity, confidence: 'stale' } })).toEqual({
      kind: 'reconcile',
    });
    expect(
      decideAutopilot({
        ...input,
        activity: { ...activity, root: { ...activity.root, state: 'disconnected' } },
      }),
    ).toEqual({ kind: 'reconcile' });
    expect(
      decideAutopilot({ ...input, state: { ...input.state, requestedEnabled: false } }),
    ).toEqual({ kind: 'disable', reason: 'manualDisabled' });
    expect(
      decideAutopilot({
        ...input,
        activity: {
          ...activity,
          subagents: [{ ...activity.subagents[0]!, canonicalPosition: undefined }],
        },
      }),
    ).toEqual({ kind: 'reconcile' });
  });
  it('requires reviewed L1s for execution completion', () => {
    expect(executionComplete(plan())).toBe(false);
    expect(executionComplete(plan('REVIEWED'))).toBe(true);
  });
  it('reserves a terminal-review continuation after a checkpointed final L1', () => {
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
      checkpoints: {
        protocolVersion: 1 as const,
        planIdentity: 'plan',
        reportedL1Ids: ['l1'],
        acceptedKeys: ['accepted'],
        pendingTurnId: null,
        terminalReviewAccepted: false,
      },
    };
    expect(
      decideAutopilot({
        state,
        plan: plan('REVIEWED'),
        activity: createAgentActivitySnapshot('s', now),
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toMatchObject({ kind: 'scheduleContinuation' });
    expect(
      decideAutopilot({
        state: { ...state, checkpoints: { ...state.checkpoints, terminalReviewAccepted: true } },
        plan: plan('REVIEWED'),
        activity: createAgentActivitySnapshot('s', now),
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'complete' });
  });
  it('does not schedule when sensors are stale or an ordinary interaction is pending', () => {
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
    };
    expect(
      decideAutopilot({
        state,
        plan: {
          ...plan(),
          allDone: false,
          steps: [{ ...plan().steps[0]!, state: 'WIP', reviewStatus: 'UNREVIEWED' }],
        },
        activity: createAgentActivitySnapshot('s', now),
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'reconcile' });
    expect(
      decideAutopilot({
        state,
        plan: {
          ...plan(),
          allDone: false,
          steps: [{ ...plan().steps[0]!, state: 'WIP', reviewStatus: 'UNREVIEWED' }],
        },
        activity: null,
        hasPendingInteraction: true,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'observe' });
  });
  it('selects the next L1 when only completed historical executors are disconnected', () => {
    const base = createAgentActivitySnapshot('s', now);
    const incomplete: SupervisedPlan = {
      title: 'Plan',
      steps: Array.from({ length: 5 }, (_, index) => ({
        id: `l${index + 1}`,
        title: `L${index + 1}`,
        level: 1 as const,
        state: index < 4 ? ('DONE' as const) : ('TODO' as const),
        priority: 'A' as const,
        reviewStatus: index < 4 ? ('REVIEWED' as const) : ('UNREVIEWED' as const),
        description: {},
        children: [],
      })),
      totalSteps: 5,
      doneSteps: 4,
      allDone: false,
      executionComplete: false,
      currentStepId: 'l5',
    };
    const historical = [2, 3, 4].map((position) => ({
      id: `thread-l${position}`,
      threadId: `thread-l${position}`,
      taskPath: `/root/l${position}`,
      canonicalTaskName: `l${position}`,
      canonicalPosition: `L${position}`,
      continuationGeneration: 1,
      outcome: 'partial' as const,
      ownedProcesses: [
        {
          processId: `process-${position}`,
          itemId: `item-${position}`,
          ownerThreadId: `thread-l${position}`,
          ownerTaskPath: `/root/l${position}`,
          ownership: 'executor' as const,
          state: position === 3 ? ('running' as const) : ('exited-awaiting-result' as const),
          observedAt: '2026-08-19T12:00:00.000Z',
          elapsedMs: 86_400_000,
          cpuPercent: 0,
          rssBytes: 0,
        },
      ],
      state: 'disconnected' as const,
      reason: 'processExited' as const,
      observedAt: now,
      lastActivityAt: '2026-08-19T12:00:00.000Z',
    }));
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
    };
    const activity: AgentActivitySnapshot = {
      ...base,
      confidence: 'fresh',
      root: { ...base.root, state: 'idle', reason: 'turnCompleted' },
      subagents: historical,
      aggregateSubagents: 'disconnected',
    };
    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity,
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toMatchObject({ kind: 'scheduleContinuation' });

    const supervised = historical.map((child, index) =>
      index === 0
        ? {
            ...child,
            ownedProcesses: [
              {
                ...child.ownedProcesses[0]!,
                ownership: 'supervisor' as const,
                state: 'detached-active' as const,
              },
            ],
          }
        : child,
    );
    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity: { ...activity, subagents: supervised, aggregateSubagents: 'working' },
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toMatchObject({ kind: 'observe' });
  });
  it('keeps the only continuation prompt versioned and deterministic', () => {
    expect(AUTOPILOT_PROMPT_VERSION).toBe('v18');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'Refer to every L1 as L<a> and each nested L2 as L<a>.<b>',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('exact literal task_name l<a>');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'Never create an L2-specific task name or append a title',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'checkpoint call must be the last tool call of that root turn',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('Do not send a status-only response.');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'On this later Autopilot turn, resume the same executor after an L2 boundary',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'answer briefly, then perform the applicable continuation in the same turn',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('gestalt_autopilot_wait_lease');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('version 2');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'if no immediate supervision action is available, call gestalt_autopilot_wait_lease version 2 before polling agent or process status',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'accepted:false means no continuation was registered',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'all later milestone activity belongs to a new root turn',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'An accepted L1 always ends the root turn with a chat answer',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'never continue into the next L1 or emit post-acceptance documentation as commentary',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'launch exactly one fresh canonical executor for the next L1',
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toMatch(
      /GitHub app first.*read and write.*gh for event listening.*event watcher.*fallback: gh pr checks --watch --fail-fast/,
    );
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('one episode');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain('never rely on blocker prose as the signal');
    expect(AUTOPILOT_CONTINUATION_PROMPT).toContain(
      'include executorReplacement with the exact canonicalTaskName',
    );
    expect(AUTOPILOT_EXECUTOR_CONTINUATION_PROMPT).toContain('Whenever an L2 reaches DONE');
    expect(AUTOPILOT_EXECUTOR_CONTINUATION_PROMPT).toContain('prior turn ending did not complete');
  });
  it('passes a catalog-validated default to a legacy executor without changing an explicit plan choice', () => {
    const identity = {
      canonicalTaskName: 'l1',
      canonicalPosition: 'L1',
      generation: 1,
      taskName: 'l1',
    } as const;
    const fallback = { model: 'custom-model', reasoningEffort: 'high' };
    const validated = { policy: fallback, model: 'custom-model' };
    expect(autopilotExecutorLaunchPrompt(identity, undefined, validated)).toContain(
      'explicit model custom-model and reasoning_effort high',
    );
    const authored = {
      version: 1,
      model: 'authored-model',
      reasoningEffort: 'low',
      rationale: 'explicit',
      allowedFallbacks: [],
      escalationTrigger: 'evidence',
      necessity: null,
    } as const;
    const base = plan();
    const explicit = {
      ...base,
      modelPolicyVersion: 1 as const,
      steps: base.steps.map((step) => ({ ...step, modelPolicy: authored })),
    };
    expect(autopilotExecutorLaunchPrompt(identity, explicit, validated)).toContain(
      'explicit model authored-model and reasoning_effort low',
    );
  });
  it('uses a fresh physical task and explicit model handoff for a replacement executor', () => {
    const prompt = autopilotExecutorLaunchPrompt({
      canonicalTaskName: 'l7',
      canonicalPosition: 'L7',
      generation: 2,
      taskName: 'l7_g2',
    });
    expect(prompt).toContain('Launch task_name l7_g2 for canonical L7');
    expect(prompt).toContain('Use org-plan role-settings with the plan and L1 ID');
    expect(prompt).toContain('agent_type default, fork_turns none');
    expect(prompt).toContain('Resolve the selection against the runtime catalog');
    expect(prompt).toContain('This exact replacement generation 2 is durably authorized by Mobile');
    expect(prompt).toContain('do not infer another generation from this prompt or the roster');
    expect(prompt).toContain('the durable l7 slot may remain reserved');
    expect(prompt).toContain(
      'Do not reuse that task_name or treat a model change as replacement authorization',
    );
    expect(prompt).not.toContain('agent_type worker');
    expect(prompt).toContain('Transfer sole L7 ownership');
  });
  it('keeps the canonical task name for the first executor generation', () => {
    const prompt = autopilotExecutorLaunchPrompt({
      canonicalTaskName: 'l7',
      canonicalPosition: 'L7',
      generation: 1,
      taskName: 'l7',
    });
    expect(prompt).toContain('Launch task_name l7 for canonical L7');
    expect(prompt).toContain('Use org-plan role-settings with the plan and L1 ID');
    expect(prompt).not.toContain('replacement generation');
  });
  type ActivityChange = Partial<
    Pick<AgentActivitySnapshot, 'confidence' | 'aggregateSubagents'>
  > & { root?: Pick<AgentActivitySnapshot['root'], 'state'> };
  it.each([
    ['active root', { root: { state: 'working' } }, false, 'observe'],
    [
      'solo root awaiting a settled child',
      { root: { state: 'awaitingAgent' } },
      false,
      'scheduleContinuation',
    ],
    [
      'root awaiting an active child',
      { root: { state: 'awaitingAgent' }, aggregateSubagents: 'working' },
      false,
      'observe',
    ],
    [
      'root awaiting settled blocked children',
      { root: { state: 'awaitingAgent' }, aggregateSubagents: 'blocked' },
      false,
      'scheduleContinuation',
    ],
    ['awaiting child', { aggregateSubagents: 'awaitingAgent' }, false, 'observe'],
    ['working child', { aggregateSubagents: 'working' }, false, 'observe'],
    ['root awaiting human', { root: { state: 'awaitingHuman' } }, false, 'observe'],
    ['child awaiting human', { aggregateSubagents: 'awaitingHuman' }, false, 'observe'],
    ['pending interaction', {}, true, 'observe'],
    ['typed attention', {}, false, 'requestAttention'],
    ['stale sensor', { confidence: 'stale' }, false, 'reconcile'],
    ['healthy idle', {}, false, 'scheduleContinuation'],
    ['blocked root', { root: { state: 'blocked' } }, false, 'scheduleContinuation'],
    ['blocked child', { aggregateSubagents: 'blocked' }, false, 'scheduleContinuation'],
    ['disconnected root', { root: { state: 'disconnected' } }, false, 'reconcile'],
    ['disconnected child', { aggregateSubagents: 'disconnected' }, false, 'reconcile'],
  ] as ReadonlyArray<readonly [string, ActivityChange, boolean, string]>)(
    'decides safely for %s',
    (_name, change, pending, expected) => {
      const base = createAgentActivitySnapshot('s', now);
      const { root: rootChange, ...activityChange } = change;
      const activity: AgentActivitySnapshot = {
        ...base,
        confidence: 'fresh' as const,
        root: { ...base.root, state: 'idle' as const },
        ...activityChange,
        ...(rootChange ? { root: { ...base.root, state: rootChange.state } } : {}),
      };
      const incomplete = {
        ...plan(),
        executionComplete: false,
        allDone: false,
        steps: [{ ...plan().steps[0]!, state: 'WIP' as const }],
      };
      const state = {
        ...disabledAutopilot('s', now),
        state: 'monitoring' as const,
        requestedEnabled: true,
      };
      const result = decideAutopilot({
        state,
        plan: incomplete,
        activity,
        hasPendingInteraction: pending,
        hasActiveAttention: _name === 'typed attention',
        lastTurnOutcome: 'completed',
        now,
        policy: defaultAutopilotPolicy,
      });
      expect(result.kind).toBe(expected);
      expect(
        decideAutopilot({
          state,
          plan: incomplete,
          activity,
          hasPendingInteraction: pending,
          hasActiveAttention: _name === 'typed attention',
          lastTurnOutcome: 'completed',
          now,
          policy: defaultAutopilotPolicy,
        }),
      ).toEqual(result);
    },
  );
  it('names terminal and manual-disable decisions while partial loops remain scheduled', () => {
    const base = createAgentActivitySnapshot('s', now);
    const active: AgentActivitySnapshot = {
      ...base,
      confidence: 'fresh',
      root: { ...base.root, state: 'idle', lastActivityAt: now },
      aggregateSubagents: 'idle',
    };
    const incomplete = {
      ...plan(),
      executionComplete: false,
      allDone: false,
      steps: [{ ...plan().steps[0]!, state: 'WIP' as const }],
    };
    const enabled = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
    };
    expect(
      decideAutopilot({
        state: enabled,
        plan: incomplete,
        activity: {
          ...active,
          root: {
            ...active.root,
            observedAt: now,
            lastActivityAt: '2026-08-20T11:00:00.000Z',
          },
        },
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'scheduleContinuation', at: '2026-08-20T12:00:01.000Z' });
    expect(
      decideAutopilot({
        state: { ...enabled, requestedEnabled: false },
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'disable', reason: 'manualDisabled' });
    expect(
      decideAutopilot({
        state: enabled,
        plan: plan('REVIEWED'),
        activity: active,
        hasPendingInteraction: false,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'complete' });
    expect(
      decideAutopilot({
        state: { ...enabled, consecutiveNoProgress: defaultAutopilotPolicy.retryLimit },
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        lastTurnOutcome: 'failed',
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'scheduleContinuation', at: '2026-08-20T12:00:08.000Z' });
    expect(
      decideAutopilot({
        state: enabled,
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'scheduleContinuation', at: '2026-08-20T12:00:01.000Z' });
    expect(
      decideAutopilot({
        state: enabled,
        plan: incomplete,
        activity: { ...active, root: { ...active.root, state: 'working' } },
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'observe' });
    expect(
      decideAutopilot({
        state: {
          ...enabled,
          state: 'attentionRequired',
          requestedEnabled: false,
          stopReason: 'attentionRequired',
        },
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        hasActiveAttention: true,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'requestAttention', reason: 'attentionRequired' });
    expect(
      decideAutopilot({
        state: {
          ...enabled,
          state: 'attentionRequired',
          requestedEnabled: false,
          stopReason: 'startUnavailable',
        },
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        hasActiveAttention: true,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'requestAttention', reason: 'startUnavailable' });
  });

  it('pauses only after the bounded automatic-action cap is exceeded', () => {
    const active = {
      ...createAgentActivitySnapshot('s', now),
      confidence: 'fresh' as const,
      root: { ...createAgentActivitySnapshot('s', now).root, state: 'idle' as const },
      aggregateSubagents: 'idle' as const,
    };
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
    };
    const incomplete = {
      ...plan(),
      executionComplete: false,
      allDone: false,
      steps: [{ ...plan().steps[0]!, state: 'WIP' as const }],
    };
    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit,
        now,
        policy: defaultAutopilotPolicy,
      }).kind,
    ).toBe('scheduleContinuation');
    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit + 1,
        now,
        policy: defaultAutopilotPolicy,
      }),
    ).toEqual({ kind: 'safetyPause', reason: 'actionRateExceeded' });
  });

  it('does not apply the throughput cap when durable supervision observes semantic progress', () => {
    const active = {
      ...createAgentActivitySnapshot('s', now),
      confidence: 'fresh' as const,
      root: { ...createAgentActivitySnapshot('s', now).root, state: 'idle' as const },
      aggregateSubagents: 'idle' as const,
    };
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
      supervision: startSupervisionProtocol('before-progress'),
    };
    const incomplete = {
      ...plan(),
      executionComplete: false,
      allDone: false,
      steps: [{ ...plan().steps[0]!, state: 'WIP' as const }],
    };

    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit + 1,
        semanticProgressKey: 'after-l2-checkpoint',
        now,
        policy: defaultAutopilotPolicy,
      }).kind,
    ).toBe('scheduleContinuation');
  });

  it('grants the fresh semantic loop budget after progress resets supervision', () => {
    const active = {
      ...createAgentActivitySnapshot('s', now),
      confidence: 'fresh' as const,
      root: { ...createAgentActivitySnapshot('s', now).root, state: 'idle' as const },
      aggregateSubagents: 'idle' as const,
    };
    const state = {
      ...disabledAutopilot('s', now),
      state: 'monitoring' as const,
      requestedEnabled: true,
      supervision: startSupervisionProtocol('after-l2-checkpoint'),
    };
    const incomplete = {
      ...plan(),
      executionComplete: false,
      allDone: false,
      steps: [{ ...plan().steps[0]!, state: 'WIP' as const }],
    };

    expect(
      decideAutopilot({
        state,
        plan: incomplete,
        activity: active,
        hasPendingInteraction: false,
        automaticActionCount: defaultAutopilotPolicy.actionLimit + 1,
        semanticProgressKey: 'after-l2-checkpoint',
        now,
        policy: defaultAutopilotPolicy,
      }).kind,
    ).toBe('scheduleContinuation');
  });
});
