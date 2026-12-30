/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

const id = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .describe('Immutable numeric GitHub resource ID, encoded as a decimal string.');
const sha = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .describe('Pinned full lowercase commit or blob SHA.');
const requestRef = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  .describe(
    'Fresh canonical lowercase UUIDv4 per intended operation; retain it when reconciling an uncertain outcome.',
  );
const text = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .describe(
      `At most ${limit} UTF-8 bytes; no credentials, private keys or unsafe control characters.`,
    )
    .refine(
      (value) =>
        new TextEncoder().encode(value).length <= limit &&
        !/[\p{Cc}]/u.test(value.replace(/[\n\r\t]/g, '')) &&
        !/(?:github_pat_|gh[pousr]_|Bearer\s|-----BEGIN .*PRIVATE KEY)/i.test(value),
    );
const branch = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
  .refine(
    (value) =>
      !value.includes('..') &&
      !value.includes('//') &&
      !value.endsWith('/') &&
      !value.endsWith('.') &&
      value.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock')),
  );
const numbered = z.strictObject({
  id,
  number: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .describe('Issue/PR number or Actions run_number corresponding to the immutable target ID.'),
});
const repository = z.strictObject({ id });
const titleBody = { title: text(256), body: text(16384) };
const pinned = { branch, commitSha: sha };
// Mirror the manager's v1 request vocabulary; the manager independently parses
// and authorizes every operation. No account, repository selector or proof is input.
const definitions = {
  'issue.read': [numbered],
  'issue.close': [numbered],
  'issue.reopen': [numbered],
  'issue.create': [repository, titleBody],
  'issue.update': [numbered, titleBody],
  'issue.comment': [numbered, { body: text(16384) }],
  'issue.delete': [numbered],
  'pr.read': [numbered],
  'pr.create': [
    repository,
    { ...titleBody, base: branch, baseSha: sha, head: branch, headSha: sha, draft: z.boolean() },
  ],
  'pr.update': [numbered, titleBody],
  'pr.close': [numbered],
  'pr.reopen': [numbered],
  'pr.merge': [numbered, { headSha: sha, method: z.enum(['MERGE', 'SQUASH', 'REBASE']) }],
  'pr.comment': [numbered, { body: text(16384) }],
  'pr.review': [
    numbered,
    { body: text(16384), headSha: sha, event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']) },
  ],
  'actions.run.read': [numbered],
  'actions.run.cancel': [numbered],
  'actions.run.logs': [
    numbered,
    { attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
  ],
  'actions.run.rerun': [
    numbered,
    { attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
  ],
  'actions.run.rerun-failed': [
    numbered,
    { attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) },
  ],
  'workflow.read': [repository],
  'workflow.enable': [repository],
  'workflow.disable': [repository],
  'workflow.dispatch': [repository, pinned],
  'workflow.file.update': [
    repository,
    {
      ...pinned,
      file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\.ya?ml$/),
      blobSha: sha,
      content: text(16384),
      message: text(256),
    },
  ],
  'deployment.read': [repository],
  'deployment.create': [repository, { commitSha: sha, environment: text(256) }],
  'deployment.status': [
    repository,
    {
      state: z.enum([
        'error',
        'failure',
        'inactive',
        'in_progress',
        'queued',
        'pending',
        'success',
      ]),
    },
  ],
  'deployment.delete': [repository],
  'pages.read': [repository],
  'pages.build.read': [repository, { commitSha: sha }],
  'pages.build.request': [repository],
  'pages.publish': [repository, { artifactRef: requestRef, commitSha: sha }],
  'pages.config.create': [repository],
  'pages.config.update': [repository],
  'checks.read': [repository],
} satisfies Record<string, [z.ZodType, z.ZodRawShape?]>;

const schemas = Object.fromEntries(
  Object.entries(definitions).map(([operation, [target, parameters]]) => [
    operation,
    z.strictObject({
      requestRef,
      operation: z.literal(operation),
      target,
      ...(parameters ? { parameters: z.strictObject(parameters) } : {}),
    }),
  ]),
);

export type GitHubOperationRequest = Readonly<{
  requestRef: string;
  operation: keyof typeof definitions;
  target: { id: string; number?: number };
  parameters?: Readonly<Record<string, string | number | boolean>>;
}>;

export function parseGitHubOperation(input: unknown): GitHubOperationRequest | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !('operation' in input) ||
    typeof input.operation !== 'string' ||
    !Object.hasOwn(definitions, input.operation)
  )
    return null;
  const parsed = schemas[input.operation]!.safeParse(input);
  return parsed.success ? (structuredClone(parsed.data) as GitHubOperationRequest) : null;
}

const readOperations = new Set([
  'issue.read',
  'pr.read',
  'actions.run.read',
  'actions.run.logs',
  'workflow.read',
  'deployment.read',
  'pages.read',
  'pages.build.read',
  'checks.read',
]);
export const isGitHubWrite = (request: GitHubOperationRequest) =>
  !readOperations.has(request.operation);

const parameterVocabulary: z.ZodRawShape = Object.assign(
  {},
  ...Object.values(definitions).map(([, parameters]) => parameters ?? {}),
);
const parameterGuidance = Object.entries(definitions)
  .flatMap(([operation, [, parameters]]) =>
    parameters ? [`${operation}: ${Object.keys(parameters).join(', ')}`] : [],
  )
  .join('; ');
const visibleSchema = z.toJSONSchema(
  z.strictObject({
    requestRef,
    operation: z.enum(
      Object.keys(definitions) as [keyof typeof definitions, ...(keyof typeof definitions)[]],
    ),
    target: z
      .strictObject({ id, number: numbered.shape.number.optional() })
      .describe(
        'Always supply immutable target.id. Also supply target.number for issue, PR and Actions run operations, except issue.create/pr.create which target the repository. Other operations omit number.',
      ),
    parameters: z
      .strictObject(
        Object.fromEntries(
          Object.entries(parameterVocabulary).map(([field, schema]) => [field, z.optional(schema)]),
        ),
      )
      .describe(
        `Supply exactly these fields for the selected operation: ${parameterGuidance}. Omit parameters for all other operations.`,
      )
      .optional(),
  }),
);
delete visibleSchema.$schema;

export const githubOperationTool = {
  type: 'function',
  name: 'gestalt_github_operation',
  description:
    'Check gestalt_github_route first. Perform a constrained managed GitHub operation using the trusted workspace selection, independently of Codex identity. Never supply credentials, URLs, account or repository selectors. Writes require fresh host confirmation. Unknown outcomes must not be retried with a new request reference.',
  // Keep the model-visible schema flat: Codex union rendering can lose sibling
  // properties. The strict operation-specific schemas above remain authoritative.
  inputSchema: visibleSchema,
} as const;
