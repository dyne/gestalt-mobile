/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { AUTOPILOT_WAIT_MIN_MS, AUTOPILOT_WAIT_MAX_MS } from './autopilot-wait-lease.js';

const suite = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const runId = z.string().uuid();
export const hostTestRequest = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('list') }).strict(),
  z.object({ operation: z.literal('inspect'), suite }).strict(),
  z
    .object({
      operation: z.literal('start'),
      suite,
      requestId: runId,
    })
    .strict(),
  z.object({ operation: z.literal('status'), runId }).strict(),
  z.object({ operation: z.literal('cancel'), runId }).strict(),
  z.object({ operation: z.literal('artifacts'), runId }).strict(),
  z.object({ operation: z.literal('retrieveArtifact'), runId, artifactId: runId }).strict(),
  z.object({ operation: z.literal('verifyArtifact'), runId, artifactId: runId }).strict(),
  z
    .object({
      operation: z.literal('wait'),
      runId,
      maxWaitMs: z
        .number()
        .int()
        .min(AUTOPILOT_WAIT_MIN_MS)
        .max(AUTOPILOT_WAIT_MAX_MS)
        .default(600_000),
    })
    .strict(),
]);
export type HostTestRequest = z.infer<typeof hostTestRequest>;
export type HostTestRunnerRequest = Exclude<HostTestRequest, { operation: 'wait' }>;
export const gestaltTestRunnerDynamicTool = {
  type: 'function',
  name: 'gestalt_test_runner',
  description:
    'Run workspace test suites as the host user; root supervisor only. Configure .gestalt/host-tests.json in the session workspace; suites reload without restart. list/inspect are read-only. start requires suite and UUID requestId; status/cancel/wait/artifacts require runId. retrieveArtifact/verifyArtifact require runId and opaque UUID artifactId; destinations and writer identity come from the host assignment. Only approved PNGs and redacted findings can be staged; logs remain private. Prefer wait over polling: it returns a completed result or registers a run-specific Autopilot wait (maxWaitMs defaults to 600000). Yield only when accepted:true; otherwise continue in the same turn. No commands, environment or paths in arguments. Retains source fingerprints and private evidence; counts can be unknown. Keep the writer idle during tests. Never enables Autopilot or approves milestones.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      operation: {
        type: 'string',
        enum: [
          'list',
          'inspect',
          'start',
          'status',
          'cancel',
          'wait',
          'artifacts',
          'retrieveArtifact',
          'verifyArtifact',
        ],
      },
      suite: { type: 'string' },
      requestId: { type: 'string' },
      runId: { type: 'string' },
      artifactId: { type: 'string' },
      maxWaitMs: {
        type: 'integer',
        minimum: AUTOPILOT_WAIT_MIN_MS,
        maximum: AUTOPILOT_WAIT_MAX_MS,
      },
    },
    required: ['operation'],
  },
} as const;

export type HostTestResult = {
  version: 1;
  runId: string;
  requestId: string;
  sessionId: string;
  suite: string;
  candidate: string;
  finalCandidate: string | null;
  state:
    | 'running'
    | 'passed'
    | 'failed'
    | 'cancelled'
    | 'timedOut'
    | 'outputLimit'
    | 'invalidated'
    | 'interrupted';
  startedAt: string;
  processExitedAt: string | null;
  observedAt: string;
  /** Persisted only after a terminal result has been returned to its owner. */
  resultReadAt?: string;
  /** Derived on reads, never authority to accept a milestone. */
  evidence?: { eligible: boolean; reason: string };
  /** Host-bound target receipt; absent for the unchanged local process adapter. */
  target?: {
    id: string;
    attempt: 1;
    repository?: string;
    stopReason?: 'cancelled' | 'timedOut' | 'interrupted';
    recoveryBlocked?: true;
    runtimeIdentity: string;
    checkout: string;
    configurationSha256: string;
    suiteSha256: string;
    manifestSha256: string;
    submissionSha256?: string;
    finalManifestSha256: string | null;
    expiresAt: string;
    qualification: 'process' | 'windowsRendering';
    artifactManifestSha256?: string;
    runtime?: {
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
    outcome: 'unknown' | 'notDispatched' | 'completed' | 'terminationRequested' | 'terminated';
  };
  exitCode: number | null;
  signal: string | null;
  counts: { passed: number; failed: number; skipped: number; total: number } | null;
  outputBytes: number;
  outputSha256: string | null;
  logPath: string;
  resultPath: string;
};

export function hostTestEvidence(result: HostTestResult): { eligible: boolean; reason: string } {
  if (result.state !== 'passed') return { eligible: false, reason: result.state };
  if (result.exitCode !== 0 || result.signal !== null)
    return { eligible: false, reason: 'processOutcomeUnavailable' };
  if (
    result.target &&
    (Date.parse(result.target.expiresAt) <= Date.now() ||
      result.target.outcome !== 'completed' ||
      result.target.stopReason ||
      result.target.recoveryBlocked)
  )
    return { eligible: false, reason: 'targetEvidenceUnavailable' };
  if (result.finalCandidate !== result.candidate)
    return { eligible: false, reason: 'sourceChanged' };
  if (!result.counts) return { eligible: false, reason: 'unknownCoverage' };
  const { passed, failed, skipped, total } = result.counts;
  if (
    ![passed, failed, skipped, total].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    failed ||
    passed + failed + skipped !== total
  )
    return { eligible: false, reason: 'failedOrInconsistentCoverage' };
  if (!total || !passed) return { eligible: false, reason: 'zeroCoverage' };
  return { eligible: true, reason: 'reportedExecutionVerified' };
}

export type HostTestArtifact = {
  id: string;
  name: string;
  kind: 'image' | 'findings';
  bytes: number;
  sha256: string;
  visual?: {
    caseId: string;
    role: 'original' | 'preview' | 'region';
    dimensions: [number, number];
    viewport: [number, number];
    scaleLabelPercent: number;
    assertionIds: string[];
    assertions: Array<{ id: string; region: [number, number, number, number] }>;
    parentId?: string;
    parentSha256?: string;
    bounds?: [number, number, number, number];
  };
};
