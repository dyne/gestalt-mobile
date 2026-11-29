/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type ConfigName = 'origin' | 'preview';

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

  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, `.${name}-`));
  try {
    const candidate = join(staging, `${name}.json`);
    await writeFile(candidate, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    // Publish the complete file without replacing a concurrent writer's config.
    await link(candidate, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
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
    // origin.json can contain two absolute filesystem paths.
    const limit = name === 'origin' ? 16_384 : 4096;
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
