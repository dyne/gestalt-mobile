/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { HostStatusSnapshot } from '../../../shared/contracts/host-status.js';

type PollingOptions = {
  document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  onsnapshot: (snapshot: HostStatusSnapshot) => void;
  onerror: (error: unknown) => void;
  onpause: () => void;
  load?: (signal: AbortSignal) => Promise<HostStatusSnapshot>;
};

async function loadHostStatus(signal: AbortSignal): Promise<HostStatusSnapshot> {
  const response = await fetch('/api/configuration/host-status', { signal });
  if (!response.ok) throw new Error('HOST_STATUS_READ_FAILED');
  return (await response.json()) as HostStatusSnapshot;
}

export function startHostStatusPolling({
  document,
  onsnapshot,
  onerror,
  onpause,
  load = loadHostStatus,
}: PollingOptions): () => void {
  let interval: ReturnType<typeof setInterval> | undefined;
  let request: AbortController | undefined;

  async function refresh(): Promise<void> {
    if (request || document.visibilityState !== 'visible') return;
    const controller = new AbortController();
    request = controller;
    try {
      const snapshot = await load(controller.signal);
      if (request === controller && document.visibilityState === 'visible') onsnapshot(snapshot);
    } catch (error) {
      if (request === controller && document.visibilityState === 'visible') onerror(error);
    } finally {
      if (request === controller) request = undefined;
    }
  }

  function pause(): void {
    clearInterval(interval);
    interval = undefined;
    request?.abort();
    request = undefined;
    onpause();
  }

  function reconcileVisibility(): void {
    if (document.visibilityState !== 'visible') {
      pause();
    } else if (interval === undefined) {
      interval = setInterval(() => void refresh(), 15_000);
      void refresh();
    }
  }

  document.addEventListener('visibilitychange', reconcileVisibility);
  reconcileVisibility();
  return () => {
    document.removeEventListener('visibilitychange', reconcileVisibility);
    pause();
  };
}
