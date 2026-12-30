/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  defaultGitCommitSettings,
  gitCommitState,
  type GitCommitState,
  type GitRouteChange,
  type GitCommitSettings,
} from '../../../shared/contracts/git-commit.js';
import { readHostConfigFile, updateHostConfigFile } from './host-config-file.js';

function parse(saved: unknown): GitCommitState {
  return saved === undefined ? defaultGitCommitSettings : gitCommitState.parse(saved);
}

export function gitSettingsStore(home: string) {
  async function change(update: (current: GitCommitState) => GitCommitState) {
    let result: GitCommitState;
    await updateHostConfigFile(home, 'git', (saved) => {
      result = gitCommitState.parse(update(parse(saved)));
      return result;
    });
    return result!;
  }
  return {
    async read() {
      return parse(await readHostConfigFile(home, 'git'));
    },
    save(settings: GitCommitSettings) {
      return change(({ githubMethod, fingerprint }) => ({
        ...settings,
        ...(githubMethod &&
        (githubMethod !== 'github-app' ||
          !settings.fingerprint ||
          settings.fingerprint === fingerprint)
          ? { githubMethod }
          : {}),
      }));
    },
    selectRoute(input: GitRouteChange) {
      return change(({ name, email, fingerprint }) => {
        if (input.githubMethod === 'github-app' && (input.confirmUnsignedFor ?? '') !== fingerprint)
          throw new Error('SIGNING_CONFIRMATION_REQUIRED');
        return {
          name,
          email,
          fingerprint,
          ...(input.githubMethod ? { githubMethod: input.githubMethod } : {}),
        };
      });
    },
  };
}
