/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  HostTestRunnerRequest,
  HostTestResult,
} from '../../../shared/contracts/host-tests.js';
import { hostTestEvidence } from '../../../shared/contracts/host-tests.js';
import type {
  HostTestOwner,
  HostTestRunner,
  HostTestTargetBinding,
  HostTestTargetSubmission,
  HostTestTargetRecovery,
} from '../../features/host-tests/application/ports.js';
import { candidate } from './candidate.js';
import { HostTestArtifacts, readPrivateArtifact } from './artifacts.js';
import type {
  SessionScratch,
  ServiceScratchLease,
} from '../../features/sessions/application/session-scratch.js';
import { stopOwnedProcessGroup } from '../scratch/owned-process-group.js';
import { withoutSessionScratch } from '../scratch/child-environment.js';
import { loadWorkspaceHostTestConfig, within, type HostTestSuite } from './config.js';
import {
  prepareTargetSubmission,
  sha256,
  verifyTargetReceipt,
  targetReceiptRecord,
  targetStoredResult,
  restoredTargetSubmission,
} from './target.js';

// The host owns a lifetime pipe; even a host crash closes it. Tests cannot inherit
// that pipe or the IPC channel. The guardian reaps its own group, never a stored PID.
const guardian = `
const {spawn}=require('node:child_process');
const [command,args,cwd]=process.argv.slice(1);
let stopping=false;
function stop(){if(stopping)return;stopping=true;try{process.kill(-process.pid,'SIGTERM')}catch{}
setTimeout(()=>{try{process.kill(-process.pid,'SIGKILL')}catch{}process.exit(1)},250)}
process.on('SIGTERM',stop);process.on('SIGINT',stop);process.on('disconnect',stop);
process.stdin.resume();process.stdin.on('end',stop);
const child=spawn(command,JSON.parse(args),{cwd,env:process.env,stdio:['ignore','inherit','inherit'],shell:false});
child.once('error',()=>{if(process.connected)process.send({exitCode:127,signal:null});stop()});
child.once('exit',(exitCode,signal)=>{if(process.connected)process.send({exitCode,signal});stop()});
`;

type Active = {
  result: HostTestResult;
  repository: string;
  stop(reason: HostTestResult['state']): void | Promise<void>;
  done: Promise<void>;
};
type Completed = (sessionId: string, runId: string, observedAt: string) => void;

/** One host-owned runner per relay. Each run retains its resolved configuration. */
export class LocalHostTestRunner implements HostTestRunner {
  private readonly results = new Map<string, HostTestResult>();
  private readonly active = new Map<string, Active>();
  private readonly reservations = new Set<string>();
  private readonly requests = new Map<string, Promise<unknown>>();
  private readonly resultReads = new Map<string, Promise<HostTestResult>>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Promise<void>>();
  private integrityUnavailable = false;
  private readonly sessionGenerations = new Map<string, number>();
  private closing = false;

  constructor(
    private readonly evidenceRoot: string,
    private readonly completed: Completed = () => {},
    private readonly workspaceSuites: (
      workspace: string,
    ) => Promise<HostTestSuite[]> = loadWorkspaceHostTestConfig,
    private readonly scratch?: SessionScratch,
    private readonly targets: readonly HostTestTargetBinding[] = [],
  ) {}

  async initialize(): Promise<void> {
    if (process.platform !== 'linux' && process.platform !== 'darwin')
      throw new Error('Host tests require POSIX process groups');
    await mkdir(this.evidenceRoot, { recursive: true, mode: 0o700 });
    const info = await lstat(this.evidenceRoot);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      info.uid !== process.getuid?.()
    )
      throw new Error('Private host test evidence directory required');
    const entries = await readdir(this.evidenceRoot);
    if (entries.length > 1000)
      throw new Error('Archive host test evidence before starting more runs');
    for (const id of entries) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      let remoteEvidence = false;
      try {
        const files = await readdir(join(this.evidenceRoot, id));
        remoteEvidence = [
          'binding.json',
          'submission.json',
          'receipt.json',
          'artifact-manifest.json',
        ].some((file) => files.includes(file));
        const path = join(this.evidenceRoot, id, 'result.json');
        const bindingPath = join(this.evidenceRoot, id, 'binding.json');
        const remote = await lstat(bindingPath)
          .then(() => true)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          });
        const read = async (file: string): Promise<HostTestResult> => {
          const stat = await lstat(file);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
            throw new Error('Invalid run record');
          const value = JSON.parse(
            remote
              ? (await readPrivateArtifact(file, 16384)).toString('utf8')
              : await readFile(file, 'utf8'),
          ) as HostTestResult;
          if (value.target) remoteEvidence = true;
          return remote || value.target ? targetStoredResult.parse(value) : value;
        };
        const binding = remote ? targetStoredResult.parse(await read(bindingPath)) : undefined;
        if (binding && binding.runId !== id) {
          this.integrityUnavailable = true;
          continue;
        }
        let result: HostTestResult;
        let recovered = false;
        try {
          result = await read(path);
          if (binding && !this.matchesBinding(result, binding))
            throw new Error('Stored result identity mismatch');
          if (result.target && !binding) throw new Error('Missing target binding');
        } catch {
          // A separate bounded dispatch binding prevents a damaged result from permitting resubmission.
          if (!binding) {
            if (remoteEvidence) this.integrityUnavailable = true;
            continue;
          }
          result = structuredClone(binding);
          result.state = 'interrupted';
          result.target!.recoveryBlocked = true;
          result.counts = null;
          result.observedAt = new Date().toISOString();
          recovered = true;
        }
        if (
          result.version !== 1 ||
          result.runId !== id ||
          typeof result.sessionId !== 'string' ||
          typeof result.requestId !== 'string'
        )
          continue;
        result.resultPath = path;
        result.logPath = join(this.evidenceRoot, id, 'output.log');
        delete result.evidence;
        if (result.target && result.state === 'passed') {
          try {
            await this.requalifyTargetResult(result);
          } catch {
            result.state = 'invalidated';
            result.counts = null;
            result.target.recoveryBlocked = true;
            recovered = true;
          }
        }
        const wasRunning = result.state === 'running';
        if (result.state === 'running' || recovered) {
          if (result.state === 'running') result.state = 'interrupted';
          result.observedAt = new Date().toISOString();
          result.counts = null;
          await this.persist(result);
        }
        this.results.set(id, result);
        if (
          (wasRunning || result.target?.stopReason) &&
          result.target &&
          !result.target.recoveryBlocked
        )
          await this.recover(id);
      } catch {
        if (remoteEvidence) this.integrityUnavailable = true;
        /* Incomplete crash artifacts never become a passing result. */
      }
    }
  }

  private matchesBinding(result: HostTestResult, binding: HostTestResult): boolean {
    const identity = (value: HostTestResult) => [
      value.version,
      value.runId,
      value.requestId,
      value.sessionId,
      value.suite,
      value.candidate,
      value.startedAt,
      ...(
        [
          'id',
          'attempt',
          'runtimeIdentity',
          'checkout',
          'configurationSha256',
          'suiteSha256',
          'manifestSha256',
          'submissionSha256',
          'expiresAt',
          'qualification',
        ] as const
      ).map((key) => value.target?.[key]),
    ];
    return (
      (!binding.target?.repository || result.target?.repository === binding.target.repository) &&
      JSON.stringify(identity(result)) === JSON.stringify(identity(binding))
    );
  }

  async request(owner: HostTestOwner, input: HostTestRunnerRequest): Promise<unknown> {
    const generation = this.sessionGenerations.get(owner.sessionId) ?? 0;
    if (input.operation !== 'start') return this.dispatch(owner, input, generation);
    const key = owner.sessionId + ':' + input.requestId;
    const pending = this.requests.get(key);
    if (pending) {
      await pending;
      return this.request(owner, input);
    }
    const operation = this.dispatch(owner, input, generation);
    this.requests.set(key, operation);
    try {
      return await operation;
    } finally {
      this.requests.delete(key);
    }
  }

  private async dispatch(
    owner: HostTestOwner,
    input: HostTestRunnerRequest,
    generation: number,
  ): Promise<unknown> {
    if (
      input.operation === 'artifacts' ||
      input.operation === 'retrieveArtifact' ||
      input.operation === 'verifyArtifact'
    ) {
      const result = this.results.get(input.runId);
      if (!result || result.sessionId !== owner.sessionId) return { error: 'runNotFound' };
      return new HostTestArtifacts(this.evidenceRoot, this.targets).request(owner, input, result);
    }
    if (input.operation === 'status' || input.operation === 'cancel') {
      let result = this.results.get(input.runId);
      if (!result || result.sessionId !== owner.sessionId) return { error: 'runNotFound' };
      if (this.canRecover(result)) await this.recover(result.runId);
      result = this.results.get(input.runId)!;
      if (input.operation === 'cancel') {
        const active = this.active.get(result.runId);
        if (active) await active.stop('cancelled');
        else if (this.unresolved(result)) await this.cancelUnresolved(result, 'cancelled');
        result = this.results.get(input.runId)!;
      }
      return this.readResult(result);
    }
    if (input.operation === 'start') {
      const previous = [...this.results.values()].find(
        (result) => result.sessionId === owner.sessionId && result.requestId === input.requestId,
      );
      if (previous) {
        if (previous.suite === input.suite && this.canRecover(previous))
          await this.recover(previous.runId);
        return previous.suite === input.suite
          ? this.readResult(this.results.get(previous.runId)!)
          : { error: 'requestIdConflict' };
      }
    }
    const workspace = await realpath(owner.workspace);
    if (within(workspace, await realpath(this.evidenceRoot)))
      return { error: 'evidenceInsideWorkspace' };
    const suites = await this.workspaceSuites(workspace);
    const available = suites.filter((suite) => within(workspace, suite.repository));
    if (input.operation === 'list')
      return {
        suites: available.map((suite) => ({
          id: suite.id,
          repository: suite.repository,
          timeoutMs: suite.timeoutMs,
        })),
      };
    const suite = available.find((suite) => suite.id === input.suite);
    if (!suite) return { error: 'suiteUnavailable' };
    if (
      'target' in suite &&
      !this.targets.some(
        (target) =>
          target.id === suite.target &&
          target.suite === suite.id &&
          target.repository === suite.repository,
      )
    )
      return { error: 'targetUnavailable' };
    if ((await realpath(suite.repository)) !== suite.repository)
      return { error: 'repositoryChanged' };
    if (input.operation === 'inspect') {
      const current = await candidate(suite.repository);
      return {
        suite: suite.id,
        repository: suite.repository,
        candidate: current,
        ...('target' in suite
          ? {
              target: suite.target,
              candidatePolicy: 'clean tracked regular files; exact host allowlist',
            }
          : {}),
        fingerprintScope:
          'Git-visible files, modes, index, HEAD and branch; excludes ignored dependencies and host toolchains',
      };
    }
    return this.start(owner, suite, input.requestId, generation);
  }

  private async start(
    owner: HostTestOwner,
    suite: HostTestSuite,
    requestId: string,
    generation: number,
  ): Promise<unknown> {
    if (this.closing) return { error: 'hostShuttingDown' };
    if (this.integrityUnavailable) return { error: 'evidenceIntegrityUnavailable' };
    if (this.results.size >= 1000) return { error: 'evidenceCapacityReached' };
    if (this.reservations.has(suite.repository)) return { error: 'repositoryBusy' };
    if (this.reservations.size >= 2) return { error: 'hostRunnerBusy' };
    if (
      [...this.results.values()].some(
        (result) =>
          this.unresolved(result) &&
          (result.target?.repository === suite.repository ||
            (!result.target?.repository &&
              'target' in suite &&
              result.suite === suite.id &&
              result.target?.id === suite.target)),
      )
    )
      return { error: 'targetOutcomeUnknown' };
    this.reservations.add(suite.repository);
    try {
      const current = await candidate(suite.repository);
      if (this.closing) return { error: 'hostShuttingDown' };
      const runId = randomUUID();
      const target =
        'target' in suite
          ? this.targets.find(
              (target) =>
                target.id === suite.target &&
                target.suite === suite.id &&
                target.repository === suite.repository,
            )
          : undefined;
      let submission: HostTestTargetSubmission | undefined;
      if (target) {
        try {
          submission = await prepareTargetSubmission(suite, target, {
            runId,
            requestId,
            sessionId: owner.sessionId,
            candidate: current,
          });
        } catch {
          return { error: 'unsupportedTargetCandidate' };
        }
      }
      const directory = join(this.evidenceRoot, runId);
      await mkdir(directory, { mode: 0o700 });
      const now = new Date().toISOString();
      const result: HostTestResult = {
        version: 1,
        runId,
        requestId,
        sessionId: owner.sessionId,
        suite: suite.id,
        candidate: current,
        finalCandidate: null,
        state: 'running',
        startedAt: now,
        processExitedAt: null,
        observedAt: now,
        exitCode: null,
        signal: null,
        counts: null,
        outputBytes: 0,
        outputSha256: null,
        logPath: join(directory, 'output.log'),
        resultPath: join(directory, 'result.json'),
        ...(submission
          ? {
              target: {
                id: submission.target,
                attempt: submission.attempt,
                repository: submission.repository,
                runtimeIdentity: submission.runtimeIdentity,
                checkout: submission.checkout,
                configurationSha256: submission.configurationSha256,
                suiteSha256: submission.suiteSha256,
                manifestSha256: submission.manifestSha256,
                submissionSha256: sha256(JSON.stringify(submission) + '\n'),
                finalManifestSha256: null,
                expiresAt: submission.expiresAt,
                qualification: submission.qualification,
                outcome: 'unknown' as const,
              },
            }
          : {}),
      };
      await this.persist(result);
      if (submission)
        await writeFile(
          join(directory, 'binding.json'),
          JSON.stringify(targetStoredResult.parse(result)) + '\n',
          { mode: 0o600, flag: 'wx' },
        );
      await writeFile(
        join(directory, 'invocation.json'),
        JSON.stringify({
          repository: suite.repository,
          ...('command' in suite
            ? { command: suite.command, args: suite.args }
            : { target: suite.target }),
          timeoutMs: suite.timeoutMs,
          maxOutputBytes: suite.maxOutputBytes,
          fingerprintVersion: 1,
          candidate: current,
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          limitations:
            'Ignored dependencies and host toolchains are not fingerprinted. Live checkout checked before and after, not an immutable snapshot.',
        }) + '\n',
        { mode: 0o600 },
      );
      if (submission)
        await writeFile(join(directory, 'submission.json'), JSON.stringify(submission) + '\n', {
          mode: 0o600,
        });
      this.results.set(runId, result);
      if (this.closing || generation !== (this.sessionGenerations.get(owner.sessionId) ?? 0)) {
        result.state = this.closing ? 'interrupted' : 'cancelled';
        if (result.target) result.target.outcome = 'notDispatched';
        await this.persist(result);
        return this.project(result);
      }
      try {
        if (target && submission) {
          this.launchTarget(suite, result, target, submission);
          return this.project(result);
        }
        const scratch = await this.scratch?.allocate({
          id: owner.sessionId,
          workspacePath: owner.workspace,
        });
        const claim = await this.scratch?.borrow?.({
          id: owner.sessionId,
          workspacePath: owner.workspace,
        });
        try {
          this.scratch?.assertAvailable?.(owner.sessionId);
          if (!('command' in suite)) throw new Error('Target unavailable');
          this.launch(suite, result, scratch?.environment, claim);
        } catch (error) {
          await claim?.release();
          throw error;
        }
      } catch {
        result.state = 'interrupted';
        await this.persist(result);
      }
      return this.project(result);
    } finally {
      if (![...this.active.values()].some((run) => run.repository === suite.repository))
        this.reservations.delete(suite.repository);
    }
  }

  private unresolved(result: HostTestResult): boolean {
    return !!result.target && ['unknown', 'terminationRequested'].includes(result.target.outcome);
  }

  private canRecover(result: HostTestResult): boolean {
    return (
      !this.closing &&
      result.state === 'interrupted' &&
      this.unresolved(result) &&
      !result.target!.recoveryBlocked &&
      !this.active.has(result.runId) &&
      Date.parse(result.target!.expiresAt) > Date.now()
    );
  }

  private project(result: HostTestResult): HostTestResult {
    const snapshot = structuredClone(result);
    snapshot.evidence = hostTestEvidence(snapshot);
    return snapshot;
  }

  private async targetContext(result: HostTestResult) {
    const raw = await readPrivateArtifact(
      join(this.evidenceRoot, result.runId, 'submission.json'),
      32 * 1024 * 1024,
    );
    const submission = restoredTargetSubmission(raw, result);
    const binding = this.targets.find(
      (binding) =>
        binding.id === submission.target &&
        binding.repository === submission.repository &&
        binding.suite === submission.suite &&
        binding.configurationSha256 === submission.configurationSha256 &&
        binding.runtimeIdentity === submission.runtimeIdentity,
    );
    const suite: HostTestSuite = {
      id: submission.suite,
      repository: submission.repository,
      target: submission.target,
      timeoutMs: submission.timeoutMs,
      maxOutputBytes: submission.maxOutputBytes,
    };
    return { submission, binding, suite };
  }

  private async requalifyTargetResult(result: HostTestResult): Promise<void> {
    const { submission } = await this.targetContext(result);
    const directory = join(this.evidenceRoot, result.runId);
    const output = await readPrivateArtifact(result.logPath, submission.maxOutputBytes);
    const raw = await readPrivateArtifact(join(directory, 'receipt.json'), 8192);
    const { artifactManifestSha256, ...metadata } = JSON.parse(raw.toString('utf8'));
    const artifactBytes = await readPrivateArtifact(
      join(directory, 'artifact-manifest.json'),
      32768,
    );
    if (
      artifactManifestSha256 !== sha256(artifactBytes) ||
      artifactManifestSha256 !== result.target!.artifactManifestSha256
    )
      throw new Error('Retained artifact manifest changed');
    const receipt = verifyTargetReceipt(submission, {
      ...metadata,
      output,
      artifacts: JSON.parse(artifactBytes.toString('utf8')),
    });
    if (Date.parse(receipt.completedAt) > Date.parse(result.startedAt) + submission.timeoutMs)
      throw new Error('Target completed after original deadline');
    const counts = output.length <= 8192 ? parseTapCounts(output.toString('utf8')) : null;
    if (
      !raw.equals(Buffer.from(targetReceiptRecord(receipt))) ||
      result.exitCode !== receipt.exitCode ||
      result.signal !== receipt.signal ||
      result.processExitedAt !== receipt.completedAt ||
      result.outputBytes !== output.length ||
      result.outputSha256 !== receipt.outputSha256 ||
      result.target!.finalManifestSha256 !== receipt.finalManifestSha256 ||
      JSON.stringify(result.target!.runtime) !== JSON.stringify(receipt.runtime) ||
      (counts === null
        ? result.counts !== null
        : !result.counts ||
          (['total', 'passed', 'failed', 'skipped'] as const).some(
            (key) => result.counts![key] !== counts[key],
          ))
    )
      throw new Error('Stored result does not match retained execution evidence');
  }

  private async observeTarget(
    binding: HostTestTargetBinding,
    submission: HostTestTargetSubmission,
  ): Promise<HostTestTargetRecovery> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        binding.transport.reconcile(submission).then((observation) => {
          // Own the nested promise even when this observation loses the timeout race.
          // A disconnected observer leaves the job unknown and eligible for reconciliation.
          if (observation.state !== 'running') return observation;
          return { ...observation, completion: observation.completion.catch(() => null) };
        }),
        new Promise<HostTestTargetRecovery>((resolve) => {
          timer = setTimeout(() => resolve({ state: 'unknown' }), 1000);
        }),
      ]);
    } catch {
      return { state: 'unknown' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async recover(runId: string): Promise<void> {
    const pending = this.recoveries.get(runId);
    if (pending) return pending;
    const work = (async () => {
      const current = this.results.get(runId);
      if (!current || !this.canRecover(current)) return;
      let context;
      try {
        context = await this.targetContext(current);
      } catch {
        const blocked = structuredClone(current);
        blocked.target!.recoveryBlocked = true;
        blocked.counts = null;
        await this.persist(blocked);
        this.results.set(runId, blocked);
        return;
      }
      const { submission, binding, suite } = context;
      if (!binding) return;
      const observation = await this.observeTarget(binding, submission);
      if (this.closing || observation.state === 'unknown') return;
      if (
        observation.state === 'running' &&
        Date.parse(current.startedAt) + suite.timeoutMs <= Date.now()
      ) {
        await this.cancelUnresolved(current, 'timedOut');
        return;
      }
      if (this.reservations.has(suite.repository) || this.reservations.size >= 2) return;
      const next = structuredClone(this.results.get(runId)!);
      next.state = 'running';
      next.counts = null;
      delete next.resultReadAt;
      delete next.evidence;
      next.target!.repository = submission.repository;
      await this.persist(next);
      if (this.closing) return;
      this.results.set(runId, next);
      this.reservations.add(suite.repository);
      this.launchTarget(suite, next, binding, submission, observation);
      if (observation.state !== 'running') await this.active.get(runId)?.done;
    })();
    this.recoveries.set(runId, work);
    try {
      await work;
    } finally {
      this.recoveries.delete(runId);
    }
  }

  private async retain(path: string, bytes: Buffer, limit: number): Promise<void> {
    try {
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await readPrivateArtifact(path, limit)).equals(bytes))
        throw new Error('Retained target evidence changed');
    }
  }

  private async cancellationIntent(
    result: HostTestResult,
    reason: HostTestResult['state'],
  ): Promise<HostTestResult> {
    const intent = structuredClone(this.results.get(result.runId) ?? result);
    intent.target!.stopReason ??=
      reason === 'cancelled' || reason === 'timedOut' ? reason : 'interrupted';
    intent.target!.outcome = 'terminationRequested';
    intent.counts = null;
    delete intent.resultReadAt;
    delete intent.evidence;
    this.results.set(intent.runId, intent);
    await this.persist(intent);
    return intent;
  }

  private async confirmCancellation(
    binding: HostTestTargetBinding,
    submission: HostTestTargetSubmission,
  ): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        binding.transport.cancel(submission).then((outcome) => outcome === 'terminated'),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 1000);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async cancelUnresolved(
    result: HostTestResult,
    reason: HostTestResult['state'],
  ): Promise<void> {
    const intent = await this.cancellationIntent(result, reason);
    let confirmed = false;
    try {
      const context = await this.targetContext(intent);
      if (context.binding)
        confirmed = await this.confirmCancellation(context.binding, context.submission);
    } catch {
      /* Missing correlation cannot authorize a different target operation. */
    }
    const terminal = structuredClone(intent);
    terminal.state =
      result.state === 'invalidated'
        ? 'invalidated'
        : confirmed
          ? terminal.target!.stopReason!
          : 'interrupted';
    terminal.target!.outcome = confirmed ? 'terminated' : 'terminationRequested';
    terminal.observedAt = new Date().toISOString();
    this.results.set(terminal.runId, terminal);
    await this.persist(terminal);
  }

  private launchTarget(
    suite: HostTestSuite,
    result: HostTestResult,
    binding: HostTestTargetBinding,
    submission: HostTestTargetSubmission,
    recovery?: HostTestTargetRecovery,
  ): void {
    let stopping: HostTestResult['state'] | undefined = result.target?.stopReason;
    let confirmedTermination = false;
    let stopWaiting!: () => void;
    const stopped = new Promise<null>((resolve) => {
      stopWaiting = () => resolve(null);
    });
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let cancelling: Promise<void> | undefined;
    let settling = false;
    const stop = (reason: HostTestResult['state']) => {
      if (settling) return done;
      stopping ??= reason;
      cancelling ??= (async () => {
        try {
          await this.cancellationIntent(result, stopping!);
        } catch (error) {
          stopWaiting();
          throw error;
        }
        confirmedTermination = await this.confirmCancellation(binding, submission);
        if (confirmedTermination) stopWaiting();
      })();
      if (reason !== 'cancelled') void cancelling.finally(stopWaiting).catch(() => {});
      return cancelling;
    };
    this.active.set(result.runId, { result, repository: suite.repository, stop, done });
    const remaining = Math.max(1, Date.parse(result.startedAt) + suite.timeoutMs - Date.now());
    const timeout = setTimeout(() => {
      void stop('timedOut').catch(stopWaiting);
    }, remaining);
    if (result.target?.stopReason) void stop(result.target.stopReason).catch(stopWaiting);
    void (async () => {
      const terminal = structuredClone(result);
      try {
        let receipt;
        let observation = recovery;
        if (!observation) {
          try {
            receipt = await Promise.race([binding.transport.execute(submission), stopped]);
          } catch {
            observation = await this.observeTarget(binding, submission);
          }
        }
        if (observation?.state === 'completed') receipt = observation.receipt;
        else if (observation?.state === 'running')
          receipt = await Promise.race([observation.completion, stopped]);
        else if (observation?.state === 'terminated') {
          confirmedTermination = true;
          stopping ??= result.target?.stopReason ?? 'interrupted';
        }
        if (!receipt) {
          terminal.state = 'interrupted';
        } else {
          if (!(receipt.output instanceof Uint8Array)) throw new Error('Invalid target output');
          const output = Buffer.from(receipt.output);
          const kept = output.subarray(0, suite.maxOutputBytes);
          terminal.outputBytes = kept.length;
          terminal.outputSha256 = sha256(kept);
          // Retain bounded original diagnostics even when correlation validation fails.
          try {
            receipt = verifyTargetReceipt(submission, receipt);
          } catch (error) {
            await this.retain(result.logPath, kept, suite.maxOutputBytes);
            throw error;
          }
          // Completion time decides the deadline; evidence I/O after a verified exit does not.
          clearTimeout(timeout);
          terminal.target!.outcome = 'completed';
          terminal.target!.finalManifestSha256 = receipt.finalManifestSha256;
          terminal.target!.runtime = receipt.runtime;
          if (Date.parse(receipt.completedAt) > Date.parse(result.startedAt) + submission.timeoutMs)
            stopping ??= 'timedOut';
          if (stopping) confirmedTermination = true;
          await this.retain(result.logPath, kept, suite.maxOutputBytes);
          const artifactManifest = JSON.stringify(receipt.artifacts ?? []) + '\n';
          await this.retain(
            join(this.evidenceRoot, result.runId, 'artifact-manifest.json'),
            Buffer.from(artifactManifest),
            32768,
          );
          terminal.target!.artifactManifestSha256 = sha256(artifactManifest);
          await this.retain(
            join(this.evidenceRoot, result.runId, 'receipt.json'),
            Buffer.from(targetReceiptRecord(receipt)),
            8192,
          );
          terminal.exitCode = receipt.exitCode;
          terminal.signal = receipt.signal;
          terminal.processExitedAt = receipt.completedAt;
          terminal.finalCandidate = await candidate(suite.repository);
          terminal.state =
            output.length > suite.maxOutputBytes
              ? 'outputLimit'
              : terminal.finalCandidate !== terminal.candidate
                ? 'invalidated'
                : receipt.exitCode === 0
                  ? 'passed'
                  : 'failed';
          terminal.counts =
            terminal.state === 'passed' || terminal.state === 'failed'
              ? kept.length <= 8192
                ? parseTapCounts(kept.toString('utf8'))
                : null
              : null;
        }
      } catch {
        terminal.state = 'invalidated';
        terminal.counts = null;
      }
      clearTimeout(timeout);
      // Once the observed process has settled, a late cancel reads that settlement.
      // It must not replace the durable terminal result with a running stop intent.
      settling = true;
      if (stopping) {
        terminal.state = confirmedTermination ? stopping : 'interrupted';
        terminal.counts = null;
        terminal.target!.outcome = confirmedTermination ? 'terminated' : 'terminationRequested';
        terminal.target!.stopReason =
          stopping === 'cancelled' || stopping === 'timedOut' ? stopping : 'interrupted';
      }
      delete terminal.resultReadAt;
      terminal.observedAt = new Date().toISOString();
      try {
        await this.persist(terminal);
      } catch {
        terminal.state = 'interrupted';
        terminal.counts = null;
      }
      this.results.set(result.runId, terminal);
      this.active.delete(result.runId);
      if (![...this.active.values()].some((run) => run.repository === suite.repository))
        this.reservations.delete(suite.repository);
      try {
        this.completed(terminal.sessionId, terminal.runId, terminal.observedAt);
      } catch {
        /* Notification delivery cannot discard durable evidence. */
      } finally {
        finish();
      }
    })();
  }

  private launch(
    suite: Extract<HostTestSuite, { command: string }>,
    result: HostTestResult,
    scratchEnvironment?: Readonly<Record<string, string>>,
    scratchLease?: ServiceScratchLease,
  ): void {
    const fd = openSync(result.logPath, 'wx', 0o600);
    const hash = createHash('sha256');
    // No provider keys, relay tokens, hooks, NODE_OPTIONS or shell startup variables.
    const env: NodeJS.ProcessEnv = {};
    const independent = withoutSessionScratch();
    for (const key of [
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'LANG',
      'LC_ALL',
      'TZ',
      'TMPDIR',
      'TMP',
      'TEMP',
    ]) {
      if (independent[key] !== undefined) env[key] = independent[key];
    }
    env.CI = '1';
    env.NO_COLOR = '1';
    Object.assign(env, scratchEnvironment);
    let child;
    try {
      child = spawn(process.execPath, ['--input-type=commonjs', '-', 'gestalt-host-tests'], {
        cwd: suite.repository,
        env,
        detached: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'pipe'],
      });
      // Source and invocation details use the source pipe; fd 4 stays open as
      // the independent host lifetime pipe until cleanup is requested.
      const source = child.stdin!;
      child.stdin = child.stdio[4] as typeof child.stdin;
      source.on('error', () => {});
      source.end(
        `process.argv = [process.execPath, ...${JSON.stringify([suite.command, JSON.stringify(suite.args), suite.repository])}];\n` +
          `Object.defineProperty(process,'stdin',{value:new (require('node:net').Socket)({fd:4,readable:true,writable:false})});\n` +
          guardian,
      );
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    let reason: HostTestResult['state'] | undefined;
    let finished!: () => void;
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const stop = (state: HostTestResult['state']) => {
      reason ??= state;
      child.stdin?.end();
    };
    this.active.set(result.runId, { result, repository: suite.repository, stop, done });
    const timeout = setTimeout(() => stop('timedOut'), suite.timeoutMs);
    let summary = '';
    child.stdin?.on('error', () => {});
    const output = (data: Buffer) => {
      const room = suite.maxOutputBytes - result.outputBytes;
      const kept = data.subarray(0, Math.max(0, room));
      if (kept.length) {
        try {
          writeSync(fd, kept);
          hash.update(kept);
          result.outputBytes += kept.length;
        } catch {
          stop('interrupted');
        }
      }
      summary = (summary + kept.toString('utf8')).slice(-8192);
      if (data.length > room) stop('outputLimit');
    };
    child.stdout?.on('data', output);
    child.stderr?.on('data', output);
    child.on('message', (message) => {
      const value = message as { exitCode?: unknown; signal?: unknown };
      if (Number.isInteger(value?.exitCode) || value?.exitCode === null) {
        result.exitCode = typeof value.exitCode === 'number' ? value.exitCode : null;
        result.signal = typeof value.signal === 'string' ? value.signal.slice(0, 32) : null;
        result.processExitedAt = new Date().toISOString();
      }
    });
    child.once('error', () => {
      reason ??= 'interrupted';
    });
    child.once('close', () => {
      clearTimeout(timeout);
      closeSync(fd);
      void (async () => {
        if (scratchLease) {
          try {
            if (await stopOwnedProcessGroup(child, 0, 1000)) await scratchLease.release();
          } catch {
            /* Unknown release remains a durable protected lease. */
          }
        }
        const terminal = structuredClone(result);
        terminal.outputSha256 = hash.digest('hex');
        try {
          terminal.finalCandidate = await candidate(suite.repository);
        } catch {
          /* Unknown candidate cannot support acceptance. */
        }
        terminal.state =
          reason ??
          (terminal.finalCandidate !== terminal.candidate
            ? 'invalidated'
            : terminal.exitCode === 0
              ? 'passed'
              : 'failed');
        terminal.observedAt = new Date().toISOString();
        terminal.counts = reason || result.outputBytes > 8192 ? null : parseTapCounts(summary);
        try {
          await this.persist(terminal);
        } catch {
          terminal.state = 'interrupted';
        }
        this.results.set(result.runId, terminal);
        this.active.delete(result.runId);
        this.reservations.delete(suite.repository);
        try {
          this.completed(terminal.sessionId, terminal.runId, terminal.observedAt);
        } catch {
          /* Durable result remains available even if the notification consumer is closing. */
        } finally {
          finished();
        }
      })();
    });
  }

  /** Completed evidence is a level-triggered wake until its owning supervisor reads it. */
  hasUnreadResult(sessionId: string): boolean {
    return [...this.results.values()].some(
      (result) =>
        result.sessionId === sessionId && result.state !== 'running' && !result.resultReadAt,
    );
  }

  resultState(sessionId: string, runId: string): 'running' | 'completed' | 'missing' {
    const result = this.results.get(runId);
    return !result || result.sessionId !== sessionId
      ? 'missing'
      : result.state === 'running'
        ? 'running'
        : 'completed';
  }

  supervisionSummary(sessionId: string) {
    const results = [...this.results.values()].filter((result) => result.sessionId === sessionId);
    const pending = results
      .filter((result) => result.state === 'running' || !result.resultReadAt)
      .sort(
        (a, b) =>
          Number(b.state === 'running') - Number(a.state === 'running') ||
          b.startedAt.localeCompare(a.startedAt) ||
          a.runId.localeCompare(b.runId),
      );
    return {
      enabled: true,
      running: results.filter((result) => result.state === 'running').length,
      unread: results.filter((result) => result.state !== 'running' && !result.resultReadAt).length,
      runs: pending.slice(0, 8).map((result) => ({
        runId: result.runId,
        suite: result.suite,
        state: this.visibleState(result),
        evidenceEligible: hostTestEvidence({ ...result, state: this.visibleState(result) })
          .eligible,
      })),
      omitted: Math.max(0, pending.length - 8),
    };
  }

  private visibleState(result: HostTestResult): HostTestResult['state'] {
    return result.target &&
      result.state !== 'running' &&
      Date.parse(result.target.expiresAt) <= Date.now()
      ? 'invalidated'
      : result.state;
  }

  private async readResult(result: HostTestResult): Promise<HostTestResult> {
    const pending = this.resultReads.get(result.runId);
    if (pending) {
      const snapshot = structuredClone(await pending);
      const state = this.visibleState(snapshot);
      if (state !== snapshot.state) {
        snapshot.state = state;
        snapshot.counts = null;
      }
      return this.project(snapshot);
    }
    const snapshot = structuredClone(result);
    const invalidated = this.visibleState(snapshot) !== snapshot.state;
    if (invalidated) {
      snapshot.state = 'invalidated';
      snapshot.counts = null;
    }
    if (snapshot.state !== 'running' && (!snapshot.resultReadAt || invalidated)) {
      snapshot.resultReadAt ??= new Date().toISOString();
      const read = this.persist(snapshot, () => this.results.get(result.runId) === result).then(
        () => {
          if (this.results.get(result.runId) === result) this.results.set(snapshot.runId, snapshot);
          return snapshot;
        },
      );
      this.resultReads.set(snapshot.runId, read);
      try {
        return this.project(await read);
      } finally {
        this.resultReads.delete(snapshot.runId);
      }
    }
    return this.project(snapshot);
  }

  private async persist(
    result: HostTestResult,
    current: () => boolean = () => true,
  ): Promise<void> {
    const snapshot = structuredClone(result);
    delete snapshot.evidence;
    const previous = this.writes.get(result.runId) ?? Promise.resolve();
    const work = previous
      .catch(() => {})
      .then(async () => {
        if (!current()) return;
        const temporary = snapshot.resultPath + '.' + randomUUID() + '.tmp';
        const record =
          JSON.stringify(snapshot.target ? targetStoredResult.parse(snapshot) : snapshot) + '\n';
        if (snapshot.target && Buffer.byteLength(record) > 16384)
          throw new Error('Target result exceeds metadata budget');
        await writeFile(temporary, record, { mode: 0o600 });
        await rename(temporary, snapshot.resultPath);
      });
    this.writes.set(result.runId, work);
    try {
      await work;
    } finally {
      if (this.writes.get(result.runId) === work) this.writes.delete(result.runId);
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
    await Promise.allSettled(
      [...this.requests.entries()]
        .filter(([key]) => key.startsWith(sessionId + ':'))
        .map(([, pending]) => pending),
    );
    const runs = [...this.active.values()].filter((run) => run.result.sessionId === sessionId);
    await Promise.allSettled(runs.map((run) => run.stop('cancelled')));
    await Promise.allSettled(runs.map((run) => run.stop('interrupted')));
    await Promise.all(runs.map((run) => run.done));
    await Promise.allSettled(
      [...this.results.values()]
        .filter(
          (result) =>
            result.sessionId === sessionId &&
            this.unresolved(result) &&
            !this.active.has(result.runId),
        )
        .map((result) => this.cancelUnresolved(result, 'cancelled')),
    );
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.requests.values()]);
    await Promise.allSettled([...this.recoveries.values()]);
    const runs = [...this.active.values()];
    await Promise.allSettled(runs.map((run) => run.stop('interrupted')));
    await Promise.all(runs.map((run) => run.done));
    await Promise.allSettled(
      [...this.results.values()]
        .filter((result) => this.unresolved(result) && !this.active.has(result.runId))
        .map((result) => this.cancelUnresolved(result, 'interrupted')),
    );
    await Promise.allSettled([...this.writes.values()]);
  }
}

/** Unknown/mixed/truncated reporter output is not invented evidence. Exit status is independent. */
export function parseTapCounts(text: string): HostTestResult['counts'] {
  const names = ['tests', 'pass', 'fail', 'skipped'] as const;
  const values = names.map((name) => [
    ...text.matchAll(new RegExp('^# ' + name + ' (\\d+)\\r?$', 'gm')),
  ]);
  if (values.some((matches) => matches.length !== 1)) return null;
  const [total, passed, failed, skipped] = values.map((matches) => Number(matches[0][1]));
  if (
    ![total, passed, failed, skipped].every(Number.isSafeInteger) ||
    passed + failed + skipped !== total
  )
    return null;
  return { total, passed, failed, skipped };
}
