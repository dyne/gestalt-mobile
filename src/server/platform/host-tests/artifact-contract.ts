/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const positive = z.number().int().positive().max(32768);
const region = z.tuple([
  z.number().int().nonnegative().max(32768),
  z.number().int().nonnegative().max(32768),
  positive,
  positive,
]);
export const artifactSchema = z
  .object({
    id: z.uuid(),
    name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/)
      .refine((value) => !value.includes('..')),
    kind: z.enum(['image', 'findings']),
    bytes: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    visual: z
      .object({
        caseId: id,
        role: z.enum(['original', 'preview', 'region']),
        dimensions: z.tuple([positive, positive]),
        viewport: z.tuple([positive, positive]),
        scaleLabelPercent: z.number().int().min(25).max(400),
        assertionIds: z.array(id).max(16),
        assertions: z.array(z.object({ id, region }).strict()).min(1).max(16),
        parentId: z.uuid().optional(),
        parentSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        bounds: region.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) =>
    value.kind === 'image' ? !!value.visual : !value.visual && value.bytes <= 65536,
  );

export const artifactListSchema = z
  .array(artifactSchema)
  .max(16)
  .superRefine((artifacts, context) => {
    const ids = new Set(artifacts.map((artifact) => artifact.id));
    if (
      ids.size !== artifacts.length ||
      artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0) > 32 * 1024 * 1024 ||
      Buffer.byteLength(JSON.stringify(artifacts) + '\n') > 32768
    )
      context.addIssue({
        code: 'custom',
        message: 'Artifact manifest exceeds bounds or repeats an ID',
      });
    for (const artifact of artifacts) {
      const visual = artifact.visual;
      if (!visual) continue;
      const assertions = new Set(visual.assertions.map((assertion) => assertion.id));
      if (
        assertions.size !== visual.assertions.length ||
        new Set(visual.assertionIds).size !== visual.assertionIds.length ||
        visual.assertionIds.some((id) => !assertions.has(id))
      )
        context.addIssue({ code: 'custom', message: 'Invalid assertion coverage' });
      if (visual.role === 'original') {
        if (
          visual.parentId ||
          visual.parentSha256 ||
          visual.bounds ||
          visual.assertions.some(
            ({ region: [x, y, w, h] }) =>
              x + w > visual.dimensions[0] || y + h > visual.dimensions[1],
          )
        )
          context.addIssue({ code: 'custom', message: 'Invalid original geometry' });
        continue;
      }
      const parent = artifacts.find((parent) => parent.id === visual.parentId);
      if (
        !parent?.visual ||
        parent.visual.role !== 'original' ||
        parent.sha256 !== visual.parentSha256 ||
        !visual.bounds
      ) {
        context.addIssue({ code: 'custom', message: 'Missing original parent' });
        continue;
      }
      const [x, y, w, h] = visual.bounds;
      if (
        x + w > parent.visual.dimensions[0] ||
        y + h > parent.visual.dimensions[1] ||
        visual.dimensions[0] !== w ||
        visual.dimensions[1] !== h ||
        visual.caseId !== parent.visual.caseId ||
        JSON.stringify(visual.viewport) !== JSON.stringify(parent.visual.viewport) ||
        visual.scaleLabelPercent !== parent.visual.scaleLabelPercent ||
        JSON.stringify(visual.assertions) !== JSON.stringify(parent.visual.assertions) ||
        visual.assertions.some(
          (assertion) =>
            visual.assertionIds.includes(assertion.id) &&
            (assertion.region[0] < x ||
              assertion.region[1] < y ||
              assertion.region[0] + assertion.region[2] > x + w ||
              assertion.region[1] + assertion.region[3] > y + h),
        )
      )
        context.addIssue({ code: 'custom', message: 'Invalid crop provenance or coverage' });
    }
  });

/** Findings are a closed redacted format, never arbitrary log/JSON content. */
export const redactedFindingsSchema = z
  .object({
    version: z.literal(1),
    findings: z
      .array(
        z
          .object({
            assertionId: id,
            result: z.enum(['pass', 'defect', 'unresolved']),
            code: z.enum(['observed', 'missingEvidence', 'renderingDefect', 'ambiguous']),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();
