/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { composeRelayApp } from './composition.js';
import { createRelyingPartyConfig } from './config.js';
import { RelaySession } from './features/sessions/model/relay-session.js';
import { openRelayDatabase } from './platform/persistence/sqlite.js';
import { SqliteSessionRepository } from './platform/persistence/sqlite-session-repository.js';
import { SqliteRuntimeReleaseStore } from './platform/persistence/sqlite-runtime-release-store.js';
import { migrate } from './platform/persistence/migrate.js';
import { mobileScratchOwnerId } from './platform/scratch/scratch-filesystem.js';

it('compacts through Clean TMP and deletes released scratch only on explicit request', async () => {
  const base = join(process.cwd(), 'tmp', 'mobile-maintenance-tests');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'maintenance-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'state');
  const dbPath = join(dataDir, 'relay.sqlite');
  const db = openRelayDatabase(dbPath);
  let app: Awaited<ReturnType<typeof composeRelayApp>> | undefined;
  try {
    await mkdir(workspace);
    migrate(db);
    const sessions = new SqliteSessionRepository(db);
    const releases = new SqliteRuntimeReleaseStore(db);
    const seed = async (label: string, released: boolean, receipt: boolean, borrowed = false) => {
      const session = {
        ...RelaySession.create({
          id: label,
          workspaceId: workspace,
          workspacePath: workspace,
          provider: 'codex',
          profile: 'default',
          effectiveSkillSelection: { skills: [] },
          now: '2026-01-01T00:00:00.000Z',
        }).snapshot,
        state: released ? ('released' as const) : ('ready' as const),
        desiredState: released ? ('stopped' as const) : ('active' as const),
        threadId: `thread-${label}`,
      };
      sessions.save(session);
      if (receipt) releases.confirm(session);
      const ownerId = mobileScratchOwnerId(session.id);
      const owner = join(workspace, 'tmp', 'sessions', ownerId);
      await mkdir(owner, { mode: 0o700, recursive: true });
      const timestamp = new Date().toISOString();
      await writeFile(
        join(owner, '.gestalt-owner.json'),
        JSON.stringify({
          schemaVersion: 1,
          ownerKind: 'mobile-session',
          ownerId,
          workspacePath: workspace,
          sessionId: session.id,
          createdAt: timestamp,
          providerThreads: [],
          authority: { kind: 'mobile-roster', sessionId: session.id },
        }),
        { mode: 0o600 },
      );
      if (borrowed) {
        const leaseId = randomUUID();
        await mkdir(join(owner, 'leases'), { mode: 0o700 });
        await writeFile(
          join(owner, 'leases', `${leaseId}.json`),
          JSON.stringify({
            schemaVersion: 1,
            ownerId,
            workspacePath: workspace,
            leaseId,
            state: 'active',
            processIdentity: randomUUID(),
            consumers: [ownerId],
            createdAt: timestamp,
            updatedAt: timestamp,
          }),
          { mode: 0o600 },
        );
      }
      const payload = join(owner, 'payload');
      await writeFile(payload, 'temporary file');
      return payload;
    };
    const reclaim = await seed('released', true, true);
    const unconfirmed = await seed('unconfirmed', true, false);
    const reopened = await seed('reopened', false, true);
    const borrowed = await seed('borrowed', true, true, true);
    const workspaceFile = join(workspace, 'source.txt');
    await writeFile(workspaceFile, 'workspace file');
    db.exec(`
      CREATE TABLE fixture (body BLOB);
      INSERT INTO fixture VALUES (zeroblob(2097152));
      DELETE FROM fixture;
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    const before = (await stat(dbPath)).size;
    app = await composeRelayApp({
      root: workspace,
      dataDir,
      homeDirectory: join(root, 'home'),
      relyingParty: createRelyingPartyConfig('http://localhost'),
      passkeyAuthEnabled: false,
      profiles: {
        list: async () => [],
        require: async () => {
          throw new Error('PROFILE_NOT_FOUND');
        },
      },
      installedCodexVersion: null,
    });

    const normal = await app.inject({
      method: 'POST',
      url: '/api/maintenance/clean-tmp',
      payload: {},
    });
    expect(normal.statusCode).toBe(200);
    expect(normal.json()).toMatchObject({
      compaction: { status: 'compacted', bytes: expect.any(Number) },
      folders: { removed: 0 },
    });
    expect((await stat(dbPath)).size).toBeLessThan(before);
    await expect(readFile(reclaim, 'utf8')).resolves.toBe('temporary file');

    const manual = await app.inject({
      method: 'POST',
      url: '/api/maintenance/clean-tmp',
      payload: { includeClosedSessions: true },
    });
    expect(manual.statusCode).toBe(200);
    expect(manual.json()).toMatchObject({
      folders: { removed: 1, skipped: 3 },
      reasons: { protected: 2, lease: 1 },
    });
    await expect(stat(reclaim)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const payload of [unconfirmed, reopened, borrowed])
      await expect(readFile(payload, 'utf8')).resolves.toBe('temporary file');
    expect(sessions.find('released')).toMatchObject({
      threadId: 'thread-released',
      state: 'released',
    });
    await expect(readFile(workspaceFile, 'utf8')).resolves.toBe('workspace file');
  } finally {
    await app?.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
