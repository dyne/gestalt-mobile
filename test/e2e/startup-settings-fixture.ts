/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Page } from '@playwright/test';
import type { HttpProxySnapshot } from '../../src/shared/contracts/http-proxy.js';
import type { StartupSettingsSnapshot } from '../../src/shared/contracts/startup-settings.js';

const projectPath =
  '/srv/mobile/workspaces/research-and-prototyping/quarterly-delivery/partner-environments';
export const startupSettingsRoute = '**/api/configuration/startup-settings';
export const httpProxySettingsRoute = '**/api/configuration/http-proxy';
export const startupSettingsSample = {
  effectiveRoot: projectPath + '/current-primary',
  savedRoot: projectPath + '/primary-next-launch',
  cwdOverride: projectPath + '/current-primary',
  effectiveDataDir:
    '/var/lib/gestalt-mobile/relay-data/engineering-production/rolling-archive/desktop-and-mobile-sessions',
} satisfies StartupSettingsSnapshot;

export const emptyHttpProxySettings = {
  active: { source: 'none' },
  saved: null,
  pending: false,
  inheritsProxy: false,
} satisfies HttpProxySnapshot;

export async function mockStartupSettings(page: Page): Promise<void> {
  await page.route('**/api/configuration/org-plan-models', (route) =>
    route.fulfill({
      json: { defaults: {}, models: [{ id: 'fixture-model', reasoningEfforts: ['medium'] }] },
    }),
  );
  let goalEnabled = false;
  await page.route('**/api/configuration/goal-supervision', (route) => {
    if (route.request().method() === 'PUT') goalEnabled = route.request().postDataJSON().enabled;
    return route.fulfill({ json: { enabled: goalEnabled } });
  });
  await page.route(startupSettingsRoute, (route) => route.fulfill({ json: startupSettingsSample }));
  await page.route(httpProxySettingsRoute, (route) =>
    route.fulfill({ json: emptyHttpProxySettings }),
  );
}
