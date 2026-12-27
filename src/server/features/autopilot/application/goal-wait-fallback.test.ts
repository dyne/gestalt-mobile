/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { orgPlanGoal } from '../../plans/application/org-plan-goal.js';
import {
  compareGoalWaitFallback,
  frozenGoalSender,
  replayGoalWaitFallback,
} from '../../../platform/codex/goal-wait-replay.fixture.js';
import expected from '../../../platform/codex/fixtures/writer-event-expected.json' with { type: 'json' };

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('consumes digest-pinned L3 sender output without a sibling checkout', async () => {
  expect(
    sha(
      await readFile(
        new URL('../../../platform/codex/fixtures/goal-wait-sender-v1.json', import.meta.url),
      ),
    ),
  ).toBe('a8e24d6d62127998588bfe7d5b23fda1393829d549de52c6628ca7138743e367');
  expect(
    sha(
      await readFile(
        new URL('../../../platform/codex/fixtures/writer-event-expected.json', import.meta.url),
      ),
    ),
  ).toBe('5dc0e37f9401006a5f61c051066de2a918685696cb1039bbd8597bca9f24b963');
  expect(frozenGoalSender.sourceExpectedSha256).toBe(
    'a6740378b852a6a0843b355cce483ee69607d67338a8011a763d02ab49fc343a',
  );
  expect(frozenGoalSender.sourceSequenceSha256).toBe(expected.sequenceSha256);
  expect(frozenGoalSender.sourceSenderSha256).toBe(
    '08aa6ee896b2b7b299b6326f472be5ad0681ccebe7f10a3064b99bea66e8848c',
  );
  expect(frozenGoalSender.senderSettings).toEqual({ arm: 'event', progressAvailable: true });
});

const verify = (result: ReturnType<typeof replayGoalWaitFallback>) => {
  expect(result.messages.map((message) => message.id)).toEqual(expected.requiredDecisionIds);
  expect(result.visibleProgress.map((progress) => progress.id)).toEqual(
    expected.visibleProgressIds,
  );
  expect(result.visibleProgress).toEqual(
    frozenGoalSender.visibleProgress.map(({ id, note }) => ({ id, text: note })),
  );
  expect(result.auditReceipts).toBe(expected.receiptCount);
  expect(result.reconnectDuplicates).toBe(2);
  expect(result.decisionPackets).toBe(expected.eventMessages);
  for (const message of result.messages) {
    expect(message.normalized).toMatchObject({
      type: 'agentMessageCompleted',
      payload: { text: JSON.stringify(message.original) },
    });
    expect(message.syntheticLatencyMs).toBeLessThanOrEqual(expected.maxRequiredLatencyMs);
  }
  expect(result.messages.find((message) => message.id === 'stale')?.candidateCurrent).toBe(false);
  expect(result.messages.find((message) => message.id === 'settled')?.candidateCurrent).toBe(true);
  expect(result.actualModelInvocations).toBeNull();
  expect(result.actualWaitRegistrations).toBeNull();
  expect(result.actualDeliveryLatencyMs).toBeNull();
  expect(result.providerUsage).toBeNull();
};

it('preserves every decision and visible progress in four alternating timeout-only pairs', () => {
  const manifest = compareGoalWaitFallback();
  for (const pair of manifest.pairs) {
    expect(pair.order).toEqual(
      pair.repetition % 2 === 0
        ? ['existing-timeout-only', 'documented-timeout-only']
        : ['documented-timeout-only', 'existing-timeout-only'],
    );
    for (const arm of pair.arms) verify(arm);
    expect(pair.arms[0]!.messages).toEqual(pair.arms[1]!.messages);
    expect(pair.arms[0]!.visibleProgress).toEqual(pair.arms[1]!.visibleProgress);
    expect(pair.arms[0]!.senderSettings).toEqual(pair.arms[1]!.senderSettings);
  }
});

it.each(['drop', 'duplicate', 'delay', 'reorder', 'substitute', 'stale-progress'] as const)(
  'rejects a %s in required delivery rather than treating fewer packets as an improvement',
  (mutation) => {
    const result = replayGoalWaitFallback('documented-timeout-only');
    if (mutation === 'drop') result.messages.shift();
    if (mutation === 'duplicate') result.messages.push(structuredClone(result.messages[0]!));
    if (mutation === 'delay') result.messages[0]!.syntheticLatencyMs++;
    if (mutation === 'reorder')
      [result.messages[0], result.messages[1]] = [result.messages[1]!, result.messages[0]!];
    if (mutation === 'substitute') result.messages[0]!.normalized!.payload = {};
    if (mutation === 'stale-progress') {
      const current = result.visibleProgress.findIndex((progress) => progress.id === 'p3');
      result.visibleProgress[current]!.text = result.visibleProgress[current - 1]!.text;
    }
    expect(() => verify(result)).toThrow();
  },
);

it('ships the timeout-only root fallback without granting filtering or another scheduler', () => {
  const goal = orgPlanGoal('/workspace/.gestalt/plan.org');
  expect(goal).toContain('Only while this plan goal is active');
  expect(goal).toContain('long supported same-turn wait_agent');
  expect(goal).toContain(
    'After progress or timeout, recheck actionable changes and wait again only if the writer is still working and no decision is due',
  );
  expect(goal).toContain('without nudging the writer or inspecting an unstable diff');
  expect(goal).toContain('user input and unknown or mixed events immediately');
  expect(goal).toContain('Never enable Autopilot as a goal-mode fallback');
  expect(goal).toContain('Respect attention, permissions, model policy and user pauses');
  expect(goal).toContain('use checkpoints');
});
