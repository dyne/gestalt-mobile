/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compactRelayDatabase, RelayDatabaseMaintenance } from './relay-database-compaction.js';
import { openRelayDatabase } from './sqlite.js';
import { migrate } from './migrate.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'gestalt-relay-compact-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'relay.sqlite');
  const db = openRelayDatabase(file);
  cleanup.push(() => db.close());
  migrate(db);
  db.exec(`
    CREATE TABLE payload (id INTEGER PRIMARY KEY, body BLOB);
    INSERT INTO payload VALUES (1, 'kept'), (2, zeroblob(2097152));
    DELETE FROM payload WHERE id=2;
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  return { file, db, size: async () => (await stat(file)).size };
}

it('previews without shrinking and compacts a real WAL database without dropping retained records', async () => {
  const { file, db, size } = await fixture();
  const before = await size();
  await expect(compactRelayDatabase(file, { apply: false })).resolves.toEqual({
    status: 'preview',
    bytes: expect.any(Number),
  });
  expect(await size()).toBe(before);
  await expect(compactRelayDatabase(file, { apply: true, automatic: true })).resolves.toEqual({
    status: 'unchanged',
    bytes: 0,
  });
  const result = await compactRelayDatabase(file, { apply: true });
  expect(result).toEqual({ status: 'compacted', bytes: before - (await size()) });
  expect(result.bytes).toBeGreaterThanOrEqual(2 * 1024 ** 2);
  expect((await stat(`${file}-wal`)).size).toBe(0);
  expect(db.prepare('SELECT body FROM payload').get()).toEqual({ body: 'kept' });
  expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
});

it('does not create a missing database or compact while a write transaction holds the lock', async () => {
  const { file, db } = await fixture();
  await expect(compactRelayDatabase(`${file}-missing`, { apply: true })).resolves.toEqual({
    status: 'missing',
    bytes: 0,
  });
  await expect(stat(`${file}-missing`)).rejects.toMatchObject({ code: 'ENOENT' });
  db.exec('BEGIN IMMEDIATE');
  try {
    await expect(compactRelayDatabase(file, { apply: true })).resolves.toEqual({
      status: 'busy',
      bytes: 0,
    });
  } finally {
    db.exec('ROLLBACK');
  }
  await expect(compactRelayDatabase(file, { apply: true })).resolves.toMatchObject({
    status: 'compacted',
  });
});

it('can finish checkpointing after a reader that pinned the pre-compaction file disconnects', async () => {
  const { file, db, size } = await fixture();
  const reader = openRelayDatabase(file);
  const before = await size();
  try {
    reader.exec('BEGIN');
    expect(reader.prepare('SELECT body FROM payload').get()).toEqual({ body: 'kept' });
    await expect(compactRelayDatabase(file, { apply: true })).resolves.toMatchObject({
      status: 'busy',
    });
    expect(db.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 });
    expect(await size()).toBe(before);
  } finally {
    reader.close();
  }
  await expect(compactRelayDatabase(file, { apply: true })).resolves.toMatchObject({
    status: 'compacted',
  });
  expect(await size()).toBeLessThan(before);
});

it('schedules background attempts after a delay and skips an active relay', async () => {
  vi.useFakeTimers();
  const busy = vi.fn(() => true);
  const maintenance = new RelayDatabaseMaintenance('unused', busy);
  maintenance.schedule();
  maintenance.schedule();
  expect(busy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(busy).toHaveBeenCalledTimes(1);
  await expect(maintenance.compact()).resolves.toEqual({ status: 'busy', bytes: 0 });
  maintenance.schedule();
  await maintenance.close();
  await vi.runAllTimersAsync();
  expect(busy).toHaveBeenCalledTimes(2);
});
