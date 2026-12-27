/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CodexAutoResetStatus } from '../../../shared/contracts/codex-allowance.js';
import {
  resetCreditCooldownMs,
  type CodexResetStore,
} from '../../features/catalog/application/codex-auto-reset.js';

/** All workspaces share this account-level ledger, independent of relay.sqlite. */
export class SqliteCodexResetStore implements CodexResetStore {
  private readonly path: string;
  constructor(homeDirectory: string) {
    this.path = join(homeDirectory, '.gestalt', 'codex-reset-credits.sqlite');
  }

  private open(): DatabaseSync | undefined {
    if (!statSync(this.path, { throwIfNoEntry: false })) return undefined;
    const db = new DatabaseSync(this.path, { timeout: 1_000 });
    try {
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'codex_reset_settings'",
          )
          .get()
      ) {
        this.preparePrincipals(db);
        return db;
      }
    } catch (error) {
      db.close();
      throw error;
    }
    db.close();
    return undefined;
  }

  private preparePrincipals(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS codex_reset_principals (principal TEXT PRIMARY KEY, enabled INTEGER NOT NULL)',
      );
      if (
        !db
          .prepare('PRAGMA table_info(codex_reset_attempts)')
          .all()
          .some((column) => column.name === 'principal')
      )
        db.exec(
          "ALTER TABLE codex_reset_attempts ADD COLUMN principal TEXT NOT NULL DEFAULT 'legacy'",
        );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  enabled(principal = 'legacy'): boolean {
    using db = this.open();
    return this.enabledIn(db, principal);
  }

  private enabledIn(db: DatabaseSync | undefined, principal: string): boolean {
    return (
      (principal === 'legacy'
        ? db?.prepare('SELECT enabled FROM codex_reset_settings WHERE id = 1').get()
        : db
            ?.prepare('SELECT enabled FROM codex_reset_principals WHERE principal = ?')
            .get(principal)
      )?.enabled === 1
    );
  }

  status(principal = 'legacy'): CodexAutoResetStatus {
    using db = this.open();
    if (!db) return { enabled: false, resets: [] };
    return {
      enabled: this.enabledIn(db, principal),
      resets: db
        .prepare(
          'SELECT id, reset_at AS occurredAt FROM codex_reset_attempts WHERE principal = ? AND reset_at IS NOT NULL ORDER BY reset_at DESC LIMIT 50',
        )
        .all(principal) as CodexAutoResetStatus['resets'],
    };
  }

  setEnabled(enabled: boolean, principal = 'legacy'): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.path, 'a', 0o600));
    using db = new DatabaseSync(this.path, { timeout: 1_000 });
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS codex_reset_settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_reset_attempts (
        id TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL, weekly_resets_at INTEGER NOT NULL, reset_at INTEGER,
        principal TEXT NOT NULL DEFAULT 'legacy'
      );
      COMMIT;`);
    this.preparePrincipals(db);
    if (principal !== 'legacy') {
      db.prepare(
        'INSERT INTO codex_reset_principals (principal, enabled) VALUES (?, ?) ON CONFLICT(principal) DO UPDATE SET enabled = excluded.enabled',
      ).run(principal, Number(enabled));
      return;
    }
    db.prepare(
      `INSERT INTO codex_reset_settings (id, enabled) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
    ).run(Number(enabled));
  }

  claim(id: string, now: number, weeklyResetsAt: number, principal = 'legacy'): boolean {
    using db = this.open();
    if (!db) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (
        !db
          .prepare('PRAGMA table_info(codex_reset_attempts)')
          .all()
          .some((column) => column.name === 'principal')
      )
        db.exec(
          "ALTER TABLE codex_reset_attempts ADD COLUMN principal TEXT NOT NULL DEFAULT 'legacy'",
        );
      // One atomic write across processes checks opt-in, cooldown and original
      // window. Keeping attempted windows fences stale reads and uncertain replies.
      const claimed =
        db
          ?.prepare(
            `INSERT INTO codex_reset_attempts (id, attempted_at, weekly_resets_at, principal)
      SELECT ?, ?, ?, ?
      WHERE ((? = 'legacy' AND EXISTS (SELECT 1 FROM codex_reset_settings WHERE id = 1 AND enabled = 1))
        OR EXISTS (SELECT 1 FROM codex_reset_principals WHERE principal = ? AND enabled = 1))
        AND NOT EXISTS (
          SELECT 1 FROM codex_reset_attempts
            WHERE principal = ? AND (attempted_at > ? OR reset_at > ? OR weekly_resets_at >= ?)
        )`,
          )
          .run(
            id,
            now,
            weeklyResetsAt,
            principal,
            principal,
            principal,
            principal,
            now - resetCreditCooldownMs,
            now - resetCreditCooldownMs,
            weeklyResetsAt,
          ).changes === 1;
      db.exec('COMMIT');
      return claimed;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  recordReset(id: string, occurredAt: number): void {
    using db = this.open();
    db?.prepare(
      'UPDATE codex_reset_attempts SET reset_at = ? WHERE id = ? AND reset_at IS NULL',
    ).run(occurredAt, id);
  }
}
