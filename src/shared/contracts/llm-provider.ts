/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** LLM providers the relay can drive; each session belongs to exactly one. */
export const llmProviders = ['codex'] as const;
export type LlmProvider = (typeof llmProviders)[number];

export function isLlmProvider(value: unknown): value is LlmProvider {
  return llmProviders.some((provider) => provider === value);
}

/** Per-provider availability reported by bootstrap and health. */
export type ProviderAvailability = Record<LlmProvider, { available: boolean; version?: string }>;
