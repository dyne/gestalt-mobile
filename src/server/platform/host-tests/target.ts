/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  HostTestTargetBinding,
  HostTestTargetReceipt,
  HostTestTargetSubmission,
} from '../../features/host-tests/application/ports.js';
import { candidate } from './candidate.js';
import { within, type HostTestSuite } from './config.js';
import { artifactListSchema } from './artifact-contract.js';

const exec = promisify(execFile);
const text = (bytes: number) =>
  z
    .string()
    .min(1)
    .max(bytes)
    .refine((value) => Buffer.byteLength(value) <= bytes);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const utc = z.iso.datetime();
const qualification = z.enum(['process', 'windowsRendering']);
const runtimeSchema = z
  .object({
    platform: text(32),
    version: text(128),
    arch: text(32),
    windows: z
      .object({
        version: text(128),
        interactiveDesktop: z.boolean(),
        effectiveDpi: z.number().finite().positive().max(960),
        viewport: z.tuple([
          z.number().int().positive().max(32768),
          z.number().int().positive().max(32768),
        ]),
      })
      .strict()
      .optional(),
  })
  .strict();
const bindingSchema = z
  .object({
    id: identifier,
    suite: identifier,
    repository: text(4096),
    sourceFiles: z.array(text(256)).min(1).max(10_000),
    configurationSha256: digest,
    runtimeIdentity: text(128),
    checkoutRoot: text(1024),
    retentionMs: z
      .number()
      .int()
      .min(1000)
      .max(30 * 24 * 60 * 60 * 1000),
    qualification: qualification.optional(),
    transport: z.custom<HostTestTargetBinding['transport']>(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        'execute' in value &&
        'reconcile' in value &&
        'cancel' in value &&
        typeof value.execute === 'function' &&
        typeof value.reconcile === 'function' &&
        typeof value.cancel === 'function',
    ),
  })
  .strict();
const receiptSchema = z
  .object({
    attempt: z.literal(1),
    runId: z.uuid(),
    requestId: z.uuid(),
    sessionId: text(128),
    suite: identifier,
    candidate: digest,
    target: identifier,
    runtimeIdentity: text(128),
    checkout: text(1088),
    configurationSha256: digest,
    suiteSha256: digest,
    manifestSha256: digest,
    finalManifestSha256: digest,
    exitCode: z.number().int().min(0).max(255).nullable(),
    signal: text(32).nullable(),
    completedAt: utc,
    expiresAt: utc,
    runtime: runtimeSchema,
    output: z.instanceof(Uint8Array),
    outputSha256: digest,
    artifacts: artifactListSchema.optional(),
  })
  .strict();

/** Persisted target metadata is bounded and closed to additional/private fields. */
export const targetResultMetadata = z
  .object({
    id: identifier,
    attempt: z.literal(1),
    repository: text(4096).optional(),
    stopReason: z.enum(['cancelled', 'timedOut', 'interrupted']).optional(),
    recoveryBlocked: z.literal(true).optional(),
    runtimeIdentity: text(128),
    checkout: text(1088),
    configurationSha256: digest,
    suiteSha256: digest,
    manifestSha256: digest,
    submissionSha256: digest.optional(),
    finalManifestSha256: digest.nullable(),
    expiresAt: utc,
    qualification,
    artifactManifestSha256: digest.optional(),
    outcome: z.enum([
      'unknown',
      'notDispatched',
      'completed',
      'terminationRequested',
      'terminated',
    ]),
    runtime: runtimeSchema.optional(),
  })
  .strict();

const nativeWindowsRendering = (runtime: HostTestTargetReceipt['runtime'] | undefined) =>
  runtime?.platform === 'win32' && runtime.windows?.interactiveDesktop === true;

export const targetStoredResult = z
  .object({
    version: z.literal(1),
    runId: z.uuid(),
    requestId: z.uuid(),
    sessionId: text(128),
    suite: identifier,
    candidate: digest,
    finalCandidate: digest.nullable(),
    state: z.enum([
      'running',
      'passed',
      'failed',
      'cancelled',
      'timedOut',
      'outputLimit',
      'invalidated',
      'interrupted',
    ]),
    startedAt: utc,
    processExitedAt: utc.nullable(),
    observedAt: utc,
    resultReadAt: utc.optional(),
    evidence: z
      .object({ eligible: z.boolean(), reason: text(64) })
      .strict()
      .optional(),
    target: targetResultMetadata,
    exitCode: z.number().int().min(0).max(255).nullable(),
    signal: text(32).nullable(),
    counts: z
      .object({
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    outputBytes: z
      .number()
      .int()
      .nonnegative()
      .max(16 * 1024 * 1024),
    outputSha256: digest.nullable(),
    logPath: text(4096),
    resultPath: text(4096),
  })
  .strict()
  .refine(
    (result) =>
      result.state !== 'passed' ||
      (result.exitCode === 0 &&
        result.signal === null &&
        result.finalCandidate === result.candidate &&
        result.target.outcome === 'completed' &&
        result.target.finalManifestSha256 === result.target.manifestSha256 &&
        (result.target.qualification !== 'windowsRendering' ||
          nativeWindowsRendering(result.target.runtime))),
    'Invalid passing target record',
  );

export function restoredTargetSubmission(
  raw: Uint8Array,
  result: import('../../../shared/contracts/host-tests.js').HostTestResult,
): HostTestTargetSubmission {
  if (!result.target?.submissionSha256 || sha256(raw) !== result.target.submissionSha256)
    throw new Error('Stored submission bytes changed');
  const value = z
    .object({
      version: z.literal(1),
      attempt: z.literal(1),
      runId: z.uuid(),
      requestId: z.uuid(),
      sessionId: text(128),
      suite: identifier,
      repository: text(4096),
      candidate: digest,
      target: identifier,
      runtimeIdentity: text(128),
      checkout: text(1088),
      configurationSha256: digest,
      suiteSha256: digest,
      manifestSha256: digest,
      files: z
        .array(
          z
            .object({
              path: text(256),
              mode: z.enum(['100644', '100755']),
              sha256: digest,
              contentBase64: z.string().max(22_369_624),
            })
            .strict(),
        )
        .min(1)
        .max(10_000),
      timeoutMs: z.number().int().min(100).max(3_600_000),
      maxOutputBytes: z.number().int().min(1024).max(16_777_216),
      expiresAt: utc,
      preparedAt: utc,
      qualification,
    })
    .strict()
    .parse(JSON.parse(Buffer.from(raw).toString('utf8')));
  if (
    !result.target ||
    value.runId !== result.runId ||
    value.requestId !== result.requestId ||
    value.sessionId !== result.sessionId ||
    value.suite !== result.suite ||
    value.candidate !== result.candidate ||
    value.target !== result.target.id ||
    value.attempt !== result.target.attempt ||
    value.runtimeIdentity !== result.target.runtimeIdentity ||
    value.checkout !== result.target.checkout ||
    value.configurationSha256 !== result.target.configurationSha256 ||
    value.suiteSha256 !== result.target.suiteSha256 ||
    value.manifestSha256 !== result.target.manifestSha256 ||
    value.expiresAt !== result.target.expiresAt ||
    value.qualification !== result.target.qualification ||
    (result.target.repository && value.repository !== result.target.repository)
  )
    throw new Error('Stored submission identity mismatch');
  verifyTargetFiles(value);
  return value;
}

export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

/** Conservative portable paths: case/normalization collisions and sensitive inputs fail closed. */
export function targetSourcePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  if (!paths.length || paths.length > 10_000) throw new Error('Unsupported target file manifest');
  for (const path of paths) {
    const key = path.normalize('NFC').toLowerCase();
    if (
      seen.has(key) ||
      /[^\x20-\x7e]/.test(path) ||
      path !== path.normalize('NFC') ||
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            /[\\:\x00-\x1f<>"|?*]|[. ]$/.test(part) ||
            /^(?:\.git|\.gestalt|node_modules|tmp|\.env(?:\..*)?|id_rsa|id_ed25519)$/i.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
            /\.(?:pem|p12|pfx|key)$/i.test(part),
        )
    )
      throw new Error('Unsafe or colliding target path');
    seen.add(key);
  }
  for (const path of seen) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) throw new Error('Target file/directory collision');
    }
  }
  return [...paths].sort();
}

export async function prepareTargetSubmission(
  suite: HostTestSuite,
  binding: HostTestTargetBinding,
  identity: Pick<HostTestTargetSubmission, 'runId' | 'requestId' | 'sessionId' | 'candidate'>,
): Promise<HostTestTargetSubmission> {
  bindingSchema.parse(binding);
  z.object({ runId: z.uuid(), requestId: z.uuid(), sessionId: text(128), candidate: digest })
    .strict()
    .parse(identity);
  if (
    !('target' in suite) ||
    suite.target !== binding.id ||
    suite.id !== binding.suite ||
    suite.repository !== binding.repository ||
    !/^[a-f0-9]{64}$/.test(binding.configurationSha256) ||
    !binding.runtimeIdentity ||
    !binding.checkoutRoot ||
    !Number.isSafeInteger(binding.retentionMs) ||
    binding.retentionMs < 1000 ||
    binding.retentionMs > 30 * 24 * 60 * 60 * 1000
  )
    throw new Error('Target binding mismatch');
  const git = async (...args: string[]) =>
    (
      await exec('/usr/bin/git', args, {
        cwd: suite.repository,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_OPTIONAL_LOCKS: '0',
        },
      })
    ).stdout;
  // Remote transfer currently supports clean tracked regular files only. Local runs still include dirty inputs.
  if (await git('status', '--porcelain=v1', '-z', '--untracked-files=all'))
    throw new Error('Dirty target candidates are unsupported');
  const paths = targetSourcePaths((await git('ls-files', '-z')).split('\0').filter(Boolean));
  if (JSON.stringify(paths) !== JSON.stringify(targetSourcePaths(binding.sourceFiles)))
    throw new Error('Target file allowlist must cover exactly the tracked candidate');
  let bytes = 0;
  const files: HostTestTargetSubmission['files'] = [];
  for (const path of paths) {
    const file = join(suite.repository, path);
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      !within(suite.repository, await realpath(dirname(file)))
    )
      throw new Error('Unsupported target source entry');
    bytes += info.size;
    if (bytes > 16 * 1024 * 1024) throw new Error('Target candidate exceeds transfer budget');
    const content = await readFile(file);
    files.push({
      path,
      mode: info.mode & 0o111 ? '100755' : '100644',
      sha256: sha256(content),
      contentBase64: content.toString('base64'),
    });
  }
  if ((await candidate(suite.repository)) !== identity.candidate)
    throw new Error('Candidate changed while preparing target submission');
  const manifestSha256 = sha256(
    JSON.stringify(files.map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))),
  );
  return {
    version: 1,
    attempt: 1,
    ...identity,
    suite: suite.id,
    repository: suite.repository,
    target: binding.id,
    runtimeIdentity: binding.runtimeIdentity,
    checkout: binding.checkoutRoot.replace(/[\\/]$/, '') + '/' + identity.runId,
    configurationSha256: binding.configurationSha256,
    suiteSha256: sha256(JSON.stringify(suite)),
    manifestSha256,
    files,
    timeoutMs: suite.timeoutMs,
    maxOutputBytes: suite.maxOutputBytes,
    expiresAt: new Date(Date.now() + binding.retentionMs).toISOString(),
    preparedAt: new Date().toISOString(),
    qualification: binding.qualification ?? 'process',
  };
}

/** Use at the receiving boundary before writing files or executing the bound suite. */
export function verifyTargetFiles(submission: HostTestTargetSubmission): void {
  const paths = targetSourcePaths(submission.files.map((file) => file.path));
  if (JSON.stringify(paths) !== JSON.stringify(submission.files.map((file) => file.path)))
    throw new Error('Unordered target manifest');
  let bytes = 0;
  for (const file of submission.files) {
    const content = Buffer.from(file.contentBase64, 'base64');
    bytes += content.length;
    if (
      bytes > 16 * 1024 * 1024 ||
      !['100644', '100755'].includes(file.mode) ||
      content.toString('base64') !== file.contentBase64 ||
      sha256(content) !== file.sha256
    )
      throw new Error('Target file digest mismatch');
  }
  if (
    sha256(
      JSON.stringify(submission.files.map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))),
    ) !== submission.manifestSha256
  )
    throw new Error('Target manifest digest mismatch');
}

/** Observe the actual transferred checkout, including unexpected new files. No symlinks. */
export async function targetCheckoutManifest(checkout: string): Promise<string> {
  if ((await lstat(checkout)).isSymbolicLink() || (await realpath(checkout)) !== checkout)
    throw new Error('Noncanonical target checkout');
  const paths: string[] = [];
  let entries = 0;
  const visit = async (directory: string, prefix: string) => {
    for (const name of await readdir(directory)) {
      if (++entries > 10_000) throw new Error('Target checkout entry limit');
      const path = prefix + name;
      const info = await lstat(join(directory, name));
      if (info.isSymbolicLink()) throw new Error('Unsupported target symlink');
      if (info.isDirectory()) await visit(join(directory, name), path + '/');
      else if (info.isFile()) paths.push(path);
      else throw new Error('Unsupported target entry');
    }
  };
  await visit(checkout, '');
  let bytes = 0;
  const files = [];
  for (const path of targetSourcePaths(paths)) {
    const file = join(checkout, path);
    const info = await lstat(file);
    bytes += info.size;
    if (bytes > 16 * 1024 * 1024) throw new Error('Target checkout size limit');
    files.push({
      path,
      mode: info.mode & 0o111 ? '100755' : '100644',
      sha256: sha256(await readFile(file)),
    });
  }
  return sha256(JSON.stringify(files));
}

export function verifyTargetReceipt(
  submission: HostTestTargetSubmission,
  input: unknown,
): HostTestTargetReceipt {
  const receipt = receiptSchema.parse(input);
  for (const key of [
    'attempt',
    'runId',
    'requestId',
    'sessionId',
    'suite',
    'candidate',
    'target',
    'runtimeIdentity',
    'checkout',
    'configurationSha256',
    'suiteSha256',
    'manifestSha256',
    'expiresAt',
  ] as const) {
    if (receipt[key] !== submission[key]) throw new Error('Target result correlation mismatch');
  }
  if (
    receipt.finalManifestSha256 !== submission.manifestSha256 ||
    receipt.output.byteLength > 16 * 1024 * 1024 ||
    sha256(receipt.output) !== receipt.outputSha256 ||
    !Number.isFinite(Date.parse(receipt.completedAt)) ||
    Date.parse(receipt.completedAt) > Date.now() ||
    Date.parse(receipt.completedAt) < Date.parse(submission.preparedAt) ||
    Date.parse(receipt.expiresAt) <= Date.now() ||
    (receipt.exitCode === 0 && receipt.signal !== null) ||
    (submission.qualification === 'windowsRendering' && !nativeWindowsRendering(receipt.runtime))
  )
    throw new Error('Unusable target receipt');
  if (
    submission.qualification === 'windowsRendering' &&
    receipt.artifacts?.some(
      (artifact) =>
        artifact.visual &&
        JSON.stringify(artifact.visual.viewport) !==
          JSON.stringify(receipt.runtime.windows!.viewport),
    )
  )
    throw new Error('Native artifact viewport mismatch');
  return receipt;
}

/** Only validated allowlisted metadata reaches disk; output stays in its bounded private log. */
export function targetReceiptRecord(receipt: HostTestTargetReceipt): string {
  const keys = [
    'attempt',
    'runId',
    'requestId',
    'sessionId',
    'suite',
    'candidate',
    'target',
    'runtimeIdentity',
    'checkout',
    'configurationSha256',
    'suiteSha256',
    'manifestSha256',
    'finalManifestSha256',
    'exitCode',
    'signal',
    'completedAt',
    'expiresAt',
    'runtime',
    'outputSha256',
  ] as const;
  const record =
    JSON.stringify({
      ...Object.fromEntries(keys.map((key) => [key, receipt[key]])),
      artifactManifestSha256: sha256(JSON.stringify(receipt.artifacts ?? []) + '\n'),
    }) + '\n';
  if (Buffer.byteLength(record) > 8192) throw new Error('Target receipt metadata exceeds budget');
  return record;
}
