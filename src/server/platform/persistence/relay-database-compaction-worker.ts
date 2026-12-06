/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { RelayCompactionResult } from '../../../shared/contracts/tmp-cleanup.js';

function compact({
  file,
  apply,
  automatic,
}: {
  file: string;
  apply: boolean;
  automatic?: boolean;
}): RelayCompactionResult {
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before) return { status: 'missing', bytes: 0 };
  if (!before.isFile()) return { status: 'unavailable', bytes: 0 };

  const walSize = () => lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const beforeBytes = before.size + walSize();
  const db = new DatabaseSync(file, { readOnly: !apply });
  try {
    db.exec('PRAGMA busy_timeout = 250');
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'relay_sessions' AND type = 'table'")
        .get()
    )
      return { status: 'unavailable', bytes: 0 };
    const stats = db
      .prepare(
        'SELECT page_size * page_count AS logicalBytes, page_size * freelist_count AS freeBytes FROM pragma_page_size(), pragma_page_count(), pragma_freelist_count()',
      )
      .get() as { logicalBytes: number; freeBytes: number };
    // A previous VACUUM may have committed to the WAL while a reader held the main file open.
    const uncheckpointed = Math.max(0, before.size - stats.logicalBytes);
    const reclaimable = stats.freeBytes + uncheckpointed;
    if (
      !reclaimable ||
      (automatic && (reclaimable < 64 * 1024 ** 2 || reclaimable < before.size / 4))
    )
      return { status: 'unchanged', bytes: 0 };
    if (!apply) return { status: 'preview', bytes: reclaimable };
    if (stats.freeBytes) db.exec('VACUUM');
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint?.busy) return { status: 'busy', bytes: 0 };
    const bytes = Math.max(0, beforeBytes - lstatSync(file).size - walSize());
    return { status: bytes ? 'compacted' : 'unchanged', bytes };
  } finally {
    db.close();
  }
}

function run(): RelayCompactionResult {
  try {
    return compact(workerData);
  } catch (error) {
    // Primary SQLite result codes are stored in the low byte of Node's errcode.
    const sqliteCode = Number((error as { errcode?: number }).errcode) & 255;
    if (sqliteCode === 5 || sqliteCode === 6) return { status: 'busy', bytes: 0 };
    if (sqliteCode === 13 || (error as NodeJS.ErrnoException).code === 'ENOSPC')
      return { status: 'lowSpace', bytes: 0 };
    return { status: 'unavailable', bytes: 0 };
  }
}

parentPort?.postMessage(run());
