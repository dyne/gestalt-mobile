/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

export const accountRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const accountLabelSchema = z
  .string()
  .max(256)
  .refine(
    (value) => value.trim().length > 0 && [...value].length <= 128 && !/[\p{Cc}]/u.test(value),
  );
export const accountStateSchema = z.enum(['active', 'reauthentication-required', 'signed-out']);
export const accountListSchema = z
  .strictObject({
    accounts: z
      .array(
        z.strictObject({
          accountRef: accountRefSchema,
          label: accountLabelSchema,
          status: accountStateSchema,
        }),
      )
      .max(1000),
    defaultAccountRef: accountRefSchema.nullable(),
  })
  .refine(
    (value) =>
      new Set(value.accounts.map((account) => account.accountRef)).size === value.accounts.length &&
      (value.defaultAccountRef === null ||
        value.accounts.some((account) => account.accountRef === value.defaultAccountRef)),
  );
const windowSchema = z.strictObject({
  usedPercent: z.number().min(0).max(100).nullable(),
  windowDurationMins: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  resetsAt: z.number().int().min(0).max(8640000000000).nullable(),
});
export const accountStatusSchema = z.strictObject({
  accountRef: accountRefSchema,
  status: accountStateSchema,
  plan: z.enum(['free', 'go', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu']).nullable(),
  primary: windowSchema.nullable(),
  secondary: windowSchema.nullable(),
  freshness: z.enum(['current', 'partial', 'unknown']),
  observedAt: z.number().int().min(0).max(8640000000000000).nullable(),
});
export const codexAccountsSchema = z.strictObject({
  local: z.literal(true).optional(),
  available: z.boolean(),
  defaultAccountRef: accountRefSchema.nullable(),
  accounts: z
    .array(
      z.strictObject({
        accountRef: accountRefSchema,
        label: accountLabelSchema,
        status: accountStateSchema,
        activeSessions: z.number().int().min(0),
        reading: accountStatusSchema.nullable(),
      }),
    )
    .max(1000),
});
export type CodexAccountsSnapshot = z.infer<typeof codexAccountsSchema>;
export const accountActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), label: accountLabelSchema }),
  z.strictObject({ action: z.literal('authenticate'), accountRef: accountRefSchema }),
  z.strictObject({ action: z.literal('refresh'), accountRef: accountRefSchema }),
  z.strictObject({
    action: z.literal('rename'),
    accountRef: accountRefSchema,
    label: accountLabelSchema,
  }),
  z.strictObject({ action: z.literal('default'), accountRef: accountRefSchema.nullable() }),
  z.strictObject({
    action: z.literal('remove'),
    accountRef: accountRefSchema,
    confirmed: z.literal(true),
  }),
]);
export type AccountAction = z.infer<typeof accountActionSchema>;
export const accountOperationSchema = z.strictObject({
  operationRef: z.string().uuid(),
  state: z.enum(['pending', 'cancelling', 'completed', 'failed']),
  code: z
    .enum([
      'AUTH_CANCELLED',
      'AUTH_FAILED',
      'ISOLATION_UNPROVEN',
      'ACCOUNT_UNAVAILABLE',
      'ACCOUNT_OPERATION_FAILED',
    ])
    .nullable(),
});
export type AccountOperation = z.infer<typeof accountOperationSchema>;
