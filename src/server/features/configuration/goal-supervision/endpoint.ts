/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export type GoalSettings = { enabled(): boolean; configure(enabled: boolean): void };
export function registerGoalSettings(app: FastifyInstance, settings: GoalSettings): void {
  const path = '/api/configuration/goal-supervision';
  app.get(path, (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ enabled: settings.enabled() }),
  );
  app.put(path, (request, reply) => {
    const input = z.strictObject({ enabled: z.boolean() }).safeParse(request.body);
    if (!input.success) return reply.code(400).send({ code: 'INVALID_GOAL_SETTING' });
    settings.configure(input.data.enabled);
    return reply.send(input.data);
  });
}
