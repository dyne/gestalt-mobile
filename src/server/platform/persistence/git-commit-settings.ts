/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  defaultGitCommitSettings,
  gitCommitSettings,
  type GitCommitSettings,
} from '../../../shared/contracts/git-commit.js';
import { readHostConfigFile, updateHostConfigFile } from './host-config-file.js';

export function gitSettingsStore(home: string) {
  return {
    async read() {
      const raw = await readHostConfigFile(home, 'git');
      return raw === undefined ? defaultGitCommitSettings : gitCommitSettings.parse(raw);
    },
    save(settings: GitCommitSettings) {
      return updateHostConfigFile(home, 'git', () => gitCommitSettings.parse(settings));
    },
  };
}
