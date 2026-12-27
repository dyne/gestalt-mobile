/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import type { CodexAllowance } from '../../../shared/contracts/codex-allowance.js';
import type { WeeklyResetCandidate } from '../../features/catalog/application/codex-auto-reset.js';
import { launchCodexAppServer, type CodexProcess } from './codex-process-launcher.js';
import type { RelaySessionSnapshot } from '../../features/sessions/model/relay-session.js';

const windowSchema = z.object({
  windowDurationMins: z.literal(10_080),
  usedPercent: z.number().finite(),
  resetsAt: z.unknown().optional(),
});
const recordSchema = z.record(z.string(), z.unknown());

function readCodexLimits(value: unknown) {
  const response = recordSchema.safeParse(value);
  const data = response.success ? response.data : {};
  const buckets = recordSchema.safeParse(data.rateLimitsByLimitId);
  const bucket = recordSchema.safeParse(
    buckets.success && 'codex' in buckets.data ? buckets.data.codex : data.rateLimits,
  );
  const limits =
    bucket.success && (bucket.data.limitId == null || bucket.data.limitId === 'codex')
      ? bucket.data
      : {};
  const weekly = [limits.primary, limits.secondary]
    .map((window) => windowSchema.safeParse(window))
    .find((window) => window.success);
  return {
    limits,
    weekly: weekly?.success ? weekly.data : undefined,
    credits: data.rateLimitResetCredits,
  };
}

export function decodeWeeklyWindow(value: unknown) {
  const { weekly } = readCodexLimits(value);
  if (!weekly) return undefined;
  return { durationSeconds: weekly.windowDurationMins * 60, usedPercent: weekly.usedPercent };
}

/** Return only account-wide counters, never account identifiers or credit details. */
export function decodeCodexAllowance(value: unknown): CodexAllowance {
  const { weekly, credits: rawCredits } = readCodexLimits(value);
  const credits = z
    .object({ availableCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
    .safeParse(rawCredits);
  const reset = z.number().int().nonnegative().max(8_640_000_000_000).safeParse(weekly?.resetsAt);
  return {
    weeklyRemainingPercent: weekly
      ? Math.round(Math.max(0, Math.min(100, 100 - weekly.usedPercent)))
      : null,
    resetsAvailable: credits.success ? credits.data.availableCount : null,
    weeklyResetsAt: reset.success ? reset.data : null,
  };
}

const availableCreditSchema = z.object({
  id: z.string().min(1).max(512),
  status: z.literal('available'),
  resetType: z.literal('codexRateLimits'),
  expiresAt: z.number().int().nonnegative().nullish(),
});

export function decodeWeeklyResetCandidate(
  value: unknown,
  now: number,
): WeeklyResetCandidate | null {
  const { limits, weekly, credits } = readCodexLimits(value);
  const reached = limits.rateLimitReachedType;
  if (
    !weekly ||
    weekly.usedPercent < 100 ||
    limits.spendControlReached === true ||
    (reached != null && reached !== 'rate_limit_reached')
  )
    return null;
  const resetsAt = z.number().int().positive().max(8_640_000_000_000).safeParse(weekly.resetsAt);
  if (!resetsAt.success || resetsAt.data * 1000 <= now + 60_000) return null;
  const summary = z
    .object({ availableCount: z.number().int().positive(), credits: z.array(z.unknown()) })
    .safeParse(credits);
  if (!summary.success) return null;
  let selected: z.infer<typeof availableCreditSchema> | undefined;
  for (const row of summary.data.credits) {
    const credit = availableCreditSchema.safeParse(row);
    if (!credit.success) continue;
    const expiresAt = credit.data.expiresAt ?? Infinity;
    if (expiresAt * 1000 <= now + 10_000) continue;
    if (!selected || expiresAt < (selected.expiresAt ?? Infinity)) selected = credit.data;
  }
  return selected ? { creditId: selected.id, weeklyResetsAt: resetsAt.data } : null;
}

type Server = Pick<CodexProcess, 'close'> & {
  rpc: { request(method: string, params: unknown): Promise<unknown> };
};

/** Constructed by trusted account composition, never from a caller-supplied key. */
export type AllowanceScope = {
  key: string;
  read(): Promise<CodexAllowance>;
  assertCurrent(): Promise<void>;
};

/** A bounded account read also works before a user has opened a session. */
export class CodexAllowanceReader {
  private readonly pending = new Map<string, Promise<CodexAllowance>>();
  private readonly cached = new Map<string, { value: CodexAllowance; expires: number }>();
  private revision = 0;

  constructor(
    private readonly cwd: string,
    private readonly launch: (input: {
      profile: string;
      cwd: string;
    }) => Server | Promise<Server> = launchCodexAppServer,
    private readonly timeoutMs = 5_000,
    private readonly beforeRead?: () => Promise<void>,
    private readonly scopeFor?: (session: RelaySessionSnapshot) => Promise<AllowanceScope>,
  ) {}

  invalidate(): void {
    this.revision++;
    this.cached.clear();
    this.pending.clear();
  }

  async read(session?: RelaySessionSnapshot): Promise<CodexAllowance> {
    if (session && !this.scopeFor) throw new Error('CODEX_ALLOWANCE_UNAVAILABLE');
    const scope = session
      ? await this.scopeFor!(session)
      : {
          key: 'legacy',
          read: () => this.readFresh(),
          assertCurrent: async () => {
            await this.beforeRead?.();
          },
        };
    await scope.assertCurrent();
    const revision = this.revision;
    const cached = this.cached.get(scope.key);
    let value: CodexAllowance;
    if (cached && cached.expires > Date.now()) value = cached.value;
    else {
      let pending = this.pending.get(scope.key);
      if (!pending) {
        pending = this.boundedRead(scope)
          .then(async (value) => {
            await scope.assertCurrent();
            if (revision !== this.revision) throw new Error('CODEX_ALLOWANCE_UNAVAILABLE');
            // Keep the cache bounded even when many generations/accounts are observed.
            if (this.cached.size >= 64) this.cached.delete(this.cached.keys().next().value!);
            this.cached.set(scope.key, { value, expires: Date.now() + 30_000 });
            return value;
          })
          .finally(() => {
            if (this.pending.get(scope.key) === pending) this.pending.delete(scope.key);
          });
        this.pending.set(scope.key, pending);
      }
      value = await pending;
    }
    await scope.assertCurrent();
    if (revision !== this.revision) throw new Error('CODEX_ALLOWANCE_UNAVAILABLE');
    return value;
  }

  private async boundedRead(scope: AllowanceScope): Promise<CodexAllowance> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        scope.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('CODEX_ALLOWANCE_UNAVAILABLE')),
            this.timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readFresh(): Promise<CodexAllowance> {
    const server = await this.launch({ profile: '', cwd: this.cwd });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          await server.rpc.request('initialize', {
            clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
            capabilities: null,
          });
          return decodeCodexAllowance(await server.rpc.request('account/rateLimits/read', {}));
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('CODEX_ALLOWANCE_UNAVAILABLE')),
            this.timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      server.close();
    }
  }
}
