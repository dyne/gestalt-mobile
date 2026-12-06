/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FilesystemScratchCleanup } from '../platform/scratch/filesystem-scratch-cleanup.js';
import {
  managedScratchOwnerId,
  readManagedScratchAttribution,
  readManagedScratchLeases,
} from '../platform/scratch/managed-scratch-owner.js';
import { mobileScratchOwnerId, privateDirectory } from '../platform/scratch/scratch-filesystem.js';

function databasePaths(dataDir?: string) {
  const paths = new Set<string>();
  if (dataDir) paths.add(join(dataDir, 'relay.sqlite'));
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  for (const product of ['gestalt-mobile', 'codex-relay']) {
    const base = join(state, product);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{12}$/.test(entry.name)) continue;
      const path = join(base, entry.name, 'relay.sqlite');
      if (existsSync(path)) paths.add(path);
    }
  }
  return paths;
}

/** Locally installed launcher adapter. Read the relay roster without starting or migrating Mobile. */
export async function inspectForgottenScratch(workspace: string, apply: boolean, dataDir?: string) {
  const databases: DatabaseSync[] = [];
  let failed = false;
  try {
    const container = join(workspace, 'tmp', 'sessions');
    await privateDirectory(container, false);
    for (const path of databasePaths(dataDir)) {
      databases.push(new DatabaseSync(path, { readOnly: true }));
    }
    const roster = () =>
      databases.flatMap(
        (db) =>
          db.prepare('SELECT id, workspace_path AS workspacePath FROM relay_sessions').all() as {
            id: string;
            workspacePath: string;
          }[],
      );
    const authorities = databases.filter(
      (db) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('scratch_known_workspaces','session_forget_operations')",
          )
          .get()?.n === 2 &&
        db.prepare('SELECT 1 FROM scratch_known_workspaces WHERE workspace_path=?').get(workspace),
    );
    const store = new FilesystemScratchCleanup();
    for (const name of readdirSync(container)) {
      const ownerId = managedScratchOwnerId(name);
      if (!ownerId?.startsWith('mobile-')) continue;
      const path = join(container, name);
      if (!existsSync(path)) continue;
      const report = (state: string) => console.log(state, JSON.stringify(path));
      try {
        if (roster().some((row) => mobileScratchOwnerId(row.id) === ownerId)) {
          report('Keep (saved session)');
          continue;
        }
        const { marker } = await readManagedScratchAttribution(path, true);
        const id = marker.sessionId;
        const forgotten = () => {
          const records = authorities.flatMap((db) =>
            db.prepare('SELECT phase FROM session_forget_operations WHERE session_id=?').all(id),
          );
          return (
            records.length > 0 &&
            records.every((row) => row.phase === 'completed') &&
            !roster().some((row) => row.id === id)
          );
        };
        if (!forgotten()) {
          report('Keep (no confirmed Forget permitting cleanup in inspected databases)');
          continue;
        }
        if (
          (await readManagedScratchLeases(path, marker)).some(
            (lease) => lease.state !== 'released' || lease.consumers.length,
          )
        ) {
          report('Keep (unreleased lease)');
          continue;
        }
        if (!apply) {
          report('Forgotten (apply checks filesystem, locks and roster before removal)');
          continue;
        }
        const counts = await store.cleanWorkspace(workspace, roster, {
          onlyOwnerId: ownerId,
          authorized: forgotten,
        });
        if (counts.removed && !counts.failed && !counts.skipped)
          report('Removed forgotten scratch');
        else {
          const reasons = Object.entries(counts.reasons)
            .filter(([, n]) => n > 0)
            .map(([reason]) => reason);
          report('Retained (' + (reasons.join(', ') || 'owner changed') + ')');
          failed = true;
        }
      } catch (error) {
        report(
          'Could not inspect (' + (error instanceof Error ? error.message : 'unknown error') + ')',
        );
        failed = true;
      }
    }
  } finally {
    for (const db of databases) db.close();
  }
  return !failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [workspace, mode, dataDir] = process.argv.slice(2);
  if (!workspace || !['preview', 'apply'].includes(mode))
    throw new Error('Invalid cleanup invocation');
  process.exitCode = (await inspectForgottenScratch(workspace, mode === 'apply', dataDir)) ? 0 : 1;
}
