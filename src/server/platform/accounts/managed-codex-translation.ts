/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Representation-only normalization for M's published bounded managed view.
 * Config, skills policy, dynamic tools and unsupported methods are never removed.
 */
export function managedCodexRequest(method: string, value: unknown): unknown {
  if (
    method === 'initialize' &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).capabilities === null
  )
    return { ...value, capabilities: {} };
  return value;
}

export function managedCodexResult(method: string, value: unknown): unknown {
  if (method !== 'skills/list' || !value || typeof value !== 'object' || Array.isArray(value))
    return value;
  const result = value as Record<string, unknown>;
  if (!Array.isArray(result.data)) return value;
  return {
    ...result,
    data: result.data.map((group) =>
      group && typeof group === 'object' && !Array.isArray(group) && !Object.hasOwn(group, 'errors')
        ? { ...group, errors: [] }
        : group,
    ),
  };
}
