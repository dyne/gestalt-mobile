/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolvePolicyModel } from '../model-class.js';
import { z } from 'zod';
import { thinkingLevels } from './session-model-settings.js';
import { llmProviders, type LlmProvider } from './llm-provider.js';

/** Normal New session defaults, shared by the form and server preparation. */
export const newSessionFallback = {
  model: 'gpt-6.1-sol',
  reasoningEffort: 'medium',
  sandbox: 'workspace-git',
  approvalPolicy: 'never',
} as const;

export function defaultProviderModel(provider: LlmProvider, models: readonly string[]): string {
  if (provider === 'codex') {
    const latest = resolvePolicyModel(
      'sol',
      models.map((id) => ({ id })),
    );
    return latest?.id ?? models[0] ?? newSessionFallback.model;
  }
  return models[0] ?? '';
}

export const sessionDefaultsSchema = z
  .object({
    workspaceId: z.string().max(4096),
    skillProfile: z.string().max(256),
    provider: z.enum(llmProviders),
    model: z.string().min(1).max(256),
    reasoningEffort: z.enum(thinkingLevels).default(newSessionFallback.reasoningEffort),
    // Accept saved settings from older clients and discard their executor pins.
    executorModel: z.unknown().optional(),
    executorReasoningEffort: z.unknown().optional(),
    sandbox: z.enum(['workspace-git', 'workspace-write', 'read-only', 'danger-full-access']),
    approvalPolicy: z.enum(['untrusted', 'on-request', 'never']),
  })
  .strict()
  .transform((settings): Omit<typeof settings, 'executorModel' | 'executorReasoningEffort'> => {
    delete settings.executorModel;
    delete settings.executorReasoningEffort;
    return settings;
  });

export type SessionDefaults = z.infer<typeof sessionDefaultsSchema>;

/** Saved provider-specific models never cross providers. Explicit saved models are not substituted. */
export function resolveNewSessionDefaults(
  saved: SessionDefaults | null | undefined,
  provider: LlmProvider,
  models: readonly string[],
): SessionDefaults {
  return {
    workspaceId: saved?.workspaceId ?? '',
    skillProfile: saved?.skillProfile ?? '',
    provider,
    model: saved?.provider === provider ? saved.model : defaultProviderModel(provider, models),
    reasoningEffort: saved?.reasoningEffort ?? newSessionFallback.reasoningEffort,
    sandbox: saved?.sandbox ?? newSessionFallback.sandbox,
    approvalPolicy: saved?.approvalPolicy ?? newSessionFallback.approvalPolicy,
  };
}

export interface SessionDefaultsStore {
  read(): Promise<SessionDefaults | null>;
  save(defaults: SessionDefaults): Promise<void>;
}
