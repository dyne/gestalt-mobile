/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test, type Page } from '@playwright/test';
import type { HttpProxySnapshot } from '../../src/shared/contracts/http-proxy.js';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { mockHostStatus } from './host-status-fixture.js';
import {
  emptyHttpProxySettings,
  httpProxySettingsRoute,
  mockStartupSettings,
} from './startup-settings-fixture.js';

async function setup(page: Page) {
  await mockAuthenticatedStatus(page);
  await new ChatRelayFixture(page).install([]);
  await mockHostStatus(page);
  await mockStartupSettings(page);
}

async function openConfiguration(page: Page) {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  await dialog.getByRole('tab', { name: 'Advanced', exact: true }).click();
  return dialog;
}

test('adds, replaces and clears a next-start proxy, with retryable failures and a blank draft on reopen', async ({
  page,
}) => {
  await setup(page);
  let snapshot: HttpProxySnapshot = {
    ...emptyHttpProxySettings,
    active: { source: 'environment' },
    inheritsProxy: true,
  };
  let failSave = false;
  const submitted: (string | null)[] = [];
  await page.route(httpProxySettingsRoute, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: snapshot });
    const { url } = route.request().postDataJSON() as { url: string | null };
    submitted.push(url);
    if (url === 'proxy.invalid:8080')
      return route.fulfill({ status: 400, json: { code: 'INVALID_HTTP_PROXY' } });
    if (failSave) return route.fulfill({ status: 500, json: { code: 'HTTP_PROXY_SAVE_FAILED' } });
    snapshot = {
      ...snapshot,
      saved: url ? { address: url, authenticated: false } : null,
      pending: url !== null,
    };
    return route.fulfill({ json: snapshot });
  });

  await page.goto('/');
  const dialog = await openConfiguration(page);
  const settings = dialog.getByRole('region', { name: 'HTTP proxy' });
  const input = settings.getByRole('textbox', { name: 'Proxy URL' });
  const save = settings.getByRole('button', { name: 'Save proxy' });
  const clear = settings.getByRole('button', { name: 'Clear saved proxy' });
  await expect(settings.getByText('Inherited from the launch environment')).toBeVisible();
  await expect(settings.getByText('Use the launch environment')).toBeVisible();
  await expect(clear).toBeDisabled();

  await input.fill('proxy.invalid:8080');
  await save.click();
  const invalid = dialog
    .getByRole('alert')
    .filter({ hasText: 'Enter an absolute HTTP or HTTPS proxy URL' });
  await expect(invalid).toBeInViewport();
  await expect(input).toHaveValue('proxy.invalid:8080');
  await invalid.getByRole('button', { name: 'Dismiss error notification' }).click();

  const first = 'http://first.proxy.invalid:8080';
  const second = 'https://replacement.proxy.invalid:8443';
  await input.fill(first);
  await save.click();
  await expect(settings.getByText(first, { exact: true })).toBeVisible();
  await expect(settings.getByRole('status')).toHaveText(
    'Restart the relay to apply the saved change.',
  );
  await expect(input).toHaveValue('');
  await expect(save).toBeDisabled();

  failSave = true;
  await input.fill(second);
  await save.click();
  const failed = dialog
    .getByRole('alert')
    .filter({ hasText: 'The HTTP proxy change could not be saved.' });
  await expect(failed).toBeInViewport();
  await expect(settings.getByText(first, { exact: true })).toBeVisible();
  await expect(input).toHaveValue(second);
  await failed.getByRole('button', { name: 'Dismiss error notification' }).click();
  failSave = false;
  await save.click();
  await expect(settings.getByText(second, { exact: true })).toBeVisible();
  await expect(settings.getByText(first, { exact: true })).toHaveCount(0);

  await input.fill('https://unsaved.proxy.invalid:8443');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await openConfiguration(page);
  await expect(settings.getByText(second, { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(save).toBeDisabled();

  await clear.click();
  await expect(settings.getByText('Use the launch environment')).toBeVisible();
  await expect(clear).toBeDisabled();
  await expect(settings.getByText(second, { exact: true })).toHaveCount(0);
  expect(submitted).toEqual(['proxy.invalid:8080', first, second, second, null]);
});

for (const { width, height, text } of [
  { width: 390, height: 844, text: 200 },
  { width: 1280, height: 800, text: 100 },
]) {
  test(`shows a redacted pending proxy at ${width}×${height} and ${text}% text`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    const address =
      'https://relay-outbound-proxy-for-long-lived-engineering-environments.partner-network.example:8443';
    await page.route(httpProxySettingsRoute, (route) =>
      route.fulfill({
        json: {
          ...emptyHttpProxySettings,
          saved: { address, authenticated: true },
          pending: true,
        } satisfies HttpProxySnapshot,
      }),
    );
    await page.goto('/');
    await page.locator('html').evaluate((element, scale) => {
      element.style.fontSize = `${scale}%`;
    }, text);
    await expect(page.locator('html')).toHaveCSS('font-size', `${(16 * text) / 100}px`);
    const dialog = await openConfiguration(page);
    const settings = dialog.getByRole('region', { name: 'HTTP proxy' });
    const input = settings.getByRole('textbox', { name: 'Proxy URL' });
    await expect(settings.getByText('No proxy configured')).toBeVisible();
    await expect(settings.getByText('Credentials hidden')).toBeVisible();
    await expect(input).toHaveValue('');
    await expect(settings.getByRole('button', { name: 'Save proxy' })).toBeDisabled();
    await expect(settings.getByRole('button', { name: 'Clear saved proxy' })).toBeEnabled();

    await settings.evaluate((element) => {
      element.scrollIntoView({ block: 'start' });
    });
    const pending = settings.getByText(address, { exact: true });
    await expect(pending).toBeInViewport({ ratio: 1 });
    await expect(settings.getByText('Credentials hidden')).toBeInViewport({ ratio: 1 });
    await settings.getByRole('status').scrollIntoViewIfNeeded();
    await expect(settings.getByRole('status')).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
    expect(
      await pending.evaluate((element) => {
        const row = element.closest('dd')!;
        return row.scrollWidth <= row.clientWidth;
      }),
    ).toBe(true);
    expect(
      await dialog.locator('.configuration-content').evaluate((element) => {
        return element.scrollWidth <= element.clientWidth;
      }),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`proxy-pending-${width}x${height}-font${text}.png`),
    });
    if (text === 200) {
      const clear = settings.getByRole('button', { name: 'Clear saved proxy' });
      await clear.scrollIntoViewIfNeeded();
      await expect(clear).toBeInViewport({ ratio: 1 });
      await expect(input).toBeInViewport({ ratio: 1 });
      await expect(settings.getByRole('button', { name: 'Save proxy' })).toBeInViewport({
        ratio: 1,
      });
      await page.screenshot({
        path: testInfo.outputPath('proxy-controls-390x844-font200.png'),
      });
    }
  });
}
