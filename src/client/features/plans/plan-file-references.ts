/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import type { PlanState } from './plan-controller.js';
import type { WorkspaceOrgPreview } from '../sessions/relay-client.js';
import { parsePlanInline } from './plan-inline.js';

export function planFileReferences(state: PlanState | WorkspaceOrgPreview | null): string[] {
  const paths = new Set<string>();
  const collect = (text: string) => {
    for (const part of parsePlanInline(text)) {
      if (part.kind === 'file') paths.add(part.path);
    }
  };
  if (state?.kind === 'org-source') collect(state.source);
  else if (state && 'plan' in state && state.plan) {
    const pending = [...state.plan.steps];
    while (pending.length) {
      const step = pending.pop()!;
      Object.values(step.description).forEach((value) => {
        if (value) collect(value);
      });
      pending.push(...step.children);
    }
  }
  return [...paths];
}
