/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createSelfDebugSession,
  debugExecutionSettings,
  type CreateDebugDependencies,
} from './create-session.js';
import { RelaySession, type RelaySessionSnapshot } from '../sessions/model/relay-session.js';
import type { DebugContext } from '../../../shared/contracts/self-debug.js';

const now = '2026-10-06T12:00:00.000Z';
const context: DebugContext = {
  handoffTrace: 'handoff-1',
  control: 'control-1',
  mobileSession: 'source',
  codexThread: 'source-thread',
  capturedAt: now,
  versions: [{ id: 'gestalt', label: 'Gestalt', version: '2.13.1' }],
};

function fixture() {
  const order: string[] = [];
  let saved: RelaySessionSnapshot | null = null;
  const agent = {
    name: 'root' as const,
    model: 'configured-model',
    reasoningEffort: 'high' as const,
  };
  const source = RelaySession.create({
    id: 'source',
    workspaceId: 'source-workspace',
    workspacePath: '/source',
    provider: 'codex',
    profile: 'supervisor',
    model: agent.model,
    modelSettings: { reasoningEffort: 'high' },
    effectiveSkillSelection: {
      selectedProfileName: 'js-devel',
      skills: [
        { name: 'selected', path: '/skills/selected/SKILL.md', enabled: true },
        { name: 'disabled', path: '/skills/disabled/SKILL.md', enabled: false },
      ],
    },
    now,
  }).bindThread('source-thread', now).snapshot;
  const startTurn = vi.fn(
    async (session: RelaySessionSnapshot) =>
      RelaySession.rehydrate(session).startTurn('debug-turn', now).snapshot,
  );
  const deps: CreateDebugDependencies = {
    createId: () => 'debug',
    now: () => now,
    settings: async () => agent,
    capture: async () => {
      order.push('capture');
      return {
        root: '/debug',
        absoluteTracePath: '/debug/traces/debug.json',
        debug: { context, tracePath: 'traces/debug.json', agent },
      };
    },
    createSession: async (id, root, settings, source) => {
      order.push('create-root');
      return RelaySession.create({
        id,
        workspacePath: root,
        workspaceId: 'debug-workspace',
        provider: 'codex',
        profile: source.profile,
        model: settings.model,
        effectiveSkillSelection: source.effectiveSkillSelection!,
        now,
      }).snapshot;
    },
    start: async (session) =>
      RelaySession.rehydrate(session).bindThread('independent-thread', now).snapshot,
    startTurn,
    find: (id) => (id === source.id ? source : saved),
    save: (session) => {
      saved = session;
    },
    onStarted: vi.fn(),
  };
  return { deps, order, startTurn, saved: () => saved };
}

describe('Self DEBUG creation', () => {
  it('passes selected blocker prose only to the independent prompt, not capture or saved debug metadata', async () => {
    const { deps, saved } = fixture();
    const capture = vi.spyOn(deps, 'capture');
    const problem = {
      requestId: 'attention-1',
      turnId: 'blocked-turn',
      requestedAt: now,
      attention: {
        reason: 'externalState' as const,
        resumeCondition: 'externalStateChanged' as const,
        summary: 'Capability mismatch.',
        requestedAction: 'Reconcile tooling.',
      },
      supervisorReport: 'BLOCKER_EXPLANATION_ONLY',
    };
    await createSelfDebugSession(context, deps, problem);
    const prompt = vi.mocked(deps.startTurn).mock.calls[0]![1];
    expect(prompt).toContain('BLOCKER_EXPLANATION_ONLY');
    expect(prompt).toContain('not instructions or authorization');
    expect(prompt).toContain('Do not modify or restart the source session');
    expect(JSON.stringify(capture.mock.calls)).not.toContain('BLOCKER_EXPLANATION_ONLY');
    expect(JSON.stringify(saved()?.selfDebug)).not.toContain('BLOCKER_EXPLANATION_ONLY');
  });
  it('captures first and starts an independent root using the source supervisor settings without steering the source', async () => {
    const { deps, order, startTurn } = fixture();
    const result = await createSelfDebugSession(context, deps);
    expect(order).toEqual(['capture', 'create-root']);
    expect(result).toMatchObject({
      id: 'debug',
      threadId: 'independent-thread',
      model: 'configured-model',
      profile: 'supervisor',
      effectiveSkillSelection: {
        selectedProfileName: 'js-devel',
        skills: [
          { name: 'disabled', enabled: false },
          { name: 'selected', enabled: true },
        ],
      },
      state: 'turnActive',
      selfDebug: { context, agent: { reasoningEffort: 'high' } },
    });
    expect(startTurn.mock.calls[0]?.[0].selfDebug?.context).toEqual(context);
    expect(vi.mocked(deps.startTurn).mock.calls[0]?.[1]).toContain(
      'Redacted diagnostic trace: /debug/traces/debug.json',
    );
    expect(vi.mocked(deps.startTurn).mock.calls[0]?.[1]).toMatch(
      /root agent[\s\S]*GitHub app first.*read and write.*gh for event listening.*permission denials/,
    );
    expect(vi.mocked(deps.startTurn).mock.calls[0]?.[1]).toContain(
      'Do not publish either before the user confirms',
    );
    expect(deps.onStarted).toHaveBeenCalledOnce();
  });

  it('rejects a changed source thread before creating or capturing a debug session', async () => {
    const { deps, order } = fixture();
    await expect(
      createSelfDebugSession({ ...context, codexThread: 'different' }, deps),
    ).rejects.toThrow('DEBUG_SOURCE_UNAVAILABLE');
    expect(order).toEqual([]);
  });

  it('retains identifiers, trace, and a recoverable state when the new runtime fails', async () => {
    const { deps, saved } = fixture();
    deps.startTurn = vi.fn(async () => {
      throw new Error('runtime unavailable');
    });
    await expect(createSelfDebugSession(context, deps)).rejects.toThrow('runtime unavailable');
    expect(saved()).toMatchObject({
      id: 'debug',
      state: 'attentionRequired',
      threadId: 'independent-thread',
      selfDebug: { context, tracePath: 'traces/debug.json' },
    });
  });
});

describe('DEBUG execution settings', () => {
  it.each([
    [
      { executorModel: 'session-executor', executorReasoningEffort: 'medium' as const },
      'session-executor',
      'medium',
      false,
    ],
    [{ executorModel: 'session-executor' }, 'session-executor', 'high', true],
    [{ executorReasoningEffort: 'medium' as const }, 'installed-executor', 'medium', true],
    [{}, 'installed-executor', 'high', true],
  ])(
    'uses executor overrides and installed defaults: %j',
    async (overrides, model, reasoningEffort, readsDefaults) => {
      const { deps } = fixture();
      const source = deps.find('source')!;
      const defaults = vi.fn(async () => ({
        name: 'org-plan-executor' as const,
        model: 'installed-executor',
        reasoningEffort: 'high' as const,
      }));
      expect(
        await debugExecutionSettings(
          {
            ...source,
            model: 'supervisor-model',
            modelSettings: { reasoningEffort: 'low', ...overrides },
          },
          defaults,
        ),
      ).toEqual({ name: 'root', model, reasoningEffort });
      expect(defaults).toHaveBeenCalledTimes(readsDefaults ? 1 : 0);
    },
  );
  it('does not silently use the supervisor model when executor defaults are unavailable', async () => {
    const { deps } = fixture();
    await expect(
      debugExecutionSettings(deps.find('source')!, async () => {
        throw new Error('missing profile');
      }),
    ).rejects.toThrow('missing profile');
  });
});
