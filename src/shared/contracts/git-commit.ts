/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

const fingerprint = z
  .string()
  .max(128)
  .transform((value) => value.replace(/\s/g, '').toUpperCase());
export const signingCommand = z.union([
  z.enum(['on', 'off', 'inherit', 'status']),
  fingerprint.pipe(z.string().regex(/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/)),
]);
export type SigningStatus = {
  inherited: boolean;
  fingerprint: string;
  appPublication: boolean;
  refreshPending?: boolean;
};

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
    fingerprint: fingerprint.pipe(z.string().regex(/^(?:[A-F0-9]{40}|[A-F0-9]{64})?$/)),
  })
  .refine(
    (value) => (value.name && value.email) || !(value.name || value.email || value.fingerprint),
  );
export type GitCommitSettings = z.infer<typeof gitCommitSettings>;
export const defaultGitCommitSettings: GitCommitSettings = { name: '', email: '', fingerprint: '' };

// Keep route changes separate from identity edits, including older clients.
const method = z.enum(['github-app', 'gh']);
export const gitCommitState = gitCommitSettings.safeExtend({ githubMethod: method.optional() });
export type GitCommitState = z.infer<typeof gitCommitState>;
export const gitRouteChange = z.strictObject({
  githubMethod: method.nullable(),
  confirmUnsignedFor: z
    .string()
    .regex(/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/)
    .optional(),
});
export type GitRouteChange = z.infer<typeof gitRouteChange>;

export const githubRouteTool = {
  type: 'function',
  name: 'gestalt_github_route',
  description:
    'Read the current operator preference before GitHub work. Before publication or creating a commit for it, pass the workspace-relative repository root ("." for workspace) for signing and access preflight. Resolve warnings and verify outstanding permissions before publishing. This never grants permission to publish, change signing or reconstruct commits.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { repository: { type: 'string' } },
    required: [],
  },
} as const;

export function githubRoute(settings: GitCommitState, managed: boolean) {
  const publication = managed ? 'host' : (settings.githubMethod ?? 'host');
  return {
    publication,
    managed,
    hostSigningRequired: Boolean(settings.fingerprint),
    instructions:
      (publication === 'github-app'
        ? 'Use the connected Codex GitHub app first. For authorized GitHub publication create the original unsigned commit from the reviewed index through the app before any local commit. The operator selected unsigned app commits. Respect repository signing requirements and hooks. If the app is unavailable report the blocker.'
        : publication === 'gh'
          ? 'Use the authorized GitHub CLI (gh) on the host for GitHub operations, and host Git for commits and exact pushes. Preserve signing. Never switch accounts or extract credentials.'
          : 'Use host Git for commits and preserve required signing. Publish existing objects unchanged. Respect managed GitHub scope.') +
      ' Local-only commits stay on the host. If exact transport is unavailable, ask before reconstructing eligible commits. Require explicit one-time approval for the repository, branch and exact original SHAs after explaining new IDs, attribution and signature loss. Never bypass a denial or a signing requirement.',
  };
}

export const gitCommitRequest = z.strictObject({
  localOnly: z.boolean().optional(),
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
    'Read gestalt_github_route before committing for publication. Create an authorized host commit after reviewing the staged diff. Supply a workspace-relative repository root ("." for the workspace) and message. Set localOnly only for explicitly local or required host commits. Uses host identity and verifies required OpenPGP signing. Does not stage or push. Preserve existing commits unless separately authorized to reconstruct. Only NOT_CONFIGURED permits ordinary git commit. Never bypass signing failures.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['repository', 'message'],
    properties: {
      repository: { type: 'string' },
      message: { type: 'string' },
      localOnly: { type: 'boolean' },
    },
  },
} as const;
