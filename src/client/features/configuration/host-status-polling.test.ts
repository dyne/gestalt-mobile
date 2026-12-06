/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostStatusSnapshot } from '../../../shared/contracts/host-status.js';
import { startHostStatusPolling } from './host-status-polling.js';

class Visibility extends EventTarget {
  constructor(public visibilityState: DocumentVisibilityState) {
    super();
  }

  change(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

const sample: HostStatusSnapshot = {
  observedAt: '2026-12-06T12:00:00.000Z',
  storage: {
    data: { path: '/relay', availableBytes: 0, totalBytes: 1024, percentFree: 0 },
    workspace: null,
  },
  load: { oneMinute: 0, fiveMinutes: null, fifteenMinutes: 0.1 },
  logicalCpuCount: 4,
};

function setup(state: DocumentVisibilityState, firstReading: Promise<HostStatusSnapshot>) {
  const document = new Visibility(state);
  const load = vi.fn<(signal: AbortSignal) => Promise<HostStatusSnapshot>>();
  load.mockReturnValueOnce(firstReading).mockResolvedValue(sample);
  const onsnapshot = vi.fn();
  const onerror = vi.fn();
  const onpause = vi.fn();
  const stop = startHostStatusPolling({ document, load, onsnapshot, onerror, onpause });
  return { document, load, onsnapshot, onerror, onpause, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('host status polling', () => {
  it('refreshes on open and every 15 seconds, with a single active request', async () => {
    const pending = Promise.withResolvers<HostStatusSnapshot>();
    const { load, onsnapshot, stop } = setup('visible', pending.promise);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve(sample);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(onsnapshot).toHaveBeenCalledWith(sample);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('aborts in the background and refreshes immediately on return, ignoring stale completion', async () => {
    const pending = Promise.withResolvers<HostStatusSnapshot>();
    const { document, load, onsnapshot, onerror, onpause, stop } = setup('hidden', pending.promise);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).not.toHaveBeenCalled();
    document.change('visible');
    const firstSignal = load.mock.calls[0][0];
    expect(load).toHaveBeenCalledTimes(1);
    document.change('hidden');
    expect(firstSignal.aborted).toBe(true);
    expect(onpause).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    document.change('visible');
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve({ ...sample, observedAt: '2026-12-06T11:00:00.000Z' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onsnapshot).toHaveBeenCalledExactlyOnceWith(sample);
    expect(onerror).not.toHaveBeenCalled();
    stop();
  });

  it('aborts on close, ignores an obsolete failure and detaches the visibility listener', async () => {
    const pending = Promise.withResolvers<HostStatusSnapshot>();
    const { document, load, onsnapshot, onerror, stop } = setup('visible', pending.promise);
    stop();
    expect(load.mock.calls[0][0].aborted).toBe(true);
    pending.reject(new Error('obsolete failure'));
    document.change('hidden');
    document.change('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onsnapshot).not.toHaveBeenCalled();
    expect(onerror).not.toHaveBeenCalled();
  });
});
