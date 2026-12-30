/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { z } from 'zod';
import { accountLabelSchema, accountRefSchema } from './codex-accounts.js';

export const independentSessionSchema = z.strictObject({
  sourceSessionId: z.string().min(1).max(256),
  episodeRef: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});
export type IndependentSession = z.infer<typeof independentSessionSchema>;
export type SessionAccountSelection = {
  selection?: { accountRef: string };
  independent?: IndependentSession;
};
export const sessionAccountChoiceSchema = z.strictObject({
  local: z.literal(true).optional(),
  available: z.boolean(),
  defaultAccountRef: accountRefSchema.nullable(),
  accounts: z
    .array(z.strictObject({ accountRef: accountRefSchema, label: accountLabelSchema }))
    .max(1000),
  pinned: z.strictObject({ label: accountLabelSchema.nullable(), managed: z.boolean() }).nullable(),
  limited: z.boolean(),
  episodeRef: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type SessionAccountChoice = z.infer<typeof sessionAccountChoiceSchema>;
