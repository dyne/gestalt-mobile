/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withoutSessionScratch } from '../scratch/child-environment.js';

import { ORG_PLAN_CAPABILITIES } from './org-plan-capabilities.js';
import type { PlanMeasurementSnapshot } from '../../features/plans/application/measurement-snapshot.js';

const execute = promisify(execFile);
export const PLAN_MEASUREMENT_COMMAND_TIMEOUT_MS = 15_000;

/** Invokes the explicitly configured Org Plan helper without a shell. */
export async function checkpointPlanMeasurement(
  helperPath: string,
  planPath: string,
  stepId: string,
  snapshot: PlanMeasurementSnapshot,
): Promise<void> {
  const measurement = {
    observedAt: snapshot.capturedAt,
    weeklyRemaining:
      snapshot.weeklyRemainingPercent === null
        ? undefined
        : Math.round(snapshot.weeklyRemainingPercent),
    tokensUsed: snapshot.threadTokens ?? undefined,
  };
  await execute(
    helperPath,
    ['measure', 'checkpoint', planPath, stepId, JSON.stringify(measurement)],
    {
      env: {
        ...withoutSessionScratch(),
        GESTALT_MOBILE_ORG_PLAN_CAPABILITIES: ORG_PLAN_CAPABILITIES,
      },
      shell: false,
      timeout: PLAN_MEASUREMENT_COMMAND_TIMEOUT_MS,
    },
  );
}
