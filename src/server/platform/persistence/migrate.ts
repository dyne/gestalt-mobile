/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DatabaseSync } from 'node:sqlite';
import { SqliteSessionRepository } from './sqlite-session-repository.js';

const schema = `CREATE TABLE IF NOT EXISTS relay_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL, profile TEXT NOT NULL, model TEXT, branch TEXT, sandbox TEXT, approval_policy TEXT, thread_id TEXT, state TEXT NOT NULL, desired_state TEXT NOT NULL, active_turn_id TEXT, protocol_version TEXT, failure_count INTEGER NOT NULL DEFAULT 0, effective_skill_selection_json TEXT, last_org_plan_json TEXT, next_sequence INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS pending_interactions (session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE, request_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, turn_id TEXT, requested_at TEXT, resolved_at TEXT, outcome TEXT, operation_key TEXT, resolution_state TEXT NOT NULL DEFAULT 'active', PRIMARY KEY (session_id, request_id)); CREATE TABLE IF NOT EXISTS session_events (session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE, sequence INTEGER NOT NULL, occurred_at TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, autopilot_outbox_id INTEGER, PRIMARY KEY (session_id, sequence), UNIQUE(session_id, autopilot_outbox_id)); CREATE TABLE IF NOT EXISTS idempotency_results (scope TEXT NOT NULL, key TEXT NOT NULL, status_code INTEGER NOT NULL, body_json TEXT NOT NULL, PRIMARY KEY (scope, key)); CREATE TABLE IF NOT EXISTS autopilot_sessions (session_id TEXT PRIMARY KEY REFERENCES relay_sessions(id) ON DELETE CASCADE, state TEXT NOT NULL, requested_enabled INTEGER NOT NULL, plan_identity TEXT, plan_fingerprint TEXT, generation INTEGER NOT NULL, no_progress_count INTEGER NOT NULL, next_evaluation_at TEXT, last_control_id TEXT, stop_reason TEXT, lifecycle_json TEXT, updated_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS autopilot_controls (session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE, control_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, failure_code TEXT, turn_id TEXT, PRIMARY KEY (session_id, control_id)); CREATE TABLE IF NOT EXISTS autopilot_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE, type TEXT NOT NULL, payload_json TEXT NOT NULL, occurred_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS relay_schema_migrations (name TEXT PRIMARY KEY);`;

const workspaceGitDefaultsMigration = '2026-10-01-workspace-git-defaults';
const invalidatedSessionUpdateFence = `CREATE TRIGGER IF NOT EXISTS invalidated_session_update BEFORE UPDATE ON relay_sessions
  WHEN EXISTS(SELECT 1 FROM session_account_invalidations WHERE session_id=NEW.id)
  BEGIN SELECT RAISE(IGNORE); END;`;
const forgetUpdateFence = `CREATE TRIGGER IF NOT EXISTS forget_fence_update BEFORE UPDATE ON relay_sessions
  WHEN EXISTS (SELECT 1 FROM session_forget_operations WHERE session_id = NEW.id)
  BEGIN SELECT RAISE(IGNORE); END;`;

function migrateWorkspaceGitDefaults(database: DatabaseSync): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    const applied = database
      .prepare('SELECT 1 FROM relay_schema_migrations WHERE name = ?')
      .get(workspaceGitDefaultsMigration);
    if (!applied) {
      database
        .prepare(
          "UPDATE relay_sessions SET sandbox = 'workspace-git', approval_policy = 'never' WHERE sandbox = 'workspace-write' AND approval_policy = 'on-request'",
        )
        .run();
      database
        .prepare('INSERT INTO relay_schema_migrations (name) VALUES (?)')
        .run(workspaceGitDefaultsMigration);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function migrate(database: DatabaseSync): void {
  database.exec(schema);
  database.exec(
    'CREATE TABLE IF NOT EXISTS account_installation_state (id INTEGER PRIMARY KEY CHECK(id=1), managed INTEGER NOT NULL CHECK(managed=1))',
  );
  // No FK: creation reserves before publication and a failed publication retains its fence.
  database.exec(
    'CREATE TABLE IF NOT EXISTS session_account_bindings (session_id TEXT PRIMARY KEY, account_json TEXT NOT NULL)',
  );
  database.exec(`CREATE TABLE IF NOT EXISTS session_account_invalidations (session_id TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS invalidate_deleted_managed_session AFTER DELETE ON relay_sessions
    WHEN EXISTS (SELECT 1 FROM account_installation_state WHERE id=1) OR EXISTS (
      SELECT 1 FROM session_account_bindings WHERE session_id=OLD.id AND account_json <> '{"mode":"legacy"}'
    )
    BEGIN INSERT OR IGNORE INTO session_account_invalidations(session_id) VALUES(OLD.id); END;
    DROP TRIGGER IF EXISTS invalidate_deleted_session;
    CREATE TRIGGER IF NOT EXISTS invalidated_session_insert BEFORE INSERT ON relay_sessions
    WHEN EXISTS(SELECT 1 FROM session_account_invalidations WHERE session_id=NEW.id)
    BEGIN SELECT RAISE(IGNORE); END;`);
  database.exec(invalidatedSessionUpdateFence);
  database.exec(
    'CREATE TABLE IF NOT EXISTS plan_continuity (identity TEXT PRIMARY KEY, state TEXT NOT NULL)',
  );
  database.exec(
    'CREATE TABLE IF NOT EXISTS session_runtime_releases (session_id TEXT PRIMARY KEY REFERENCES relay_sessions(id) ON DELETE CASCADE, workspace_path TEXT NOT NULL, thread_id TEXT NOT NULL)',
  );
  database.exec(`CREATE TABLE IF NOT EXISTS org_plan_launches (
    launch_id TEXT PRIMARY KEY,
    canonical_path TEXT UNIQUE,
    session_id TEXT NOT NULL UNIQUE,
    phase TEXT NOT NULL CHECK(phase IN ('reserved','creating','session','submitting','accepted')),
    record_json TEXT NOT NULL
  );`);
  database.exec(`CREATE TABLE IF NOT EXISTS org_plan_initial_activations (
    session_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('idle','preparing','requested','retryable','completed'))
  );`);
  database.exec(`CREATE TABLE IF NOT EXISTS session_forget_operations (
    session_id TEXT PRIMARY KEY CHECK(length(session_id) BETWEEN 1 AND 256),
    operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id) = 36),
    phase TEXT NOT NULL CHECK(phase IN ('stopping','cleaning','finalizing','failed','completed')),
    updated_at TEXT NOT NULL CHECK(length(updated_at) <= 32),
    failure_code TEXT CHECK(failure_code IS NULL OR failure_code IN ('SESSION_RELEASE_UNCONFIRMED','SESSION_CLEANUP_FAILED','SESSION_FORGET_FAILED'))
  );
  CREATE TRIGGER IF NOT EXISTS forget_fence_insert BEFORE INSERT ON relay_sessions
    WHEN EXISTS (SELECT 1 FROM session_forget_operations WHERE session_id = NEW.id)
    BEGIN SELECT RAISE(IGNORE); END;`);
  database.exec(forgetUpdateFence);
  const forgetColumns = database
    .prepare('PRAGMA table_info(session_forget_operations)')
    .all() as Array<{ name: string }>;
  if (!forgetColumns.some((column) => column.name === 'keep_files_requested'))
    database.exec(
      'ALTER TABLE session_forget_operations ADD COLUMN keep_files_requested INTEGER NOT NULL DEFAULT 0',
    );
  if (!forgetColumns.some((column) => column.name === 'scratch_retained'))
    database.exec(
      'ALTER TABLE session_forget_operations ADD COLUMN scratch_retained INTEGER NOT NULL DEFAULT 0',
    );
  database.exec(`CREATE TABLE IF NOT EXISTS workspace_forget_locks (
    workspace_path TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    operation_id TEXT NOT NULL UNIQUE
  );`);
  if (!forgetColumns.some((column) => column.name === 'blocking_session_id'))
    database.exec('ALTER TABLE session_forget_operations ADD COLUMN blocking_session_id TEXT');
  if (!forgetColumns.some((column) => column.name === 'cleanup_folders_json'))
    database.exec(
      'ALTER TABLE session_forget_operations ADD COLUMN cleanup_folders_json TEXT CHECK(cleanup_folders_json IS NULL OR json_valid(cleanup_folders_json))',
    );
  const workspaceLockColumns = database
    .prepare('PRAGMA table_info(workspace_forget_locks)')
    .all() as Array<{ name: string }>;
  if (!workspaceLockColumns.some((column) => column.name === 'retired_path'))
    database.exec('ALTER TABLE workspace_forget_locks ADD COLUMN retired_path TEXT');
  database.exec(`CREATE TABLE IF NOT EXISTS scratch_known_workspaces (
    workspace_path TEXT PRIMARY KEY
  ); INSERT OR IGNORE INTO scratch_known_workspaces (workspace_path)
    SELECT DISTINCT workspace_path FROM relay_sessions;
  CREATE TRIGGER IF NOT EXISTS scratch_workspace_on_insert AFTER INSERT ON relay_sessions
    BEGIN INSERT INTO scratch_known_workspaces VALUES (NEW.workspace_path)
      ON CONFLICT(workspace_path) DO NOTHING; END;
  CREATE TRIGGER IF NOT EXISTS scratch_workspace_on_update AFTER UPDATE OF workspace_path ON relay_sessions
    WHEN NEW.workspace_path IS NOT OLD.workspace_path
    BEGIN INSERT INTO scratch_known_workspaces VALUES (NEW.workspace_path)
      ON CONFLICT(workspace_path) DO NOTHING; END;`);
  database.exec(
    'CREATE TABLE IF NOT EXISTS org_plan_retired_supervisors (plan_identity TEXT NOT NULL, session_id TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(plan_identity, session_id))',
  );
  database.exec(
    'CREATE TABLE IF NOT EXISTS org_plan_takeovers (plan_identity TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL, phase TEXT NOT NULL)',
  );
  // Recovery metadata outlives Forget; it contains no chat, prompts or model output.
  database.exec(
    'CREATE TABLE IF NOT EXISTS org_plan_supervision_recovery (plan_identity TEXT NOT NULL, session_id TEXT NOT NULL, workspace_path TEXT NOT NULL, state_json TEXT NOT NULL, PRIMARY KEY(plan_identity, session_id))',
  );
  database.exec(
    'CREATE TABLE IF NOT EXISTS tool_efficiency (session_id TEXT PRIMARY KEY REFERENCES relay_sessions(id) ON DELETE CASCADE, state_json TEXT NOT NULL)',
  );
  database.exec(`CREATE TABLE IF NOT EXISTS chat_transport_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE,
    occurred_at INTEGER NOT NULL,
    metadata_json TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS chat_transport_session ON chat_transport_diagnostics(session_id, id);`);
  database.exec(
    "CREATE INDEX IF NOT EXISTS session_events_chat_activity ON session_events(session_id, sequence) WHERE type = 'activity.updated'",
  );
  database.exec(
    'CREATE INDEX IF NOT EXISTS session_events_retention ON session_events(session_id, julianday(occurred_at))',
  );
  database.exec(
    'CREATE TABLE IF NOT EXISTS autopilot_state_quarantine (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES relay_sessions(id) ON DELETE CASCADE, record_json TEXT NOT NULL, created_at TEXT NOT NULL)',
  );
  database.exec(
    "CREATE INDEX IF NOT EXISTS session_events_autopilot_audit_tail_v3 ON session_events(session_id, type, sequence DESC) WHERE type IN ('autopilot.continuation-scheduled','autopilot.control-issued','autopilot.turn-started','autopilot.turn-failed','autopilot.progress-reset','autopilot.final-rejected','autopilot.executor-resumed','autopilot.process-monitoring','autopilot.process-result-consumed','autopilot.process-terminated','autopilot.updated','org-plan.attention-required','org-plan.attention-resolved')",
  );
  database.exec(`CREATE TABLE IF NOT EXISTS org_goal_setting (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS org_goal_sessions (
    session_id TEXT PRIMARY KEY REFERENCES relay_sessions(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL, plan_path TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL
  );`);
  const columns = database.prepare('PRAGMA table_info(relay_sessions)').all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === 'account_json'))
    database.exec(
      `ALTER TABLE relay_sessions ADD COLUMN account_json TEXT NOT NULL DEFAULT '{"mode":"legacy"}'`,
    );
  // Retain every managed or uncertain row's installation evidence before a
  // later deletion, including old/corrupt databases with a missing reservation.
  // Named local logins also use the old-reader fence, but can coexist with
  // legacy sessions. Use the same strict parser as the runtime for both.
  new SqliteSessionRepository(database).accountInstallationManaged();
  if (!columns.some((column) => column.name === 'git_signing'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN git_signing TEXT');
  if (!columns.some((column) => column.name === 'effective_skill_selection_json'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN effective_skill_selection_json TEXT');
  if (!columns.some((column) => column.name === 'last_org_plan_json'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN last_org_plan_json TEXT');
  if (!columns.some((column) => column.name === 'model_settings_json'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN model_settings_json TEXT');
  if (!columns.some((column) => column.name === 'self_debug_json'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN self_debug_json TEXT');
  if (!columns.some((column) => column.name === 'model'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN model TEXT');
  if (!columns.some((column) => column.name === 'branch'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN branch TEXT');
  if (!columns.some((column) => column.name === 'attention_tool_capability'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN attention_tool_capability TEXT');
  if (!columns.some((column) => column.name === 'sandbox'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN sandbox TEXT');
  if (!columns.some((column) => column.name === 'approval_policy'))
    database.exec('ALTER TABLE relay_sessions ADD COLUMN approval_policy TEXT');
  migrateWorkspaceGitDefaults(database);
  if (!columns.some((column) => column.name === 'provider'))
    database.exec("ALTER TABLE relay_sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'");
  migrateManagedProvider(database);
  const autopilotColumns = database
    .prepare('PRAGMA table_info(autopilot_sessions)')
    .all() as Array<{ name: string }>;
  if (!autopilotColumns.some((column) => column.name === 'lifecycle_json'))
    database.exec('ALTER TABLE autopilot_sessions ADD COLUMN lifecycle_json TEXT');
  const interactionColumns = database
    .prepare('PRAGMA table_info(pending_interactions)')
    .all() as Array<{ name: string }>;
  if (!interactionColumns.some((column) => column.name === 'turn_id'))
    database.exec('ALTER TABLE pending_interactions ADD COLUMN turn_id TEXT');
  if (!interactionColumns.some((column) => column.name === 'requested_at'))
    database.exec('ALTER TABLE pending_interactions ADD COLUMN requested_at TEXT');
  if (!interactionColumns.some((column) => column.name === 'supervisor_report'))
    database.exec('ALTER TABLE pending_interactions ADD COLUMN supervisor_report TEXT');
  if (!interactionColumns.some((column) => column.name === 'outcome'))
    database.exec('ALTER TABLE pending_interactions ADD COLUMN outcome TEXT');
  if (!interactionColumns.some((column) => column.name === 'operation_key'))
    database.exec('ALTER TABLE pending_interactions ADD COLUMN operation_key TEXT');
  if (!interactionColumns.some((column) => column.name === 'resolution_state'))
    database.exec(
      "ALTER TABLE pending_interactions ADD COLUMN resolution_state TEXT NOT NULL DEFAULT 'active'",
    );
  const eventColumns = database.prepare('PRAGMA table_info(session_events)').all() as Array<{
    name: string;
  }>;
  if (!eventColumns.some((column) => column.name === 'autopilot_outbox_id')) {
    database.exec('ALTER TABLE session_events ADD COLUMN autopilot_outbox_id INTEGER');
    database.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS session_events_autopilot_outbox ON session_events(session_id, autopilot_outbox_id)',
    );
  }
  const controlColumns = database.prepare('PRAGMA table_info(autopilot_controls)').all() as Array<{
    name: string;
  }>;
  if (!controlColumns.some((column) => column.name === 'turn_id'))
    database.exec('ALTER TABLE autopilot_controls ADD COLUMN turn_id TEXT');
}

function migrateManagedProvider(database: DatabaseSync): void {
  // Publish the discriminator and writer fence atomically. An interrupted
  // upgrade must never leave only some managed/uncertain rows protected.
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`DROP TRIGGER IF EXISTS managed_provider_insert;
      DROP TRIGGER IF EXISTS managed_provider_update;
      DROP TRIGGER IF EXISTS forget_fence_update;
      DROP TRIGGER IF EXISTS invalidated_session_update;
      UPDATE relay_sessions SET provider='codex-managed-v1'
      WHERE provider='codex' AND (account_json <> '{"mode":"legacy"}' OR EXISTS (
        SELECT 1 FROM session_account_bindings b WHERE b.session_id=relay_sessions.id
        AND b.account_json <> '{"mode":"legacy"}'
      ));
      CREATE TRIGGER managed_provider_insert BEFORE INSERT ON relay_sessions
      WHEN NEW.provider IS NOT 'codex-managed-v1' AND (
        NEW.account_json <> '{"mode":"legacy"}' OR EXISTS (
          SELECT 1 FROM session_account_bindings WHERE session_id=NEW.id AND account_json <> '{"mode":"legacy"}'
        ) OR EXISTS (
          SELECT 1 FROM relay_sessions WHERE id=NEW.id AND
          (provider='codex-managed-v1' OR account_json <> '{"mode":"legacy"}')
        )
      ) BEGIN SELECT RAISE(ABORT, 'MANAGED_SESSION_WRITE_DENIED'); END;
      CREATE TRIGGER managed_provider_update BEFORE UPDATE ON relay_sessions
      WHEN NEW.provider IS NOT 'codex-managed-v1' AND (
        OLD.provider='codex-managed-v1' OR OLD.account_json <> '{"mode":"legacy"}' OR
        NEW.account_json <> '{"mode":"legacy"}' OR EXISTS (
          SELECT 1 FROM session_account_bindings WHERE session_id=NEW.id AND account_json <> '{"mode":"legacy"}'
        )
      ) BEGIN SELECT RAISE(ABORT, 'MANAGED_SESSION_WRITE_DENIED'); END;`);
    // Lifecycle fences intentionally ignore ordinary writes, including for
    // forgotten/invalidated rows that must still become unreadable to old
    // consumers. Suspend only these two update fences under this write lock,
    // then restore the same predicates before publishing any provider changes.
    database.exec(forgetUpdateFence);
    database.exec(invalidatedSessionUpdateFence);
    const unsafe = database
      .prepare(
        `SELECT 1 FROM relay_sessions
      WHERE provider='codex' AND (account_json <> '{"mode":"legacy"}' OR EXISTS (
        SELECT 1 FROM session_account_bindings b WHERE b.session_id=relay_sessions.id
        AND b.account_json <> '{"mode":"legacy"}'
      )) LIMIT 1`,
      )
      .get();
    if (unsafe) throw new Error('MANAGED_SESSION_MIGRATION_INCOMPLETE');
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
