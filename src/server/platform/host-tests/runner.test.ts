/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
  rename,
  open,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { candidate } from './candidate.js';
import { loadWorkspaceHostTestConfig, type HostTestSuite } from './config.js';
import { LocalHostTestRunner, parseTapCounts } from './runner.js';
import type { HostTestResult, HostTestArtifact } from '../../../shared/contracts/host-tests.js';
import { handleHostTestTool } from '../../features/host-tests/application/handle-tool.js';
import {
  visualArtifacts,
  visualExample,
  visualSourceManifestSha256,
  fixturePng,
} from './visual-artifacts.fixture.js';
import { readEvidencePng, verifyEvidenceCrop } from './png.js';
import { artifactListSchema, redactedFindingsSchema } from './artifact-contract.js';
import { readPrivateArtifact } from './artifacts.js';
import { FilesystemSessionScratch } from '../scratch/filesystem-session-scratch.js';
import { ProcessHostTestTarget } from './process-target.fixture.js';
import type {
  HostTestTargetBinding,
  HostTestTargetReceipt,
} from '../../features/host-tests/application/ports.js';
import { targetSourcePaths, verifyTargetFiles, sha256, targetStoredResult } from './target.js';
const exec = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.unstubAllEnvs();
});

async function fixture(source = "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0')") {
  const root = await mkdtemp(join(tmpdir(), 'host-tests-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repo');
  await mkdir(repository);
  await writeFile(join(repository, 'test.cjs'), source);
  await exec('git', ['init', '-q', repository]);
  await exec('git', ['add', '.'], { cwd: repository });
  await exec(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'fixture',
    ],
    { cwd: repository },
  );
  const suite: HostTestSuite = {
    id: 'full',
    repository,
    command: process.execPath,
    args: ['test.cjs'],
    timeoutMs: 5000,
    maxOutputBytes: 65536,
  };
  const config = join(repository, '.gestalt/host-tests.json');
  await mkdir(join(repository, '.gestalt'));
  const configure = async (suites = [suite]) =>
    writeFile(config, JSON.stringify({ version: 1, suites }));
  await configure();
  const digest = await candidate(repository);
  const completed = vi.fn();
  const evidence = join(root, 'evidence');
  const runner = new LocalHostTestRunner(evidence, completed);
  await runner.initialize();
  cleanups.push(() => runner.close());
  const owner = { sessionId: 'session-one', workspace: repository };
  const start = (requestId = randomUUID()) =>
    runner.request(owner, { operation: 'start', suite: 'full', requestId });
  const result = async (id: string) =>
    runner.request(owner, { operation: 'status', runId: id }) as Promise<HostTestResult>;
  const finish = async (id: string) => {
    await vi.waitFor(async () => expect((await result(id)).state).not.toBe('running'), {
      timeout: 8000,
      interval: 25,
    });
    return result(id);
  };
  return {
    root,
    repository,
    suite,
    config,
    configure,
    digest,
    evidence,
    runner,
    owner,
    start,
    finish,
    completed,
  };
}

async function targetFixture(source?: string) {
  const f = await fixture(source);
  await rm(join(f.repository, '.gestalt'), { recursive: true });
  const transport = new ProcessHostTestTarget(join(f.root, 'target'));
  const suite: HostTestSuite = {
    id: 'target-tests',
    repository: f.repository,
    target: 'synthetic',
    timeoutMs: 5000,
    maxOutputBytes: 65536,
  };
  const binding: HostTestTargetBinding = {
    id: 'synthetic',
    suite: suite.id,
    repository: f.repository,
    sourceFiles: ['test.cjs'],
    configurationSha256: transport.configurationSha256,
    runtimeIdentity: 'synthetic-process-v1',
    checkoutRoot: transport.root,
    retentionMs: 60_000,
    transport,
  };
  const evidence = join(f.root, 'target-evidence');
  const runner = new LocalHostTestRunner(evidence, f.completed, async () => [suite], undefined, [
    binding,
  ]);
  await runner.initialize();
  cleanups.push(() => runner.close());
  const start = (requestId = randomUUID()) =>
    runner.request(f.owner, { operation: 'start', suite: suite.id, requestId });
  const finish = async (id: string) => {
    let result!: HostTestResult;
    await vi.waitFor(
      async () => {
        result = (await runner.request(f.owner, {
          operation: 'status',
          runId: id,
        })) as HostTestResult;
        expect(result.state).not.toBe('running');
      },
      { timeout: 8000, interval: 25 },
    );
    return result;
  };
  return { ...f, runner, transport, suite, binding, evidence, start, finish };
}

async function artifactFixture(source?: string) {
  const f = await targetFixture(source);
  const visual = await visualArtifacts();
  f.transport.artifacts = visual.artifacts;
  f.transport.artifactContent = visual.content;
  const taskDirectory = join(f.root, 'writer-task');
  await mkdir(taskDirectory, { mode: 0o700 });
  const access = { live: true };
  const writer = {
    identity: sha256('current-assigned-writer'),
    taskDirectory,
    current: () => access.live,
  };
  const context = {
    sessionId: f.owner.sessionId,
    workspace: f.owner.workspace,
    provider: 'codex',
    root: true,
    artifactWriter: async () => writer,
  };
  const call = (input: unknown, override = {}) =>
    handleHostTestTool(f.runner, { ...context, ...override }, input);
  const run = (await f.start()) as HostTestResult;
  const result = await f.finish(run.runId);
  const retrieve = (artifactId: string) =>
    call({ operation: 'retrieveArtifact', runId: run.runId, artifactId });
  const verify = (artifactId: string) =>
    call({ operation: 'verifyArtifact', runId: run.runId, artifactId });
  return { ...f, ...visual, writer, access, call, run, result, retrieve, verify };
}

type StagedArtifact = {
  path: string;
  manifestPath: string;
  reviewPath: string;
  artifact: HostTestArtifact;
  verified: true;
};

describe('scoped host artifacts', () => {
  it('isolates nested fixture metadata and bytes between descriptors and calls', async () => {
    const pinned = structuredClone(visualExample);
    const first = await visualArtifacts();
    const original = first.artifacts.find((artifact) => artifact.id === first.originalId)!.visual!;
    const preview = first.artifacts.find((artifact) => artifact.id === first.previewId)!.visual!;
    original.dimensions[0] += 1;
    original.viewport[0] += 1;
    original.assertions[0].region[0] += 1;
    expect(preview.viewport).toEqual(pinned.case.viewport);
    expect(preview.assertions[0].region).toEqual(Object.values(pinned.case.assertions)[0]);
    preview.assertionIds.push('badge-correct');
    preview.bounds![0] += 1;
    first.content.get(first.originalId)![0] ^= 255;
    const second = await visualArtifacts();
    expect(visualExample).toEqual(pinned);
    const freshOriginal = second.artifacts.find(
      (artifact) => artifact.id === second.originalId,
    )!.visual!;
    const freshPreview = second.artifacts.find(
      (artifact) => artifact.id === second.previewId,
    )!.visual!;
    expect(freshOriginal.dimensions).toEqual(pinned.case.original.dimensions);
    expect(freshOriginal.viewport).toEqual(pinned.case.viewport);
    expect(freshOriginal.assertions.map(({ region }) => region)).toEqual(
      Object.values(pinned.case.assertions),
    );
    expect(freshPreview.assertionIds).toEqual(pinned.case.preview.assertionIds);
    expect(freshPreview.bounds).toEqual(pinned.case.preview.bounds);
    expect(sha256(second.content.get(second.originalId)!)).toBe(pinned.case.original.sha256);
    expect(artifactListSchema.safeParse(second.artifacts).success).toBe(true);
  });
  it('validates actual PNG pixels, bounds, CRC and embedded metadata', () => {
    const pixels = Buffer.from([1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 0, 10, 11, 12, 255]);
    expect(readEvidencePng(fixturePng(2, 2, pixels))).toEqual({ width: 2, height: 2, pixels });
    const corrupt = fixturePng(2, 2, pixels);
    corrupt[corrupt.length - 1] ^= 1;
    expect(() => readEvidencePng(corrupt)).toThrow();
    expect(() => readEvidencePng(fixturePng(5000, 1, Buffer.alloc(5000 * 4)))).toThrow();
    expect(() =>
      readEvidencePng(fixturePng(2, 2, pixels, undefined, Buffer.from('PRIVATE-TRAILING-PAYLOAD'))),
    ).toThrow('Trailing evidence image payload');
    for (const kind of ['tEXt', 'iTXt', 'sRGB'])
      expect(() =>
        readEvidencePng(fixturePng(2, 2, pixels, { kind, bytes: Buffer.from('PRIVATE-METADATA') })),
      ).toThrow();
  });
  it.runIf(process.platform === 'linux')(
    'rejects a substituted FIFO before a blocking open can hold the request',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'artifact-fifo-'));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const path = join(root, 'artifact');
      await exec('/usr/bin/mkfifo', ['-m', '600', path]);
      expect((await stat(path)).isFIFO()).toBe(true);
      let settled = false;
      const reading = readPrivateArtifact(path, 1024).finally(() => {
        settled = true;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          expect(reading).rejects.toThrow('artifactUnavailable'),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('FIFO open blocked before validation')),
              1000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        // Even a regression in the open flags has a bounded release path for its blocked reader.
        if (!settled) {
          const release = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
          try {
            await reading.catch(() => undefined);
          } finally {
            await release.close();
          }
        }
      }
      expect(settled).toBe(true);
    },
  );
  it('consumes the pinned L1 example without a sibling checkout at test time', async () => {
    expect(sha256(await readFile(new URL('./fixtures/visual-v1.json', import.meta.url)))).toBe(
      '76f3ebf24e786d80dbe8168e645b2cc974ee5f3606520b7631893b471c5a0476',
    );
    expect(visualExample.sourceManifestSha256).toBe(visualSourceManifestSha256);
    expect(visualSourceManifestSha256).toBe(
      '69285bebca444ecea6a54499012f50012eda55d3ae981473a2880ee2d8a8463a',
    );
    expect(visualExample.schemaVersion).toBe(1);
    const f = await visualArtifacts();
    expect(sha256(f.content.get(f.originalId)!)).toBe(visualExample.case.original.sha256);
    expect(sha256(f.content.get(f.previewId)!)).toBe(visualExample.case.preview.sha256);
    expect(
      f.artifacts.find((artifact) => artifact.id === f.previewId)?.visual?.assertionIds,
    ).not.toContain('badge-correct');
    expect(
      f.artifacts.find((artifact) => artifact.id === f.regionId)?.visual?.assertionIds,
    ).toEqual(['badge-correct']);
  });

  it('retrieves a preview then its exact parent region, with independent host originals', async () => {
    const f = await artifactFixture();
    const manifest = await f.call({ operation: 'artifacts', runId: f.run.runId });
    expect(manifest).toMatchObject({
      sessionId: f.owner.sessionId,
      candidate: f.run.candidate,
      attempt: 1,
      target: {
        id: 'synthetic',
        runtimeIdentity: 'synthetic-process-v1',
        qualification: 'process',
      },
      suite: f.suite.id,
    });
    for (const id of [f.previewId, f.regionId]) {
      const staged = (await f.retrieve(id)) as StagedArtifact;
      expect(staged).toMatchObject({ verified: true, writer: f.writer.identity, artifact: { id } });
      expect(staged.path.startsWith(f.writer.taskDirectory + '/')).toBe(true);
      expect(staged.reviewPath.startsWith(f.evidence + '/')).toBe(true);
      expect(sha256(await readFile(staged.path))).toBe(staged.artifact.sha256);
      expect(sha256(await readFile(staged.reviewPath))).toBe(staged.artifact.sha256);
      expect(await f.verify(id)).toMatchObject({ verified: true, path: staged.path });
    }
  });

  it('includes the trailing newline in the manifest limit and reopens the maximum size', async () => {
    const f = await targetFixture();
    const visual = await visualArtifacts();
    const original = visual.artifacts.find((artifact) => artifact.id === visual.originalId)!;
    const ids = Array.from({ length: 16 }, (_, i) => String(i).padStart(38, 'a'));
    const artifacts = Array.from({ length: 16 }, () => ({
      ...original,
      id: randomUUID(),
      name: 'a',
      visual: {
        ...original.visual!,
        assertionIds: ids,
        assertions: ids.map((id) => ({
          id,
          region: [0, 0, 1, 1] as [number, number, number, number],
        })),
      },
    }));
    artifacts[0].name += 'a'.repeat(32768 - Buffer.byteLength(JSON.stringify(artifacts)));
    expect(artifactListSchema.safeParse(artifacts).success).toBe(false);
    artifacts[0].name = artifacts[0].name.slice(1);
    expect(artifactListSchema.safeParse(artifacts).success).toBe(true);
    f.transport.artifacts = artifacts;
    for (const artifact of artifacts)
      f.transport.artifactContent.set(artifact.id, visual.content.get(visual.originalId)!);
    const { runId } = (await f.start()) as HostTestResult;
    expect((await f.finish(runId)).state).toBe('passed');
    expect((await stat(join(f.evidence, runId, 'artifact-manifest.json'))).size).toBe(32768);
    await f.runner.close();
    const restarted = new LocalHostTestRunner(
      f.evidence,
      f.completed,
      async () => [f.suite],
      undefined,
      [f.binding],
    );
    cleanups.push(() => restarted.close());
    await restarted.initialize();
    expect(await restarted.request(f.owner, { operation: 'status', runId })).toMatchObject({
      state: 'passed',
      evidence: { eligible: true },
    });
    expect(await restarted.request(f.owner, { operation: 'artifacts', runId })).toMatchObject({
      artifacts,
    });
    expect(f.transport.executions).toBe(1);
  });

  it('keeps duplicate names and artifact IDs scoped to their run', async () => {
    const f = await artifactFixture();
    const first = (await f.retrieve(f.previewId)) as StagedArtifact;
    const next = (await f.start()) as HostTestResult;
    await f.finish(next.runId);
    const second = (await f.call({
      operation: 'retrieveArtifact',
      runId: next.runId,
      artifactId: f.previewId,
    })) as StagedArtifact;
    expect(second.artifact.name).toBe(first.artifact.name);
    expect(second.path).not.toBe(first.path);
    expect(second.reviewPath).not.toBe(first.reviewPath);
    expect(sha256(await readFile(second.path))).toBe(first.artifact.sha256);
  });

  it('rejects traversal and caller-supplied paths or writer identities', async () => {
    const f = await artifactFixture();
    for (const extra of [
      { artifactId: '../output.log' },
      { path: '/private/log' },
      { writer: 'stale' },
      { directory: '/tmp' },
    ])
      expect(
        await f.call({
          operation: 'retrieveArtifact',
          runId: f.run.runId,
          artifactId: f.previewId,
          ...extra,
        }),
      ).toEqual({ error: 'invalidRequest' });
    expect(await f.retrieve(randomUUID())).toEqual({ error: 'artifactNotFound' });
  });

  it.each(['copy', 'directory', 'host original', 'remote original'])(
    'rejects symlinks in %s access',
    async (kind) => {
      const f = await artifactFixture();
      const secret = join(f.root, 'private-secret');
      await writeFile(secret, 'PRIVATE-MUST-NOT-BE-READ');
      if (kind === 'remote original') {
        const path = join(f.transport.root, 'artifacts', f.run.runId, f.previewId);
        await rm(path);
        await symlink(secret, path);
        expect(await f.retrieve(f.previewId)).toEqual({ error: 'artifactUnavailable' });
      } else {
        const staged = (await f.retrieve(f.previewId)) as StagedArtifact;
        if (kind === 'directory') {
          const directory = join(
            f.writer.taskDirectory,
            'host-test-artifacts',
            f.writer.identity,
            f.run.runId,
          );
          await rename(directory, directory + '-old');
          await symlink(f.root, directory);
        } else {
          const path = kind === 'copy' ? staged.path : staged.reviewPath;
          await rm(path);
          await symlink(secret, path);
        }
        expect(await f.verify(f.previewId)).toEqual({ error: 'artifactUnavailable' });
      }
    },
  );

  it.each(['copy', 'manifest'])(
    'detects an altered staged %s against the private host record',
    async (kind) => {
      const f = await artifactFixture();
      const staged = (await f.retrieve(f.previewId)) as StagedArtifact;
      await writeFile(kind === 'copy' ? staged.path : staged.manifestPath, 'altered');
      expect(await f.verify(f.previewId)).toEqual({ error: 'artifactDigestMismatch' });
      expect(sha256(await readFile(staged.reviewPath))).toBe(staged.artifact.sha256);
      expect(
        (
          (await f.runner.request(f.owner, {
            operation: 'status',
            runId: f.run.runId,
          })) as HostTestResult
        ).state,
      ).toBe('passed');
    },
  );

  it('bounds streamed bytes and rejects expired evidence without another read', async () => {
    const f = await artifactFixture();
    const read = vi.spyOn(f.transport, 'readArtifact').mockImplementation(async function* () {
      yield Buffer.alloc(8 * 1024 * 1024 + 1);
    });
    expect(await f.retrieve(f.previewId)).toEqual({ error: 'artifactUnavailable' });
    expect(read).toHaveBeenCalledOnce();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.run.target!.expiresAt) + 1);
    try {
      expect(await f.retrieve(f.previewId)).toEqual({ error: 'artifactUnavailable' });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['before', 'during'])('rejects a stale writer %s retrieval', async (when) => {
    const f = await artifactFixture();
    if (when === 'before') f.access.live = false;
    else
      f.transport.beforeReadArtifact = async () => {
        f.access.live = false;
      };
    expect(await f.retrieve(f.previewId)).toEqual({ error: 'writerUnavailable' });
    await expect(stat(join(f.writer.taskDirectory, 'host-test-artifacts'))).rejects.toThrow();
  });

  it('denies foreign sessions and every child runner or artifact operation', async () => {
    const f = await artifactFixture();
    for (const operation of ['artifacts', 'retrieveArtifact', 'verifyArtifact']) {
      const args = {
        operation,
        runId: f.run.runId,
        ...(operation !== 'artifacts' ? { artifactId: f.previewId } : {}),
      };
      expect(await f.call(args, { sessionId: 'foreign' })).toEqual({ error: 'runNotFound' });
    }
    for (const operation of [
      'list',
      'inspect',
      'start',
      'status',
      'cancel',
      'wait',
      'artifacts',
      'retrieveArtifact',
      'verifyArtifact',
    ])
      expect(
        await f.call(
          {
            operation,
            runId: f.run.runId,
            artifactId: f.previewId,
            suite: f.suite.id,
            requestId: randomUUID(),
          },
          { root: false },
        ),
      ).toEqual({ error: 'rootSupervisorRequired' });
  });

  it('retains failed findings while keeping private logs and image bytes out of automatic delivery', async () => {
    const f = await artifactFixture(
      "console.log('PRIVATE-RAW-LOG'); console.log('# tests 1\\n# pass 0\\n# fail 1\\n# skipped 0'); process.exit(7)",
    );
    const staged = (await f.retrieve(f.findingsId)) as StagedArtifact;
    expect(JSON.parse(await readFile(staged.path, 'utf8'))).toMatchObject({
      findings: [{ result: 'unresolved' }],
    });
    expect(f.result.state).toBe('failed');
    const automatic = JSON.stringify([
      f.completed.mock.calls,
      f.runner.supervisionSummary(f.owner.sessionId),
      f.result,
    ]);
    expect(automatic).not.toContain('PRIVATE-RAW-LOG');
    expect(automatic).not.toContain('iVBOR');
    expect(automatic).not.toContain('preview.png');
    expect(
      (
        (await f.runner.request(f.owner, {
          operation: 'status',
          runId: f.run.runId,
        })) as HostTestResult
      ).state,
    ).toBe('failed');
  });

  it.each([
    'findings',
    'finding assertion',
    'pixels',
    'png trailing',
    'dimensions',
    'coverage',
    'native viewport',
  ])('rejects invalid %s before handing bytes to a writer', async (kind) => {
    const f = await targetFixture();
    const visual = await visualArtifacts();
    expect(artifactListSchema.safeParse(visual.artifacts).success).toBe(true);
    const pristine = structuredClone(visual.artifacts);
    if (kind === 'findings' || kind === 'finding assertion') {
      const bytes = Buffer.from(
        JSON.stringify(
          kind === 'findings'
            ? { version: 1, findings: [], private: 'SECRET-MUST-NOT-STAGE' }
            : {
                version: 1,
                findings: [
                  { assertionId: 'SECRET-MUST-NOT-STAGE', result: 'pass', code: 'observed' },
                ],
              },
        ),
      );
      const descriptor = visual.artifacts.find((artifact) => artifact.id === visual.findingsId)!;
      descriptor.bytes = bytes.length;
      descriptor.sha256 = sha256(bytes);
      visual.content.set(descriptor.id, bytes);
    } else if (kind === 'pixels' || kind === 'png trailing') {
      const descriptor = visual.artifacts.find((artifact) => artifact.id === visual.previewId)!;
      const image = readEvidencePng(visual.content.get(descriptor.id)!);
      if (kind === 'pixels') image.pixels[0] ^= 255;
      const bytes = fixturePng(
        image.width,
        image.height,
        image.pixels,
        undefined,
        kind === 'png trailing' ? Buffer.from('PRIVATE-DISCARDED-IDAT-CONTENT') : Buffer.alloc(0),
      );
      descriptor.bytes = bytes.length;
      descriptor.sha256 = sha256(bytes);
      visual.content.set(descriptor.id, bytes);
    } else if (kind === 'native viewport') {
      f.binding.qualification = 'windowsRendering';
      f.transport.receiptTransform = (receipt) => ({
        ...receipt,
        runtime: {
          platform: 'win32',
          version: '10.0.26100',
          arch: 'x64',
          windows: {
            version: '10.0.26100',
            interactiveDesktop: true,
            effectiveDpi: 144,
            viewport: [1920, 1080],
          },
        },
      });
    } else if (kind === 'dimensions') visual.artifacts[0].visual!.dimensions[0] += 1;
    else visual.artifacts[1].visual!.assertionIds.push('badge-correct');
    expect(artifactListSchema.safeParse(visual.artifacts).success).toBe(kind !== 'coverage');
    if (kind === 'findings')
      expect(
        redactedFindingsSchema.safeParse(
          JSON.parse(visual.content.get(visual.findingsId)!.toString('utf8')),
        ).success,
      ).toBe(false);
    if (kind === 'finding assertion')
      expect(
        redactedFindingsSchema.parse(
          JSON.parse(visual.content.get(visual.findingsId)!.toString('utf8')),
        ).findings[0].assertionId,
      ).not.toBe('badge-correct');
    if (kind === 'pixels')
      expect(() =>
        verifyEvidenceCrop(
          readEvidencePng(visual.content.get(visual.originalId)!),
          readEvidencePng(visual.content.get(visual.previewId)!),
          visual.artifacts[1].visual!.bounds!,
        ),
      ).toThrow('Evidence crop pixels mismatch');
    if (kind === 'png trailing')
      expect(() => readEvidencePng(visual.content.get(visual.previewId)!)).toThrow(
        'Trailing evidence image payload',
      );
    if (kind === 'dimensions') {
      expect(visual.artifacts[0].visual!.dimensions[0]).toBe(pristine[0].visual!.dimensions[0] + 1);
      expect(readEvidencePng(visual.content.get(visual.originalId)!).width).toBe(
        pristine[0].visual!.dimensions[0],
      );
    }
    f.transport.artifacts = visual.artifacts;
    f.transport.artifactContent = visual.content;
    const taskDirectory = join(f.root, 'task');
    await mkdir(taskDirectory, { mode: 0o700 });
    const owner = {
      ...f.owner,
      artifactWriter: { identity: sha256('writer'), taskDirectory, current: () => true },
    };
    const run = (await f.start()) as HostTestResult;
    const result = await f.finish(run.runId);
    expect(result.state).toBe(
      kind === 'coverage' || kind === 'native viewport' ? 'invalidated' : 'passed',
    );
    const response = await f.runner.request(owner, {
      operation: 'retrieveArtifact',
      runId: run.runId,
      artifactId:
        kind === 'findings' || kind === 'finding assertion' ? visual.findingsId : visual.previewId,
    });
    expect(response).toEqual({
      error: kind === 'dimensions' ? 'artifactDigestMismatch' : 'artifactUnavailable',
    });
    await expect(stat(join(taskDirectory, 'host-test-artifacts'))).rejects.toThrow();
  });

  it.each(['duplicate outer', 'duplicate nested', 'whitespace', 'invalid UTF-8', 'BOM'])(
    'rejects noncanonical findings (%s) without staging discarded content',
    async (kind) => {
      const f = await targetFixture();
      const visual = await visualArtifacts();
      const canonical =
        '{"version":1,"findings":[{"assertionId":"badge-correct","result":"pass","code":"observed"}]}';
      let bytes: Buffer;
      if (kind === 'duplicate outer')
        bytes = Buffer.from(
          '{"version":1,"findings":"PRIVATE-DISCARDED-CONTENT","findings":[{"assertionId":"badge-correct","result":"pass","code":"observed"}]}',
        );
      else if (kind === 'duplicate nested')
        bytes = Buffer.from(
          '{"version":1,"findings":[{"assertionId":"badge-correct","result":"pass","code":"PRIVATE-DISCARDED-CONTENT","code":"observed"}]}',
        );
      else if (kind === 'whitespace')
        bytes = Buffer.from(JSON.stringify(JSON.parse(canonical), null, 2));
      else if (kind === 'BOM')
        bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(canonical)]);
      else
        bytes = Buffer.concat([
          Buffer.from('{"version":1,"findings":"'),
          Buffer.from([0xc0, 0xaf]),
          Buffer.from(
            '","findings":[{"assertionId":"badge-correct","result":"pass","code":"observed"}]}',
          ),
        ]);
      const descriptor = visual.artifacts.find((artifact) => artifact.id === visual.findingsId)!;
      descriptor.bytes = bytes.length;
      descriptor.sha256 = sha256(bytes);
      visual.content.set(descriptor.id, bytes);
      f.transport.artifacts = visual.artifacts;
      f.transport.artifactContent = visual.content;
      const run = (await f.start()) as HostTestResult;
      expect(await f.finish(run.runId)).toMatchObject({ state: 'passed' });
      const taskDirectory = join(f.root, 'task');
      await mkdir(taskDirectory, { mode: 0o700 });
      const owner = {
        ...f.owner,
        artifactWriter: { identity: sha256('writer'), taskDirectory, current: () => true },
      };
      expect(
        await f.runner.request(owner, {
          operation: 'retrieveArtifact',
          runId: run.runId,
          artifactId: descriptor.id,
        }),
      ).toEqual({ error: 'artifactUnavailable' });
      await expect(stat(join(taskDirectory, 'host-test-artifacts'))).rejects.toThrow();
      await expect(
        stat(join(f.evidence, run.runId, 'artifacts', descriptor.id + '.json')),
      ).rejects.toThrow();
    },
  );
});

describe('host-bound process target contract', () => {
  it.each(['cancel', 'shutdown'] as const)(
    'settles a %s race before dispatch without blocking new work after restart',
    async (kind) => {
      const f = await targetFixture();
      const execute = vi.spyOn(f.transport, 'execute');
      const reconcile = vi.spyOn(f.transport, 'reconcile');
      const cancel = vi.spyOn(f.transport, 'cancel');
      const results = (f.runner as unknown as { results: Map<string, HostTestResult> }).results;
      const set = results.set.bind(results);
      let lifecycle!: Promise<void>;
      const interception = vi.spyOn(results, 'set').mockImplementationOnce((key, result) => {
        set(key, result);
        lifecycle =
          kind === 'cancel' ? f.runner.cancelSession(f.owner.sessionId) : f.runner.close();
        return results;
      });
      const requestId = randomUUID();
      try {
        const run = (await f.start(requestId)) as HostTestResult;
        await lifecycle;
        expect(await readFile(join(f.evidence, run.runId, 'submission.json'), 'utf8')).toContain(
          run.runId,
        );
        expect(run).toMatchObject({
          state: kind === 'cancel' ? 'cancelled' : 'interrupted',
          target: { outcome: 'notDispatched' },
          counts: null,
          evidence: { eligible: false },
        });
        await f.runner.close();
        const restarted = new LocalHostTestRunner(
          f.evidence,
          undefined,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        cleanups.push(() => restarted.close());
        expect(
          await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId }),
        ).toMatchObject({ runId: run.runId, target: { outcome: 'notDispatched' } });
        expect(execute).not.toHaveBeenCalled();
        expect(reconcile).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
        const fresh = (await restarted.request(f.owner, {
          operation: 'start',
          suite: f.suite.id,
          requestId: randomUUID(),
        })) as HostTestResult;
        expect(fresh).toMatchObject({ state: 'running' });
        await vi.waitFor(async () =>
          expect(
            await restarted.request(f.owner, { operation: 'status', runId: fresh.runId }),
          ).toMatchObject({ state: 'passed' }),
        );
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        interception.mockRestore();
        execute.mockRestore();
        reconcile.mockRestore();
        cancel.mockRestore();
      }
    },
  );

  it('prevents spawning when cancellation arrives after checkout verification', async () => {
    const f = await targetFixture();
    f.transport.cancelMode = 'terminated';
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.beforeSpawn = async () => {
      entered();
      await gate;
    };
    const run = (await f.start()) as HostTestResult;
    try {
      await ready;
      await f.runner.request(f.owner, { operation: 'cancel', runId: run.runId });
      expect(await f.finish(run.runId)).toMatchObject({
        state: 'cancelled',
        target: { outcome: 'terminated' },
      });
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
      expect(f.transport.executions).toBe(0);
    } finally {
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
    }
  });

  it('does not durably confirm termination before the actual child settles', async () => {
    const f = await targetFixture('setInterval(()=>{},20)');
    f.transport.cancelMode = 'terminated';
    const run = (await f.start()) as HostTestResult;
    const children = (f.transport as unknown as { children: Map<string, ChildProcess> }).children;
    await vi.waitFor(() => expect(children.has(run.runId)).toBe(true));
    const child = children.get(run.runId)!;
    const kill = child.kill.bind(child);
    let seen!: () => void;
    const ready = new Promise<void>((resolve) => {
      seen = resolve;
    });
    const intercepted = vi.spyOn(child, 'kill').mockImplementation(() => {
      seen();
      return true;
    });
    const cancelling = f.runner.request(f.owner, { operation: 'cancel', runId: run.runId });
    try {
      await ready;
      const record = JSON.parse(
        await readFile(
          join(f.transport.root, sha256(f.owner.sessionId + ':' + run.requestId) + '.json'),
          'utf8',
        ),
      );
      expect(record.terminated).not.toBe(true);
      expect(child.exitCode).toBeNull();
      kill('SIGTERM');
      await cancelling;
      expect(await f.finish(run.runId)).toMatchObject({
        state: 'cancelled',
        target: { outcome: 'terminated' },
        counts: null,
      });
    } finally {
      intercepted.mockRestore();
      kill('SIGTERM');
      await cancelling;
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
    }
  });

  it.each([
    'live late',
    'recovered late',
    'requalified late',
    'on-time retrieved later',
    'on-time recovered later',
  ])('enforces the original deadline for %s target evidence', async (kind) => {
    const f = await targetFixture();
    f.suite.timeoutMs = 5000;
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.beforeExecute = async () => {
      entered();
      await gate;
    };
    const run = (await f.start()) as HostTestResult;
    await ready;
    const initial = await readFile(run.resultPath);
    const deadline = Date.parse(run.startedAt) + f.suite.timeoutMs;
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    let restarted: LocalHostTestRunner | undefined;
    const recovering = kind === 'recovered late' || kind === 'on-time recovered later';
    try {
      if (kind === 'live late' || kind === 'recovered late') {
        clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 1000);
        f.transport.receiptTransform = (receipt) => ({
          ...receipt,
          completedAt: new Date(deadline + 1).toISOString(),
        });
      }
      if (recovering) {
        await f.runner.close();
        await writeFile(run.resultPath, initial);
      }
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
      if (kind === 'on-time recovered later')
        clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 1000);
      if (kind === 'live late') {
        expect(await f.finish(run.runId)).toMatchObject({
          state: 'timedOut',
          counts: null,
          evidence: { eligible: false },
        });
      } else {
        if (!recovering) {
          const result = await f.finish(run.runId);
          expect(result.state).toBe('passed');
          await f.runner.close();
          clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 1000);
          if (kind === 'requalified late') {
            const receiptPath = join(f.evidence, run.runId, 'receipt.json');
            const record = JSON.parse(await readFile(receiptPath, 'utf8'));
            record.completedAt = new Date(deadline + 1).toISOString();
            result.processExitedAt = record.completedAt;
            await writeFile(receiptPath, JSON.stringify(record) + '\n');
            await writeFile(run.resultPath, JSON.stringify(result));
          }
        }
        restarted = new LocalHostTestRunner(
          f.evidence,
          undefined,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        expect(
          await restarted.request(f.owner, { operation: 'status', runId: run.runId }),
        ).toMatchObject({
          state: kind.startsWith('on-time')
            ? 'passed'
            : kind === 'recovered late'
              ? 'timedOut'
              : 'invalidated',
          evidence: { eligible: kind.startsWith('on-time') },
        });
      }
      expect(f.transport.executions).toBe(1);
    } finally {
      release();
      clock?.mockRestore();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
      await restarted?.close();
    }
  });

  it.each(['timeoutMs', 'maxOutputBytes', 'preparedAt'] as const)(
    'blocks active recovery with altered submission %s',
    async (field) => {
      const f = await targetFixture();
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.transport.beforeExecute = async () => {
        entered();
        await gate;
      };
      const run = (await f.start()) as HostTestResult;
      await ready;
      const initial = await readFile(run.resultPath);
      let restarted: LocalHostTestRunner | undefined;
      const reconcile = vi.spyOn(f.transport, 'reconcile');
      try {
        await f.runner.close();
        await writeFile(run.resultPath, initial);
        const path = join(f.evidence, run.runId, 'submission.json');
        const submission = JSON.parse(await readFile(path, 'utf8'));
        submission[field] =
          field === 'preparedAt' ? '2000-01-01T00:00:00.000Z' : submission[field] * 2;
        await writeFile(path, JSON.stringify(submission) + '\n');
        reconcile.mockClear();
        restarted = new LocalHostTestRunner(
          f.evidence,
          undefined,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        expect(
          await restarted.request(f.owner, { operation: 'status', runId: run.runId }),
        ).toMatchObject({
          state: 'interrupted',
          counts: null,
          target: { recoveryBlocked: true },
          evidence: { eligible: false },
        });
        expect(reconcile).not.toHaveBeenCalled();
        expect(f.transport.executions).toBe(0);
      } finally {
        release();
        await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
        await restarted?.close();
        reconcile.mockRestore();
      }
    },
  );

  it.each(['timeoutMs', 'maxOutputBytes', 'preparedAt'] as const)(
    'rejects altered persisted submission %s before recovery or artifact access',
    async (field) => {
      const f = await artifactFixture();
      expect(await f.retrieve(f.previewId)).toMatchObject({ verified: true });
      const path = join(f.evidence, f.run.runId, 'submission.json');
      const submission = JSON.parse(await readFile(path, 'utf8'));
      submission[field] =
        field === 'preparedAt' ? '2000-01-01T00:00:00.000Z' : submission[field] * 2;
      await writeFile(path, JSON.stringify(submission) + '\n');
      const read = vi.spyOn(f.transport, 'readArtifact');
      try {
        expect(await f.retrieve(f.previewId)).toEqual({ error: 'artifactUnavailable' });
        expect(await f.verify(f.previewId)).toEqual({ error: 'artifactUnavailable' });
        expect(await f.call({ operation: 'artifacts', runId: f.run.runId })).toEqual({
          error: 'artifactUnavailable',
        });
        expect(read).not.toHaveBeenCalled();
        await f.runner.close();
        const restarted = new LocalHostTestRunner(
          f.evidence,
          undefined,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        cleanups.push(() => restarted.close());
        expect(
          await restarted.request(f.owner, { operation: 'status', runId: f.run.runId }),
        ).toMatchObject({ state: 'invalidated', counts: null, evidence: { eligible: false } });
        expect(f.transport.executions).toBe(1);
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each(['counts', 'exit', 'missing output', 'altered output', 'missing receipt'])(
    'requalifies a target success against retained evidence after %s changes',
    async (kind) => {
      const f = await targetFixture(
        kind === 'exit'
          ? "console.log('# tests 1\\n# pass 0\\n# fail 1\\n# skipped 0'); process.exit(7)"
          : undefined,
      );
      const result = await f.finish(((await f.start()) as HostTestResult).runId);
      await f.runner.close();
      if (kind === 'counts') result.counts = { total: 99, passed: 99, failed: 0, skipped: 0 };
      if (kind === 'exit') {
        result.state = 'passed';
        result.exitCode = 0;
        result.counts = { total: 1, passed: 1, failed: 0, skipped: 0 };
      }
      if (kind === 'missing output') await rm(result.logPath);
      if (kind === 'altered output')
        await writeFile(result.logPath, '# tests 99\n# pass 99\n# fail 0\n# skipped 0\n');
      if (kind === 'missing receipt') await rm(join(f.evidence, result.runId, 'receipt.json'));
      await writeFile(result.resultPath, JSON.stringify(result));
      const restarted = new LocalHostTestRunner(
        f.evidence,
        undefined,
        async () => [f.suite],
        undefined,
        [f.binding],
      );
      await restarted.initialize();
      cleanups.push(() => restarted.close());
      expect(
        await restarted.request(f.owner, { operation: 'status', runId: result.runId }),
      ).toMatchObject({ state: 'invalidated', counts: null, evidence: { eligible: false } });
      expect(f.transport.executions).toBe(1);
    },
  );

  it.each(['binding missing', 'binding malformed', 'result and binding missing'])(
    'fails closed with remote dispatch evidence when %s',
    async (kind) => {
      const f = await targetFixture();
      const run = (await f.start()) as HostTestResult;
      await f.finish(run.runId);
      await f.runner.close();
      const binding = join(f.evidence, run.runId, 'binding.json');
      if (kind === 'binding malformed') await writeFile(binding, '{');
      else await rm(binding);
      if (kind === 'result and binding missing') await rm(run.resultPath);
      const restarted = new LocalHostTestRunner(
        f.evidence,
        undefined,
        async () => [f.suite],
        undefined,
        [f.binding],
      );
      await restarted.initialize();
      cleanups.push(() => restarted.close());
      expect(
        await restarted.request(f.owner, {
          operation: 'start',
          suite: f.suite.id,
          requestId: randomUUID(),
        }),
      ).toEqual({ error: 'evidenceIntegrityUnavailable' });
      expect(f.transport.executions).toBe(1);
    },
  );

  it('retains a completed target result unread through restart without another dispatch or notification', async () => {
    const f = await targetFixture();
    const requestId = randomUUID();
    const run = (await f.start(requestId)) as HostTestResult;
    await vi.waitFor(() => expect(f.completed).toHaveBeenCalledTimes(1));
    await f.runner.close();
    const execute = vi.spyOn(f.transport, 'execute');
    const restarted = new LocalHostTestRunner(
      f.evidence,
      f.completed,
      async () => [f.suite],
      undefined,
      [f.binding],
    );
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    try {
      expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
      for (let count = 0; count < 2; count++)
        expect(restarted.supervisionSummary(f.owner.sessionId)).toMatchObject({
          unread: 1,
          runs: [{ runId: run.runId, state: 'passed', evidenceEligible: true }],
        });
      expect(
        await restarted.request(
          { ...f.owner, sessionId: 'foreign' },
          { operation: 'status', runId: run.runId },
        ),
      ).toEqual({ error: 'runNotFound' });
      expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
      expect(
        await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId }),
      ).toMatchObject({ runId: run.runId, state: 'passed', evidence: { eligible: true } });
      expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(false);
      expect(f.completed).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
    }
  });

  it('keeps the original timeout when attaching to an active job after restart', async () => {
    const f = await targetFixture();
    f.suite.timeoutMs = 100;
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.beforeExecute = async () => {
      entered();
      await gate;
    };
    const run = (await f.start()) as HostTestResult;
    await ready;
    const initial = await readFile(run.resultPath);
    let restarted: LocalHostTestRunner | undefined;
    try {
      await f.runner.close();
      await writeFile(run.resultPath, initial);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(run.startedAt) + 101);
      try {
        restarted = new LocalHostTestRunner(
          f.evidence,
          f.completed,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        await vi.waitFor(() =>
          expect(restarted!.supervisionSummary(f.owner.sessionId).running).toBe(0),
        );
        expect(
          await restarted.request(f.owner, { operation: 'status', runId: run.runId }),
        ).toMatchObject({
          state: 'interrupted',
          counts: null,
          target: { stopReason: 'timedOut', outcome: 'terminationRequested' },
          evidence: { eligible: false },
        });
        expect(f.transport.executions).toBe(0);
      } finally {
        clock.mockRestore();
      }
    } finally {
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
      await restarted?.close();
    }
  });

  it.each(['runId', 'sessionId', 'requestId', 'candidate'] as const)(
    'quarantines a valid-looking replacement %s against the durable dispatch binding',
    async (field) => {
      const f = await targetFixture();
      const requestId = randomUUID();
      const run = (await f.start(requestId)) as HostTestResult;
      const result = await f.finish(run.runId);
      await f.runner.close();
      const corrupt = { ...result, [field]: field === 'candidate' ? 'a'.repeat(64) : randomUUID() };
      if (field === 'candidate') corrupt.finalCandidate = corrupt.candidate;
      expect(() => targetStoredResult.parse(corrupt)).not.toThrow();
      await writeFile(result.resultPath, JSON.stringify(corrupt));
      const restarted = new LocalHostTestRunner(
        f.evidence,
        f.completed,
        async () => [f.suite],
        undefined,
        [f.binding],
      );
      await restarted.initialize();
      cleanups.push(() => restarted.close());
      const recovered = await restarted.request(f.owner, {
        operation: 'start',
        suite: f.suite.id,
        requestId,
      });
      expect(recovered).toMatchObject({
        runId: run.runId,
        requestId,
        sessionId: f.owner.sessionId,
        candidate: run.candidate,
        state: 'interrupted',
        counts: null,
        target: { recoveryBlocked: true },
        evidence: { eligible: false },
      });
      expect(
        await restarted.request(f.owner, {
          operation: 'start',
          suite: f.suite.id,
          requestId: randomUUID(),
        }),
      ).toEqual({ error: 'targetOutcomeUnknown' });
      expect(f.transport.executions).toBe(1);
    },
  );

  it.each([false, true])(
    'reattaches a process-backed job after restart with cancellation intent %s',
    async (cancelled) => {
      const f = await targetFixture();
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.transport.beforeExecute = async () => {
        entered();
        await gate;
      };
      const execute = vi.spyOn(f.transport, 'execute');
      const requestId = randomUUID();
      const run = (await f.start(requestId)) as HostTestResult;
      await ready;
      const beforeCrash = await readFile(run.resultPath);
      let restarted: LocalHostTestRunner | undefined;
      try {
        if (cancelled) {
          const cancel = vi.spyOn(f.transport, 'cancel').mockImplementation(async () => {
            expect(JSON.parse(await readFile(run.resultPath, 'utf8'))).toMatchObject({
              target: { stopReason: 'cancelled', outcome: 'terminationRequested' },
            });
            return 'unknown';
          });
          expect(
            await f.runner.request(f.owner, { operation: 'cancel', runId: run.runId }),
          ).toMatchObject({
            state: 'running',
            target: { outcome: 'terminationRequested' },
            evidence: { eligible: false },
          });
          cancel.mockRestore();
        }
        await f.runner.close();
        if (!cancelled) await writeFile(run.resultPath, beforeCrash);
        restarted = new LocalHostTestRunner(
          f.evidence,
          f.completed,
          async () => [f.suite],
          undefined,
          [f.binding],
        );
        await restarted.initialize();
        expect(
          await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId }),
        ).toMatchObject({ runId: run.runId, state: 'running' });
        expect(execute).toHaveBeenCalledTimes(1);
        release();
        await vi.waitFor(() =>
          expect(restarted!.supervisionSummary(f.owner.sessionId).running).toBe(0),
        );
        expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
        expect(restarted.supervisionSummary(f.owner.sessionId).runs[0]).toMatchObject({
          state: cancelled ? 'cancelled' : 'passed',
          evidenceEligible: !cancelled,
        });
        expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
        const result = await restarted.request(f.owner, { operation: 'status', runId: run.runId });
        expect(result).toMatchObject({
          state: cancelled ? 'cancelled' : 'passed',
          target: { outcome: cancelled ? 'terminated' : 'completed' },
          counts: cancelled ? null : { total: 1, passed: 1 },
        });
        expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(false);
        const events = f.completed.mock.calls.length;
        await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId });
        expect(f.completed).toHaveBeenCalledTimes(events);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
        await restarted?.close();
        execute.mockRestore();
      }
    },
  );

  it('recovers a lost acknowledgement by observing the original job, while an unknown outcome blocks new work', async () => {
    const f = await targetFixture();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.beforeExecute = async () => {
      entered();
      await gate;
    };
    f.transport.loseAcknowledgementBeforeCompletion = true;
    const execute = vi.spyOn(f.transport, 'execute');
    const observe = vi.spyOn(f.transport, 'reconcile').mockResolvedValueOnce({ state: 'unknown' });
    const requestId = randomUUID();
    const run = (await f.start(requestId)) as HostTestResult;
    try {
      await ready;
      await vi.waitFor(() => expect(f.completed).toHaveBeenCalledTimes(1));
      expect(f.runner.supervisionSummary(f.owner.sessionId).runs[0]).toMatchObject({
        state: 'interrupted',
        evidenceEligible: false,
      });
      expect(await f.start()).toEqual({ error: 'targetOutcomeUnknown' });
      expect(await f.start(requestId)).toMatchObject({ runId: run.runId, state: 'running' });
      release();
      expect(await f.finish(run.runId)).toMatchObject({
        state: 'passed',
        evidence: { eligible: true },
      });
      await f.start(requestId);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(f.transport.executions).toBe(1);
      expect(f.completed).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
      execute.mockRestore();
      observe.mockRestore();
    }
  });

  it.each(['immediate', 'delayed', 'abandoned'] as const)(
    'recovers from %s observation rejection without submitting again',
    async (timing) => {
      const f = await targetFixture();
      f.transport.loseAcknowledgement = true;
      const requestId = randomUUID();
      const completion = Promise.withResolvers<null>();
      const attachment = Promise.withResolvers<void>();
      const observe = vi
        .spyOn(f.transport, 'reconcile')
        .mockResolvedValueOnce({ state: 'unknown' })
        .mockImplementationOnce(async () => {
          if (timing === 'abandoned') await attachment.promise;
          if (timing !== 'delayed') completion.reject(new Error('observation lost'));
          return { state: 'running', completion: completion.promise };
        });
      try {
        const { runId } = (await f.start(requestId)) as HostTestResult;
        await vi.waitFor(() => expect(f.completed).toHaveBeenCalledTimes(1));
        const attached = await f.runner.request(f.owner, { operation: 'status', runId });
        expect(observe).toHaveBeenCalledTimes(2);
        if (timing === 'abandoned') {
          expect(attached).toMatchObject({ state: 'interrupted' });
          attachment.resolve();
          await observe.mock.results[1].value;
        } else {
          if (timing === 'delayed') {
            expect(attached).toMatchObject({ state: 'running' });
            completion.reject(new Error('observation lost'));
          }
          await vi.waitFor(() => expect(f.completed).toHaveBeenCalledTimes(2));
        }
        expect(f.runner.supervisionSummary(f.owner.sessionId).running).toBe(0);
        expect(await f.start(requestId)).toMatchObject({
          runId,
          state: 'passed',
          target: { outcome: 'completed' },
          evidence: { eligible: true },
        });
        expect(observe).toHaveBeenCalledTimes(3);
        expect(f.transport.executions).toBe(1);
      } finally {
        attachment.resolve();
        completion.resolve(null);
        await Promise.allSettled(observe.mock.results.map((result) => result.value));
        observe.mockRestore();
      }
    },
  );

  it('confirms cancellation without executing queued target work', async () => {
    const f = await targetFixture();
    f.transport.cancelMode = 'terminated';
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.beforeExecute = async () => {
      entered();
      await gate;
    };
    const run = (await f.start()) as HostTestResult;
    try {
      await ready;
      await f.runner.request(f.owner, { operation: 'cancel', runId: run.runId });
      expect(await f.finish(run.runId)).toMatchObject({
        state: 'cancelled',
        counts: null,
        target: { stopReason: 'cancelled', outcome: 'terminated' },
        evidence: { eligible: false },
      });
      expect(f.transport.executions).toBe(0);
    } finally {
      release();
      await vi.waitFor(() => expect(f.transport.pendingExecutions).toBe(0));
    }
  });

  it.each([
    ['unknown', "console.log('no counts')", false],
    ['zero', "console.log('# tests 0\\n# pass 0\\n# fail 0\\n# skipped 0')", false],
    ['all skipped', "console.log('# tests 1\\n# pass 0\\n# fail 0\\n# skipped 1')", false],
    ['executed', "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0')", true],
  ])(
    'keeps command success separate from evidence eligibility for %s counts',
    async (_label, source, eligible) => {
      const f = await targetFixture(source as string);
      const result = await f.finish(((await f.start()) as HostTestResult).runId);
      expect(result).toMatchObject({ state: 'passed', evidence: { eligible } });
    },
  );

  it.each([0, 7])(
    'binds transferred source, target config and result for exit %i',
    async (exitCode) => {
      const f = await targetFixture(
        `console.log('# tests 1\\n# pass ${exitCode ? 0 : 1}\\n# fail ${exitCode ? 1 : 0}\\n# skipped 0'); process.exit(${exitCode});`,
      );
      f.transport.beforeExecute = async (submission) => {
        const saved = JSON.parse(
          await readFile(join(f.evidence, submission.runId, 'result.json'), 'utf8'),
        );
        expect(saved).toMatchObject({
          runId: submission.runId,
          requestId: submission.requestId,
          sessionId: f.owner.sessionId,
          state: 'running',
        });
        expect(
          JSON.parse(await readFile(join(f.evidence, submission.runId, 'submission.json'), 'utf8')),
        ).toEqual(submission);
        verifyTargetFiles(submission);
      };
      const run = (await f.start()) as HostTestResult;
      const result = await f.finish(run.runId);
      expect(result).toMatchObject({
        state: exitCode ? 'failed' : 'passed',
        exitCode,
        candidate: result.finalCandidate,
        counts: { total: 1, passed: exitCode ? 0 : 1, failed: exitCode ? 1 : 0, skipped: 0 },
        target: {
          outcome: 'completed',
          runtimeIdentity: 'synthetic-process-v1',
          configurationSha256: f.binding.configurationSha256,
          manifestSha256: result.target?.finalManifestSha256,
        },
      });
      expect(result.target?.checkout).toBe(join(f.transport.root, run.runId));
      expect(await readFile(join(result.target!.checkout, 'test.cjs'), 'utf8')).toBe(
        await readFile(join(f.repository, 'test.cjs'), 'utf8'),
      );
      expect(result.target?.runtime?.platform).toBe(process.platform);
      expect(f.transport.executions).toBe(1);
      expect(result).not.toHaveProperty('output');
    },
  );

  it('reconciles a lost acknowledgement and retries the durable request without a second execution', async () => {
    const f = await targetFixture();
    f.transport.loseAcknowledgement = true;
    const requestId = randomUUID();
    const [run, duplicate] = (await Promise.all([
      f.start(requestId),
      f.start(requestId),
    ])) as HostTestResult[];
    expect(duplicate.runId).toBe(run.runId);
    expect((await f.finish(run.runId)).state).toBe('passed');
    await f.runner.close();
    const restarted = new LocalHostTestRunner(f.evidence, undefined, async () => [], undefined, [
      f.binding,
    ]);
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    expect(
      await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId }),
    ).toMatchObject({ runId: run.runId, state: 'passed' });
    expect(f.transport.executions).toBe(1);
  });

  it('retains an unknown outcome and never resubmits it', async () => {
    const f = await targetFixture();
    f.transport.unknownOutcome = true;
    const execute = vi.spyOn(f.transport, 'execute');
    const requestId = randomUUID();
    const run = (await f.start(requestId)) as HostTestResult;
    expect(await f.finish(run.runId)).toMatchObject({
      state: 'interrupted',
      counts: null,
      target: { outcome: 'unknown' },
    });
    expect(await f.start(requestId)).toMatchObject({ runId: run.runId, state: 'interrupted' });
    expect(execute).toHaveBeenCalledOnce();
    expect(f.transport.executions).toBe(0);
  });

  it('rejects dirty transfers and invalidates a source change after dispatch', async () => {
    const f = await targetFixture();
    await writeFile(join(f.repository, 'unrelated-secret'), 'must not transfer');
    expect(await f.start()).toEqual({ error: 'unsupportedTargetCandidate' });
    await rm(join(f.repository, 'unrelated-secret'));
    f.transport.beforeExecute = async () => {
      await writeFile(join(f.repository, 'test.cjs'), 'changed');
    };
    expect(await f.finish(((await f.start()) as HostTestResult).runId)).toMatchObject({
      state: 'invalidated',
      counts: null,
    });
    expect(f.transport.executions).toBe(1);
  });

  it.each(['test.cjs', 'unexpected-file'])(
    'rejects a target checkout that changes %s',
    async (path) => {
      const f = await targetFixture(
        `require('node:fs').writeFileSync('${path}','changed'); console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0');`,
      );
      expect(await f.finish(((await f.start()) as HostTestResult).runId)).toMatchObject({
        state: 'invalidated',
        counts: null,
      });
    },
  );

  it.each([
    'attempt',
    'runId',
    'sessionId',
    'candidate',
    'target',
    'runtimeIdentity',
    'checkout',
    'configurationSha256',
    'suiteSha256',
    'manifestSha256',
    'finalManifestSha256',
    'expiresAt',
    'outputSha256',
    'completedAt',
  ] as const)('rejects mismatched or stale receipt field %s', async (key) => {
    const f = await targetFixture();
    f.transport.receiptTransform = (receipt) =>
      ({
        ...receipt,
        [key]: key === 'completedAt' || key === 'expiresAt' ? '2000-01-01T00:00:00.000Z' : 'wrong',
      }) as HostTestTargetReceipt;
    expect(await f.finish(((await f.start()) as HostTestResult).runId)).toMatchObject({
      state: 'invalidated',
      counts: null,
    });
  });

  it('bounds private output and denies foreign sessions', async () => {
    const f = await targetFixture("console.log('x'.repeat(70000))");
    const run = (await f.start()) as HostTestResult;
    const result = await f.finish(run.runId);
    expect(result).toMatchObject({
      state: 'outputLimit',
      counts: null,
      outputBytes: f.suite.maxOutputBytes,
    });
    expect((await stat(result.logPath)).size).toBe(f.suite.maxOutputBytes);
    expect(
      await f.runner.request(
        { ...f.owner, sessionId: 'foreign' },
        { operation: 'status', runId: run.runId },
      ),
    ).toEqual({ error: 'runNotFound' });
  });

  it('makes expired retained target evidence ineligible after restart', async () => {
    const f = await targetFixture();
    const result = await f.finish(((await f.start()) as HostTestResult).runId);
    await f.runner.close();
    delete result.resultReadAt;
    await writeFile(result.resultPath, JSON.stringify(result));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(result.target!.expiresAt) + 1);
    const restarted = new LocalHostTestRunner(f.evidence);
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    try {
      expect(restarted.supervisionSummary(f.owner.sessionId).runs[0]).toMatchObject({
        state: 'invalidated',
        evidenceEligible: false,
      });
      expect(
        await restarted.request(f.owner, { operation: 'status', runId: result.runId }),
      ).toMatchObject({ state: 'invalidated', counts: null, evidence: { eligible: false } });
    } finally {
      clock.mockRestore();
    }
    expect(
      await restarted.request(f.owner, { operation: 'status', runId: result.runId }),
    ).toMatchObject({ state: 'invalidated' });
  });

  it.each([
    'receipt private field',
    'runtime private field',
    'oversized runtime',
    'malformed runtime',
    'oversized checkout',
    'oversized identity',
    'termination signal',
  ])('retains a bounded nonpassing record after %s across restart and retry', async (kind) => {
    const f = await targetFixture();
    const marker = 'PRIVATE-MUST-NOT-BE-PROJECTED';
    f.transport.receiptTransform = (receipt) => {
      switch (kind) {
        case 'receipt private field':
          return { ...receipt, private: marker };
        case 'runtime private field':
          return { ...receipt, runtime: { ...receipt.runtime, private: marker } };
        case 'oversized runtime':
          return { ...receipt, runtime: { ...receipt.runtime, version: marker.repeat(1000) } };
        case 'malformed runtime':
          return {
            ...receipt,
            runtime: { ...receipt.runtime, arch: { private: marker } },
          } as unknown as HostTestTargetReceipt;
        case 'oversized checkout':
          return { ...receipt, checkout: marker.repeat(1000) };
        case 'oversized identity':
          return { ...receipt, runtimeIdentity: marker.repeat(1000) };
        default:
          return { ...receipt, exitCode: 0, signal: 'SIGTERM' };
      }
    };
    const execute = vi.spyOn(f.transport, 'execute');
    const requestId = randomUUID();
    const run = (await f.start(requestId)) as HostTestResult;
    const result = await f.finish(run.runId);
    expect(result).toMatchObject({
      state: 'invalidated',
      counts: null,
      target: { outcome: 'unknown' },
    });
    expect(JSON.stringify(result)).not.toContain(marker);
    const saved = await readFile(result.resultPath, 'utf8');
    expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(16384);
    expect(saved).not.toContain(marker);
    expect(await readFile(result.logPath, 'utf8')).toContain('# tests 1');
    await expect(stat(join(f.evidence, run.runId, 'receipt.json'))).rejects.toThrow();
    await f.runner.close();
    const restarted = new LocalHostTestRunner(
      f.evidence,
      undefined,
      async () => [f.suite],
      undefined,
      [f.binding],
    );
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    expect(
      await restarted.request(f.owner, { operation: 'start', suite: f.suite.id, requestId }),
    ).toMatchObject({ runId: run.runId, state: 'invalidated', counts: null });
    expect(execute).toHaveBeenCalledOnce();
    expect(f.transport.executions).toBe(1);
  });

  it.each(['oversized', 'private field', 'missing target'])(
    'recovers the dispatch binding when a stored result has %s',
    async (kind) => {
      const f = await targetFixture();
      const execute = vi.spyOn(f.transport, 'execute');
      const requestId = randomUUID();
      const result = await f.finish(((await f.start(requestId)) as HostTestResult).runId);
      await f.runner.close();
      const changed =
        kind === 'missing target'
          ? { ...result, target: undefined, private: 'must not leak' }
          : kind === 'oversized'
            ? { ...result, private: 'x'.repeat(65536) }
            : {
                ...result,
                target: {
                  ...result.target,
                  runtime: { ...result.target!.runtime, private: 'must not leak' },
                },
              };
      await writeFile(result.resultPath, JSON.stringify(changed));
      const restarted = new LocalHostTestRunner(
        f.evidence,
        undefined,
        async () => [f.suite],
        undefined,
        [f.binding],
      );
      await restarted.initialize();
      cleanups.push(() => restarted.close());
      const recovered = await restarted.request(f.owner, {
        operation: 'start',
        suite: f.suite.id,
        requestId,
      });
      expect(recovered).toMatchObject({ runId: result.runId, state: 'interrupted', counts: null });
      expect(JSON.stringify(recovered)).not.toContain('private');
      expect((await stat(result.resultPath)).size).toBeLessThanOrEqual(16384);
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it.each(['runtimeIdentity', 'checkoutRoot', 'configurationSha256', 'private'])(
    'rejects invalid host binding field %s before dispatch',
    async (key) => {
      const f = await targetFixture();
      const execute = vi.spyOn(f.transport, 'execute');
      Object.assign(f.binding, { [key]: 'PRIVATE-MUST-NOT-BE-PERSISTED'.repeat(1000) });
      expect(await f.start()).toEqual({ error: 'unsupportedTargetCandidate' });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    'missing windows',
    'missing version',
    'noninteractive',
    'zero dpi',
    'negative dpi',
    'invalid dpi',
    'zero viewport',
    'missing viewport',
    'wrong platform',
    'private windows field',
  ])('requires native Windows rendering observations: %s', async (kind) => {
    const f = await targetFixture();
    f.binding.qualification = 'windowsRendering';
    f.transport.receiptTransform = (receipt) => {
      const windows = {
        version: '10.0.26100',
        interactiveDesktop: true,
        effectiveDpi: 144,
        viewport: [1920, 1080] as [number, number],
      };
      const runtime = { platform: 'win32', version: '10.0.26100', arch: 'x64', windows };
      const changed = {
        'missing windows': { ...runtime, windows: undefined },
        'missing version': { ...runtime, windows: { ...windows, version: '' } },
        noninteractive: { ...runtime, windows: { ...windows, interactiveDesktop: false } },
        'zero dpi': { ...runtime, windows: { ...windows, effectiveDpi: 0 } },
        'negative dpi': { ...runtime, windows: { ...windows, effectiveDpi: -1 } },
        'invalid dpi': { ...runtime, windows: { ...windows, effectiveDpi: NaN } },
        'zero viewport': { ...runtime, windows: { ...windows, viewport: [0, 1080] } },
        'missing viewport': { ...runtime, windows: { ...windows, viewport: undefined } },
        'wrong platform': { ...runtime, platform: 'linux' },
        'private windows field': { ...runtime, windows: { ...windows, private: 'do not expose' } },
      }[kind];
      return { ...receipt, runtime: changed } as HostTestTargetReceipt;
    };
    const result = await f.finish(((await f.start()) as HostTestResult).runId);
    expect(result).toMatchObject({
      state: 'invalidated',
      counts: null,
      target: { qualification: 'windowsRendering' },
    });
    expect(result.target).not.toHaveProperty('runtime');
  });

  it('accepts a complete Windows rendering receipt only for the pinned qualification', async () => {
    const f = await targetFixture();
    f.binding.qualification = 'windowsRendering';
    f.transport.receiptTransform = (receipt) => ({
      ...receipt,
      runtime: {
        platform: 'win32',
        version: '10.0.26100',
        arch: 'x64',
        windows: {
          version: '10.0.26100',
          interactiveDesktop: true,
          effectiveDpi: 144,
          viewport: [1920, 1080],
        },
      },
    });
    const result = await f.finish(((await f.start()) as HostTestResult).runId);
    expect(result).toMatchObject({
      state: 'passed',
      target: {
        qualification: 'windowsRendering',
        runtime: {
          windows: { interactiveDesktop: true, effectiveDpi: 144, viewport: [1920, 1080] },
        },
      },
    });
    // This is a fabricated receipt from the isolated process fake, not native Windows qualification.
    const record = JSON.parse(
      await readFile(join(f.evidence, result.runId, 'receipt.json'), 'utf8'),
    );
    expect(record).not.toHaveProperty('output');
    expect((await stat(result.resultPath)).size).toBeLessThanOrEqual(16384);
    await f.runner.close();
    const restarted = new LocalHostTestRunner(f.evidence);
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    expect(
      await restarted.request(f.owner, {
        operation: 'start',
        suite: f.suite.id,
        requestId: result.requestId,
      }),
    ).toMatchObject({
      runId: result.runId,
      state: 'passed',
      target: { qualification: 'windowsRendering' },
    });
  });

  it('projects expiry through compact supervision reads without consuming the result', async () => {
    const f = await targetFixture();
    const run = (await f.start()) as HostTestResult;
    await vi.waitFor(() => expect(f.completed).toHaveBeenCalledOnce());
    expect(f.runner.supervisionSummary(f.owner.sessionId)).toMatchObject({
      unread: 1,
      runs: [{ state: 'passed' }],
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(run.target!.expiresAt) + 1);
    try {
      expect(f.runner.supervisionSummary(f.owner.sessionId)).toMatchObject({
        unread: 1,
        runs: [{ state: 'invalidated' }],
      });
      expect(f.runner.hasUnreadResult(f.owner.sessionId)).toBe(true);
      expect(
        await f.runner.request(f.owner, { operation: 'status', runId: run.runId }),
      ).toMatchObject({ state: 'invalidated', counts: null });
    } finally {
      clock.mockRestore();
    }
  });

  it('requires a host binding and rejects target commands in workspace configuration', async () => {
    const f = await fixture();
    const suite = {
      id: 'remote',
      repository: f.repository,
      target: 'unapproved',
      timeoutMs: 5000,
      maxOutputBytes: 65536,
    };
    await writeFile(f.config, JSON.stringify({ version: 1, suites: [suite] }));
    expect(
      await f.runner.request(f.owner, {
        operation: 'start',
        suite: 'remote',
        requestId: randomUUID(),
      }),
    ).toEqual({ error: 'targetUnavailable' });
    await writeFile(
      f.config,
      JSON.stringify({ version: 1, suites: [{ ...suite, command: process.execPath, args: [] }] }),
    );
    await expect(loadWorkspaceHostTestConfig(f.repository)).rejects.toThrow();
  });

  it('fails closed on portable path collisions and sensitive source paths', () => {
    for (const paths of [
      ['a', 'A'],
      ['a', 'a/b'],
      ['ß'],
      ['../a'],
      ['a\\b'],
      ['a:stream'],
      ['.gestalt/state'],
      ['.env'],
      ['key.pem'],
      ['con.txt'],
      ['x.'],
      ['a', 'a'],
    ])
      expect(() => targetSourcePaths(paths)).toThrow();
    expect(targetSourcePaths(['src/b.ts', 'README.md'])).toEqual(['README.md', 'src/b.ts']);
  });
});

describe('host-owned tests', () => {
  it.each(['missing', 'malformed'])(
    'ignores an incomplete local artifact with %s result during restart',
    async (kind) => {
      const f = await fixture();
      await f.runner.close();
      const directory = join(f.evidence, randomUUID());
      await mkdir(directory, { mode: 0o700 });
      if (kind === 'malformed') await writeFile(join(directory, 'result.json'), '{');
      const restarted = new LocalHostTestRunner(f.evidence);
      await restarted.initialize();
      cleanups.push(() => restarted.close());
      const run = (await restarted.request(f.owner, {
        operation: 'start',
        suite: f.suite.id,
        requestId: randomUUID(),
      })) as HostTestResult;
      expect(run).toMatchObject({ state: 'running' });
      await vi.waitFor(async () =>
        expect(
          await restarted.request(f.owner, { operation: 'status', runId: run.runId }),
        ).toMatchObject({ state: 'passed' }),
      );
    },
  );
  it('launches its guardian and test subprocess in the owning session scratch', async () => {
    const f = await fixture(
      `console.log(JSON.stringify({context:process.env.GESTALT_SESSION_TMP_CONTEXT,tmp:process.env.TMPDIR,node:require('node:os').tmpdir()})); console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0');`,
    );
    const scratch = new FilesystemSessionScratch();
    const runner = new LocalHostTestRunner(
      join(f.root, 'scratch-evidence'),
      undefined,
      loadWorkspaceHostTestConfig,
      scratch,
    );
    await runner.initialize();
    cleanups.push(() => runner.close());
    vi.stubEnv('TMPDIR', '/ambient-other-session');
    vi.stubEnv('GESTALT_SESSION_TMP_CONTEXT', 'ambient-other-session');
    const run = (await runner.request(f.owner, {
      operation: 'start',
      suite: 'full',
      requestId: randomUUID(),
    })) as HostTestResult;
    let result: HostTestResult;
    await vi.waitFor(
      async () => {
        result = (await runner.request(f.owner, {
          operation: 'status',
          runId: run.runId,
        })) as HostTestResult;
        expect(result.state).toBe('passed');
      },
      { timeout: 8000 },
    );
    const capture = JSON.parse((await readFile(result!.logPath, 'utf8')).split('\n')[0]);
    const context = await scratch.allocate({
      id: f.owner.sessionId,
      workspacePath: f.owner.workspace,
    });
    expect(capture.tmp).toBe(context.environment.TMPDIR);
    expect(capture.node).toBe(context.environment.TMPDIR);
    expect(Buffer.byteLength(capture.tmp)).toBeLessThanOrEqual(48);
    expect(JSON.parse(capture.context).ownerId).toBe(context.ownerId);
  });
  it('retains an unread completion across restart until its owner reads the result', async () => {
    const f = await fixture();
    const run = (await f.start()) as HostTestResult;
    await vi.waitFor(() => expect(f.completed).toHaveBeenCalledOnce());
    expect(f.runner.resultState(f.owner.sessionId, run.runId)).toBe('completed');
    expect(f.runner.resultState('another-session', run.runId)).toBe('missing');
    expect(f.runner.supervisionSummary(f.owner.sessionId)).toMatchObject({
      running: 0,
      unread: 1,
      runs: [{ runId: run.runId, suite: 'full', state: 'passed' }],
    });
    expect(f.runner.hasUnreadResult(f.owner.sessionId)).toBe(true);
    expect(f.runner.hasUnreadResult('another-session')).toBe(false);
    await f.runner.close();
    const restarted = new LocalHostTestRunner(f.evidence);
    await restarted.initialize();
    cleanups.push(() => restarted.close());
    expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
    await restarted.request(
      { ...f.owner, sessionId: 'another-session' },
      {
        operation: 'status',
        runId: run.runId,
      },
    );
    expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(true);
    await Promise.all(
      [1, 2].map(() =>
        restarted.request(f.owner, {
          operation: 'status',
          runId: run.runId,
        }),
      ),
    );
    expect(restarted.hasUnreadResult(f.owner.sessionId)).toBe(false);
    expect(restarted.supervisionSummary(f.owner.sessionId)).toMatchObject({
      running: 0,
      unread: 0,
      runs: [],
    });
    const recovered = new LocalHostTestRunner(f.evidence);
    await recovered.initialize();
    cleanups.push(() => recovered.close());
    expect(recovered.hasUnreadResult(f.owner.sessionId)).toBe(false);
  });
  it('preserves active-run ownership and cancellation while runtime suites change', async () => {
    const f = await fixture('setInterval(()=>{},1000)');
    const run = (await f.start()) as HostTestResult;
    await f.configure([{ ...f.suite, id: 'renamed' }]);
    expect(
      await f.runner.request(f.owner, {
        operation: 'start',
        suite: 'renamed',
        requestId: randomUUID(),
      }),
    ).toEqual({ error: 'repositoryBusy' });
    await writeFile(f.config, '{');
    expect(
      await f.runner.request(f.owner, { operation: 'status', runId: run.runId }),
    ).toMatchObject({ state: 'running' });
    await f.runner.request(f.owner, { operation: 'cancel', runId: run.runId });
    expect((await f.finish(run.runId)).state).toBe('cancelled');
    await f.configure([{ ...f.suite, args: ['-e', 'process.exit(0)'] }]);
    const next = (await f.start()) as HostTestResult;
    expect((await f.finish(next.runId)).state).toBe('passed');
  });
  it('loads runtime workspace suites without digest approval and retains evidence across reload and restart', async () => {
    const f = await fixture();
    await rm(f.config);
    expect(await f.runner.request(f.owner, { operation: 'list' })).toEqual({ suites: [] });
    const path = join(f.repository, '.gestalt/host-tests.json');
    const suite = f.suite;
    await writeFile(path, JSON.stringify({ version: 1, suites: [suite] }));
    expect(await f.runner.request(f.owner, { operation: 'inspect', suite: 'full' })).toMatchObject({
      repository: f.repository,
    });
    const request = { operation: 'start' as const, suite: 'full', requestId: randomUUID() };
    const [run, duplicate] = (await Promise.all([
      f.runner.request(f.owner, request),
      f.runner.request(f.owner, request),
    ])) as HostTestResult[];
    expect(duplicate.runId).toBe(run.runId);
    const result = await f.finish(run.runId);
    expect(result).toMatchObject({ state: 'passed', candidate: await candidate(f.repository) });
    expect(result.finalCandidate).toBe(result.candidate);
    expect(
      JSON.parse(await readFile(join(f.evidence, run.runId, 'invocation.json'), 'utf8')),
    ).toMatchObject({ repository: f.repository, args: ['test.cjs'] });
    await writeFile(
      path,
      JSON.stringify({ version: 1, suites: [{ ...suite, args: ['-e', 'process.exit(7)'] }] }),
    );
    expect(await f.runner.request(f.owner, request)).toMatchObject({ runId: run.runId });
    const second = (await f.runner.request(f.owner, {
      ...request,
      requestId: randomUUID(),
    })) as HostTestResult;
    expect(await f.finish(second.runId)).toMatchObject({ state: 'failed', exitCode: 7 });
    await rm(path);
    expect(await f.runner.request(f.owner, { operation: 'list' })).toEqual({ suites: [] });
    await f.runner.close();
    const next = new LocalHostTestRunner(f.evidence);
    await next.initialize();
    cleanups.push(() => next.close());
    expect(await next.request(f.owner, request)).toMatchObject({
      runId: run.runId,
      state: 'passed',
    });
    expect(await next.request(f.owner, { ...request, suite: 'other' })).toEqual({
      error: 'requestIdConflict',
    });
  });

  it('fails closed on malformed runtime configuration, outside repositories and escaping config links', async () => {
    const f = await fixture();
    const path = join(f.repository, '.gestalt/host-tests.json');
    await writeFile(path, '{');
    await expect(loadWorkspaceHostTestConfig(f.repository)).rejects.toThrow();
    await writeFile(
      path,
      JSON.stringify({ version: 1, suites: [{ ...f.suite, repository: f.root }] }),
    );
    await expect(loadWorkspaceHostTestConfig(f.repository)).rejects.toThrow('outside');
    await rm(path);
    const outside = join(f.root, 'outside.json');
    await writeFile(outside, JSON.stringify({ version: 1, suites: [] }));
    await symlink(outside, path);
    await expect(loadWorkspaceHostTestConfig(f.repository)).rejects.toThrow('within');
  });
  it('settles a session shutdown racing a start and rejects all new work during host shutdown', async () => {
    const f = await fixture('setInterval(()=>{},1000)');
    const starting = f.start();
    await f.runner.cancelSession(f.owner.sessionId);
    const run = (await starting) as HostTestResult;
    if (run.runId) expect((await f.finish(run.runId)).state).toBe('cancelled');
    await f.runner.close();
    expect(await f.start()).toEqual({ error: 'hostShuttingDown' });
  });
  it('runs the exact configured argv, saves private evidence and reports UTC exit observation', async () => {
    const f = await fixture();
    const run = (await f.start()) as HostTestResult;
    const result = await f.finish(run.runId);
    expect(result).toMatchObject({
      state: 'passed',
      exitCode: 0,
      candidate: f.digest,
      finalCandidate: f.digest,
      counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
    });
    expect(result.startedAt).toMatch(/Z$/);
    expect(result.processExitedAt).toMatch(/Z$/);
    expect(Date.parse(result.observedAt)).toBeGreaterThanOrEqual(
      Date.parse(result.processExitedAt!),
    );
    expect(result.outputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await stat(result.logPath)).mode & 0o777).toBe(0o600);
    const { evidence, ...stored } = result;
    expect(evidence).toMatchObject({ eligible: true });
    expect(JSON.parse(await readFile(result.resultPath, 'utf8'))).toEqual(stored);
    expect(f.completed).toHaveBeenCalledWith(f.owner.sessionId, run.runId, result.observedAt);
  });

  it('runs changed candidates without reauthorization and rejects unconfigured suites', async () => {
    const f = await fixture();
    await writeFile(join(f.repository, 'untracked'), 'new input');
    const run = (await f.start()) as HostTestResult;
    expect(run.candidate).not.toBe(f.digest);
    expect((await f.finish(run.runId)).state).toBe('passed');
    await f.configure([]);
    expect(await f.start()).toEqual({ error: 'suiteUnavailable' });
  });

  it('deduplicates concurrent starts and rejects request ID reuse for another suite', async () => {
    const f = await fixture('setTimeout(()=>{},150)');
    const id = randomUUID();
    const [a, b] = (await Promise.all([f.start(id), f.start(id)])) as HostTestResult[];
    expect(a.runId).toBe(b.runId);
    await f.finish(a.runId);
    expect(f.completed).toHaveBeenCalledTimes(1);
    expect(
      await f.runner.request(f.owner, {
        operation: 'start',
        suite: 'other',
        requestId: id,
      }),
    ).toEqual({ error: 'requestIdConflict' });
  });

  it('denies cross-session reads, cancellation and outside-workspace suites', async () => {
    const f = await fixture('setInterval(()=>{},1000)');
    const run = (await f.start()) as HostTestResult;
    for (const operation of ['status', 'cancel'] as const)
      expect(
        await f.runner.request({ ...f.owner, sessionId: 'other' }, { operation, runId: run.runId }),
      ).toEqual({ error: 'runNotFound' });
    const other = join(f.root, 'other');
    await mkdir(other);
    expect(await f.runner.request({ ...f.owner, workspace: other }, { operation: 'list' })).toEqual(
      { suites: [] },
    );
    expect(await f.start()).toEqual({ error: 'repositoryBusy' });
    await f.runner.request(f.owner, { operation: 'cancel', runId: run.runId });
    expect((await f.finish(run.runId)).state).toBe('cancelled');
  });

  it('bounds runtime and output, and preserves nonzero exit', async () => {
    const slow = await fixture('setInterval(()=>{},1000)');
    slow.suite.timeoutMs = 100;
    await slow.configure();
    expect((await slow.finish(((await slow.start()) as HostTestResult).runId)).state).toBe(
      'timedOut',
    );
    const loud = await fixture("process.stdout.write('x'.repeat(100000));setInterval(()=>{},1000)");
    loud.suite.maxOutputBytes = 1024;
    await loud.configure();
    const result = await loud.finish(((await loud.start()) as HostTestResult).runId);
    expect(result.state).toBe('outputLimit');
    expect(result.outputBytes).toBe(1024);
    expect(result.counts).toBeNull();
    const failure = await fixture('process.exit(7)');
    expect(await failure.finish(((await failure.start()) as HostTestResult).runId)).toMatchObject({
      state: 'failed',
      exitCode: 7,
    });
  });

  it('invalidates success when the test changes Git-visible inputs', async () => {
    const f = await fixture("require('node:fs').writeFileSync('changed','input')");
    expect(await f.finish(((await f.start()) as HostTestResult).runId)).toMatchObject({
      state: 'invalidated',
      exitCode: 0,
    });
  });

  it('does not forward provider credentials or NODE_OPTIONS', async () => {
    const f = await fixture(
      'if(process.env.OPENAI_API_KEY||process.env.NODE_OPTIONS)process.exit(9)',
    );
    vi.stubEnv('OPENAI_API_KEY', 'fixture-secret');
    vi.stubEnv('NODE_OPTIONS', '--trace-warnings');
    expect((await f.finish(((await f.start()) as HostTestResult).runId)).state).toBe('passed');
  });

  it('retains results and idempotency after restart, without rerunning tests', async () => {
    const f = await fixture();
    const id = randomUUID();
    const run = (await f.start(id)) as HostTestResult;
    await f.finish(run.runId);
    await f.runner.close();
    const next = new LocalHostTestRunner(f.evidence);
    await next.initialize();
    cleanups.push(() => next.close());
    expect(
      await next.request(f.owner, {
        operation: 'start',
        suite: 'full',
        requestId: id,
      }),
    ).toMatchObject({ runId: run.runId, state: 'passed' });
  });

  it.runIf(process.platform === 'linux')(
    'keeps supervisor source and run arguments out of the process listing',
    async () => {
      const f = await fixture(
        "console.log(require('node:fs').readFileSync('/proc/'+process.ppid+'/cmdline','utf8'))",
      );
      const run = (await f.start()) as HostTestResult;
      const result = await f.finish(run.runId);
      const argv = (await readFile(result.logPath, 'utf8')).trim().split('\0').filter(Boolean);
      expect(argv.slice(1)).toEqual(['--input-type=commonjs', '-', 'gestalt-host-tests']);
    },
  );

  it('cancels owned descendants on shutdown even after the test leader exits', async () => {
    const f = await fixture(
      "const p=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(p.pid);p.unref()",
    );
    const run = (await f.start()) as HostTestResult;
    const result = await f.finish(run.runId);
    const pid = Number((await readFile(result.logPath, 'utf8')).trim());
    expect(pid).toBeGreaterThan(1);
    await vi.waitFor(async () => {
      const info = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => 'gone');
      expect(info === 'gone' || info.split(') ')[1]?.startsWith('Z ')).toBe(true);
    });
  });

  it('marks abandoned running records interrupted on restart without signaling stale PIDs', async () => {
    const f = await fixture();
    const run = (await f.start()) as HostTestResult;
    const result = await f.finish(run.runId);
    await f.runner.close();
    await writeFile(result.resultPath, JSON.stringify({ ...result, state: 'running' }));
    const next = new LocalHostTestRunner(f.evidence);
    await next.initialize();
    cleanups.push(() => next.close());
    expect(await next.request(f.owner, { operation: 'status', runId: run.runId })).toMatchObject({
      state: 'interrupted',
      counts: null,
    });
  });
});

it('keeps evidence outside the session workspace even when the browsing root contains it', async () => {
  const f = await fixture();
  expect(await f.runner.request({ ...f.owner, workspace: f.root }, { operation: 'list' })).toEqual({
    error: 'evidenceInsideWorkspace',
  });
  expect(await f.runner.request(f.owner, { operation: 'list' })).toMatchObject({
    suites: [{ id: 'full' }],
  });
});

it('fingerprints untracked inputs, rejects symlink ancestor escapes, and keeps unknown reporters unknown', async () => {
  const f = await fixture();
  await mkdir(join(f.repository, 'dir'));
  await writeFile(join(f.repository, 'dir', 'input'), 'x');
  await exec('git', ['add', '.'], { cwd: f.repository });
  await rm(join(f.repository, 'dir'), { recursive: true });
  await symlink(f.root, join(f.repository, 'dir'));
  await expect(candidate(f.repository)).rejects.toThrow('escapes');
  expect(parseTapCounts('# tests 2\n# pass 1\n# fail 0\n# skipped 0')).toBeNull();
  expect(parseTapCounts('Tests 4 passed')).toBeNull();
});
