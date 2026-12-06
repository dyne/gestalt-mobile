/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { updateHostConfigFile } from './host-config-file.js';
import {
  initializeOriginHostConfig,
  readOriginHostConfig,
  saveOriginWorkspaceRoot,
} from './origin-host-config.js';

vi.mock(import('node:fs/promises'), async (load) => {
  const actual = await load();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const initial = { origin: 'https://relay.example', host: 'localhost', port: 4321, cwd: '/old' };

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'gestalt-origin-settings-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  return home;
}

describe('origin config workspace default', () => {
  it('retains the first launch defaults when saving before the config exists', async () => {
    const home = await fixture();
    await saveOriginWorkspaceRoot(home, '/next', initial);
    await initializeOriginHostConfig(home, initial);
    expect(await readOriginHostConfig(home)).toEqual({ ...initial, cwd: '/next' });
  });

  it('leaves the previous config usable when atomic publication fails', async () => {
    const home = await fixture();
    await initializeOriginHostConfig(home, initial);
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
    );
    await expect(saveOriginWorkspaceRoot(home, '/failed')).rejects.toMatchObject({
      code: 'ENOSPC',
    });
    expect(await readOriginHostConfig(home)).toEqual(initial);
    const files = await readdir(join(home, '.codex-gestalt', 'gestalt-mobile'));
    expect(files.sort()).toEqual(['.origin.lock.sqlite', 'origin.json']);
    await saveOriginWorkspaceRoot(home, '/retry');
    expect(await readOriginHostConfig(home)).toEqual({ ...initial, cwd: '/retry' });
  });

  it('preserves unrelated overlapping writes in this process and another process', async () => {
    const home = await fixture();
    await initializeOriginHostConfig(home, initial);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const contended = Promise.withResolvers<void>();
    const actualRename = (
      await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    ).rename;
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      entered.resolve();
      await release.promise;
      return actualRename(from, to);
    });
    const first = saveOriginWorkspaceRoot(home, '/next');
    const operations: Promise<unknown>[] = [first];
    const exec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        if (sql === 'BEGIN IMMEDIATE' && (error as { errcode?: number }).errcode === 5)
          contended.resolve();
        throw error;
      }
    });
    const timeout = AbortSignal.timeout(4_000);
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await waitForSignal(entered.promise, timeout);
      const local = updateHostConfigFile(home, 'origin', (settings) => ({
        ...(settings as typeof initial),
        port: 9443,
      }));
      operations.push(local);
      await waitForSignal(contended.promise, timeout);

      const moduleUrl = new URL('./host-config-file.ts', import.meta.url).href;
      child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          `
          import { DatabaseSync } from 'node:sqlite';
          import { updateHostConfigFile } from ${JSON.stringify(moduleUrl)};
          const exec = DatabaseSync.prototype.exec;
          let busy = false;
          DatabaseSync.prototype.exec = function (sql) {
            try { return exec.call(this, sql); }
            catch (error) {
              if (sql === 'BEGIN IMMEDIATE' && error.errcode === 5 && !busy) {
                busy = true;
                process.send('contended');
              }
              throw error;
            }
          };
          await updateHostConfigFile(process.argv[1], 'origin', (settings) => ({
            ...settings, host: '127.0.0.1',
          }));
        `,
          home,
        ],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      const exited = once(child, 'close');
      operations.push(exited);
      const [message] = await once(child, 'message', { signal: timeout });
      expect(message).toBe('contended');
      expect(await readOriginHostConfig(home)).toEqual(initial);
      release.resolve();
      await waitForSignal(Promise.all([first, local]), timeout);
      expect(await waitForSignal(exited, timeout)).toEqual([0, null]);
      expect(await readOriginHostConfig(home)).toEqual({
        ...initial,
        cwd: '/next',
        port: 9443,
        host: '127.0.0.1',
      });
    } finally {
      release.resolve();
      child?.kill();
      spy.mockRestore();
      await Promise.allSettled(operations);
    }
  }, 10_000);
});

async function waitForSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const onAbort = Promise.withResolvers<never>();
  const abort = () => onAbort.reject(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, onAbort.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
