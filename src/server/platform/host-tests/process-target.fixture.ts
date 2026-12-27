/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  HostTestTargetReceipt,
  HostTestTargetSubmission,
  HostTestTargetTransport,
  HostTestTargetRecovery,
} from '../../features/host-tests/application/ports.js';
import { sha256, verifyTargetFiles, targetCheckoutManifest } from './target.js';
import type { HostTestArtifact } from '../../../shared/contracts/host-tests.js';
import { readPrivateArtifact } from './artifacts.js';

const exec = promisify(execFile);
const submissionDigest = (submission: HostTestTargetSubmission) =>
  sha256(
    JSON.stringify(submission, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    ),
  );

/** Isolated process-backed boundary, never a Windows/SSH qualification. */
export class ProcessHostTestTarget implements HostTestTargetTransport {
  executions = 0;
  loseAcknowledgement = false;
  loseAcknowledgementBeforeCompletion = false;
  unknownOutcome = false;
  cancelMode: 'unknown' | 'terminated' = 'unknown';
  private readonly inFlight = new Map<
    string,
    { digest: string; promise: Promise<HostTestTargetReceipt> }
  >();
  private readonly children = new Map<string, ChildProcess>();
  private readonly cancelled = new Set<string>();
  get pendingExecutions() {
    return this.inFlight.size;
  }
  artifacts: HostTestArtifact[] = [];
  artifactContent = new Map<string, Buffer>();
  beforeReadArtifact: (artifactId: string) => Promise<void> = async () => {};
  receiptTransform = (receipt: HostTestTargetReceipt) => receipt;
  beforeExecute: (submission: HostTestTargetSubmission) => Promise<void> = async () => {};
  beforeSpawn: (submission: HostTestTargetSubmission) => Promise<void> = async () => {};
  readonly configurationSha256 = sha256('synthetic-target-v1:node:test.cjs');

  constructor(readonly root: string) {}

  private record(submission: HostTestTargetSubmission): string {
    return join(this.root, sha256(submission.sessionId + ':' + submission.requestId) + '.json');
  }

  execute(submission: HostTestTargetSubmission): Promise<HostTestTargetReceipt> {
    const digest = submissionDigest(submission);
    const previous = this.inFlight.get(submission.runId);
    if (previous)
      return previous.digest === digest
        ? previous.promise
        : Promise.reject(new Error('conflicting request'));
    const promise = this.perform(submission);
    this.inFlight.set(submission.runId, { digest, promise });
    void promise.then(
      () => this.inFlight.delete(submission.runId),
      () => this.inFlight.delete(submission.runId),
    );
    return this.loseAcknowledgementBeforeCompletion
      ? Promise.reject(new Error('submission acknowledgement lost before completion'))
      : promise;
  }

  private async perform(submission: HostTestTargetSubmission): Promise<HostTestTargetReceipt> {
    await mkdir(this.root, { recursive: true });
    const record = this.record(submission);
    const previous = await readFile(record, 'utf8').catch(() => null);
    if (previous) {
      const saved = JSON.parse(previous);
      if (saved.submissionSha256 !== submissionDigest(submission))
        throw new Error('conflicting request');
      if (!saved.receipt || saved.terminated) throw new Error('outcome unknown or terminated');
      return { ...saved.receipt, output: Buffer.from(saved.receipt.output, 'base64') };
    }
    // Target deduplication is durable before execution, independent of the relay acknowledgement.
    await writeFile(record, JSON.stringify({ submissionSha256: submissionDigest(submission) }), {
      flag: 'wx',
    });
    await this.beforeExecute(submission);
    if (this.cancelled.has(submission.runId)) throw new Error('target terminated before execution');
    if (this.unknownOutcome) throw new Error('submission acknowledgement lost');
    if (
      submission.configurationSha256 !== this.configurationSha256 ||
      submission.runtimeIdentity !== 'synthetic-process-v1' ||
      submission.checkout !== join(this.root, submission.runId)
    )
      throw new Error('target configuration mismatch');
    verifyTargetFiles(submission);
    await mkdir(submission.checkout, { recursive: true });
    for (const file of submission.files) {
      const path = join(submission.checkout, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(file.contentBase64, 'base64'), {
        flag: 'wx',
        mode: file.mode === '100755' ? 0o755 : 0o644,
      });
    }
    if ((await targetCheckoutManifest(submission.checkout)) !== submission.manifestSha256)
      throw new Error('transferred file mismatch');
    await this.beforeSpawn(submission);
    // No await between this exclusion check and registering the actual child.
    if (this.cancelled.has(submission.runId)) throw new Error('target terminated before execution');
    this.executions++;
    let output: Buffer;
    let exitCode: number | null = 0;
    let signal: string | null = null;
    try {
      const running = exec(process.execPath, ['test.cjs'], {
        cwd: submission.checkout,
        timeout: submission.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'buffer',
        env: { PATH: process.env.PATH, CI: '1' },
      });
      this.children.set(submission.runId, running.child);
      const result = await running;
      output = Buffer.concat([result.stdout, result.stderr]);
    } catch (error) {
      const failed = error as { code?: number; signal?: string; stdout?: Buffer; stderr?: Buffer };
      signal = failed.signal ?? null;
      exitCode = typeof failed.code === 'number' ? failed.code : signal ? null : 1;
      output = Buffer.concat([failed.stdout ?? Buffer.alloc(0), failed.stderr ?? Buffer.alloc(0)]);
    } finally {
      this.children.delete(submission.runId);
    }
    const artifactDirectory = join(this.root, 'artifacts', submission.runId);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    for (const artifact of this.artifacts) {
      await writeFile(
        join(artifactDirectory, artifact.id),
        this.artifactContent.get(artifact.id) ?? Buffer.alloc(0),
        { mode: 0o600, flag: 'wx' },
      );
    }
    const receipt = this.receiptTransform({
      attempt: submission.attempt,
      runId: submission.runId,
      requestId: submission.requestId,
      sessionId: submission.sessionId,
      suite: submission.suite,
      candidate: submission.candidate,
      target: submission.target,
      runtimeIdentity: submission.runtimeIdentity,
      checkout: submission.checkout,
      configurationSha256: submission.configurationSha256,
      suiteSha256: submission.suiteSha256,
      manifestSha256: submission.manifestSha256,
      finalManifestSha256: await targetCheckoutManifest(submission.checkout),
      exitCode,
      signal,
      completedAt: new Date().toISOString(),
      expiresAt: submission.expiresAt,
      runtime: { platform: process.platform, version: process.version, arch: process.arch },
      output,
      outputSha256: sha256(output),
      artifacts: this.artifacts,
    });
    await writeFile(
      record,
      JSON.stringify({
        submissionSha256: submissionDigest(submission),
        terminated: this.cancelled.has(submission.runId),
        receipt: { ...receipt, output: Buffer.from(receipt.output).toString('base64') },
      }),
    );
    if (this.loseAcknowledgement) throw new Error('submission acknowledgement lost');
    return receipt;
  }

  async reconcile(submission: HostTestTargetSubmission): Promise<HostTestTargetRecovery> {
    const record = JSON.parse(await readFile(this.record(submission), 'utf8'));
    if (record.submissionSha256 !== submissionDigest(submission))
      throw new Error('conflicting request');
    if (record.terminated) return { state: 'terminated' };
    if (record.receipt)
      return {
        state: 'completed',
        receipt: { ...record.receipt, output: Buffer.from(record.receipt.output, 'base64') },
      };
    const pending = this.inFlight.get(submission.runId);
    if (!pending) return { state: 'unknown' };
    return {
      state: 'running',
      completion: pending.promise.catch(async () => {
        const latest = JSON.parse(await readFile(this.record(submission), 'utf8'));
        return latest.receipt
          ? { ...latest.receipt, output: Buffer.from(latest.receipt.output, 'base64') }
          : null;
      }),
    };
  }

  async cancel(submission: HostTestTargetSubmission): Promise<'terminated' | 'unknown'> {
    const record = JSON.parse(await readFile(this.record(submission), 'utf8'));
    if (record.submissionSha256 !== submissionDigest(submission))
      throw new Error('conflicting request');
    if (record.terminated || record.receipt) return 'terminated';
    const pending = this.inFlight.get(submission.runId);
    if (this.cancelMode !== 'terminated' || !pending) return 'unknown';
    this.cancelled.add(submission.runId);
    const child = this.children.get(submission.runId);
    if (child) {
      child.kill('SIGTERM');
      await pending.promise.catch(() => {});
    }
    const settled = JSON.parse(await readFile(this.record(submission), 'utf8'));
    await writeFile(this.record(submission), JSON.stringify({ ...settled, terminated: true }));
    return 'terminated';
  }

  async *readArtifact(
    submission: HostTestTargetSubmission,
    artifactId: string,
  ): AsyncIterable<Uint8Array> {
    if (!/^[a-f0-9-]{36}$/.test(artifactId)) throw new Error('unknown artifact');
    const observation = await this.reconcile(submission);
    const artifact =
      observation.state === 'completed'
        ? observation.receipt.artifacts?.find((artifact) => artifact.id === artifactId)
        : undefined;
    if (!artifact) throw new Error('unknown artifact');
    await this.beforeReadArtifact(artifactId);
    const bytes = await readPrivateArtifact(
      join(this.root, 'artifacts', submission.runId, artifactId),
      Math.min(artifact.bytes, 8 * 1024 * 1024),
    );
    for (let offset = 0; offset < bytes.length; offset += 4096)
      yield bytes.subarray(offset, offset + 4096);
  }
}
