/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { it, expect, vi } from 'vitest';
import { WaitDeadlines, processWaitDecision } from './wait-deadlines.js';

it('ignores a queued callback from a cancelled timer, even when the lease is reused', () => {
  const callbacks: (() => void)[] = [];
  const find = vi.fn(() => null);
  const timers = new WaitDeadlines({
    schedule: (fn) => {
      callbacks.push(fn);
      return () => {};
    },
    now: () => '2026-01-01T00:00:00Z',
    find,
    expire: vi.fn(),
  });
  for (let i = 0; i < 2; i++) timers.arm('s', 'lease', '2026-01-01T00:00:01Z');
  callbacks[0]();
  expect(find).not.toHaveBeenCalled();
  callbacks[1]();
  expect(find).toHaveBeenCalledTimes(1);
});

it('binds process waits to the requested result', () => {
  const pending = vi.fn(() => true);
  const report = { runId: 'a', wakeConditions: ['processExited'] as const };
  expect(processWaitDecision(report, 'missing', pending)).toBe('reject');
  expect(processWaitDecision(report, 'completed', pending)).toBe('wake');
  expect(processWaitDecision(report, 'running', pending)).toBe('park');
  expect(
    processWaitDecision({ ...report, wakeConditions: ['planChanged'] }, 'running', pending),
  ).toBe('reject');
  expect(pending).not.toHaveBeenCalled();
  expect(
    processWaitDecision({ wakeConditions: ['processResultAvailable'] }, undefined, pending),
  ).toBe('wake');
});
