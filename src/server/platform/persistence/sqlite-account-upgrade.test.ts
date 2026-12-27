/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { SqliteSessionRepository } from './sqlite-session-repository.js';
import { SqliteWorkspaceLifecycle } from './sqlite-workspace-lifecycle.js';
import { RelaySession } from '../../features/sessions/model/relay-session.js';
import type { SessionAccount } from '../../features/sessions/model/account-binding.js';
import { WorkspaceSessionConflict } from '../../features/sessions/application/workspace-conflict.js';

const roots: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'account-upgrade-'));
  roots.push(root);
  const file = join(root, 'relay.sqlite');
  const db = new DatabaseSync(file);
  databases.push(db);
  migrate(db);
  const repository = new SqliteSessionRepository(db);
  const account: SessionAccount = {
    mode: 'managed',
    binding: {
      bindingRef: 'binding-a',
      accountRef: 'account-a',
      principalRef: 'principal-a',
      workspaceRef: 'workspace-a',
      sessionRef: 'managed',
      sessionEpoch: 1,
      credentialGeneration: 1,
      scopeRevision: 1,
    },
  };
  const legacy = RelaySession.create({
    id: 'legacy',
    workspaceId: 'workspace-a',
    workspacePath: root,
    provider: 'codex',
    profile: 'default',
    model: 'synthetic-model',
    modelSettings: { reasoningEffort: 'medium' },
    effectiveSkillSelection: { skills: [] },
    now: '2026-12-24T00:00:00Z',
  }).bindThread('original-thread', '2026-12-24T00:00:00Z').snapshot;
  const managed = { ...legacy, id: 'managed', threadId: 'managed-thread', account };
  return { db, file, repository, legacy, managed };
}

it('rejects old writes before changing managed history and permits current saves and legacy rollback', () => {
  const f = fixture();
  f.repository.save(f.managed);
  const before = f.repository.find('managed');
  expect(() =>
    f.db
      .prepare(
        "UPDATE relay_sessions SET provider='codex', thread_id='foreign-thread', workspace_id='foreign', model='foreign' WHERE id='managed'",
      )
      .run(),
  ).toThrow('MANAGED_SESSION_WRITE_DENIED');
  expect(f.repository.find('managed')).toEqual(before);
  f.repository.save({ ...f.managed, model: 'current-model' });
  expect(f.repository.find('managed')?.model).toBe('current-model');
  f.repository.save(f.legacy);
  f.db.prepare("UPDATE relay_sessions SET model='rollback-model' WHERE id='legacy'").run();
  expect(f.repository.find('legacy')).toMatchObject({
    account: { mode: 'legacy' },
    threadId: 'original-thread',
    model: 'rollback-model',
  });
  const reopened = new DatabaseSync(f.file);
  databases.push(reopened);
  migrate(reopened);
  expect(new SqliteSessionRepository(reopened).find('managed')).toEqual(
    f.repository.find('managed'),
  );
});

it('fences old inserts for managed reservations before publication', () => {
  const f = fixture();
  f.repository.reserveAccount('managed', f.managed.account);
  expect(() =>
    f.db
      .prepare(
        "INSERT INTO relay_sessions(id,workspace_id,workspace_path,provider,profile,state,desired_state,created_at,updated_at) VALUES ('managed','foreign','/foreign','codex','default','ready','active','t','t')",
      )
      .run(),
  ).toThrow('MANAGED_SESSION_WRITE_DENIED');
  expect(f.repository.find('managed')).toBeNull();
  f.repository.save(f.managed);
  expect(f.repository.find('managed')?.threadId).toBe('managed-thread');
});

it('counts a managed provider as the sole workspace writer', () => {
  const f = fixture();
  f.repository.save(f.managed);
  const guarded = new SqliteSessionRepository(f.db, new SqliteWorkspaceLifecycle(f.db));
  expect(() => guarded.save(f.legacy)).toThrow(WorkspaceSessionConflict);
  try {
    guarded.save(f.legacy);
  } catch (error) {
    expect(error).toMatchObject({ code: 'SESSION_WORKSPACE_BUSY', sessionId: 'managed' });
  }
  expect(f.repository.find('legacy')).toBeNull();
});

it('rolls back a real migration fault across valid and uncertain managed rows, then installs all guards', () => {
  const f = fixture();
  f.repository.save(f.managed);
  f.repository.save(f.legacy);
  f.db.exec(`DROP TRIGGER managed_provider_insert; DROP TRIGGER managed_provider_update;
    UPDATE relay_sessions SET provider='codex' WHERE id='managed';
    UPDATE relay_sessions SET account_json='{malformed' WHERE id='legacy';
    CREATE TRIGGER injected_migration_fault BEFORE UPDATE OF provider ON relay_sessions
    WHEN NEW.id='legacy' BEGIN SELECT RAISE(ABORT, 'INJECTED_MIGRATION_INTERRUPTION'); END;`);
  const before = f.db.prepare('SELECT * FROM relay_sessions ORDER BY id').all();
  expect(() => migrate(f.db)).toThrow('INJECTED_MIGRATION_INTERRUPTION');
  expect(f.db.isTransaction).toBe(false);
  expect(f.db.prepare('SELECT * FROM relay_sessions ORDER BY id').all()).toEqual(before);
  f.db.exec('DROP TRIGGER injected_migration_fault');
  migrate(f.db);
  migrate(f.db);
  expect(f.db.prepare('SELECT provider FROM relay_sessions').all()).toEqual([
    { provider: 'codex-managed-v1' },
    { provider: 'codex-managed-v1' },
  ]);
  expect(f.repository.find('managed')?.threadId).toBe('managed-thread');
  expect(() => f.repository.find('legacy')).toThrow('BINDING_INVALID');
  expect(f.repository.list().map((row) => row.id)).toEqual(['managed']);
  expect(() =>
    f.db.prepare("UPDATE relay_sessions SET provider='codex' WHERE id='legacy'").run(),
  ).toThrow('MANAGED_SESSION_WRITE_DENIED');
});

it.each(['forget', 'invalidation', 'both'] as const)(
  'atomically tags pre-guard managed rows behind the %s fence and retains that fence',
  (kind) => {
    const f = fixture();
    f.repository.save(f.managed);
    f.repository.save(f.legacy);
    f.db.exec(`DROP TRIGGER managed_provider_insert; DROP TRIGGER managed_provider_update;
      UPDATE relay_sessions SET provider='codex' WHERE id='managed';`);
    if (kind !== 'invalidation')
      f.db
        .prepare(
          'INSERT INTO session_forget_operations(session_id,operation_id,phase,updated_at) VALUES (?,?,?,?)',
        )
        .run('managed', '11111111-1111-4111-8111-111111111111', 'failed', '2026-12-24T00:00:00Z');
    if (kind !== 'forget')
      f.db
        .prepare('INSERT INTO session_account_invalidations(session_id) VALUES (?)')
        .run('managed');
    const row = () => f.db.prepare("SELECT * FROM relay_sessions WHERE id='managed'").get();
    const original = row();
    const reservation = f.db
      .prepare("SELECT * FROM session_account_bindings WHERE session_id='managed'")
      .get();
    const triggers = () =>
      f.db
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('forget_fence_update','invalidated_session_update') ORDER BY name",
        )
        .all();
    const beforeTriggers = triggers();
    f.db.exec(`CREATE TRIGGER injected_provider_fault BEFORE UPDATE OF provider ON relay_sessions
      WHEN NEW.id='managed' BEGIN SELECT RAISE(ABORT, 'INJECTED_PROVIDER_FAULT'); END;`);
    expect(() => migrate(f.db)).toThrow('INJECTED_PROVIDER_FAULT');
    expect(f.db.isTransaction).toBe(false);
    expect(row()).toEqual(original);
    expect(triggers()).toEqual(beforeTriggers);
    expect(
      f.db.prepare("UPDATE relay_sessions SET model='foreign' WHERE id='managed'").run().changes,
    ).toBe(0);
    expect(row()).toEqual(original);
    f.db.exec('DROP TRIGGER injected_provider_fault');
    migrate(f.db);
    migrate(f.db);
    expect(row()).toEqual({ ...original, provider: 'codex-managed-v1' });
    expect(
      f.db.prepare("SELECT * FROM session_account_bindings WHERE session_id='managed'").get(),
    ).toEqual(reservation);
    expect(
      f.db
        .prepare("UPDATE relay_sessions SET model='foreign',thread_id='foreign' WHERE id='managed'")
        .run().changes,
    ).toBe(0);
    expect(row()).toEqual({ ...original, provider: 'codex-managed-v1' });
    expect(
      f.db.prepare("UPDATE relay_sessions SET model='rollback-model' WHERE id='legacy'").run()
        .changes,
    ).toBe(1);
    expect(f.repository.find('legacy')?.model).toBe('rollback-model');
    const reopened = new DatabaseSync(f.file);
    databases.push(reopened);
    migrate(reopened);
    expect(
      reopened.prepare("SELECT provider FROM relay_sessions WHERE id='managed'").get(),
    ).toEqual({ provider: 'codex-managed-v1' });
    expect(
      reopened.prepare("UPDATE relay_sessions SET model='foreign' WHERE id='managed'").run()
        .changes,
    ).toBe(0);
  },
);

it('aborts instead of committing if an unrelated trigger silently skips an eligible provider row', () => {
  const f = fixture();
  f.repository.save(f.managed);
  f.db.exec(`DROP TRIGGER managed_provider_insert; DROP TRIGGER managed_provider_update;
    UPDATE relay_sessions SET provider='codex' WHERE id='managed';
    CREATE TRIGGER unrelated_provider_ignore BEFORE UPDATE OF provider ON relay_sessions
    WHEN NEW.id='managed' BEGIN SELECT RAISE(IGNORE); END;`);
  const before = f.db.prepare('SELECT * FROM relay_sessions').all();
  expect(() => migrate(f.db)).toThrow('MANAGED_SESSION_MIGRATION_INCOMPLETE');
  expect(f.db.isTransaction).toBe(false);
  expect(f.db.prepare('SELECT * FROM relay_sessions').all()).toEqual(before);
  expect(
    f.db
      .prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name IN ('forget_fence_update','invalidated_session_update')",
      )
      .get(),
  ).toEqual({ count: 2 });
});
