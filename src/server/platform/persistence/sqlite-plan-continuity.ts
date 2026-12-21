/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  ContinuityState,
  ContinuityStore,
} from '../../features/plans/application/plan-continuity.js';
export class SqlitePlanContinuity implements ContinuityStore {
  constructor(private db: DatabaseSync) {}
  read(key: string) {
    const row = this.db.prepare('SELECT state FROM plan_continuity WHERE identity=?').get(key);
    return row ? (JSON.parse(String(row.state)) as ContinuityState) : undefined;
  }
  write(key: string, state: ContinuityState) {
    this.db
      .prepare('INSERT OR REPLACE INTO plan_continuity(identity,state) VALUES (?,?)')
      .run(key, JSON.stringify(state));
  }
}
