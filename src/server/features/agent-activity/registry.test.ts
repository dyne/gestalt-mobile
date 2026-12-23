/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { describe, expect, it, vi } from 'vitest';
import { AgentActivityRegistry } from './registry.js';
import { toAgentActivityDto } from './activity-dto.js';
const at = '2026-01-01T00:00:00.000Z';
describe('agent activity registry', () => {
  it('retains thread creation across later activity and roster refreshes', () => {
    const registry = new AgentActivityRegistry(vi.fn());
    registry.observe({
      sessionId: 's',
      occurredAt: at,
      kind: 'collaboration',
      childId: 'a',
      collaborationAction: 'spawn_agent',
    });
    expect(registry.snapshot('s', at).subagents[0]?.createdAt).toBe(at);
    const createdAt = '2025-12-31T23:59:59.000Z';
    registry.childrenReconciled('s', at, [{ id: 'a', createdAt }]);
    const snapshot = registry.childrenReconciled('s', '2026-01-02T00:00:00.000Z', [
      { id: 'a' },
      { id: 'b' },
    ]);
    expect(toAgentActivityDto(snapshot)).toMatchObject({
      subagents: [{ id: 'a', createdAt }, { id: 'b' }],
    });
    expect(snapshot.subagents[1]?.createdAt).toBeUndefined();
  });
  it('publishes progress as display-only without rearming reconciliation or invalidating observations', () => {
    const publish = vi.fn();
    const schedule = vi.fn(() => () => {});
    const registry = new AgentActivityRegistry(publish, { schedule, reconcile: async () => true });
    registry.childrenReconciled('s', at, [{ id: 'child', status: 'working' }]);
    const revision = registry.observationRevision('s');
    publish.mockClear();
    registry.observe({
      sessionId: 's',
      kind: 'progress',
      threadId: 'child',
      occurredAt: '2026-01-01T00:00:01.000Z',
      progressText: 'Checking focused tests.',
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[2]).toBe('progress');
    expect(schedule).not.toHaveBeenCalled();
    expect(registry.observationRevision('s')).toBe(revision);
    registry.dispose('s');
  });
  it('uses the durable root binding after startup replaces a provisional thread', () => {
    let threadId: string | null = null;
    const registry = new AgentActivityRegistry(() => {}, { rootThreadId: () => threadId });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'threadStarted', threadId: 'probe' });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'processExited' });
    threadId = 'root';
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnCompleted', threadId: 'root' });
    expect(registry.snapshot('s', at)).toMatchObject({
      rootThreadId: 'root',
      root: { state: 'idle', reason: 'turnCompleted' },
    });
    registry.observe({
      sessionId: 's',
      occurredAt: at,
      kind: 'threadStatus',
      threadId: 'probe',
      status: 'notLoaded',
    });
    expect(registry.snapshot('s', at).root.state).toBe('idle');
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted', threadId: 'root' });
    expect(registry.snapshot('s', at).root.state).toBe('working');
  });

  it('distinguishes controller-state rejection from RPC failures without exposing exception prose', async () => {
    const diagnostic = vi.fn();
    const registry = new AgentActivityRegistry(() => {}, {
      maxReconcileAttempts: 1,
      reconcile: async () => {
        throw Object.assign(new Error('private details'), { code: 'AUTOPILOT_STATE_INVALID' });
      },
      diagnostic,
    });
    await registry.refresh('s');
    expect(diagnostic).toHaveBeenCalledWith('s', 'reconcileExhausted', {
      attempt: 1,
      errorCode: 'AUTOPILOT_STATE_INVALID',
    });
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private');
    registry.dispose('s');
  });
  it('publishes only semantic changes and disposes session state', () => {
    const published: string[] = [];
    const registry = new AgentActivityRegistry((snapshot) => published.push(snapshot.root.state));
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    expect(published).toEqual(['working']);
    registry.dispose('s');
    expect(registry.snapshot('s', at).root.state).toBe('disconnected');
  });
  it('invalidates overlapping observation fences on every accepted child roster without inventing root progress', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnCompleted' });
    const fence = registry.observationRevision('s');
    registry.childrenReconciled('s', at, [{ id: 'existing', status: 'idle' }]);
    expect(registry.observationRevision('s')).toBeGreaterThan(fence);
    const accepted = registry.observationRevision('s');
    registry.childrenReconciled('s', at, [{ id: 'existing', status: 'idle' }]);
    expect(registry.observationRevision('s')).toBeGreaterThan(accepted);
    expect(registry.snapshot('s', at).root).toMatchObject({ state: 'idle', lastActivityAt: at });
    registry.dispose('s');
  });
  it('retains the last known snapshot while reconciling', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    expect(registry.reconciling('s', at)).toMatchObject({
      root: { state: 'working' },
      confidence: 'reconciling',
    });
  });
  it('uses an injected stale scheduler and never polls before an observed fact', async () => {
    let callback: (() => void) | undefined;
    const reconciled: string[] = [];
    const registry = new AgentActivityRegistry(() => {}, {
      now: () => at,
      schedule: (next) => {
        callback = next;
        return () => undefined;
      },
      reconcile: async (id) => {
        reconciled.push(id);
        return true;
      },
    });
    expect(callback).toBeUndefined();
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    callback?.();
    await Promise.resolve();
    expect(reconciled).toEqual(['s']);
    expect(registry.snapshot('s', at).confidence).toBe('fresh');
  });
  it('returns to fresh after reconciliation and retries failures before disconnecting', async () => {
    const callbacks: Array<() => void> = [];
    let calls = 0;
    const registry = new AgentActivityRegistry(() => {}, {
      now: () => at,
      schedule: (callback) => {
        callbacks.push(callback);
        return () => undefined;
      },
      maxReconcileAttempts: 2,
      reconcile: async () => {
        calls += 1;
        if (calls === 1) throw new Error('read failed');
        return true;
      },
    });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    callbacks.shift()?.();
    await Promise.resolve();
    callbacks.shift()?.();
    await Promise.resolve();
    expect(registry.snapshot('s', at).confidence).toBe('fresh');
    expect(calls).toBe(2);
  });
  it('cancels a stale attempt on process disconnect', () => {
    let cancelled = false;
    const registry = new AgentActivityRegistry(() => {}, {
      schedule: () => () => {
        cancelled = true;
      },
      reconcile: async () => true,
    });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    registry.disconnected('s', at);
    expect(cancelled).toBe(true);
  });
  it('atomically marks a disappeared reconciled child disconnected', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.childrenReconciled('s', at, [{ id: 'child', status: 'active' }]);
    const next = registry.childrenReconciled('s', '2026-01-01T00:00:01.000Z', []);
    expect(next.subagents).toMatchObject([{ id: 'child', state: 'disconnected' }]);
  });
  it('retains child identities as disconnected when the owning process exits', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.childrenReconciled('s', at, [{ id: 'child', status: 'active' }]);
    const exited = registry.disconnected('s', '2026-01-01T00:00:01.000Z');
    expect(exited).toMatchObject({
      confidence: 'stale',
      root: { state: 'disconnected' },
      subagents: [{ id: 'child', state: 'disconnected', reason: 'processExited' }],
      aggregateSubagents: 'disconnected',
    });
    expect(
      registry
        .childrenReconciled('s', '2026-01-01T00:00:02.000Z', [
          { id: 'recovered', status: 'active' },
        ])
        .subagents.find((child) => child.id === 'recovered'),
    ).toMatchObject({ id: 'recovered', state: 'working' });
  });
  it('publishes a metadata-only canonical identity update exactly once', () => {
    const publish = vi.fn();
    const registry = new AgentActivityRegistry(publish);
    registry.childrenReconciled('s', at, [{ id: 'child', status: 'idle' }]);
    registry.childrenReconciled('s', at, [
      { id: 'child', status: 'idle', taskPath: '/root/l2_g3' },
    ]);
    registry.childrenReconciled('s', at, [
      { id: 'child', status: 'idle', taskPath: '/root/l2_g3' },
    ]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(registry.snapshot('s', at).subagents).toMatchObject([
      { canonicalPosition: 'L2', continuationGeneration: 3 },
    ]);
  });
  it('keeps a completed canonical child visible and reopens it on follow-up', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.childrenReconciled('s', at, [{ id: 'child', status: 'idle', taskPath: '/root/l7' }]);
    const resumed = registry.observe({
      sessionId: 's',
      occurredAt: '2026-01-01T00:00:01.000Z',
      kind: 'collaboration',
      childId: 'child',
      childThreadId: 'child',
      childStatus: 'running',
      collaborationAction: 'resume_agent',
    });
    expect(resumed.subagents).toMatchObject([
      {
        id: 'child',
        canonicalTaskName: 'l7',
        canonicalPosition: 'L7',
        state: 'working',
      },
    ]);
    expect(resumed.subagents[0]).not.toHaveProperty('outcome');
  });
  it('fails closed for an unqualified child-list row', () => {
    const registry = new AgentActivityRegistry(() => {});
    const next = registry.childrenReconciled('s', at, [
      { id: 'child', status: 'notLoaded', qualified: false },
    ]);
    expect(next).toMatchObject({
      confidence: 'stale',
      subagents: [{ id: 'child', state: 'disconnected' }],
    });
  });
  it('projects canonical executor identity and owned process metadata without command output', () => {
    const registry = new AgentActivityRegistry(() => {});
    const next = registry.childrenReconciled('s', at, [
      {
        id: 'child',
        status: 'idle',
        taskPath: '/root/l4_g2',
        processes: [
          {
            processId: 'process-1',
            itemId: 'item-1',
            ownerThreadId: 'child',
            ownerTaskPath: '/root/l4_g2',
            ownership: 'executor',
            state: 'running',
            observedAt: at,
            elapsedMs: 5_000,
            cpuPercent: 99,
            rssBytes: 1_024,
            osPid: 42,
          },
        ],
      },
    ]);
    expect(next.subagents).toMatchObject([
      {
        id: 'child',
        state: 'idle',
        outcome: 'partial',
        taskPath: '/root/l4_g2',
        canonicalTaskName: 'l4',
        canonicalPosition: 'L4',
        continuationGeneration: 2,
        ownedProcesses: [
          {
            processId: 'process-1',
            ownerThreadId: 'child',
            rssBytes: 1_024,
          },
        ],
      },
    ]);
    expect(JSON.stringify(next)).not.toContain('command');
  });
  it('coalesces a refresh requested synchronously by a reconciliation observer', async () => {
    const reconcile = vi.fn(async () => true);
    let observedRefresh: Promise<void> | undefined;
    const registry = new AgentActivityRegistry(
      (snapshot) => {
        if (snapshot.confidence === 'reconciling') observedRefresh = registry.refresh('s');
      },
      { now: () => at, reconcile },
    );
    const refresh = registry.refresh('s');
    expect(observedRefresh).toBe(refresh);
    await refresh;
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(registry.snapshot('s', at).confidence).toBe('fresh');
  });

  it('coalesces concurrent manual refreshes per session', async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const registry = new AgentActivityRegistry(() => {}, {
      reconcile: async () => {
        calls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return true;
      },
    });
    const first = registry.refresh('s');
    const second = registry.refresh('s');
    expect(first).toBe(second);
    expect(calls).toBe(1);
    release?.();
    await first;
  });
  it('keeps refresh pending through a scheduled retry so its caller sees recovered evidence', async () => {
    const callbacks: Array<() => void> = [];
    const reconcile = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const registry = new AgentActivityRegistry(() => {}, {
      now: () => at,
      reconcile,
      retryDelaysMs: [1],
      schedule: (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    });
    let settled = false;
    const refresh = registry.refresh('s');
    void refresh.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    expect(settled).toBe(false);
    expect(registry.refresh('s')).toBe(refresh);
    callbacks.shift()!();
    await refresh;
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(registry.snapshot('s', at).confidence).toBe('fresh');
  });
  it('retires owned-process projections when an authoritative roster omits their child', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.observe({
      sessionId: 's',
      occurredAt: at,
      kind: 'collaboration',
      childId: 'historical',
      childThreadId: 'historical',
      childTaskPath: '/root/l4',
      childStatus: 'active',
      childOwnedProcesses: [
        {
          processId: 'stale',
          itemId: 'item',
          ownerThreadId: 'historical',
          ownerTaskPath: '/root/l4',
          ownership: 'executor',
          state: 'running',
          observedAt: at,
          elapsedMs: 1,
          cpuPercent: 0,
          rssBytes: 0,
        },
      ],
    });

    const reconciled = registry.childrenReconciled('s', '2026-01-01T00:00:01.000Z', []);

    expect(reconciled).toMatchObject({
      confidence: 'fresh',
      subagents: [{ id: 'historical', state: 'disconnected', ownedProcesses: [] }],
    });
  });
  it('emits one diagnostic after bounded retry exhaustion', async () => {
    const callbacks: Array<() => void> = [];
    const diagnostic = vi.fn();
    const registry = new AgentActivityRegistry(() => {}, {
      schedule: (callback) => {
        callbacks.push(callback);
        return () => undefined;
      },
      retryDelaysMs: [1],
      reconcile: async () => {
        throw Object.assign(new Error('private provider error text'), { code: -32601 });
      },
      diagnostic,
    });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    callbacks.shift()?.();
    await Promise.resolve();
    callbacks.shift()?.();
    await Promise.resolve();
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledWith('s', 'reconcileExhausted', {
      attempt: 2,
      rpcCode: -32601,
    });
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private');
  });
  it.each(['dispose', 'suspend', 'disconnected'] as const)(
    'cancels scheduled activity on %s lifecycle',
    (operation) => {
      let cancelled = 0;
      const registry = new AgentActivityRegistry(() => {}, {
        schedule: () => () => {
          cancelled += 1;
        },
        reconcile: async () => true,
      });
      registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
      if (operation === 'dispose') registry.dispose('s');
      else if (operation === 'suspend') registry.suspend('s');
      else registry.disconnected('s', at);
      expect(cancelled).toBeGreaterThan(0);
    },
  );
  it('suppresses late reconcile failure after disposal', async () => {
    let reject: (error: Error) => void = () => undefined;
    const diagnostic = vi.fn();
    const registry = new AgentActivityRegistry(() => {}, {
      diagnostic,
      reconcile: () =>
        new Promise<boolean>((_, fail) => {
          reject = fail;
        }),
    });
    const refresh = registry.refresh('s');
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
    registry.dispose('s');
    reject(new Error('late'));
    await refresh;
    expect(diagnostic).not.toHaveBeenCalled();
    expect(registry.snapshot('s', at).root.state).toBe('disconnected');
  });
  it('does not resurrect a disposed session from an already-dispatched stale callback', async () => {
    let callback: (() => void) | undefined;
    const publish = vi.fn();
    const reconcile = vi.fn(async () => true);
    const registry = new AgentActivityRegistry(publish, {
      now: () => at,
      schedule: (scheduled) => {
        callback = scheduled;
        return () => undefined;
      },
      reconcile,
    });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    publish.mockClear();

    registry.dispose('s');
    callback?.();
    await Promise.resolve();

    expect(reconcile).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(registry.snapshot('s', at).root.state).toBe('disconnected');
  });
  it('never marks a no-evidence reconciliation fresh', async () => {
    const callbacks: Array<() => void> = [];
    const registry = new AgentActivityRegistry(() => {}, {
      now: () => at,
      schedule: (callback) => {
        callbacks.push(callback);
        return () => undefined;
      },
      retryDelaysMs: [1],
      maxReconcileAttempts: 2,
      reconcile: async () => false,
    });
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    callbacks.shift()?.();
    await Promise.resolve();

    expect(registry.snapshot('s', at).confidence).toBe('reconciling');
    expect(callbacks).toHaveLength(1);
  });
  it('qualifies missing collaboration child metadata without stopping root work', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.observe({ sessionId: 's', occurredAt: at, kind: 'turnStarted' });
    const snapshot = registry.observe({
      sessionId: 's',
      occurredAt: '2026-01-01T00:00:01.000Z',
      kind: 'collaboration',
    });
    expect(snapshot).toMatchObject({
      root: { state: 'working', reason: 'missingCollaborationMetadata' },
      confidence: 'stale',
    });
  });
  it('recovers from disconnected on authoritative live activity', () => {
    const registry = new AgentActivityRegistry(() => {});
    registry.disconnected('s', at);
    const snapshot = registry.observe({
      sessionId: 's',
      occurredAt: '2026-01-01T00:00:01.000Z',
      kind: 'turnStarted',
    });
    expect(snapshot).toMatchObject({ root: { state: 'working' }, confidence: 'fresh' });
  });
  it('keeps newer live work when a prior reconcile finishes late', async () => {
    let release: (() => void) | undefined;
    const publish = vi.fn();
    const registry = new AgentActivityRegistry(publish, {
      now: () => at,
      reconcile: () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true);
        }),
    });
    const pending = registry.refresh('s');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    registry.observe({
      sessionId: 's',
      occurredAt: '2026-01-01T00:00:01.000Z',
      kind: 'turnStarted',
    });
    publish.mockClear();
    release!();
    await pending;
    expect(registry.snapshot('s', at).root.state).toBe('working');
    expect(publish).not.toHaveBeenCalled();
  });
  it('starts a fresh reconcile after process exit while an obsolete read is still pending', async () => {
    const release: Array<() => void> = [];
    const publish = vi.fn();
    let calls = 0;
    const registry = new AgentActivityRegistry(publish, {
      now: () => at,
      reconcile: () =>
        new Promise<boolean>((resolve) => {
          calls += 1;
          release.push(() => resolve(true));
        }),
    });
    const first = registry.refresh('s');
    await vi.waitFor(() => expect(calls).toBe(1));
    registry.disconnected('s', at);
    const second = registry.refresh('s');
    await vi.waitFor(() => expect(calls).toBe(2));
    registry.observe({
      sessionId: 's',
      occurredAt: '2026-01-01T00:00:01.000Z',
      kind: 'turnStarted',
    });
    release[1]!();
    await second;
    expect(registry.snapshot('s', at)).toMatchObject({
      confidence: 'fresh',
      root: { state: 'working' },
    });
    publish.mockClear();
    release[0]!();
    await first;
    expect(publish).not.toHaveBeenCalled();
  });
});
