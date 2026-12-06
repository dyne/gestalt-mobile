/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const modelClasses = ['luna', 'terra', 'sol', 'astra'];
const releases = new Intl.Collator('en', { numeric: true });

export function resolvePolicyModel<T extends { id: string }>(
  selector: string,
  models: readonly T[],
) {
  if (!modelClasses.includes(selector)) return models.find((entry) => entry.id === selector);
  let latest: T | undefined;
  let latestVersion = '';
  for (const entry of models) {
    const match = /^gpt-(\d+(?:\.\d+)*)-(luna|terra|sol|astra)$/.exec(entry.id);
    if (match && match[2] === selector && releases.compare(match[1], latestVersion) > 0) {
      latest = entry;
      latestVersion = match[1];
    }
  }
  return latest;
}
