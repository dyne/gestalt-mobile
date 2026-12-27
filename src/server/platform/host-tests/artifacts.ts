/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { constants } from 'node:fs';
import { mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostTestArtifact, HostTestResult } from '../../../shared/contracts/host-tests.js';
import type {
  HostTestArtifactWriter,
  HostTestOwner,
  HostTestTargetBinding,
  HostTestTargetSubmission,
} from '../../features/host-tests/application/ports.js';
import { privateDirectory } from '../scratch/scratch-filesystem.js';
import { artifactListSchema, redactedFindingsSchema } from './artifact-contract.js';
import { readEvidencePng, verifyEvidenceCrop } from './png.js';
import { sha256, restoredTargetSubmission } from './target.js';

function fail(code: string): never {
  throw new Error(code);
}

export async function readPrivateArtifact(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      fail('artifactUnavailable');
    const data = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < data.length) {
      const read = await file.read(data, size, data.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size !== stat.size || size > limit) fail('artifactUnavailable');
    return data.subarray(0, size);
  } finally {
    await file.close();
  }
}

/** Directory descriptors anchor writes even if an agent renames or replaces a staged ancestor. */
async function staging(writer: HostTestArtifactWriter, runId: string, create: boolean) {
  if (!writer.current() || !/^[a-f0-9]{64}$/.test(writer.identity) || process.platform !== 'linux')
    fail('writerUnavailable');
  await privateDirectory(writer.taskDirectory, false);
  let directory = await open(
    writer.taskDirectory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  let path = writer.taskDirectory;
  try {
    for (const part of ['host-test-artifacts', writer.identity, runId]) {
      const child = `/proc/self/fd/${directory.fd}/${part}`;
      if (create)
        await mkdir(child, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
      const next = await open(
        child,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const stat = await next.stat();
      if (stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) {
        await next.close();
        fail('artifactUnavailable');
      }
      await directory.close();
      directory = next;
      path = join(path, part);
    }
    return { directory, path, anchored: `/proc/self/fd/${directory.fd}` };
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export class HostTestArtifacts {
  constructor(
    private readonly evidenceRoot: string,
    private readonly targets: readonly HostTestTargetBinding[],
  ) {}

  async request(
    owner: HostTestOwner,
    input: {
      operation: 'artifacts' | 'retrieveArtifact' | 'verifyArtifact';
      runId: string;
      artifactId?: string;
    },
    result: HostTestResult,
  ) {
    try {
      if (
        !result.target?.artifactManifestSha256 ||
        result.target.recoveryBlocked ||
        result.state === 'running' ||
        result.target.outcome !== 'completed' ||
        Date.parse(result.target.expiresAt) <= Date.now()
      )
        fail('artifactUnavailable');
      const run = join(this.evidenceRoot, result.runId);
      const submission = restoredTargetSubmission(
        await readPrivateArtifact(join(run, 'submission.json'), 32 * 1024 * 1024),
        result,
      );
      const raw = await readPrivateArtifact(join(run, 'artifact-manifest.json'), 32768);
      if (sha256(raw) !== result.target.artifactManifestSha256) fail('artifactDigestMismatch');
      const artifacts = artifactListSchema.parse(JSON.parse(raw.toString('utf8')));
      const manifest = {
        version: 1,
        sessionId: result.sessionId,
        runId: result.runId,
        candidate: result.candidate,
        attempt: result.target.attempt,
        target: {
          id: result.target.id,
          runtimeIdentity: result.target.runtimeIdentity,
          configurationSha256: result.target.configurationSha256,
          checkout: result.target.checkout,
          qualification: result.target.qualification,
          runtime: result.target.runtime,
        },
        suite: result.suite,
        expiresAt: result.target.expiresAt,
      };
      if (input.operation === 'artifacts') return { ...manifest, state: result.state, artifacts };
      const artifact = artifacts.find((artifact) => artifact.id === input.artifactId);
      if (!artifact) fail('artifactNotFound');
      const writer = owner.artifactWriter;
      if (!writer?.current()) fail('writerUnavailable');
      const source = await this.original(run, result, artifact, artifacts, submission);
      if (!writer.current() || Date.parse(result.target.expiresAt) <= Date.now())
        fail('writerUnavailable');
      const stage = await staging(writer, result.runId, input.operation === 'retrieveArtifact');
      try {
        const name = artifact.id + (artifact.kind === 'image' ? '.png' : '.json');
        const metadata = JSON.stringify({ ...manifest, writer: writer.identity, artifact }) + '\n';
        const path = join(stage.anchored, name),
          metadataPath = join(stage.anchored, artifact.id + '.manifest.json');
        const write = async (path: string, bytes: Buffer) => {
          const file = await open(
            path,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
          try {
            if (!writer.current()) fail('writerUnavailable');
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
        };
        if (input.operation === 'retrieveArtifact') {
          await write(path, source.bytes).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          await write(metadataPath, Buffer.from(metadata)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
        }
        const copy = await readPrivateArtifact(path, artifact.bytes);
        const copyMetadata = await readPrivateArtifact(metadataPath, 8192);
        if (sha256(copy) !== artifact.sha256 || copyMetadata.toString('utf8') !== metadata)
          fail('artifactDigestMismatch');
        if (
          !writer.current() ||
          Date.parse(result.target.expiresAt) <= Date.now() ||
          (await realpath(stage.path)) !== stage.path
        )
          fail('writerUnavailable');
        return {
          ...manifest,
          artifact,
          writer: writer.identity,
          path: join(stage.path, name),
          manifestPath: join(stage.path, artifact.id + '.manifest.json'),
          reviewPath: source.path,
          verified: true,
        };
      } finally {
        await stage.directory.close();
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return {
        error: ['artifactNotFound', 'artifactDigestMismatch', 'writerUnavailable'].includes(code)
          ? code
          : 'artifactUnavailable',
      };
    }
  }

  private async original(
    run: string,
    result: HostTestResult,
    artifact: HostTestArtifact,
    artifacts: HostTestArtifact[],
    submission: HostTestTargetSubmission,
  ): Promise<{ path: string; bytes: Buffer }> {
    const directory = join(run, 'artifacts');
    await privateDirectory(directory, true);
    const path = join(directory, artifact.id + (artifact.kind === 'image' ? '.png' : '.json'));
    let bytes: Buffer;
    try {
      bytes = await readPrivateArtifact(path, artifact.bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const binding = this.targets.find(
        (binding) =>
          binding.id === submission.target &&
          binding.repository === submission.repository &&
          binding.suite === submission.suite &&
          binding.configurationSha256 === submission.configurationSha256 &&
          binding.runtimeIdentity === submission.runtimeIdentity,
      );
      if (
        !binding?.transport.readArtifact ||
        submission.runId !== result.runId ||
        submission.sessionId !== result.sessionId ||
        submission.candidate !== result.candidate
      )
        fail('artifactUnavailable');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of binding.transport.readArtifact(submission, artifact.id)) {
        if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > artifact.bytes)
          fail('artifactUnavailable');
        chunks.push(Buffer.from(chunk));
      }
      bytes = Buffer.concat(chunks);
    }
    if (bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256)
      fail('artifactDigestMismatch');
    if (artifact.kind === 'findings') {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const report = redactedFindingsSchema.parse(JSON.parse(decoded));
      // Reject discarded duplicate keys, alternate encodings and hidden bytes; never rewrite a digest-bound artifact.
      if (!bytes.equals(Buffer.from(JSON.stringify(report), 'utf8'))) fail('artifactUnavailable');
      const approved = new Set(
        artifacts.flatMap((artifact) => artifact.visual?.assertions.map(({ id }) => id) ?? []),
      );
      if (
        new Set(report.findings.map(({ assertionId }) => assertionId)).size !==
          report.findings.length ||
        report.findings.some(({ assertionId }) => !approved.has(assertionId))
      )
        fail('artifactUnavailable');
    } else {
      const image = readEvidencePng(bytes);
      if (
        image.width !== artifact.visual!.dimensions[0] ||
        image.height !== artifact.visual!.dimensions[1]
      )
        fail('artifactDigestMismatch');
      if (artifact.visual!.parentId) {
        const parent = artifacts.find((parent) => parent.id === artifact.visual!.parentId)!;
        const original = await this.original(run, result, parent, artifacts, submission);
        verifyEvidenceCrop(readEvidencePng(original.bytes), image, artifact.visual!.bounds!);
      }
    }
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      },
    );
    return { path, bytes };
  }
}
