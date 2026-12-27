/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const resetCreditCooldownMs = 10 * 60_000;
const providerTimeoutMs = 10_000;

export type WeeklyResetCandidate = { creditId: string; weeklyResetsAt: number };

export interface CodexResetStore {
  enabled(principal?: string): boolean;
  claim(id: string, now: number, weeklyResetsAt: number, principal?: string): boolean;
  recordReset(id: string, occurredAt: number): void;
}

export type WeeklyResetAccount = {
  /** Trusted principal ledger key remains stable across credential refresh. */
  principal?: string;
  generation?: string;
  current?(): boolean;
  readCandidate(now: number): Promise<WeeklyResetCandidate | null>;
  redeem(creditId: string, idempotencyKey: string, current?: () => boolean): Promise<boolean>;
};

async function bounded<T>(operation: Promise<T>, expired: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired();
          reject(new Error('CODEX_RESET_CREDIT_TIMED_OUT'));
        }, providerTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class CodexAutoReset {
  private readonly inFlight = new Map<string, Promise<boolean>>();
  constructor(
    private readonly store: CodexResetStore,
    private readonly createId: () => string,
    private readonly now = Date.now,
  ) {}

  isEnabled(principal?: string): boolean {
    try {
      return this.store.enabled(principal);
    } catch {
      return false;
    }
  }

  async blocked(account: WeeklyResetAccount): Promise<boolean> {
    const key = JSON.stringify([account.principal ?? 'legacy', account.generation ?? 'legacy']);
    const pending = this.inFlight.get(key);
    if (pending) {
      const confirmed = await pending;
      return confirmed && this.isEnabled(account.principal) && account.current?.() !== false;
    }
    const attempt = this.redeem(account).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, attempt);
    return attempt;
  }

  private async redeem(account: WeeklyResetAccount): Promise<boolean> {
    let active = true;
    const expire = () => {
      active = false;
    };
    const current = () =>
      active && this.isEnabled(account.principal) && account.current?.() !== false;
    try {
      if (!current()) return false;
      const candidate = await bounded(account.readCandidate(this.now()), expire);
      if (!candidate || !current()) return false;
      const now = this.now();
      const id = this.createId();
      if (
        candidate.weeklyResetsAt * 1000 <= now + 60_000 ||
        !this.store.claim(id, now, candidate.weeklyResetsAt, account.principal)
      )
        return false;
      // Observe the actual native settlement independently of the caller's
      // deadline. A confirmed late debit is accounted once, never replayed and
      // never used to resume a controller whose attempt has already expired.
      const debit = account.redeem(candidate.creditId, id, current).then((confirmed) => {
        if (confirmed) this.store.recordReset(id, this.now());
        return confirmed;
      });
      return (await bounded(debit, expire)) && current();
    } catch {
      // An unconfirmed redemption keeps its durable claim. Never spend another
      // credit to retry this window or retain opaque provider diagnostics.
      return false;
    } finally {
      expire();
    }
  }
}
