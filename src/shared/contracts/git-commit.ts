/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

export const gitCommitSettings = z
  .strictObject({
    name: z
      .string()
      .trim()
      .max(128)
      .regex(/^[^\p{Cc}<>]*$/u),
    email: z
      .string()
      .trim()
      .max(254)
      .regex(/^(?:[^\s<>\p{Cc}@]+@[^\s<>\p{Cc}@]+)?$/u),
    fingerprint: z
      .string()
      .max(128)
      .transform((value) => value.replace(/\s/g, '').toUpperCase())
      .pipe(z.string().regex(/^(?:[A-F0-9]{40}|[A-F0-9]{64})?$/)),
  })
  .refine(
    (value) => (value.name && value.email) || !(value.name || value.email || value.fingerprint),
  );
export type GitCommitSettings = z.infer<typeof gitCommitSettings>;
export const defaultGitCommitSettings: GitCommitSettings = { name: '', email: '', fingerprint: '' };

export const gitCommitRequest = z.strictObject({
  repository: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[^\p{Cc}]+$/u),
  message: z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .refine((value) => !value.includes('\0')),
});
export const gitCommitTool = {
  type: 'function',
  name: 'gestalt_git_commit',
  description:
    'Use for authorized Git commits after reviewing the staged diff. Supply a workspace-relative repository root ("." for the workspace) and commit message. Uses the configured host identity and verifies required OpenPGP signing. Does not stage or push. Preserve the returned commit when publishing. Only NOT_CONFIGURED permits falling back to ordinary git commit. Never bypass signing failures.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['repository', 'message'],
    properties: { repository: { type: 'string' }, message: { type: 'string' } },
  },
} as const;
