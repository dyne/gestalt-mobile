/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolvePolicyModel } from '../../../../shared/model-class.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  modelPair,
  planRole,
  type RoleDefaults,
  type PlanRole,
  type ModelPair,
  type RoleModelOption,
} from '../../../../shared/contracts/org-plan-models.js';

export interface OrgPlanModels {
  read(): RoleDefaults;
  save(role: PlanRole, pair: ModelPair | null): RoleDefaults;
  catalog(): Promise<readonly RoleModelOption[]>;
}
export function registerOrgPlanModels(app: FastifyInstance, store: OrgPlanModels): void {
  const path = '/api/configuration/org-plan-models';
  app.get(path, async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({
      defaults: store.read(),
      models: await store.catalog(),
    }),
  );
  app.put(path, async (request, reply) => {
    const input = z
      .strictObject({ role: planRole, pair: modelPair.nullable() })
      .safeParse(request.body);
    if (!input.success) return reply.code(400).send({ code: 'INVALID_ORG_PLAN_MODEL' });
    const { role, pair } = input.data;
    if (pair) {
      const resolved = resolvePolicyModel(pair.model, await store.catalog());
      if (!resolved?.reasoningEfforts.includes(pair.reasoningEffort))
        return reply.code(400).send({ code: 'INVALID_ORG_PLAN_MODEL' });
    }
    return reply.send({ defaults: store.save(role, pair) });
  });
}
