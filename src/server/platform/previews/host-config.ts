/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { createPreviewConfig, type PreviewConfig } from '../../config.js';
import { initializeHostConfigFile, readHostConfigFile } from '../persistence/host-config-file.js';

const previewSettings = z.strictObject({
  relayOrigin: z.string(),
  origin: z.string(),
  gatewayPort: z.number().optional(),
  targetPort: z.number().optional(),
});
const previewFile = z.union([previewSettings, z.array(previewSettings)]);

export async function initializePreviewHostConfig(
  home: string,
  relayOrigin: string,
  preview: PreviewConfig,
): Promise<void> {
  await initializeHostConfigFile(home, 'preview', {
    relayOrigin,
    origin: preview.origin,
    gatewayPort: preview.port,
    targetPort: preview.targetPort,
  });
}

export async function readPreviewHostConfig(home: string, publicOrigin: string, relayPort: number) {
  const file = await readHostConfigFile(home, 'preview');
  if (file === undefined) return;
  const fileSettings = previewFile.parse(file);
  const entries = Array.isArray(fileSettings) ? fileSettings : [fileSettings];
  const matching = entries.filter((entry) => entry.relayOrigin === publicOrigin);
  if (matching.length > 1) throw new Error('Duplicate relay origin in preview configuration');
  const [settings] = matching;
  if (settings) return createPreviewConfig(settings, publicOrigin, relayPort, true);
}
