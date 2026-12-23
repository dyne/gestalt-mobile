/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { GitCommitSettings } from '../../../shared/contracts/git-commit.js';

// Add process-scoped settings without overwriting existing Git configuration pairs.
export function commitEnvironment(
  { name, email, fingerprint }: GitCommitSettings,
  inherited: NodeJS.ProcessEnv,
): Record<string, string> {
  if (!name) return {};
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  let index = Number(inherited.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(index) || index < 0 || index > 10000)
    throw new Error('Invalid inherited Git configuration');
  const config: Record<string, string> = { 'commit.gpgSign': String(Boolean(fingerprint)) };
  if (fingerprint)
    Object.assign(config, { 'gpg.format': 'openpgp', 'user.signingKey': fingerprint });
  for (const [key, value] of Object.entries(config)) {
    env['GIT_CONFIG_KEY_' + index] = key;
    env['GIT_CONFIG_VALUE_' + index++] = value;
  }
  env.GIT_CONFIG_COUNT = String(index);
  return env;
}
