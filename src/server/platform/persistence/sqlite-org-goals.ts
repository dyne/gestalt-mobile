/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DatabaseSync } from 'node:sqlite';

export class SqliteOrgGoals {
  constructor(private readonly db: DatabaseSync) {}
  enabled(): boolean {
    return this.db.prepare('SELECT enabled FROM org_goal_setting WHERE id=1').get()?.enabled === 1;
  }
  configure(enabled: boolean): void {
    this.db.prepare('INSERT OR REPLACE INTO org_goal_setting VALUES (1,?)').run(Number(enabled));
  }
  binding(id: string) {
    return this.db
      .prepare(
        'SELECT thread_id AS threadId, plan_path AS path, objective, status FROM org_goal_sessions WHERE session_id=?',
      )
      .get(id) as { threadId: string; path: string; objective: string; status: string } | undefined;
  }
  reserve(id: string, threadId: string, path: string, objective: string): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO org_goal_sessions VALUES (?,?,?,?,'pending')")
        .run(id, threadId, path, objective).changes === 1
    );
  }
  link(id: string, key: string, status: 'active' | 'paused' | 'blocked'): void {
    const result = this.db
      .prepare(
        "UPDATE org_goal_sessions SET objective=?, status=? WHERE session_id=? AND status='conflict'",
      )
      .run(key, status, id);
    if (!result.changes) throw new Error('GOAL_UNAVAILABLE');
  }
  status(id: string, status: string): void {
    this.db.prepare('UPDATE org_goal_sessions SET status=? WHERE session_id=?').run(status, id);
  }
}
