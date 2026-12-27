/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi, onTestFinished } from 'vitest';
import {
  CodexAutoReset,
  resetCreditCooldownMs,
} from '../../features/catalog/application/codex-auto-reset.js';
import { registerCodexAutoReset } from '../../features/catalog/codex-auto-reset/endpoint.js';
import { SqliteCodexResetStore } from './sqlite-codex-reset-store.js';
import { DatabaseSync } from 'node:sqlite';

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'codex-auto-reset-'));
  onTestFinished(async () => rm(home, { recursive: true, force: true }));
  const store = new SqliteCodexResetStore(home);
  return { home, store };
}

it('partitions concurrent recovery and durable claims by principal while retaining refresh fences', async () => {
  const { home, store } = await fixture();
  store.setEnabled(true);
  expect(store.enabled('a')).toBe(false);
  expect(store.enabled('b')).toBe(false);
  store.setEnabled(true, 'a');
  store.setEnabled(true, 'b');
  const now = 1_800_000_000_000;
  const held = Promise.withResolvers<{ creditId: string; weeklyResetsAt: number }>();
  const candidate = { creditId: 'synthetic-claim', weeklyResetsAt: now / 1000 + 5000 };
  const a = {
    principal: 'a',
    generation: '1',
    readCandidate: vi.fn(() => held.promise),
    redeem: vi.fn(async () => true),
  };
  const b = {
    principal: 'b',
    generation: '1',
    readCandidate: vi.fn(async () => null),
    redeem: vi.fn(async () => true),
  };
  let id = 0;
  const service = new CodexAutoReset(
    store,
    () => `claim-${++id}`,
    () => now,
  );
  const pending = service.blocked(a);
  try {
    await vi.waitFor(() => expect(a.readCandidate).toHaveBeenCalledOnce());
    const concurrent = service.blocked(a);
    const cancelled = service.blocked({ ...a, current: () => false });
    expect(await service.blocked({ ...b, principal: 'a', generation: '2' })).toBe(false);
    expect(b.readCandidate).toHaveBeenCalledOnce();
    b.readCandidate.mockClear();
    expect(await service.blocked(b)).toBe(false);
    expect(b.readCandidate).toHaveBeenCalledOnce();
    expect(b.redeem).not.toHaveBeenCalled();
    held.resolve(candidate);
    expect(await Promise.all([pending, concurrent, cancelled])).toEqual([true, true, false]);
    expect(a.readCandidate).toHaveBeenCalledOnce();
    const refreshed = { ...a, generation: '2', readCandidate: async () => candidate };
    expect(await service.blocked(refreshed)).toBe(false);
    expect(a.redeem).toHaveBeenCalledOnce();
    const independent = { ...b, readCandidate: async () => candidate };
    expect(
      await new CodexAutoReset(
        new SqliteCodexResetStore(home),
        () => 'b-claim',
        () => now,
      ).blocked(independent),
    ).toBe(true);
  } finally {
    held.resolve(candidate);
    await pending;
  }
});

it('keeps old global attempts in the legacy partition during idempotent migration', async () => {
  const { home, store } = await fixture();
  store.setEnabled(true);
  using db = new DatabaseSync(join(home, '.gestalt', 'codex-reset-credits.sqlite'));
  db.exec(`DROP TABLE codex_reset_attempts;
    CREATE TABLE codex_reset_attempts (id TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL, weekly_resets_at INTEGER NOT NULL, reset_at INTEGER);
    INSERT INTO codex_reset_attempts VALUES ('old', 1000000, 9000, NULL);`);
  expect(store.claim('legacy-retry', 1000001, 9000)).toBe(false);
  expect(store.claim('a-before-opt-in', 1000001, 9000, 'a')).toBe(false);
  store.setEnabled(true, 'a');
  expect(store.claim('a', 1000001, 9000, 'a')).toBe(true);
  expect(store.claim('a-retry', 1000002, 9000, 'a')).toBe(false);
  expect(
    db.prepare('SELECT principal FROM codex_reset_attempts WHERE id = ?').get('old')?.principal,
  ).toBe('legacy');
});

it('keeps legacy and managed preferences and confirmed receipts independent across restart and migration', async () => {
  const { home, store } = await fixture();
  store.setEnabled(true);
  const now = 1_800_000_000_000;
  const window = now / 1000 + 5000;
  expect(store.claim('legacy-receipt', now, window)).toBe(true);
  store.recordReset('legacy-receipt', now);
  expect(store.status('a')).toEqual({ enabled: false, resets: [] });
  expect(store.status('b')).toEqual({ enabled: false, resets: [] });
  store.setEnabled(true, 'a');
  expect(store.claim('b-denied', now, window, 'b')).toBe(false);
  expect(store.claim('a-receipt', now, window, 'a')).toBe(true);
  store.recordReset('a-receipt', now);
  const restarted = new SqliteCodexResetStore(home);
  expect(restarted.status('a')).toEqual({
    enabled: true,
    resets: [{ id: 'a-receipt', occurredAt: now }],
  });
  expect(restarted.status('b')).toEqual({ enabled: false, resets: [] });
  expect(restarted.status()).toEqual({
    enabled: true,
    resets: [{ id: 'legacy-receipt', occurredAt: now }],
  });
  restarted.setEnabled(true, 'b');
  restarted.setEnabled(false, 'a');
  restarted.setEnabled(false);
  expect(restarted.enabled('a')).toBe(false);
  expect(restarted.enabled('b')).toBe(true);
  expect(restarted.enabled()).toBe(false);
  expect(restarted.claim('b-receipt', now, window, 'b')).toBe(true);
});

it('does not claim or consume when manual cancellation occurs during an allowance read', async () => {
  const { store } = await fixture();
  store.setEnabled(true);
  let active = true;
  const claim = vi.spyOn(store, 'claim');
  const account = {
    current: () => active,
    readCandidate: async () => {
      active = false;
      return { creditId: 'synthetic-claim', weeklyResetsAt: 1_800_000_005 };
    },
    redeem: vi.fn(async () => true),
  };
  expect(
    await new CodexAutoReset(
      store,
      () => 'id',
      () => 1_700_000_000_000,
    ).blocked(account),
  ).toBe(false);
  expect(claim).not.toHaveBeenCalled();
  expect(account.redeem).not.toHaveBeenCalled();
});

it('defaults to off, validates the preference payload and shares the opt-in across relays', async () => {
  const { home, store } = await fixture();
  const app = Fastify();
  registerCodexAutoReset(app, store);
  onTestFinished(() => app.close());
  const url = '/api/codex/allowance/auto-reset';
  expect((await app.inject(url)).json()).toEqual({ enabled: false, resets: [] });
  expect(
    (await app.inject({ method: 'PUT', url, payload: { enabled: true, spend: true } })).statusCode,
  ).toBe(400);
  const account = { readCandidate: vi.fn(), redeem: vi.fn() };
  await new CodexAutoReset(store, () => 'unused').blocked(account);
  expect(account.readCandidate).not.toHaveBeenCalled();
  expect((await app.inject({ method: 'PUT', url, payload: { enabled: true } })).json()).toEqual({
    enabled: true,
    resets: [],
  });
  expect(new SqliteCodexResetStore(home).enabled()).toBe(true);
});

it('shares the durable cooldown and fences a stale weekly window even after a restart', async () => {
  const { home, store } = await fixture();
  const other = new SqliteCodexResetStore(home);
  store.setEnabled(true);
  let now = 1_800_000_000_000;
  const originalWindow = now / 1000 + 5_000;
  const account = {
    readCandidate: vi
      .fn()
      .mockResolvedValue({ creditId: 'credit', weeklyResetsAt: originalWindow }),
    redeem: vi.fn().mockResolvedValue(true),
  };
  const clock = () => now;
  const first = new CodexAutoReset(store, () => 'claim-one', clock);
  const second = new CodexAutoReset(other, () => 'claim-two', clock);
  account.redeem.mockImplementationOnce(async () => {
    now += 3_000;
    return true;
  });
  const [initiator, concurrent] = await Promise.all([
    first.blocked(account),
    first.blocked(account),
    second.blocked(account),
  ]);
  expect([initiator, concurrent]).toEqual([true, true]);
  expect(account.redeem).toHaveBeenCalledExactlyOnceWith(
    'credit',
    'claim-one',
    expect.any(Function),
  );
  expect(other.status().resets).toEqual([{ id: 'claim-one', occurredAt: now }]);
  const restarted = new CodexAutoReset(new SqliteCodexResetStore(home), () => 'claim-three', clock);
  account.readCandidate.mockResolvedValue({
    creditId: 'next-credit',
    weeklyResetsAt: originalWindow + 1000,
  });
  now += resetCreditCooldownMs - 1;
  await restarted.blocked(account);
  expect(account.redeem).toHaveBeenCalledTimes(1);
  now += 1;
  account.readCandidate.mockResolvedValueOnce({
    creditId: 'credit',
    weeklyResetsAt: originalWindow,
  });
  await restarted.blocked(account);
  expect(account.redeem).toHaveBeenCalledTimes(1);
  await restarted.blocked(account);
  expect(account.redeem).toHaveBeenLastCalledWith(
    'next-credit',
    'claim-three',
    expect.any(Function),
  );
  expect(other.status().resets.map((reset) => reset.id)).toEqual(['claim-three', 'claim-one']);
});

it('rechecks opt-in after the allowance read and never retries an unconfirmed redemption for the window', async () => {
  const { home, store } = await fixture();
  store.setEnabled(true);
  let now = 1_800_000_000_000;
  const candidate = { creditId: 'credit', weeklyResetsAt: now / 1000 + 5_000 };
  const clock = () => now;
  const account = {
    readCandidate: vi.fn(async () => {
      new SqliteCodexResetStore(home).setEnabled(false);
      return candidate;
    }),
    redeem: vi.fn().mockRejectedValue(new Error('response lost')),
  };
  const service = new CodexAutoReset(store, () => 'claim', clock);
  await service.blocked(account);
  expect(account.redeem).not.toHaveBeenCalled();
  store.setEnabled(true);
  account.readCandidate.mockResolvedValue(candidate);
  await service.blocked(account);
  now += resetCreditCooldownMs + 1;
  await new CodexAutoReset(store, () => 'retry', clock).blocked(account);
  expect(account.redeem).toHaveBeenCalledExactlyOnceWith('credit', 'claim', expect.any(Function));
  expect(store.status().resets).toEqual([]);
});
