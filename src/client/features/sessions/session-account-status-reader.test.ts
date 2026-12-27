/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, it, vi } from 'vitest';
import {
  createSessionAccountStatusReader,
  sessionAccountStatusRevision,
} from './session-account-status-reader.js';
import type { AutopilotSnapshot } from '../autopilot/contracts.js';

const value = {
  available: false,
  defaultAccountRef: null,
  accounts: [],
  pinned: null,
  limited: false,
  episodeRef: null,
};
function fixture() {
  const pending: { resolve: (value: Response) => void; signal: AbortSignal }[] = [];
  const fetcher = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        pending.push({ resolve, signal: init!.signal! });
      }),
  );
  return { pending, fetcher, read: createSessionAccountStatusReader(fetcher as typeof fetch) };
}
it('shares pending reads across remounts and coalesces revision bursts to one fresh follow-up', async () => {
  const f = fixture();
  const first = f.read('same', 'a');
  expect(f.read('same', 'a')).toBe(first);
  const next = f.read('same', 'b');
  for (let i = 0; i < 100; i++) expect(f.read('same', String(i))).toBe(next);
  await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
  expect(f.pending[0]!.signal.aborted).toBe(false);
  f.pending[0]!.resolve(Response.json(value));
  await expect(first).resolves.toEqual(value);
  await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(2));
  f.pending[1]!.resolve(Response.json(value));
  await expect(next).resolves.toEqual(value);
});
it('bounds roster fanout to four reads and never overlaps two reads for the same session', async () => {
  const f = fixture();
  const reads = Array.from({ length: 10 }, (_, i) => f.read(`session-${i}`, 'a'));
  await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(4));
  for (let i = 0; i < 10; i++) {
    await vi.waitFor(() => expect(f.pending.length).toBeGreaterThan(i));
    f.pending[i]!.resolve(Response.json(value));
    await reads[i];
    expect(f.fetcher.mock.calls.length - (i + 1)).toBeLessThanOrEqual(4);
  }
  await Promise.all(reads);
});
it('does not refresh pinned identity on timestamp-only roster or Autopilot heartbeats', () => {
  const session = { id: 's', state: 'ready', updatedAt: 'old' };
  const snapshot: AutopilotSnapshot = {
    state: 'monitoring',
    enabled: true,
    retry: { position: 0, limit: 2 },
    updatedAt: 'old',
  };
  const revision = sessionAccountStatusRevision(session, snapshot);
  expect(
    sessionAccountStatusRevision(
      { ...session, updatedAt: 'new' },
      { ...snapshot, updatedAt: 'new' },
    ),
  ).toBe(revision);
  expect(
    sessionAccountStatusRevision(session, {
      ...snapshot,
      providerFailure: { code: 'usageLimitExceeded' },
    }),
  ).not.toBe(revision);
  expect(sessionAccountStatusRevision({ ...session, activeTurnId: 'new-turn' }, snapshot)).not.toBe(
    revision,
  );
});
it('expires a stalled transport and permits a fresh read without retaining failed policy', async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('read deadline')));
          }),
      )
      .mockResolvedValueOnce(Response.json(value));
    const read = createSessionAccountStatusReader(fetcher as typeof fetch);
    const expired = expect(read('stalled', 'a')).rejects.toThrow('read deadline');
    await vi.advanceTimersByTimeAsync(15_000);
    await expired;
    await expect(read('stalled', 'a')).resolves.toEqual(value);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
