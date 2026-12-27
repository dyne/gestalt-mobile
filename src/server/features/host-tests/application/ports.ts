/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  HostTestRunnerRequest,
  HostTestArtifact,
} from '../../../../shared/contracts/host-tests.js';

export type HostTestArtifactWriter = {
  identity: string;
  taskDirectory: string;
  current(): boolean;
};
export type HostTestOwner = {
  sessionId: string;
  workspace: string;
  artifactWriter?: HostTestArtifactWriter;
};
export interface HostTestRunner {
  request(owner: HostTestOwner, input: HostTestRunnerRequest): Promise<unknown>;
  cancelSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

/** Host-configured authority. Workspace suites may select a binding, never construct one. */
export type HostTestTargetBinding = {
  id: string;
  suite: string;
  repository: string;
  sourceFiles: readonly string[];
  configurationSha256: string;
  runtimeIdentity: string;
  checkoutRoot: string;
  retentionMs: number;
  qualification?: 'process' | 'windowsRendering';
  transport: HostTestTargetTransport;
};

export type HostTestTargetSubmission = {
  version: 1;
  attempt: 1;
  runId: string;
  requestId: string;
  sessionId: string;
  suite: string;
  repository: string;
  candidate: string;
  target: string;
  runtimeIdentity: string;
  checkout: string;
  configurationSha256: string;
  suiteSha256: string;
  manifestSha256: string;
  files: Array<{ path: string; mode: string; sha256: string; contentBase64: string }>;
  timeoutMs: number;
  maxOutputBytes: number;
  expiresAt: string;
  preparedAt: string;
  qualification: 'process' | 'windowsRendering';
};

export type HostTestTargetReceipt = {
  attempt: 1;
  runId: string;
  requestId: string;
  sessionId: string;
  suite: string;
  candidate: string;
  target: string;
  runtimeIdentity: string;
  checkout: string;
  configurationSha256: string;
  suiteSha256: string;
  manifestSha256: string;
  finalManifestSha256: string;
  exitCode: number | null;
  signal: string | null;
  completedAt: string;
  expiresAt: string;
  runtime: {
    platform: string;
    version: string;
    arch: string;
    windows?: {
      version: string;
      interactiveDesktop: boolean;
      effectiveDpi: number;
      viewport: [number, number];
    };
  };
  /** Private bytes: never forwarded to events or model responses. */
  output: Uint8Array;
  outputSha256: string;
  artifacts?: HostTestArtifact[];
};

/** A transport must verify the manifest/configuration at the actual target before execution.
 * It durably deduplicates sessionId/requestId and refuses conflicting submissions.
 * reconcile is read-only: a lost acknowledgement must never cause another submission.
 */
export interface HostTestTargetTransport {
  execute(submission: HostTestTargetSubmission): Promise<HostTestTargetReceipt>;
  reconcile(submission: HostTestTargetSubmission): Promise<HostTestTargetRecovery>;
  cancel(submission: HostTestTargetSubmission): Promise<'terminated' | 'unknown'>;
  readArtifact?(
    submission: HostTestTargetSubmission,
    artifactId: string,
  ): AsyncIterable<Uint8Array>;
}

/** Read-only attachment to an already submitted target job. Unknown never authorizes execution. */
export type HostTestTargetRecovery =
  | { state: 'unknown' }
  | { state: 'terminated' }
  | { state: 'completed'; receipt: HostTestTargetReceipt }
  | { state: 'running'; completion: Promise<HostTestTargetReceipt | null> };
