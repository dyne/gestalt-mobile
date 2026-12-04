/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { privateDirectory, readMarker } from './scratch-filesystem.js';

export const runtimeMarkerName = '.gestalt-runtime.json';
export const runtimeRootMaxBytes = 48;

export type RuntimeBinding = Readonly<{
  directory: string;
  token: string;
  identity: string;
  retiring?: true;
}>;
export type RuntimeOwner = Readonly<{
  ownerId: string;
  workspacePath: string;
}>;

function reject(): never {
  throw new Error('SESSION_SCRATCH_RUNTIME_INVALID');
}

export async function runtimeContainer(): Promise<string> {
  if (!process.getuid) reject();
  // /tmp is deliberately independent of TMPDIR and workspace depth. On macOS
  // resolve its system alias once; payload directories themselves are not links.
  return join(await realpath('/tmp'), `gs-${process.getuid()}`);
}

export async function runtimeIdentity(directory: string): Promise<string> {
  await privateDirectory(directory, false);
  const info = await lstat(directory, { bigint: true });
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export function runtimeRecord(owner: RuntimeOwner, runtime: RuntimeBinding) {
  return {
    schemaVersion: 2,
    ownerId: owner.ownerId,
    workspacePath: owner.workspacePath,
    token: runtime.token,
    identity: runtime.identity,
  };
}

/** Only a fresh exclusive directory may become a runtime allocation. */
export async function allocateRuntime(owner: RuntimeOwner): Promise<RuntimeBinding> {
  const container = await runtimeContainer();
  await privateDirectory(container, true);
  for (let attempt = 0; attempt < 16; attempt++) {
    const directory = join(container, randomBytes(10).toString('hex'));
    if (Buffer.byteLength(directory) > runtimeRootMaxBytes)
      throw new Error('SESSION_SCRATCH_RUNTIME_ROOT_TOO_LONG');
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    const runtime = {
      directory,
      token: randomBytes(32).toString('hex'),
      identity: await runtimeIdentity(directory),
    };
    const handle = await open(join(directory, runtimeMarkerName), 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(runtimeRecord(owner, runtime))}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return runtime;
  }
  throw new Error('SESSION_SCRATCH_RUNTIME_COLLISION');
}

/** The workspace record and physical root must agree, including inode identity. */
export async function validateRuntime(
  owner: RuntimeOwner,
  runtime: RuntimeBinding,
  {
    allowRetiring = false,
    allowMissing = false,
  }: {
    allowRetiring?: boolean;
    allowMissing?: boolean;
  } = {},
): Promise<boolean> {
  const container = await runtimeContainer();
  if (
    !runtime ||
    typeof runtime.directory !== 'string' ||
    dirname(runtime.directory) !== container ||
    !/^[0-9a-f]{20}$/.test(runtime.directory.slice(container.length + 1)) ||
    Buffer.byteLength(runtime.directory) > runtimeRootMaxBytes ||
    typeof runtime.token !== 'string' ||
    !/^[0-9a-f]{64}$/.test(runtime.token) ||
    typeof runtime.identity !== 'string' ||
    !/^\d+:\d+:\d+$/.test(runtime.identity) ||
    (runtime.retiring !== undefined && (runtime.retiring !== true || !allowRetiring))
  )
    reject();
  try {
    await privateDirectory(container, false);
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    if ((await runtimeIdentity(runtime.directory)) !== runtime.identity) reject();
  } catch (error) {
    if ((allowMissing || allowRetiring) && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return false;
    throw error;
  }
  let actual: unknown;
  try {
    actual = await readMarker(join(runtime.directory, runtimeMarkerName));
  } catch (error) {
    if (allowRetiring && runtime.retiring && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return true; // Cleanup may only rmdir this identity, never recursively delete it.
    throw error;
  }
  if (JSON.stringify(actual) !== JSON.stringify(runtimeRecord(owner, runtime))) reject();
  return true;
}

/** Only Linux supplies the boot-time evidence used to recover old Mobile bindings. */
export async function linuxBootTime(): Promise<number | undefined> {
  if (process.platform !== 'linux') return undefined;
  const stat = await readFile('/proc/stat', 'utf8').catch(() => '');
  const seconds = /^btime (\d+)$/m.exec(stat)?.[1];
  const time = Number(seconds) * 1000;
  if (Number.isSafeInteger(time) && time > 0 && time <= Date.now()) return time;
  return undefined;
}

/** A missing workspace does not authorize abandoning an external payload root. */
export async function hasRuntimeOwner(
  owner: Readonly<{ workspacePath: string; ownerId?: string }>,
  retainedDirectories?: ReadonlySet<string>,
): Promise<boolean> {
  const container = await runtimeContainer();
  try {
    await privateDirectory(container, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const names = (await readdir(container)).filter((name) => /^[0-9a-f]{20}$/.test(name));
  async function matches(name: string) {
    const directory = join(container, name);
    if (retainedDirectories?.has(directory)) return false;
    try {
      await privateDirectory(directory, false);
      const record = (await readMarker(join(directory, runtimeMarkerName))) as RuntimeOwner;
      return (
        record.workspacePath === owner.workspacePath &&
        (owner.ownerId === undefined || record.ownerId === owner.ownerId)
      );
    } catch (error) {
      // Resource exhaustion cannot establish absence of an owner.
      if (['EMFILE', 'ENFILE', 'EIO'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
      return false;
    }
  }
  // Bound open markers and finish each batch before deciding the owner is absent.
  const batchSize = 16;
  for (let start = 0; start < names.length; start += batchSize) {
    const found = await Promise.all(names.slice(start, start + batchSize).map(matches));
    if (found.includes(true)) return true;
  }
  return false;
}

/** Complete encoded endpoint, including its terminating NUL, must fit sun_path. */
export function requireSocketPath(
  path: string,
  capacity = ({ linux: 108, darwin: 104 } as Readonly<Record<string, number>>)[process.platform],
) {
  if (!capacity)
    throw new Error(
      'UNIX_SOCKET_PLATFORM_UNSUPPORTED: no verified pathname capacity for this platform',
    );
  if (path.includes('\0') || Buffer.byteLength(path) + 1 > capacity)
    throw new Error('UNIX_SOCKET_PATH_TOO_LONG: shorten the endpoint name or temporary root');
  return path;
}
