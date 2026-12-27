/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodexAllowanceReader,
  decodeCodexAllowance,
  decodeWeeklyResetCandidate,
} from './codex-allowance.js';
import type { RelaySessionSnapshot } from '../../features/sessions/model/relay-session.js';

const weekly = { windowDurationMins: 10_080, usedPercent: 37, resetsAt: 1_800_000_000 };
const response = {
  rateLimits: { secondary: weekly },
  rateLimitResetCredits: { availableCount: 3, credits: [] },
};
afterEach(() => vi.useRealTimers());

it('requires exact weekly exhaustion, a future reset and a usable Codex credit', () => {
  const now = (weekly.resetsAt - 600) * 1000;
  const credit = { id: 'private-credit', status: 'available', resetType: 'codexRateLimits' };
  const credits = { availableCount: 1, credits: [credit] };
  const depleted = { ...weekly, usedPercent: 100 };
  const complete = { rateLimits: { secondary: depleted }, rateLimitResetCredits: credits };
  expect(decodeWeeklyResetCandidate(complete, now)).toEqual({
    creditId: credit.id,
    weeklyResetsAt: weekly.resetsAt,
  });
  for (const value of [
    { ...complete, rateLimits: { primary: { ...depleted, windowDurationMins: 300 } } },
    { ...complete, rateLimits: { secondary: { ...weekly, usedPercent: 99.9 } } },
    { ...complete, rateLimits: { secondary: { ...depleted, resetsAt: now / 1000 + 60 } } },
    { ...complete, rateLimits: { ...complete.rateLimits, spendControlReached: true } },
    {
      ...complete,
      rateLimits: {
        ...complete.rateLimits,
        rateLimitReachedType: 'workspace_member_usage_limit_reached',
      },
    },
    { ...complete, rateLimitResetCredits: { ...credits, availableCount: 0 } },
    {
      ...complete,
      rateLimitResetCredits: { ...credits, credits: [{ ...credit, status: 'redeeming' }] },
    },
    {
      ...complete,
      rateLimitResetCredits: { ...credits, credits: [{ ...credit, expiresAt: now / 1000 }] },
    },
    { ...complete, rateLimitResetCredits: { ...credits, credits: [] } },
  ])
    expect(decodeWeeklyResetCandidate(value, now)).toBeNull();
  expect(JSON.stringify(decodeCodexAllowance(complete))).not.toContain(credit.id);
});

it('prefers the earliest usable expiration over provider order and undated credits', () => {
  const nowSeconds = weekly.resetsAt - 600;
  const available = { status: 'available', resetType: 'codexRateLimits' };
  const credits = [
    { ...available, id: 'undated' },
    { ...available, id: 'later', expiresAt: nowSeconds + 300 },
    { ...available, id: 'too-soon', expiresAt: nowSeconds + 10 },
    { ...available, id: 'earliest-usable', expiresAt: nowSeconds + 30 },
    { ...available, id: 'equal-expiration', expiresAt: nowSeconds + 30 },
    { ...available, id: 'expired', expiresAt: nowSeconds - 1 },
  ];
  const depleted = {
    rateLimits: { secondary: { ...weekly, usedPercent: 100 } },
    rateLimitResetCredits: { availableCount: credits.length, credits },
  };
  expect(decodeWeeklyResetCandidate(depleted, nowSeconds * 1000)).toEqual({
    creditId: 'earliest-usable',
    weeklyResetsAt: weekly.resetsAt,
  });
});

describe('Codex allowance', () => {
  it('bounds a private usage read and discards a late result after timeout', async () => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<ReturnType<typeof decodeCodexAllowance>>();
    const value = { weeklyRemainingPercent: 90, weeklyResetsAt: null, resetsAvailable: 1 };
    const read = vi
      .fn()
      .mockImplementationOnce(() => held.promise)
      .mockResolvedValue(value);
    const reader = new CodexAllowanceReader('/workspace', vi.fn(), 100, undefined, async () => ({
      key: 'a:1',
      read,
      assertCurrent: async () => {},
    }));
    const session = { id: 'a' } as RelaySessionSnapshot;
    const pending = reader.read(session);
    const rejected = expect(pending).rejects.toThrow('CODEX_ALLOWANCE_UNAVAILABLE');
    try {
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(await reader.read(session)).toEqual(value);
      held.resolve({ ...value, weeklyRemainingPercent: 0 });
      await held.promise;
      expect(await reader.read(session)).toEqual(value);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      held.resolve(value);
      await pending.catch(() => undefined);
    }
  });

  it('partitions pending and cached reads by verified principal/generation and rejects late refresh results', async () => {
    const held = Promise.withResolvers<ReturnType<typeof decodeCodexAllowance>>();
    const generations = new Map([
      ['a', 1],
      ['b', 1],
    ]);
    const exhausted = { weeklyRemainingPercent: 0, weeklyResetsAt: null, resetsAvailable: 0 };
    const healthy = { ...exhausted, weeklyRemainingPercent: 85 };
    const reads = vi.fn(async (id: string, generation: number) =>
      id === 'a' && generation === 1 ? held.promise : healthy,
    );
    const reader = new CodexAllowanceReader(
      '/workspace',
      vi.fn(),
      1000,
      undefined,
      async (session) => {
        const generation = generations.get(session.id)!;
        return {
          key: `${session.id}:${generation}`,
          read: () => reads(session.id, generation),
          assertCurrent: async () => {
            if (generations.get(session.id) !== generation) throw new Error('CREDENTIAL_STALE');
          },
        };
      },
    );
    const a = { id: 'a' } as RelaySessionSnapshot;
    const b = { id: 'b' } as RelaySessionSnapshot;
    const old = reader.read(a);
    const rejected = expect(old).rejects.toThrow('CREDENTIAL_STALE');
    try {
      await vi.waitFor(() => expect(reads).toHaveBeenCalledWith('a', 1));
      expect(await Promise.all([reader.read(b), reader.read(b)])).toEqual([healthy, healthy]);
      expect(reads.mock.calls.filter(([id]) => id === 'b')).toHaveLength(1);
      generations.set('a', 2);
      expect(await reader.read(a)).toEqual(healthy);
      held.resolve(exhausted);
      await rejected;
      expect(await reader.read(a)).toEqual(healthy);
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      held.resolve(exhausted);
      await old.catch(() => undefined);
    }
  });

  it('invalidates pending reads without letting their cleanup erase a fresh read', async () => {
    const held = Promise.withResolvers<unknown>();
    const request = vi.fn(async (method: string) => (method === 'initialize' ? {} : held.promise));
    const reader = new CodexAllowanceReader('/workspace', () => ({
      rpc: { request },
      close: vi.fn(),
    }));
    const old = reader.read();
    const rejected = expect(old).rejects.toThrow('CODEX_ALLOWANCE_UNAVAILABLE');
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('account/rateLimits/read', {}));
      reader.invalidate();
      request.mockResolvedValue(response);
      expect((await reader.read()).weeklyRemainingPercent).toBe(63);
      held.resolve(response);
      await rejected;
      await reader.read();
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      held.resolve(response);
      await old.catch(() => undefined);
    }
  });

  it('reads the weekly window by duration and uses the authoritative reset count', () => {
    expect(decodeCodexAllowance(response)).toEqual({
      weeklyRemainingPercent: 63,
      weeklyResetsAt: weekly.resetsAt,
      resetsAvailable: 3,
    });
    expect(decodeCodexAllowance({ rateLimits: { primary: weekly } }).weeklyRemainingPercent).toBe(
      63,
    );
  });
  it('prefers the Codex bucket over a different metered bucket', () => {
    expect(
      decodeCodexAllowance({ rateLimits: { limitId: 'codex_other', primary: weekly } })
        .weeklyRemainingPercent,
    ).toBeNull();
    expect(
      decodeCodexAllowance({
        ...response,
        rateLimitsByLimitId: { codex: { primary: { ...weekly, usedPercent: 100 } } },
      }).weeklyRemainingPercent,
    ).toBe(0);
  });
  it.each([
    null,
    {},
    { rateLimits: { secondary: { windowDurationMins: 300, usedPercent: 20 } } },
    {
      rateLimits: { secondary: { ...weekly, usedPercent: '37' } },
      rateLimitResetCredits: { availableCount: -1 },
    },
  ])('does not invent counters for unavailable or malformed data', (value) => {
    expect(decodeCodexAllowance(value)).toEqual({
      weeklyRemainingPercent: null,
      weeklyResetsAt: null,
      resetsAvailable: null,
    });
  });
  it('preserves zero credits and clamps a depleted allowance', () => {
    expect(
      decodeCodexAllowance({
        rateLimits: { primary: { ...weekly, usedPercent: 110, resetsAt: 'invalid' } },
        rateLimitResetCredits: { availableCount: 0 },
      }),
    ).toEqual({ weeklyRemainingPercent: 0, weeklyResetsAt: null, resetsAvailable: 0 });
  });
  it('shares concurrent reads, caches briefly, closes the reader and only calls read APIs', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (method: string) => (method === 'initialize' ? {} : response));
    const close = vi.fn();
    const launch = vi.fn(() => ({ rpc: { request }, close }));
    const reader = new CodexAllowanceReader('/workspace', launch);
    const values = await Promise.all([reader.read(), reader.read()]);
    expect(values[0]).toEqual(values[1]);
    await reader.read();
    expect(launch).toHaveBeenCalledOnce();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      'initialize',
      'account/rateLimits/read',
    ]);
    expect(close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_001);
    await reader.read();
    expect(launch).toHaveBeenCalledTimes(2);
  });
  it('closes timed-out readers and allows a subsequent attempt', async () => {
    vi.useFakeTimers();
    const request = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(response);
    const close = vi.fn();
    const reader = new CodexAllowanceReader('/workspace', () => ({ rpc: { request }, close }), 100);
    const failed = expect(reader.read()).rejects.toThrow('CODEX_ALLOWANCE_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(close).toHaveBeenCalledOnce();
    expect((await reader.read()).weeklyRemainingPercent).toBe(63);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
