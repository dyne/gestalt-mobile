/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { registerGetHistory } from './endpoint.js';

describe('GET /api/sessions/:id/history', () => {
  it('restores bounded attention dialogue data from the durable audit without unrelated fields', async () => {
    const app = fastify();
    const attention = {
      reason: 'hardBlock',
      summary: 'The checkpoint step is missing.',
      requestedAction: 'Refresh the plan.',
      resumeCondition: 'externalStateChanged',
    };
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      read: async () => ({ turns: [], activeTurnId: null }),
      currentSequence: () => 1,
      autopilotAudit: () => ({
        truncated: false,
        events: [
          {
            sessionId: 's',
            sequence: 1,
            type: 'org-plan.attention-required',
            occurredAt: '2026-10-10T12:00:00Z',
            payload: {
              requestId: 'r',
              turnId: 't',
              requestedAt: '2026-10-10T12:00:00Z',
              payload: attention,
              unrelated: 'exclude',
            },
          },
        ],
      }),
    });
    const response = (await app.inject('/api/sessions/s/history')).json();
    expect(response.autopilotAudit[0].attention).toEqual({
      requestId: 'r',
      turnId: 't',
      requestedAt: '2026-10-10T12:00:00Z',
      attention,
    });
    expect(JSON.stringify(response)).not.toContain('exclude');
    await app.close();
  });
  it('reads a stopped persisted session through the supplied detached reader', async () => {
    const app = fastify();
    const read = vi.fn(async () => ({ turns: [], activeTurnId: null }));
    registerGetHistory(app, {
      find: () => ({ id: 's', threadId: 'thread-1', state: 'stopped' }) as never,
      read,
      currentSequence: () => 0,
    });
    expect((await app.inject('/api/sessions/s/history')).statusCode).toBe(200);
    expect(read).toHaveBeenCalledOnce();
    await app.close();
  });
  it('returns normalized canonical history', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      read: async () => ({
        turns: [
          {
            items: [{ id: 'a', type: 'agentMessage', text: 'hello', phase: 'final_answer' }],
            startedAt: 1_784_102_400,
            completedAt: 1_784_102_520,
          },
        ],
        activeTurnId: 'terminal-turn-1',
      }),
      currentSequence: () => 42,
    });
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s/history' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          id: 'a',
          kind: 'agent',
          text: 'hello',
          phase: 'final_answer',
          turnId: 'history-turn-0',
          occurredAt: 1_784_102_520_000,
        },
      ],
      turns: [
        {
          id: 'history-turn-0',
          items: [
            {
              id: 'a',
              kind: 'agent',
              text: 'hello',
              phase: 'final_answer',
              turnId: 'history-turn-0',
              occurredAt: 1_784_102_520_000,
            },
          ],
          startedAt: 1_784_102_400,
          completedAt: 1_784_102_520,
        },
      ],
      activeTurnId: 'terminal-turn-1',
      interactions: [],
      baseSequence: 42,
      currentSequence: 42,
    });
    await app.close();
  });
  it('returns the first prompt from a saved Kimi transcript', async () => {
    const app = fastify();
    const items = [
      { id: 'first', kind: 'user', text: 'First prompt' },
      { id: 'tool', kind: 'tool', name: 'read_file', status: 'unknown' },
      { id: 'answer', kind: 'agent', text: 'First answer', phase: 'final_answer' },
    ];
    registerGetHistory(app, {
      find: () => ({ id: 's', provider: 'kimi' }) as never,
      read: async () => ({
        turns: [{ items, startedAt: null, completedAt: null }],
        activeTurnId: null,
      }),
      currentSequence: () => 1,
    });
    try {
      const response = await app.inject('/api/sessions/s/history');
      expect(response.statusCode).toBe(200);
      const expected = items.map((item) => ({ ...item, turnId: 'history-turn-0' }));
      expect(response.json()).toMatchObject({
        items: expected,
        turns: [{ id: 'history-turn-0', items: expected }],
      });
    } finally {
      await app.close();
    }
  });

  it('restores only redacted durable autopilot audit records from the journal', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => 9,
      read: async () => ({ turns: [], activeTurnId: null }),
      autopilotAudit: (_id, limit) => {
        expect(limit).toBe(100);
        return [
          {
            sessionId: 's',
            sequence: 4,
            type: 'autopilot.continuation-scheduled',
            occurredAt: '2026-08-20T00:00:00.000Z',
            payload: { controlId: 'control-1', prompt: 'secret prompt' },
          },
          {
            sessionId: 's',
            sequence: 5,
            type: 'autopilot.updated',
            occurredAt: '2026-08-20T00:00:01.000Z',
            payload: { state: 'completed', environment: 'secret' },
          },
          {
            sessionId: 's',
            sequence: 6,
            type: 'org-plan.attention-resolved',
            occurredAt: '2026-08-20T00:00:02.000Z',
            payload: { outcome: 'failed', stack: 'secret' },
          },
          {
            sessionId: 's',
            sequence: 7,
            type: 'autopilot.updated',
            occurredAt: '2026-08-20T00:00:03.000Z',
            payload: { state: 'attentionRequired', reason: 'actionRateExceeded' },
          },
        ];
      },
    });
    const response = await app.inject('/api/sessions/s/history');
    expect(response.json().autopilotAudit).toEqual([
      {
        id: 'audit:5',
        label: 'Completed the supervised plan',
        occurredAt: Date.parse('2026-08-20T00:00:01.000Z'),
      },
      {
        id: 'audit:6',
        label: 'Attention resolution failed',
        occurredAt: Date.parse('2026-08-20T00:00:02.000Z'),
      },
      {
        id: 'audit:7',
        label: 'Automatic continuation stopped: too many automatic actions',
        occurredAt: Date.parse('2026-08-20T00:00:03.000Z'),
      },
    ]);
    expect(response.body).not.toContain('secret');
    await app.close();
  });

  it('restores safe activity missing from Codex history at the snapshot cut', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => 9,
      read: async () => ({ turns: [], activeTurnId: null }),
      activityHistory: (id, throughSequence) => {
        expect(id).toBe('s');
        expect(throughSequence).toBe(9);
        return [
          {
            sessionId: 's',
            sequence: 8,
            type: 'activity.updated',
            occurredAt: '2026-08-20T00:00:00.000Z',
            payload: {
              id: 'change-1',
              label: 'File change · completed',
              detail: 'src/app.ts',
              turnId: 'turn-1',
              actorTurnId: 'child-turn-1',
              changes: [{ path: 'src/app.ts', additions: 7, deletions: 2 }],
              environment: 'must not leak',
            },
          },
          {
            sessionId: 's',
            sequence: 9,
            type: 'session.updated',
            occurredAt: '2026-08-20T00:00:01.000Z',
            payload: { id: 'ignored' },
          },
          {
            sessionId: 's',
            sequence: 10,
            type: 'activity.updated',
            occurredAt: '2026-08-20T00:00:02.000Z',
            payload: {
              id: 'future-command',
              label: 'Command · completed',
              detail: 'must remain replayable',
            },
          },
        ];
      },
    });

    const response = await app.inject('/api/sessions/s/history');
    expect(response.json().activities).toEqual([
      {
        id: 'change-1',
        label: 'File change · completed',
        detail: 'src/app.ts',
        turnId: 'turn-1',
        actorTurnId: 'child-turn-1',
        occurredAt: Date.parse('2026-08-20T00:00:00.000Z'),
        changes: [{ path: 'src/app.ts', additions: 7, deletions: 2 }],
      },
    ]);
    expect(response.body).not.toContain('must not leak');
    await app.close();
  });

  it('marks a deliberately bounded audit tail as truncated without reading a journal body', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => 9,
      read: async () => ({ turns: [], activeTurnId: null }),
      autopilotAudit: (_id, limit) => {
        expect(limit).toBe(100);
        return {
          events: [
            {
              sessionId: 's',
              sequence: 9,
              type: 'autopilot.turn-failed',
              occurredAt: '2026-08-20T00:00:00.000Z',
              payload: { controlId: 'control-1', code: 'START_FAILED' },
            },
          ],
          truncated: true,
        };
      },
    });
    expect((await app.inject('/api/sessions/s/history')).json()).toMatchObject({
      autopilotAuditTruncated: true,
      autopilotAudit: [expect.objectContaining({ label: 'Automatic continuation failed' })],
    });
    await app.close();
  });

  it('takes the replay lower bound before the upstream history read', async () => {
    const app = fastify();
    let sequence = 7;
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => sequence,
      read: async () => {
        entered();
        await reading;
        return { turns: [], activeTurnId: null };
      },
    });
    const response = app.inject({ method: 'GET', url: '/api/sessions/s/history' });
    await readStarted;
    sequence = 8; // completion/event after read starts remains replayable (> baseSequence).
    release();
    expect((await response).json()).toMatchObject({ baseSequence: 7, currentSequence: 7 });
    await app.close();
  });

  it('returns pending then resolved safe interactions without answer content', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => 3,
      read: async () => ({ turns: [], activeTurnId: null }),
      interactions: () => [
        {
          requestId: 'pending',
          kind: 'quiz',
          turnId: 'turn-1',
          requestedAt: 't',
          resolvedAt: null,
          payload: { question: 'safe prompt' },
        },
        {
          requestId: 'resolved',
          kind: 'quiz',
          turnId: 'turn-1',
          requestedAt: 't',
          resolvedAt: 'u',
          outcome: 'answered',
        },
      ],
    });
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s/history' });
    expect(response.json().interactions).toEqual([
      {
        requestId: 'pending',
        kind: 'quiz',
        turnId: 'turn-1',
        requestedAt: 't',
        resolvedAt: null,
        payload: { question: 'safe prompt' },
      },
      {
        requestId: 'resolved',
        kind: 'quiz',
        turnId: 'turn-1',
        requestedAt: 't',
        resolvedAt: 'u',
        outcome: 'answered',
      },
    ]);
    expect(response.body).not.toContain('secret-native-answer');
    await app.close();
  });

  it('recovers a pruned journal from a complete snapshot while higher events remain replayable', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      currentSequence: () => 40,
      read: async () => ({
        turns: [
          {
            id: 'turn-1',
            items: [{ id: 'final', type: 'agentMessage', text: 'final', phase: 'final_answer' }],
            startedAt: 1,
            completedAt: 2,
          },
        ],
        activeTurnId: null,
      }),
      interactions: () => [
        {
          requestId: 'pending',
          kind: 'userInput',
          turnId: 'turn-1',
          requestedAt: 't',
          resolvedAt: null,
          payload: {},
        },
        {
          requestId: 'resolved',
          kind: 'quiz',
          turnId: 'turn-1',
          requestedAt: 't',
          resolvedAt: 'u',
          outcome: 'answered',
        },
      ],
    });
    const snapshot = (await app.inject({ method: 'GET', url: '/api/sessions/s/history' })).json();
    expect(snapshot).toMatchObject({
      baseSequence: 40,
      activeTurnId: null,
      turns: [{ id: 'turn-1', items: [{ id: 'final', text: 'final' }] }],
      interactions: [
        { requestId: 'pending', resolvedAt: null },
        { requestId: 'resolved', outcome: 'answered' },
      ],
    });
    const replayable = [
      {
        sequence: 41,
        type: 'interaction.resolved',
        payload: { requestId: 'resolved', turnId: 'turn-1', resolvedAt: 'u', outcome: 'answered' },
      },
    ];
    expect(replayable.filter((event) => event.sequence > snapshot.baseSequence)).toHaveLength(1);
    expect(JSON.stringify(replayable)).not.toContain('secret-native-answer');
    await app.close();
  });

  it('reports a recoverable diagnostic when the Codex process is absent', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      read: async () => {
        throw new Error('CODEX_SESSION_NOT_RUNNING');
      },
      currentSequence: () => 0,
    });
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s/history' });
    expect(response.statusCode).toBe(409);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({
      code: 'SESSION_HISTORY_UNAVAILABLE',
      retryable: true,
      detail: expect.stringContaining('GET /api/sessions/:id/history'),
    });
    await app.close();
  });

  it('reports a Codex history-read failure without leaking its raw error', async () => {
    const app = fastify();
    registerGetHistory(app, {
      find: () => ({ id: 's' }) as never,
      read: async () => {
        throw new Error('upstream detail that must not reach the browser');
      },
      currentSequence: () => 0,
    });
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s/history' });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      code: 'SESSION_HISTORY_READ_FAILED',
      retryable: true,
      detail: expect.stringContaining('GET /api/sessions/:id/history'),
    });
    expect(response.body).not.toContain('upstream detail');
    await app.close();
  });
});
