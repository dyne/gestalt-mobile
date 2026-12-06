/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { StartupSettingsSnapshot } from '../../../../shared/contracts/startup-settings.js';

type StartupSettingsStore = {
  readSavedRoot(): Promise<string | null>;
  validateRoot(candidate: string): Promise<string | null>;
  saveRoot(root: string): Promise<void>;
};

export function createStartupSettings(
  effective: Omit<StartupSettingsSnapshot, 'savedRoot'>,
  store: StartupSettingsStore,
) {
  return {
    async read(): Promise<StartupSettingsSnapshot> {
      return { ...effective, savedRoot: await store.readSavedRoot() };
    },
    async save(candidate: string): Promise<StartupSettingsSnapshot | null> {
      const root = await store.validateRoot(candidate);
      if (root === null) return null;
      await store.saveRoot(root);
      return { ...effective, savedRoot: root };
    },
  };
}

export type StartupSettings = ReturnType<typeof createStartupSettings>;
