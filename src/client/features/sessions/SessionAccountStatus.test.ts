/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
/* @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionAccountChoice } from '../../../shared/contracts/session-account-choice.js';
import SessionAccountStatus from './SessionAccountStatus.svelte';
import { createSessionAccountStatusReader } from './session-account-status-reader.js';
afterEach(cleanup);
const choice = (label: string): SessionAccountChoice => ({
  available: true,
  defaultAccountRef: null,
  accounts: [],
  pinned: { label, managed: true },
  limited: false,
  episodeRef: null,
});
function delayed<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
it('fences a delayed previous revision after the newer identity is visible', async () => {
  const old = delayed<SessionAccountChoice | null>(),
    next = delayed<SessionAccountChoice | null>();
  const reader = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const onerror = vi.fn();
  const view = render(SessionAccountStatus, {
    reader,
    sessionId: 's',
    revision: 'old',
    onerror,
    onindependent: vi.fn(),
  });
  await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
  await view.rerender({ revision: 'new' });
  next.resolve(choice('New identity'));
  await screen.findByText('New identity');
  old.resolve(choice('Old identity'));
  await tick();
  expect(screen.queryByText('Old identity')).toBeNull();
  expect(screen.getByText('New identity')).toBeTruthy();
  expect(onerror).not.toHaveBeenCalled();
});
it('shares an admitted read through row retirement and remount without cancelling HTTP', async () => {
  const pending = delayed<Response>();
  let signal: AbortSignal | undefined;
  const fetcher = vi.fn((_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return pending.promise;
  });
  const reader = createSessionAccountStatusReader(fetcher as typeof fetch);
  const onerror = vi.fn(),
    onindependent = vi.fn();
  const props = { reader, sessionId: 's', revision: 'same', onerror, onindependent };
  const first = render(SessionAccountStatus, props);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  first.unmount();
  render(SessionAccountStatus, props);
  await tick();
  expect(signal?.aborted).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  pending.resolve(Response.json(choice('Current identity')));
  await screen.findByText('Current identity');
  expect(onerror).not.toHaveBeenCalled();
});
it('ignores a read failure after its row is retired', async () => {
  const pending = delayed<SessionAccountChoice | null>();
  const onerror = vi.fn();
  const view = render(SessionAccountStatus, {
    reader: () => pending.promise,
    sessionId: 's',
    onerror,
    onindependent: vi.fn(),
  });
  await tick();
  view.unmount();
  pending.reject(new Error('late read'));
  await tick();
  expect(onerror).not.toHaveBeenCalled();
});
