/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { SqliteSessionRepository } from './sqlite-session-repository.js';
import { RelaySession } from '../../features/sessions/model/relay-session.js';
import type { SessionAccount } from '../../features/sessions/model/account-binding.js';

const managed: SessionAccount = {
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
const session = (id: string, account: SessionAccount) =>
  RelaySession.create({
    id,
    account,
    workspaceId: 'w',
    workspacePath: '/workspace',
    profile: 'default',
    provider: 'codex',
    effectiveSkillSelection: { skills: [] },
    now: '2026-12-24T05:30:00Z',
  }).snapshot;

it.each([
  'downgraded row',
  'malformed row',
  'malformed reservation',
  'missing reservation',
  'foreign session',
  'migration reset',
] as const)(
  'quarantines %s after migration and database reopen without losing unrelated sessions',
  (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'relay-account-'));
    const file = join(root, 'relay.sqlite');
    let db = new DatabaseSync(file);
    try {
      migrate(db);
      const repository = new SqliteSessionRepository(db);
      repository.save(session('managed', managed));
      repository.save(session('healthy', { mode: 'legacy' }));
      switch (scenario) {
        case 'downgraded row':
          db.prepare('UPDATE relay_sessions SET account_json=? WHERE id=?').run(
            '{"mode":"legacy"}',
            'managed',
          );
          break;
        case 'malformed row':
          db.prepare('UPDATE relay_sessions SET account_json=? WHERE id=?').run(
            '{synthetic-private-marker',
            'managed',
          );
          break;
        case 'malformed reservation':
          db.prepare('UPDATE session_account_bindings SET account_json=? WHERE session_id=?').run(
            '{synthetic-private-marker',
            'managed',
          );
          break;
        case 'missing reservation':
          db.prepare('DELETE FROM session_account_bindings WHERE session_id=?').run('managed');
          break;
        case 'foreign session': {
          const account = JSON.stringify({
            ...managed,
            binding: { ...managed.binding, sessionRef: 'other' },
          });
          db.prepare('UPDATE relay_sessions SET account_json=? WHERE id=?').run(account, 'managed');
          db.prepare('UPDATE session_account_bindings SET account_json=? WHERE session_id=?').run(
            account,
            'managed',
          );
          break;
        }
        case 'migration reset':
          db.exec('DROP TRIGGER managed_provider_insert; DROP TRIGGER managed_provider_update');
          db.exec('ALTER TABLE relay_sessions DROP COLUMN account_json');
          break;
      }
      db.close();
      db = new DatabaseSync(file);
      migrate(db);
      migrate(db);
      const reopened = new SqliteSessionRepository(db);
      expect(() => reopened.find('managed')).toThrow(/^BINDING_INVALID$/);
      expect(reopened.list().map((row) => row.id)).toEqual(['healthy']);
      expect(reopened.scratchOwners().map((row) => row.id)).toContain('managed');
      expect(db.prepare('SELECT COUNT(*) AS count FROM relay_sessions').get()?.count).toBe(2);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('denies a stored managed binding on an unsupported provider', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const repository = new SqliteSessionRepository(db);
    repository.save(session('managed', managed));
    // Simulate out-of-band corruption beyond the cooperative old-writer fence.
    db.exec('DROP TRIGGER managed_provider_update');
    db.prepare('UPDATE relay_sessions SET provider=? WHERE id=?').run('other-provider', 'managed');
    expect(repository.find('managed')).toBeNull();
    expect(repository.list()).toEqual([]);
  } finally {
    db.close();
  }
});

it('retains explicit legacy rows without a reservation from pre-binding databases', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const repository = new SqliteSessionRepository(db);
    repository.save(session('old', { mode: 'legacy' }));
    db.prepare('DELETE FROM session_account_bindings WHERE session_id=?').run('old');
    expect(repository.find('old')?.account).toEqual({ mode: 'legacy' });
    expect(repository.list().map((row) => row.id)).toEqual(['old']);
    expect(() =>
      repository.reserveAccount('old', {
        mode: 'managed',
        binding: { ...managed.binding, sessionRef: 'old' },
      }),
    ).toThrow(/^BINDING_INVALID$/);
    expect(
      db.prepare('SELECT 1 FROM session_account_bindings WHERE session_id=?').get('old'),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

it.each(['managed', 'malformed'])(
  'retains migrated %s evidence before SQL deletion even when its reservation is missing',
  (kind) => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      const repository = new SqliteSessionRepository(db);
      const original = session('managed', managed);
      repository.save(original);
      db.exec('DELETE FROM account_installation_state; DELETE FROM session_account_bindings');
      if (kind === 'malformed')
        db.prepare('UPDATE relay_sessions SET account_json=? WHERE id=?').run(
          '{synthetic-private-marker',
          'managed',
        );
      migrate(db);
      expect(db.prepare('SELECT managed FROM account_installation_state WHERE id=1').get()).toEqual(
        { managed: 1 },
      );
      db.prepare('DELETE FROM relay_sessions WHERE id=?').run('managed');
      expect(repository.accountInvalidated('managed')).toBe(true);
      expect(() => repository.save(original)).toThrow(/^BINDING_INVALID$/);
      expect(repository.find('managed')).toBeNull();
    } finally {
      db.close();
    }
  },
);
