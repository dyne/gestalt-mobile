/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { CliUsageError, type OriginSettings } from '../../config.js';
import {
  initializeHostConfigFile,
  readHostConfigFile,
  updateHostConfigFile,
} from './host-config-file.js';

const originSettings = z.strictObject({
  origin: z.string().min(1).optional(),
  host: z.string().min(1).optional(),
  port: z.number().optional(),
  cwd: z.string().min(1).optional(),
  icon: z.string().min(1).optional(),
});

export async function readOriginHostConfig(home: string): Promise<OriginSettings | undefined> {
  try {
    const settings = await readHostConfigFile(home, 'origin');
    if (settings !== undefined) return originSettings.parse(settings);
  } catch (cause) {
    throw new CliUsageError('Unable to read ~/.codex-gestalt/gestalt-mobile/origin.json', {
      cause,
    });
  }
}

export async function initializeOriginHostConfig(
  home: string,
  settings: OriginSettings,
): Promise<void> {
  await initializeHostConfigFile(home, 'origin', settings);
}

export async function saveOriginWorkspaceRoot(
  home: string,
  cwd: string,
  initialDefaults?: OriginSettings,
): Promise<void> {
  await updateHostConfigFile(home, 'origin', (settings) => ({
    ...(settings === undefined ? initialDefaults : originSettings.parse(settings)),
    cwd,
  }));
}
