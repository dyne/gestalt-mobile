/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const identifier = { type: 'string', pattern: '^[a-zA-Z0-9._:-]{1,128}$' } as const;
const identifiers = { type: 'array', maxItems: 8, items: identifier } as const;
export const recordHandoffTool = {
  type: 'function',
  name: 'gestalt_org_plan_record',
  description:
    'Root only. Replace current L1 evidence and outstanding decision IDs at stable handoffs. Include cumulative review rounds. No prose or credentials. Read back via compact health. Does not authorize actions or replace checkpoints.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['l1Id', 'evidence', 'decisions', 'reviewRounds'],
    properties: {
      l1Id: identifier,
      evidence: identifiers,
      decisions: identifiers,
      reviewRounds: { type: 'integer', minimum: 0, maximum: 10000 },
    },
  },
} as const;

export type Handoff = {
  l1Id: string;
  evidence: string[];
  decisions: string[];
  reviewRounds: number;
};
export function validHandoff(value: unknown): value is Handoff {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false;
  const { l1Id, evidence, decisions, reviewRounds } = value as Handoff;
  const valid = (v: unknown) => typeof v === 'string' && new RegExp(identifier.pattern).test(v);
  return (
    valid(l1Id) &&
    [evidence, decisions].every(
      (ids) => Array.isArray(ids) && ids.length <= 8 && ids.every(valid),
    ) &&
    Number.isSafeInteger(reviewRounds) &&
    reviewRounds >= 0 &&
    reviewRounds <= 10000
  );
}
