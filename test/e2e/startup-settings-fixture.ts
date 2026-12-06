/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Page } from '@playwright/test';
import type { StartupSettingsSnapshot } from '../../src/shared/contracts/startup-settings.js';

const projectPath =
  '/srv/mobile/workspaces/research-and-prototyping/quarterly-delivery/partner-environments';
export const startupSettingsRoute = '**/api/configuration/startup-settings';
export const startupSettingsSample = {
  effectiveRoot: projectPath + '/current-primary',
  savedRoot: projectPath + '/primary-next-launch',
  cwdOverride: projectPath + '/current-primary',
  effectiveDataDir:
    '/var/lib/gestalt-mobile/relay-data/engineering-production/rolling-archive/desktop-and-mobile-sessions',
} satisfies StartupSettingsSnapshot;

export async function mockStartupSettings(page: Page): Promise<void> {
  await page.route(startupSettingsRoute, (route) => route.fulfill({ json: startupSettingsSample }));
}
