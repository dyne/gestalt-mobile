/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

export const planRole = z.enum(['executor', 'terminalReview']);
export const modelPair = z.strictObject({
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/)
    .refine((value) => value !== 'none'),
  reasoningEffort: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/),
});
export const roleDefaults = z.strictObject({
  executor: modelPair.optional(),
  terminalReview: modelPair.optional(),
});
export type RoleDefaults = z.infer<typeof roleDefaults>;
export type PlanRole = z.infer<typeof planRole>;
export type ModelPair = z.infer<typeof modelPair>;
export type RoleModelOption = { id: string; reasoningEfforts: readonly string[] };
