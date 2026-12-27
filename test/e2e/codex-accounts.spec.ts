/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Locator, type TestInfo } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { mockHostStatus } from './host-status-fixture.js';
import { mockStartupSettings } from './startup-settings-fixture.js';
import type {
  CodexAccountsSnapshot,
  AccountAction,
  AccountOperation,
} from '../../src/shared/contracts/codex-accounts.js';

const endpoint = '**/api/configuration/codex-accounts';
const operationRef = '00000000-0000-4000-8000-000000000001';
const sample = (): CodexAccountsSnapshot => ({
  available: true,
  defaultAccountRef: 'a',
  accounts: [
    {
      accountRef: 'a',
      label: 'Work account with a long descriptive label',
      status: 'active',
      activeSessions: 2,
      reading: {
        accountRef: 'a',
        status: 'active',
        plan: 'plus',
        primary: { usedPercent: 70, windowDurationMins: 300, resetsAt: 1893456000 },
        secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1893542400 },
        freshness: 'current',
        observedAt: 1893440000000,
      },
    },
    {
      accountRef: 'b',
      label: 'Personal account',
      status: 'reauthentication-required',
      activeSessions: 1,
      reading: {
        accountRef: 'b',
        status: 'reauthentication-required',
        plan: null,
        primary: null,
        secondary: null,
        freshness: 'unknown',
        observedAt: null,
      },
    },
  ],
});
async function setup(page: Page) {
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await mockHostStatus(page);
  await new ChatRelayFixture(page).install([]);
  const state = {
    snapshot: sample(),
    offline: false,
    hold: false,
    cancelled: 0,
    cancelledRefs: [] as string[],
    nextOperation: 1,
    actions: [] as AccountAction[],
    operation: { operationRef, state: 'completed', code: null } as AccountOperation,
  };
  await page.route(endpoint, async (route) => {
    if (state.offline) return route.fulfill({ status: 503, json: { code: 'ACCOUNT_UNAVAILABLE' } });
    if (route.request().method() === 'GET') return route.fulfill({ json: state.snapshot });
    const action = route.request().postDataJSON() as AccountAction;
    state.actions.push(action);
    if (!state.hold) {
      if (action.action === 'default') state.snapshot.defaultAccountRef = action.accountRef;
      if (action.action === 'rename')
        state.snapshot.accounts.find((account) => account.accountRef === action.accountRef)!.label =
          action.label;
      if (action.action === 'remove') {
        state.snapshot.accounts = state.snapshot.accounts.filter(
          (account) => account.accountRef !== action.accountRef,
        );
        if (state.snapshot.defaultAccountRef === action.accountRef)
          state.snapshot.defaultAccountRef = null;
      }
    }
    state.operation = {
      operationRef: `00000000-0000-4000-8000-${String(state.nextOperation++).padStart(12, '0')}`,
      state: state.hold ? 'pending' : 'completed',
      code: null,
    };
    return route.fulfill({ status: 202, json: state.operation });
  });
  await page.route(`${endpoint}/operations/*`, async (route) => {
    if (route.request().method() === 'DELETE') {
      state.cancelled++;
      state.cancelledRefs.push(route.request().url().split('/').at(-1)!);
      state.operation = {
        operationRef: state.operation.operationRef,
        state: 'failed',
        code: 'AUTH_CANCELLED',
      };
    }
    return route.fulfill({ json: state.operation });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration', exact: true });
  await dialog.getByRole('tab', { name: 'Codex accounts', exact: true }).click();
  await expect(
    dialog.getByText('Work account with a long descriptive label — Default', { exact: true }),
  ).toBeVisible();
  return { state, dialog, panel: dialog.getByRole('region', { name: 'Manage Codex accounts' }) };
}

async function capture(page: Page, dialog: Locator, target: Locator, info: TestInfo, name: string) {
  await expect(target).toBeEnabled();
  await page.keyboard.press('Tab');
  await target.focus();
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({
    ratio: 1,
  });
  const measurement = await target.evaluate((element) => {
    const content = element.closest('.configuration-content')!;
    const rect = element.getBoundingClientRect();
    const clip = content.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      focused: element === document.activeElement,
      focusVisible: element.matches(':focus-visible'),
      outline: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      bounds: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      clip: { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom },
      horizontalOverflow: content.scrollWidth > content.clientWidth,
      documentOverflow: document.documentElement.scrollWidth > innerWidth,
      textScale: getComputedStyle(document.documentElement).fontSize,
    };
  });
  expect(measurement.horizontalOverflow).toBe(false);
  expect(measurement.documentOverflow).toBe(false);
  expect(measurement.focusVisible).toBe(true);
  expect(measurement.outline).not.toBe('none');
  expect(parseFloat(measurement.outlineWidth)).toBeGreaterThan(0);
  expect(measurement.bounds.left).toBeGreaterThanOrEqual(measurement.clip.left);
  expect(measurement.bounds.right).toBeLessThanOrEqual(measurement.clip.right);
  expect(measurement.bounds.top).toBeGreaterThanOrEqual(measurement.clip.top);
  expect(measurement.bounds.bottom).toBeLessThanOrEqual(measurement.clip.bottom);
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
  await writeFile(info.outputPath(`${name}.json`), JSON.stringify(measurement, null, 2));
}

for (const { width, height } of [
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const fontScale of [100, 200])
    test(`codex-controls-1 panel ${width}×${height} font ${fontScale}%`, async ({ page }, info) => {
      await page.setViewportSize({ width, height });
      const { state, dialog, panel } = await setup(page);
      await page.locator('html').evaluate((element, scale) => {
        element.style.fontSize = `${scale}%`;
      }, fontScale);
      await expect(panel.getByText('2 active sessions.', { exact: false })).toBeVisible();
      await expect(panel.getByText('Subscription: Unavailable.', { exact: true })).toBeVisible();
      await expect(panel.getByText(/Status: Sign in again/)).toBeVisible();
      await capture(
        page,
        dialog,
        panel.getByRole('button', { name: 'Refresh accounts', exact: true }),
        info,
        'overview',
      );
      const work = panel.getByRole('article', {
        name: 'Work account with a long descriptive label',
      });
      await work.getByRole('button', { name: 'Rename', exact: true }).click();
      await capture(page, dialog, work.getByLabel('New account name'), info, 'rename-focus');
      await work.getByRole('button', { name: 'Cancel rename', exact: true }).click();
      await work.getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(work.getByText(/can stop/)).toContainText('can stop 2 active sessions');
      await capture(
        page,
        dialog,
        work.getByRole('button', { name: 'Confirm removal' }),
        info,
        'removal-impact',
      );
      await work.getByRole('button', { name: 'Keep account', exact: true }).click();
      state.hold = true;
      await panel.getByLabel('Account name', { exact: true }).fill('New account');
      await panel.getByRole('button', { name: 'Add ChatGPT account' }).click();
      await expect(
        panel.getByText('Account action pending. Complete any sign-in on the trusted host.'),
      ).toBeVisible();
      await capture(
        page,
        dialog,
        panel.getByRole('button', { name: 'Cancel pending action' }),
        info,
        'pending-login',
      );
      await panel.getByRole('button', { name: 'Cancel pending action' }).click();
      await expect.poll(() => state.cancelled).toBe(1);
      await expect(
        panel.getByRole('button', { name: 'Refresh accounts', exact: true }),
      ).toBeEnabled();
      state.offline = true;
      await panel.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
      await expect(
        panel.getByText(
          'Account information is stale or unavailable. Refresh before making changes.',
        ),
      ).toBeVisible();
      await expect(work.getByRole('button', { name: 'Sign in', exact: true })).toBeDisabled();
      await capture(
        page,
        dialog,
        panel.getByRole('button', { name: 'Refresh accounts', exact: true }),
        info,
        'offline-stale',
      );
      state.offline = false;
      state.snapshot = { available: false, defaultAccountRef: null, accounts: [] };
      await panel.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
      await expect(
        panel.getByText(/Account management is not available in this relay/),
      ).toBeVisible();
      await capture(
        page,
        dialog,
        panel.getByRole('button', { name: 'Refresh accounts', exact: true }),
        info,
        'legacy-guidance',
      );
    });
}

test('renames, sets the actual default, confirms removal and cancels host sign-in on tab exit', async ({
  page,
}) => {
  const { state, dialog, panel } = await setup(page);
  const personal = panel.getByRole('article', { name: 'Personal account' });
  await personal
    .getByRole('button', { name: 'Make default' })
    .isDisabled()
    .then((disabled) => expect(disabled).toBe(true));
  await personal.getByRole('button', { name: 'Rename', exact: true }).click();
  await personal.getByLabel('New account name').fill('Personal renamed');
  await personal.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(panel.getByRole('article', { name: 'Personal renamed' })).toBeVisible();
  state.snapshot.accounts[1]!.status = 'active';
  state.snapshot.accounts[1]!.reading = null;
  await panel.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
  const renamed = panel.getByRole('article', { name: 'Personal renamed' });
  await expect(renamed.getByRole('button', { name: 'Make default' })).toBeEnabled();
  await renamed.getByRole('button', { name: 'Make default' }).click();
  await expect(panel.getByText('Personal renamed — Default', { exact: true })).toBeVisible();
  await renamed.getByRole('button', { name: 'Remove', exact: true }).click();
  expect(state.actions.filter((action) => action.action === 'remove')).toHaveLength(0);
  await renamed.getByRole('button', { name: 'Confirm removal' }).click();
  await expect(renamed).toHaveCount(0);
  await expect(panel.getByText('None selected', { exact: true })).toBeVisible();
  state.hold = true;
  await panel.getByRole('article').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Cancel pending action' })).toBeVisible();
  await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  await expect.poll(() => state.cancelled).toBe(1);
  await dialog.getByRole('tab', { name: 'Codex accounts', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Cancel pending action' })).toHaveCount(0);
  expect(state.actions).toEqual([
    { action: 'rename', accountRef: 'b', label: 'Personal renamed' },
    { action: 'default', accountRef: 'b' },
    { action: 'remove', accountRef: 'b', confirmed: true },
    { action: 'authenticate', accountRef: 'a' },
  ]);
});

test('old servers keep legacy guidance and malformed responses cannot become account controls', async ({
  page,
}) => {
  const { dialog, panel } = await setup(page);
  await page.route(endpoint, (route) => route.fulfill({ status: 404, json: {} }));
  await panel.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
  await expect(panel.getByText(/Account management is not available in this relay/)).toBeVisible();
  await page.route(endpoint, (route) =>
    route.fulfill({ json: { ...sample(), token: 'SYNTHETIC_SECRET_MARKER' } }),
  );
  await panel.getByRole('button', { name: 'Refresh accounts', exact: true }).click();
  await expect(panel.getByText(/Account information is stale or unavailable/)).toBeVisible();
  await expect(dialog).not.toContainText('SYNTHETIC_SECRET_MARKER');
  await expect(panel.getByRole('button', { name: 'Add ChatGPT account' })).toHaveCount(0);
});

test('a lost cancellation response leaves an explicit unknown outcome and a usable refresh action', async ({
  page,
}) => {
  const { state, panel } = await setup(page);
  state.hold = true;
  await panel
    .getByRole('article')
    .first()
    .getByRole('button', { name: 'Sign in', exact: true })
    .click();
  const cancel = panel.getByRole('button', { name: 'Cancel pending action' });
  await expect(cancel).toBeEnabled();
  await page.route(`${endpoint}/operations/*`, (route) => route.fulfill({ status: 503, json: {} }));
  await cancel.click();
  await expect(panel.getByText(/Account information is stale or unavailable/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Refresh accounts', exact: true })).toBeEnabled();
  await expect(
    page.getByText(
      'The account action outcome is unknown. Refresh accounts and check the trusted host before retrying.',
      { exact: true },
    ),
  ).toBeVisible();
});

for (const lateResult of ['pending', 'unavailable'] as const) {
  test(`fences a delayed ${lateResult} poll after cancellation and a subsequent action`, async ({
    page,
  }) => {
    const { state, panel, dialog } = await setup(page);
    await page.clock.install();
    state.hold = true;
    const release = Promise.withResolvers<void>();
    let oldPolls = 0;
    await page.route(`${endpoint}/operations/*`, async (route) => {
      if (route.request().method() !== 'GET' || !route.request().url().endsWith(operationRef))
        return route.fallback();
      oldPolls++;
      await release.promise;
      return route.fulfill(
        lateResult === 'pending'
          ? { json: { operationRef, state: 'pending', code: null } }
          : { status: 503, json: {} },
      );
    });
    try {
      const signIn = panel
        .getByRole('article')
        .first()
        .getByRole('button', { name: 'Sign in', exact: true });
      const cancel = panel.getByRole('button', { name: 'Cancel pending action' });
      const refresh = panel.getByRole('button', { name: 'Refresh accounts', exact: true });
      await signIn.click();
      await expect(cancel).toBeEnabled();
      await page.clock.runFor(600);
      await expect.poll(() => oldPolls).toBe(1);
      await cancel.click();
      await expect(refresh).toBeEnabled();
      expect(state.cancelledRefs).toEqual([operationRef]);
      await signIn.click();
      await expect(cancel).toBeEnabled();
      expect(state.actions).toHaveLength(2);
      const nextRef = state.operation.operationRef;
      expect(nextRef).not.toBe(operationRef);
      const arrived = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' && response.url().endsWith(operationRef),
      );
      release.resolve();
      await arrived;
      await page.clock.runFor(50);
      await expect(cancel).toBeEnabled();
      await cancel.click();
      await expect(refresh).toBeEnabled();
      expect(state.cancelledRefs).toEqual([operationRef, nextRef]);
      await page.clock.runFor(1100);
      expect(oldPolls).toBe(1);
      await expect(panel.getByText(/Account information is stale or unavailable/)).toHaveCount(0);
      await expect(cancel).toHaveCount(0);
    } finally {
      release.resolve();
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    }
  });
}

test('marks a completed change last-known and blocks mutations until its delayed refresh is validated', async ({
  page,
}) => {
  const { state, panel } = await setup(page);
  const release = Promise.withResolvers<void>();
  let reading = false;
  await page.route(endpoint, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    reading = true;
    await release.promise;
    return route.fulfill({ json: state.snapshot });
  });
  try {
    const old = panel.getByRole('article', { name: 'Work account with a long descriptive label' });
    await old.getByRole('button', { name: 'Rename', exact: true }).click();
    await old.getByLabel('New account name').fill('Revalidated account');
    await old.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect.poll(() => reading).toBe(true);
    state.snapshot.accounts[0]!.activeSessions = 0;
    await expect(panel.getByText(/last known/)).toBeVisible();
    await expect(panel.getByText('Refreshing accounts…', { exact: true })).toBeVisible();
    await expect(old.getByText('2 active sessions.', { exact: false })).toBeVisible();
    for (const name of ['Sign in', 'Rename', 'Remove'])
      await expect(old.getByRole('button', { name, exact: true })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Add ChatGPT account' })).toBeDisabled();
    expect(state.actions).toHaveLength(1);
    release.resolve();
    const fresh = panel.getByRole('article', { name: 'Revalidated account' });
    await expect(fresh.getByRole('button', { name: 'Remove', exact: true })).toBeEnabled();
    await expect(panel.getByText(/last known/)).toHaveCount(0);
    await fresh.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(fresh.getByText(/can stop/)).toContainText('can stop 0 active sessions');
    await fresh.getByRole('button', { name: 'Keep account', exact: true }).click();
    expect(state.actions).toEqual([
      { action: 'rename', accountRef: 'a', label: 'Revalidated account' },
    ]);
  } finally {
    release.resolve();
  }
});
