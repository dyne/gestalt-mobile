/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { CliUsageError, type OriginSettings } from '../../config.js';
import { normalizeHttpProxy } from '../../features/configuration/http-proxy/use-case.js';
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
  httpProxy: z
    .string()
    .transform((value, context) => {
      const url = normalizeHttpProxy(value);
      if (url !== null) return url;
      context.addIssue({ code: 'custom', message: 'Invalid HTTP proxy setting' });
      return z.NEVER;
    })
    .optional(),
});

export async function readOriginHostConfig(home: string): Promise<OriginSettings | undefined> {
  try {
    const settings = await readHostConfigFile(home, 'origin');
    if (settings !== undefined) return originSettings.parse(settings);
  } catch {
    // JSON/parser errors can quote text from the private configuration.
    throw new CliUsageError('Unable to read ~/.codex-gestalt/gestalt-mobile/origin.json');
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

export async function saveOriginHttpProxy(
  home: string,
  address: string | null,
  initialDefaults?: OriginSettings,
): Promise<void> {
  await updateHostConfigFile(home, 'origin', (settings) => {
    const updated = {
      ...(settings === undefined ? initialDefaults : originSettings.parse(settings)),
    };
    if (address === null) delete updated.httpProxy;
    else updated.httpProxy = address;
    return updated;
  });
}
