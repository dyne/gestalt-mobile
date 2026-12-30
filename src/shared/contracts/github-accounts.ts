/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { z } from 'zod';

const ref = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .refine(
    (value) => !/github_pat_|gh[pousr]_|(?:^|_)Bearer(?:_|$)|PRIVATE[_-]?KEY|^sk-/i.test(value),
  );
const id = z.string().regex(/^[1-9][0-9]{0,19}$/);
const time = z.number().int().min(0).max(8640000000000000);
const label = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      !/[\p{Cc}]/u.test(value) &&
      !/github_pat_|gh[pousr]_|Bearer\s|-----BEGIN .*PRIVATE KEY/i.test(value),
  );
export const githubListSchema = z
  .strictObject({
    accounts: z
      .array(
        z.strictObject({
          accountRef: ref,
          label,
          status: z.enum(['active', 'reauthentication-required', 'signed-out']),
        }),
      )
      .max(128),
    defaultAccountRef: ref.nullable(),
  })
  .refine(
    (value) =>
      new Set(value.accounts.map((account) => account.accountRef)).size === value.accounts.length &&
      (value.defaultAccountRef === null ||
        value.accounts.some((account) => account.accountRef === value.defaultAccountRef)),
  );
export const githubProfileSchema = z.strictObject({
  host: z.literal('github.com'),
  actorId: id,
  ownerId: id,
  repositoryIds: z.array(id).min(1).max(256),
  expiresAt: time.nullable(),
  expirationSource: z.enum(['unknown', 'github-header']),
  lastCheckedAt: time,
});
export const githubStatusSchema = z.strictObject({
  accountRef: ref,
  status: z.enum(['active', 'reauthentication-required', 'signed-out']),
  credentialGeneration: z.number().int().positive(),
  profile: githubProfileSchema.nullable(),
  expired: z.boolean().nullable(),
  revokeUrl: z.literal('https://github.com/settings/personal-access-tokens'),
});
export const githubRepositorySchema = z.strictObject({
  workspaceRef: ref,
  repositoryRef: ref,
  label,
});
const selection = { workspaceRef: ref, repositoryRef: ref };
export const githubEnrollmentSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('add'),
    label,
    ownerId: id,
    repositoryIds: z.array(id).min(1).max(256),
  }),
  z.strictObject({
    action: z.literal('replace'),
    accountRef: ref,
    ownerId: id,
    repositoryIds: z.array(id).min(1).max(256),
  }),
]);
export const githubActionSchema = z.union([
  githubEnrollmentSchema,
  z.strictObject({ action: z.literal('rename'), accountRef: ref, label }),
  z.strictObject({ action: z.literal('default'), accountRef: ref.nullable() }),
  z.strictObject({ action: z.literal('remove'), accountRef: ref }),
  z.strictObject({ action: z.literal('bind'), ...selection, accountRef: ref }),
  z.strictObject({ action: z.literal('diagnose'), ...selection }),
]);
export const githubDiagnosticSchema = z.strictObject({
  identity: z.enum(['verified', 'unknown', 'mismatch']),
  repositoryRead: z.enum(['verified', 'unknown']),
  writes: z.literal('untested'),
  reason: z.enum([
    'ok',
    'expired',
    'authentication-required',
    'permission-or-policy',
    'not-found-or-hidden',
    'throttled',
    'offline',
    'cancelled',
    'identity-mismatch',
    'repository-mismatch',
    'malformed',
    'redirect',
  ]),
  remediation: z.enum([
    'none',
    'replace-credential',
    'check-owner-repositories-approval-and-policy',
    'wait-before-retry',
    'check-network',
    'retry',
    'rebind-repository',
  ]),
  actorId: id.nullable(),
  ownerId: id.nullable(),
  repositoryId: id.nullable(),
  requiredPermissions: z
    .array(
      z
        .array(
          z.strictObject({
            permission: z.enum([
              'metadata',
              'contents',
              'issues',
              'pull_requests',
              'actions',
              'workflows',
              'pages',
              'deployments',
              'administration',
              'checks',
              'statuses',
              'discussions',
              'packages',
              'members',
              'organization_administration',
            ]),
            level: z.enum(['read', 'write', 'admin']),
          }),
        )
        .max(16),
    )
    .max(8)
    .nullable(),
  retryAt: time.nullable(),
  observedAt: time,
});
export const githubRemindersSchema = z.strictObject({
  due: z
    .array(
      z.strictObject({
        accountRef: ref,
        credentialGeneration: z.number().int().positive(),
        days: z.union([z.literal(14), z.literal(7), z.literal(1), z.literal(0)]),
        expiresAt: time,
      }),
    )
    .max(512),
  nextAt: time.nullable(),
});
export const githubAccountsSchema = z.strictObject({
  ghEntryAvailable: z.boolean().optional(),
  available: z.boolean(),
  browserEntryAvailable: z.boolean(),
  defaultAccountRef: ref.nullable(),
  accounts: z
    .array(
      z.strictObject({
        accountRef: ref,
        label,
        status: z.enum(['active', 'reauthentication-required', 'signed-out']),
        reading: githubStatusSchema.nullable(),
      }),
    )
    .max(128),
  repositories: z.array(githubRepositorySchema).max(256),
  reminders: githubRemindersSchema,
});
export type GitHubAction = z.infer<typeof githubActionSchema>;
export type GitHubEnrollment = z.infer<typeof githubEnrollmentSchema>;
export type GitHubAccountsSnapshot = z.infer<typeof githubAccountsSchema>;
export type GitHubDiagnostic = z.infer<typeof githubDiagnosticSchema>;
