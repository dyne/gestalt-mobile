/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

type ConfigName = 'origin' | 'preview' | 'git';

function configPath(home: string, name: ConfigName): string {
  return join(home, '.codex-gestalt', 'gestalt-mobile', `${name}.json`);
}

export async function initializeHostConfigFile(
  home: string,
  name: ConfigName,
  settings: object,
): Promise<void> {
  const path = configPath(home, name);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) return;

  await publishHostConfig(path, name, settings, false);
}

export async function updateHostConfigFile(
  home: string,
  name: ConfigName,
  update: (saved: unknown) => object,
): Promise<void> {
  const path = configPath(home, name);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, `.${name}.lock.sqlite`);
  try {
    await (await open(lockPath, 'wx', 0o600)).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const metadata = await lstat(lockPath);
  if (!metadata.isFile() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0)
    throw new Error(`Invalid ${name} configuration lock`);

  // A SQLite write lock coordinates relay processes and releases when a holder
  // exits. Retry asynchronously so another request in this process can finish.
  using lock = new DatabaseSync(lockPath, { timeout: 0 });
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      lock.exec('BEGIN IMMEDIATE');
      break;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5 || performance.now() >= deadline)
        throw error;
      await delay(25);
    }
  }

  const saved = await readHostConfigFile(home, name);
  const published = await publishHostConfig(path, name, update(saved), saved !== undefined);
  if (!published) {
    // First launch may have installed its defaults while the file was missing.
    // Its create-only publication can never replace an existing config.
    const initialized = await readHostConfigFile(home, name);
    if (initialized === undefined) throw new Error(`Missing ${name} configuration`);
    await publishHostConfig(path, name, update(initialized), true);
  }
  // Closing the connection releases the lock. The transaction writes no SQLite data.
}

function configSizeLimit(name: ConfigName): number {
  // origin.json can contain two absolute filesystem paths.
  return name === 'origin' ? 16_384 : 4096;
}

async function publishHostConfig(
  path: string,
  name: ConfigName,
  settings: object,
  replace: boolean,
): Promise<boolean> {
  const contents = `${JSON.stringify(settings, null, 2)}\n`;
  if (Buffer.byteLength(contents) > configSizeLimit(name))
    throw new Error(`Invalid ${name} configuration size`);

  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, `.${name}-`));
  try {
    const candidate = join(staging, `${name}.json`);
    const file = await open(candidate, 'wx', 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(candidate, path);
    else await link(candidate, path);
    return true;
  } catch (error) {
    if (!replace && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readHostConfigFile(home: string, name: ConfigName): Promise<unknown> {
  const file = await open(
    configPath(home, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return;
  try {
    const limit = configSizeLimit(name);
    const metadata = await file.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size > limit
    )
      throw new Error(`Invalid ${name} configuration file`);
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === buffer.length) throw new Error(`Invalid ${name} configuration file`);
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}
