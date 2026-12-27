/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { performance } from 'node:perf_hooks';
import { decodeAgentActivityFacts } from './activity-facts.js';
import { normalizeCodexNotification } from './normalizer.js';
import {
  createAgentActivitySnapshot,
  projectAgentActivity,
  type AgentActivitySnapshot,
} from '../../features/agent-activity/model.js';
import sender from './fixtures/goal-wait-sender-v1.json' with { type: 'json' };

export const frozenGoalSender = sender;
export type FrozenGoalSender = typeof sender;

/** Offline adapter conformance only: neither arm calls a model or implements a wait. */
export function replayGoalWaitFallback(
  arm: 'existing-timeout-only' | 'documented-timeout-only',
  transcript = frozenGoalSender,
) {
  const started = performance.now();
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 27) + ms).toISOString();
  const initial = createAgentActivitySnapshot('replay', at(0));
  let activity: AgentActivitySnapshot = {
    ...initial,
    rootThreadId: 'root',
    confidence: 'fresh' as const,
    subagents: [
      {
        id: 'writer',
        threadId: 'writer',
        state: 'working' as const,
        reason: 'turnActive' as const,
        observedAt: at(0),
        lastActivityAt: at(0),
      },
    ],
  };
  const progress: Array<{ id: string; text: string | undefined }> = [];
  for (const receipt of transcript.audit) {
    if (receipt.duplicate || !receipt.event.kinds.includes('progress')) continue;
    // Explicit fixture progress reaches the actual Mobile decoder and reducer.
    // Mixed facts also retain a separate decision packet from the frozen sender.
    const text = receipt.event.note;
    const facts = decodeAgentActivityFacts('replay', at(receipt.receivedAtMs), {
      method: 'item/completed',
      params: {
        threadId: 'writer',
        item: { type: 'agentMessage', phase: 'commentary', text },
      },
    });
    for (const fact of facts) activity = projectAgentActivity(activity, fact);
    progress.push({ id: receipt.event.id, text: activity.subagents[0]?.latestProgress?.text });
  }
  // Hold sender output fixed. This is intentionally not a new message classifier.
  const messages = transcript.messages.map((packet, index) => {
    const original = transcript.audit[packet.receiptIndex]!.event;
    const notification = normalizeCodexNotification('replay', index + 1, at(packet.deliveredAtMs), {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'root-turn',
        item: {
          id: packet.id,
          type: 'agentMessage',
          phase: original.kinds.includes('terminalReport') ? 'final_answer' : 'commentary',
          text: JSON.stringify(original),
        },
      },
    });
    return {
      id: packet.id,
      original,
      normalized: notification,
      candidateCurrent: packet.candidateCurrent,
      syntheticLatencyMs: packet.deliveredAtMs - packet.sourceAtMs,
    };
  });
  return {
    arm,
    senderSettings: structuredClone(transcript.senderSettings),
    messages,
    visibleProgress: progress,
    auditReceipts: transcript.audit.length,
    reconnectDuplicates: transcript.audit.filter((receipt) => receipt.duplicate).length,
    // Packet count is a possible mailbox input, never a measured model wake count.
    decisionPackets: messages.length,
    actualModelInvocations: null,
    actualWaitRegistrations: null,
    actualDeliveryLatencyMs: null,
    providerUsage: null,
    localElapsedMs: performance.now() - started,
  };
}

export function compareGoalWaitFallback() {
  const pairs = Array.from({ length: 4 }, (_, repetition) => {
    const order =
      repetition % 2 === 0
        ? (['existing-timeout-only', 'documented-timeout-only'] as const)
        : (['documented-timeout-only', 'existing-timeout-only'] as const);
    return { repetition, order, arms: order.map((arm) => replayGoalWaitFallback(arm)) };
  });
  return {
    schemaVersion: 1,
    kind: 'offline-mobile-timeout-only-conformance',
    sourceSequenceSha256: frozenGoalSender.sourceSequenceSha256,
    sourceSenderSha256: frozenGoalSender.sourceSenderSha256,
    senderSettings: frozenGoalSender.senderSettings,
    pairs,
    limitations:
      'Both arms retain the same timeout-only boundary and frozen L3 sender. No model or wait is invoked. Equal packet/UI counts establish preserved adapter coverage only; actual wake savings and upstream reconnect semantics remain unknown.',
  };
}
