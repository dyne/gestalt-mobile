/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Worker } from 'node:worker_threads';
import type { RelayCompactionResult } from '../../../shared/contracts/tmp-cleanup.js';

export function compactRelayDatabase(
  file: string,
  options: { apply: boolean; automatic?: boolean },
): Promise<RelayCompactionResult> {
  const script = import.meta.url.endsWith('.ts')
    ? './relay-database-compaction-worker.ts'
    : './relay-database-compaction-worker.js';
  return new Promise<RelayCompactionResult>((resolve) => {
    const worker = new Worker(new URL(script, import.meta.url), {
      workerData: { file, ...options },
    });
    worker.once('message', resolve);
    worker.once('error', () => resolve({ status: 'unavailable', bytes: 0 }));
    worker.once('exit', () => resolve({ status: 'unavailable', bytes: 0 }));
  }).catch(() => ({ status: 'unavailable', bytes: 0 }));
}

const automaticDelay = 10_000;
const automaticInterval = 5 * 60_000;

export class RelayDatabaseMaintenance {
  private timer?: ReturnType<typeof setTimeout>;
  private nextAutomaticAt = 0;
  private running?: Promise<RelayCompactionResult>;
  private closed = false;

  constructor(
    private readonly file: string,
    private readonly hasActiveWork: () => boolean,
  ) {}

  async compact(): Promise<RelayCompactionResult> {
    if (this.running) {
      const result = await this.running;
      if (result.status !== 'unchanged') return result;
    }
    return this.run(false);
  }

  schedule(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.nextAutomaticAt = Date.now() + automaticInterval;
        void this.run(true);
      },
      Math.max(automaticDelay, this.nextAutomaticAt - Date.now()),
    ).unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private run(automatic: boolean): Promise<RelayCompactionResult> {
    if (this.running) return this.running;
    if (this.closed) return Promise.resolve({ status: 'unavailable', bytes: 0 });
    this.running = Promise.resolve()
      .then(() =>
        this.hasActiveWork()
          ? ({ status: 'busy', bytes: 0 } as const)
          : compactRelayDatabase(this.file, { apply: true, automatic }),
      )
      .catch(() => ({ status: 'unavailable', bytes: 0 }) as const)
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }
}
