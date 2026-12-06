/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Page } from '@playwright/test';
import type { HostStatusSnapshot } from '../../src/shared/contracts/host-status.js';

export const hostStatusRoute = '**/api/configuration/host-status';
const gib = 1024 ** 3;
export const hostStatusSample: HostStatusSnapshot = {
  observedAt: '2026-12-06T12:00:00.000Z',
  storage: {
    data: {
      path: '/var/lib/gestalt-mobile/relay-data',
      availableBytes: 120 * gib,
      totalBytes: 480 * gib,
      percentFree: 25,
    },
    workspace: {
      path: '/srv/workspaces/development',
      availableBytes: 384 * gib,
      totalBytes: 768 * gib,
      percentFree: 50,
    },
  },
  load: { oneMinute: 0, fiveMinutes: 0.42, fifteenMinutes: null },
  logicalCpuCount: 8,
};

export async function mockHostStatus(page: Page): Promise<void> {
  await page.route(hostStatusRoute, (route) => route.fulfill({ json: hostStatusSample }));
}
