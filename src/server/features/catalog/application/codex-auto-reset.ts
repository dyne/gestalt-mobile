/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const resetCreditCooldownMs = 10 * 60_000;
const providerTimeoutMs = 10_000;

export type WeeklyResetCandidate = { creditId: string; weeklyResetsAt: number };

export interface CodexResetStore {
  enabled(): boolean;
  claim(id: string, now: number, weeklyResetsAt: number): boolean;
  recordReset(id: string, occurredAt: number): void;
}

export type WeeklyResetAccount = {
  readCandidate(now: number): Promise<WeeklyResetCandidate | null>;
  redeem(creditId: string, idempotencyKey: string): Promise<boolean>;
};

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('CODEX_RESET_CREDIT_TIMED_OUT')),
          providerTimeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class CodexAutoReset {
  private inFlight?: Promise<boolean>;
  constructor(
    private readonly store: CodexResetStore,
    private readonly createId: () => string,
    private readonly now = Date.now,
  ) {}

  isEnabled(): boolean {
    try {
      return this.store.enabled();
    } catch {
      return false;
    }
  }

  blocked(account: WeeklyResetAccount): Promise<boolean> {
    // Concurrent failures share one account redemption and its outcome.
    return (this.inFlight ??= this.redeem(account).finally(() => {
      this.inFlight = undefined;
    }));
  }

  private async redeem(account: WeeklyResetAccount): Promise<boolean> {
    try {
      if (!this.isEnabled()) return false;
      const candidate = await bounded(account.readCandidate(this.now()));
      if (!candidate) return false;
      const now = this.now();
      const id = this.createId();
      if (
        candidate.weeklyResetsAt * 1000 <= now + 60_000 ||
        !this.store.claim(id, now, candidate.weeklyResetsAt)
      )
        return false;
      if (!(await bounded(account.redeem(candidate.creditId, id)))) return false;
      this.store.recordReset(id, this.now());
      return true;
    } catch {
      // An unconfirmed redemption keeps its durable claim. Never spend another
      // credit to retry this window or retain opaque provider diagnostics.
      return false;
    }
  }
}
