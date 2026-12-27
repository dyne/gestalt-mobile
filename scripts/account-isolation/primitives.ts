/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type Account = {
  accountRef: string;
  principalRef: string;
  kind: 'codex' | 'github';
  credentialGeneration: number;
  sessionEpoch: number;
  status: string;
  label: string;
};
export type Lease = Omit<Account, 'kind' | 'status' | 'label'> & { leaseRef: string };
export type Registry = {
  snapshot(): Promise<{ installationRef: string; accounts: Account[] }>;
  setDefault(kind: 'codex' | 'github', ref: string): Promise<unknown>;
  close(): Promise<void>;
};
export type Lifecycle = {
  enroll(input: {
    principalRef: string;
    kind: 'codex' | 'github';
    label: string;
  }): Promise<{ accountRef: string }>;
  lease(accountRef: string): Promise<Lease>;
  releaseLease(lease: Lease): void;
  withLease<T>(lease: Lease, operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
  invalidateAccount(accountRef: string, action: 'logout' | 'forget'): Promise<unknown>;
  recover(): Promise<{ pending: string[] }>;
};

export const credentialMarkers = [
  'SYNTHETIC_L142_TOKEN_A',
  'SYNTHETIC_L142_TOKEN_B',
  'SYNTHETIC_L142_OIDC',
  'SYNTHETIC_L142_AMBIENT',
  'SYNTHETIC_SECRET_MARKER',
];
export function clean(bytes: string | Uint8Array, label: string) {
  const buffer = Buffer.from(bytes);
  assert(
    !credentialMarkers.some((marker) => buffer.includes(Buffer.from(marker))),
    `Synthetic credential escaped into ${label}`,
  );
}
export function safeFailure(error: unknown) {
  let text = error instanceof Error ? (error.stack ?? error.message) : 'Unknown failure';
  for (const marker of credentialMarkers) text = text.replaceAll(marker, '[synthetic-redacted]');
  return text;
}
export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
export function deferred<T>() {
  return Promise.withResolvers<T>();
}
export async function bounded<T>(pending: Promise<T>, label: string, ms = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function run(
  executable: string,
  args: string[],
  cwd: string,
  environment: Record<string, string>,
  input?: Uint8Array,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      { cwd, env: environment, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 15000 },
      (error, stdout, stderr) => {
        try {
          clean(stdout, 'subprocess stdout');
          clean(stderr, 'subprocess stderr');
          if (error) reject(Error(safeFailure(error)));
          else resolve(stdout);
        } catch (failure) {
          reject(failure);
        }
      },
    );
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
  });
}

// Test-only serializable storage primitives. Production account/broker rules
// consume these bytes. This is not a native rollback-protected storage adapter.
export class JsonStore<T> {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly file: string) {}
  async initialize(state: T) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    return this;
  }
  async atomic<R>(operation: (state: T) => R): Promise<R> {
    const current = this.tail
      .catch(() => {})
      .then(async () => {
        const state = JSON.parse(await readFile(this.file, 'utf8')) as T;
        const value = operation(state);
        const pending = this.file + '.pending-' + randomUUID();
        await writeFile(pending, JSON.stringify(state), { mode: 0o600 });
        await rename(pending, this.file);
        return structuredClone(value);
      });
    this.tail = current;
    return current;
  }
}

export async function scanOwnedProcess(
  pid: number,
  protectedSigning?: { launchEnvironment: Record<string, string> },
) {
  const command = await readFile(`/proc/${pid}/cmdline`);
  clean(command, 'owned process arguments');
  let environment: Buffer | undefined;
  let unavailable: string | null = null;
  try {
    environment = await readFile(`/proc/${pid}/environ`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!protectedSigning || !['EACCES', 'EPERM'].includes(code ?? '')) throw error;
    unavailable = code!;
  }
  if (environment) clean(environment, 'owned process environment');
  const allowed = new Set([
    'HOME',
    'GNUPGHOME',
    'PATH',
    'LANG',
    'LC_ALL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_COUNT',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
  ]);
  if (protectedSigning) {
    assert(
      Object.keys(protectedSigning.launchEnvironment).every(
        (key) => allowed.has(key) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key),
      ),
      'Unexpected signing launch environment input',
    );
    clean(JSON.stringify(protectedSigning.launchEnvironment), 'allowlisted signing launch inputs');
  }
  return {
    pid,
    commandSha256: sha256(command),
    commandBytes: command.length,
    observedArgv: command.toString().split('\0').filter(Boolean),
    environmentSha256: environment ? sha256(environment) : null,
    environmentBytes: environment?.length ?? null,
    environmentCoverage: unavailable
      ? {
          status: 'unavailable',
          code: unavailable,
          reason: 'Protected signing-agent environment; permissions remain unchanged',
        }
      : { status: 'scanned' },
    ...(protectedSigning
      ? { allowlistedLaunchEnvironment: protectedSigning.launchEnvironment }
      : {}),
  };
}

/** Git source bytes are provenance inputs, not product output sinks. Hash them
 * without recording their contents, including literal synthetic fixture needles. */
export function sourceCandidate(repository: string, environment: Record<string, string>) {
  const git = (args: string[]) =>
    execFileSync('/usr/bin/git', args, {
      cwd: repository,
      env: environment,
      maxBuffer: 64 * 1024 * 1024,
    });
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'])
    .toString()
    .split('\0')
    .filter(Boolean)
    .sort();
  const chunks: Uint8Array[] = [git(['diff', '--binary', '--abbrev=8', 'HEAD'])];
  for (const path of untracked) {
    try {
      chunks.push(git(['diff', '--no-index', '--binary', '--abbrev=8', '--', '/dev/null', path]));
    } catch (error) {
      const result = error as { status?: number; stdout?: Buffer };
      if (result.status !== 1 || !result.stdout) throw error;
      chunks.push(result.stdout);
    }
  }
  return {
    repository: git(['rev-parse', '--show-toplevel']).toString().trim(),
    head: git(['rev-parse', 'HEAD']).toString().trim(),
    branch: git(['branch', '--show-current']).toString().trim(),
    dirtySha256: sha256(Buffer.concat(chunks)),
    changedPaths: [
      ...new Set([
        ...git(['diff', '--name-only', 'HEAD']).toString().trim().split('\n').filter(Boolean),
        ...untracked,
      ]),
    ].sort(),
  };
}
export async function scanScratch(root: string, approvedSecretFiles: Set<string>) {
  const manifest: Array<{ path: string; bytes: number; sha256: string; secretFixture: boolean }> =
    [];
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const bytes = await readFile(path);
        const secretFixture = approvedSecretFiles.has(path);
        if (!secretFixture) clean(bytes, 'scratch artifact ' + path);
        manifest.push({ path, bytes: bytes.length, sha256: sha256(bytes), secretFixture });
      }
    }
  }
  await visit(root);
  return manifest.sort((a, b) => a.path.localeCompare(b.path));
}
