/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DatabaseSync } from 'node:sqlite';
import { parseSessionAccount } from '../../features/sessions/model/account-binding.js';
import type { SessionAccount } from '../../features/sessions/model/account-binding.js';
import { isLlmProvider, type LlmProvider } from '../../../shared/contracts/llm-provider.js';
import {
  canonicalSessionWorkspace,
  type SqliteWorkspaceLifecycle,
} from './sqlite-workspace-lifecycle.js';

import {
  createEffectiveSkillSelection,
  createSessionExecutionPolicy,
  type RelaySessionSnapshot,
} from '../../features/sessions/model/relay-session.js';

type Row = {
  account_json: string;
  reserved_account_json: string | null;
  id: string;
  workspace_id: string;
  workspace_path: string;
  provider: string | null;
  profile: string;
  model: string | null;
  branch: string | null;
  sandbox: string | null;
  approval_policy: string | null;
  thread_id: string | null;
  state: RelaySessionSnapshot['state'];
  desired_state: RelaySessionSnapshot['desiredState'];
  active_turn_id: string | null;
  protocol_version: string | null;
  attention_tool_capability: string | null;
  failure_count: number;
  effective_skill_selection_json: string | null;
  last_org_plan_json: string | null;
  model_settings_json: string | null;
  self_debug_json: string | null;
  created_at: string;
  updated_at: string;
};

export class SqliteSessionRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly workspaceLifecycle?: SqliteWorkspaceLifecycle,
  ) {}
  // NULL follows app settings. An empty value explicitly disables signing.
  signingOverride(id: string): string | null {
    const row = this.db.prepare('SELECT git_signing FROM relay_sessions WHERE id=?').get(id);
    if (!row) throw new Error('SESSION_NOT_FOUND');
    return row.git_signing as string | null;
  }
  setSigningOverride(id: string, fingerprint: string | null): void {
    if (
      !this.db.prepare('UPDATE relay_sessions SET git_signing=? WHERE id=?').run(fingerprint, id)
        .changes
    )
      throw new Error('SESSION_NOT_FOUND');
  }
  accountInvalidated(id: string): boolean {
    return (
      Boolean(
        this.db.prepare('SELECT 1 FROM session_account_invalidations WHERE session_id=?').get(id),
      ) ||
      Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM session_forget_operations WHERE session_id=? AND phase='completed'",
          )
          .get(id),
      )
    );
  }
  markAccountManaged(): void {
    this.db
      .prepare('INSERT OR IGNORE INTO account_installation_state (id,managed) VALUES (1,1)')
      .run();
  }
  accountInstallationManaged(): boolean {
    if (this.db.prepare('SELECT 1 FROM account_installation_state WHERE id=1').get()) return true;
    const records = this.db
      .prepare(
        'SELECT account_json FROM session_account_bindings UNION ALL SELECT account_json FROM relay_sessions',
      )
      .all() as Array<{ account_json: string }>;
    for (const record of records) {
      try {
        if (parseAccountJson(record.account_json).mode !== 'managed') continue;
      } catch {
        /* Corruption is never evidence of a never-managed installation. */
      }
      this.markAccountManaged();
      return true;
    }
    return false;
  }
  reservedAccount(id: string): SessionAccount | null {
    if (this.accountInvalidated(id)) throw new Error('BINDING_INVALID');
    const row = this.db
      .prepare('SELECT account_json FROM session_account_bindings WHERE session_id=?')
      .get(id) as Pick<Row, 'account_json'> | undefined;
    return row ? parseAccountJson(row.account_json) : null;
  }
  /** Private host verified renewal only; account, principal and history association never change. */
  renewAccount(id: string, previous: SessionAccount, next: SessionAccount): void {
    const before = parseSessionAccount(previous);
    const after = parseSessionAccount(next);
    if (
      before.mode !== 'managed' ||
      after.mode !== 'managed' ||
      ['accountRef', 'principalRef', 'workspaceRef', 'sessionRef', 'scopeRevision'].some(
        (key) =>
          before.binding[key as keyof typeof before.binding] !==
          after.binding[key as keyof typeof after.binding],
      ) ||
      after.binding.sessionRef !== id ||
      after.binding.sessionEpoch <= before.binding.sessionEpoch ||
      after.binding.credentialGeneration < before.binding.credentialGeneration ||
      after.binding.bindingRef === before.binding.bindingRef
    )
      throw new Error('BINDING_INVALID');
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT renew_account' : 'BEGIN IMMEDIATE');
    try {
      const current = this.find(id);
      if (!current || JSON.stringify(current.account) !== JSON.stringify(before))
        throw new Error('BINDING_INVALID');
      this.db
        .prepare(
          'UPDATE session_account_bindings SET account_json=? WHERE session_id=? AND account_json=?',
        )
        .run(JSON.stringify(after), id, JSON.stringify(before));
      this.db
        .prepare('UPDATE relay_sessions SET account_json=? WHERE id=? AND account_json=?')
        .run(JSON.stringify(after), id, JSON.stringify(before));
      if (JSON.stringify(this.find(id)?.account) !== JSON.stringify(after))
        throw new Error('BINDING_INVALID');
      this.markAccountManaged();
      this.db.exec(nested ? 'RELEASE renew_account' : 'COMMIT');
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO renew_account; RELEASE renew_account' : 'ROLLBACK');
      throw error;
    }
  }
  reserveAccount(id: string, value: SessionAccount): void {
    if (this.accountInvalidated(id)) throw new Error('BINDING_INVALID');
    const account = parseSessionAccount(value);
    if (account.mode === 'managed') this.markAccountManaged();
    if (account.mode === 'managed' && account.binding.sessionRef !== id)
      throw new Error('BINDING_INVALID');
    const json = JSON.stringify(account);
    const stored = this.db.prepare('SELECT account_json FROM relay_sessions WHERE id=?').get(id) as
      Pick<Row, 'account_json'> | undefined;
    if (stored && JSON.stringify(parseAccountJson(stored.account_json)) !== json)
      throw new Error('BINDING_INVALID');
    this.db
      .prepare(
        'INSERT INTO session_account_bindings (session_id,account_json) VALUES (?,?) ON CONFLICT(session_id) DO NOTHING',
      )
      .run(id, json);
    const prior = this.db
      .prepare('SELECT account_json FROM session_account_bindings WHERE session_id=?')
      .get(id) as Pick<Row, 'account_json'>;
    if (JSON.stringify(parseAccountJson(prior.account_json)) !== json)
      throw new Error('BINDING_INVALID');
  }
  save(session: RelaySessionSnapshot, requireAdmission = false): void {
    const account = parseSessionAccount(session.account ?? { mode: 'legacy' });
    if (
      account.mode === 'managed' &&
      (session.provider !== 'codex' || account.binding.sessionRef !== session.id)
    )
      throw new Error('BINDING_INVALID');
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT save_session' : 'BEGIN IMMEDIATE');
    try {
      // A Forget tombstone takes precedence over admission and late status writes.
      if (
        this.db
          .prepare('SELECT 1 FROM session_forget_operations WHERE session_id=?')
          .get(session.id)
      ) {
        this.db.exec(nested ? 'RELEASE save_session' : 'COMMIT');
        return;
      }
      this.workspaceLifecycle?.assertSave(session, requireAdmission);
      this.reserveAccount(session.id, account);
      this.db
        .prepare(
          'INSERT INTO relay_sessions (id,workspace_id,workspace_path,provider,profile,model,branch,sandbox,approval_policy,thread_id,state,desired_state,active_turn_id,protocol_version,attention_tool_capability,failure_count,effective_skill_selection_json,last_org_plan_json,model_settings_json,self_debug_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,workspace_path=excluded.workspace_path,provider=excluded.provider,profile=excluded.profile,model=excluded.model,branch=excluded.branch,sandbox=excluded.sandbox,approval_policy=excluded.approval_policy,thread_id=excluded.thread_id,state=excluded.state,desired_state=excluded.desired_state,active_turn_id=excluded.active_turn_id,protocol_version=excluded.protocol_version,attention_tool_capability=excluded.attention_tool_capability,failure_count=excluded.failure_count,effective_skill_selection_json=excluded.effective_skill_selection_json,last_org_plan_json=excluded.last_org_plan_json,model_settings_json=excluded.model_settings_json,self_debug_json=excluded.self_debug_json,updated_at=excluded.updated_at',
        )
        .run(
          session.id,
          session.workspaceId,
          this.workspaceLifecycle
            ? canonicalSessionWorkspace(session.workspacePath)
            : session.workspacePath,
          account.mode !== 'legacy' ? 'codex-managed-v1' : session.provider,
          session.profile,
          session.model ?? null,
          session.branch ?? null,
          session.executionPolicy?.sandbox ?? null,
          session.executionPolicy?.approvalPolicy ?? null,
          session.threadId,
          session.state,
          session.desiredState,
          session.activeTurnId,
          session.protocolVersion,
          session.attentionToolCapability ?? null,
          session.failureCount,
          session.effectiveSkillSelection === undefined
            ? null
            : JSON.stringify(session.effectiveSkillSelection),
          session.lastOrgPlan === undefined ? null : JSON.stringify(session.lastOrgPlan),
          session.modelSettings === undefined ? null : JSON.stringify(session.modelSettings),
          session.selfDebug ? JSON.stringify(session.selfDebug) : null,
          session.createdAt,
          session.updatedAt,
        );
      this.db
        .prepare('UPDATE relay_sessions SET account_json=? WHERE id=?')
        .run(JSON.stringify(account), session.id);
      this.db.exec(nested ? 'RELEASE save_session' : 'COMMIT');
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO save_session; RELEASE save_session' : 'ROLLBACK');
      throw error;
    }
  }
  find(id: string): RelaySessionSnapshot | null {
    const row = this.db
      .prepare(
        'SELECT r.*, b.account_json AS reserved_account_json FROM relay_sessions r LEFT JOIN session_account_bindings b ON b.session_id=r.id WHERE r.id = ?',
      )
      .get(id) as Row | undefined;
    const provider = row?.provider === 'codex-managed-v1' ? 'codex' : (row?.provider ?? 'codex');
    if (row && this.accountInvalidated(id)) throw new Error('BINDING_INVALID');
    return row && isLlmProvider(provider) ? map(row, provider, readAccount(row, provider)) : null;
  }
  list(): RelaySessionSnapshot[] {
    return (
      this.db
        .prepare(
          'SELECT r.*, b.account_json AS reserved_account_json FROM relay_sessions r LEFT JOIN session_account_bindings b ON b.session_id=r.id ORDER BY r.updated_at DESC',
        )
        .all() as Row[]
    ).flatMap((row) => {
      if (this.accountInvalidated(row.id)) return [];
      const provider = row.provider === 'codex-managed-v1' ? 'codex' : (row.provider ?? 'codex');
      if (!isLlmProvider(provider)) return [];
      let account: SessionAccount;
      try {
        account = readAccount(row, provider);
      } catch {
        return [];
      } // Quarantine this row from the runnable roster; retain history and scratch.
      return [map(row, provider, account)];
    });
  }
  /** Scratch ownership survives removal of a provider from the runnable roster. */
  scratchOwners(): Array<{ id: string; workspacePath: string }> {
    return this.db
      .prepare('SELECT id, workspace_path AS workspacePath FROM relay_sessions')
      .all() as Array<{ id: string; workspacePath: string }>;
  }
  workspacePathForId(id: string): string | undefined {
    const row = this.db
      .prepare('SELECT workspace_path FROM relay_sessions WHERE workspace_id = ? LIMIT 1')
      .get(id) as Pick<Row, 'workspace_path'> | undefined;
    return row?.workspace_path;
  }
  /** Workspace locators outlive Forget; they never grant deletion authority. */
  knownWorkspacePaths(): string[] {
    return (
      this.db.prepare('SELECT workspace_path FROM scratch_known_workspaces').all() as {
        workspace_path: string;
      }[]
    ).map((row) => row.workspace_path);
  }
  remove(id: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_account_invalidations(session_id)
         SELECT ? WHERE EXISTS (
           SELECT 1 FROM session_account_bindings WHERE session_id=? AND account_json <> '{"mode":"legacy"}'
           UNION ALL SELECT 1 FROM relay_sessions WHERE id=? AND account_json <> '{"mode":"legacy"}'
         )`,
      )
      .run(id, id, id);
    this.db.prepare('DELETE FROM relay_sessions WHERE id = ?').run(id);
  }
}
function parseAccountJson(value: string): SessionAccount {
  try {
    return parseSessionAccount(JSON.parse(value));
  } catch {
    throw new Error('BINDING_INVALID');
  }
}

function readAccount(row: Row, provider: LlmProvider): SessionAccount {
  const account = parseAccountJson(row.account_json);
  if (row.provider === 'codex-managed-v1' && account.mode === 'legacy')
    throw new Error('BINDING_INVALID');
  if (account.mode === 'managed' && (provider !== 'codex' || account.binding.sessionRef !== row.id))
    throw new Error('BINDING_INVALID');
  if (row.reserved_account_json === null) {
    if (account.mode !== 'legacy') throw new Error('BINDING_INVALID');
  } else if (
    JSON.stringify(parseAccountJson(row.reserved_account_json)) !== JSON.stringify(account)
  )
    throw new Error('BINDING_INVALID');
  return account;
}

function map(row: Row, provider: LlmProvider, account: SessionAccount): RelaySessionSnapshot {
  const sandbox = row.sandbox ?? null;
  const approvalPolicy = row.approval_policy ?? null;
  if (approvalPolicy === null && sandbox !== null)
    throw new Error('SESSION_EXECUTION_POLICY_INVALID');
  const executionPolicy =
    approvalPolicy === null
      ? undefined
      : createSessionExecutionPolicy({ sandbox: sandbox ?? undefined, approvalPolicy });
  const effectiveSkillSelection = row.effective_skill_selection_json
    ? createEffectiveSkillSelection(
        JSON.parse(row.effective_skill_selection_json) as {
          selectedProfileName?: string;
          skills: Array<{ name: string; path: string; enabled: boolean }>;
        },
      )
    : undefined;
  const lastOrgPlan = row.last_org_plan_json
    ? (JSON.parse(row.last_org_plan_json) as RelaySessionSnapshot['lastOrgPlan'])
    : undefined;
  return {
    account,
    id: row.id,
    workspaceId: row.workspace_id,
    workspacePath: row.workspace_path,
    provider,
    profile: row.profile,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.model_settings_json
      ? {
          modelSettings: JSON.parse(
            row.model_settings_json,
          ) as RelaySessionSnapshot['modelSettings'],
        }
      : {}),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(executionPolicy === undefined ? {} : { executionPolicy }),
    threadId: row.thread_id,
    state: row.state,
    desiredState: row.desired_state,
    activeTurnId: row.active_turn_id,
    protocolVersion: row.protocol_version,
    ...(row.attention_tool_capability === 'supported'
      ? { attentionToolCapability: 'supported' as const }
      : {}),
    failureCount: row.failure_count,
    ...(effectiveSkillSelection === undefined ? {} : { effectiveSkillSelection }),
    ...(lastOrgPlan === undefined ? {} : { lastOrgPlan }),
    ...(row.self_debug_json
      ? { selfDebug: JSON.parse(row.self_debug_json) as RelaySessionSnapshot['selfDebug'] }
      : {}),
    pendingInteractions: [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
