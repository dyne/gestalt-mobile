/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import type { AutopilotCoordinator } from '../application/service.js';

export function registerAutopilotToggle(
  app: FastifyInstance,
  coordinator: AutopilotCoordinator,
  idempotency?: {
    get(scope: string, key: string): { statusCode: number; body: string } | null;
    put(scope: string, key: string, statusCode: number, body: string): void;
  },
  providerFor?: (sessionId: string) => string | undefined,
): void {
  const pending = new Map<string, { fingerprint: string; settled: Promise<void> }>();
  app.put('/api/sessions/:id/autopilot', async (request, reply) => {
    const enabled = (request.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean')
      return reply.code(400).send({ code: 'AUTOPILOT_ENABLED_REQUIRED' });
    const goalPlan = (request.body as { goalPlan?: unknown }).goalPlan;
    const linkActiveGoal = (request.body as { linkActiveGoal?: unknown }).linkActiveGoal;
    if (linkActiveGoal !== undefined && (linkActiveGoal !== true || !enabled || !goalPlan))
      return reply.code(400).send({ code: 'INVALID_GOAL_SELECTION' });
    if (
      goalPlan !== undefined &&
      (typeof goalPlan !== 'string' || !/^[a-f0-9]{64}$/.test(goalPlan))
    )
      return reply.code(400).send({ code: 'INVALID_GOAL_SELECTION' });
    const key = request.headers['idempotency-key'];
    const sessionId = (request.params as { id: string }).id;
    const provider = providerFor?.(sessionId);
    if (provider !== undefined && provider !== 'codex')
      return reply.code(409).send({ code: 'AUTOPILOT_PROVIDER_UNSUPPORTED' });
    const scope = `autopilot-toggle:${sessionId}`;
    const fingerprint = createHash('sha256')
      .update(
        goalPlan ? JSON.stringify([linkActiveGoal ? 'link' : enabled, goalPlan]) : String(enabled),
      )
      .digest('hex');
    const requestId =
      typeof key === 'string' && key && idempotency ? JSON.stringify([scope, key]) : null;
    const running = requestId ? pending.get(requestId) : undefined;
    if (running) {
      if (running.fingerprint !== fingerprint)
        return reply.code(409).send({ code: 'IDEMPOTENCY_KEY_REUSED' });
      await running.settled;
    }
    if (typeof key === 'string' && key && idempotency) {
      const prior = idempotency.get(scope, key);
      if (prior) {
        const stored = JSON.parse(prior.body) as { fingerprint?: unknown; response?: unknown };
        if (stored.fingerprint !== fingerprint)
          return reply.code(409).send({ code: 'IDEMPOTENCY_KEY_REUSED' });
        return reply.code(prior.statusCode).send(stored.response);
      }
    }
    let settle: (() => void) | undefined;
    if (requestId) {
      const receipt = Promise.withResolvers<void>();
      pending.set(requestId, { fingerprint, settled: receipt.promise });
      settle = receipt.resolve;
    }
    try {
      const goal = coordinator.togglePlanGoal?.(
        sessionId,
        enabled,
        goalPlan,
        linkActiveGoal === true,
      );
      if (linkActiveGoal && !goal) return reply.code(409).send({ code: 'GOAL_UNAVAILABLE' });
      const result = goal
        ? await goal
        : enabled
          ? coordinator.enable(sessionId)
          : coordinator.disable(sessionId);
      const statusCode = 'code' in result ? 409 : 200;
      const response = 'code' in result ? result : { autopilot: result };
      if (typeof key === 'string' && key && idempotency)
        idempotency.put(scope, key, statusCode, JSON.stringify({ fingerprint, response }));
      return reply.code(statusCode).send(response);
    } finally {
      if (requestId) pending.delete(requestId);
      settle?.();
    }
  });
}
