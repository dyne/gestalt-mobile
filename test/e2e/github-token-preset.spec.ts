/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { mockHostStatus } from './host-status-fixture.js';
import { mockStartupSettings } from './startup-settings-fixture.js';
import { screenshotPath } from './screenshot-path.js';

async function open(page: Page) {
  await page.route('**/api/configuration/github-accounts', (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.route('**/api/configuration/git-commit', (route) =>
    route.fulfill({ json: { name: '', email: '', fingerprint: '', githubMethod: 'gh' } }),
  );
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await mockHostStatus(page);
  await new ChatRelayFixture(page).install([]);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  await dialog.getByRole('tab', { name: 'GitHub accounts', exact: true }).click();
  return dialog;
}

for (const viewport of [
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const scale of [100, 200]) {
    test(`github-controls-1 editor ${viewport.width}x${viewport.height} font ${scale}`, async ({
      page,
    }, info) => {
      await page.setViewportSize(viewport);
      const dialog = await open(page);
      await page.locator('html').evaluate((el, value) => {
        el.style.fontSize = `${value}%`;
      }, scale);
      await dialog.getByLabel('Resource owner', { exact: true }).fill('dyne');
      await dialog.getByLabel('Token name', { exact: true }).fill('Public & café + #42');
      await expect(dialog.getByRole('link', { name: 'Generate token on GitHub' })).toHaveAttribute(
        'href',
        /metadata=read/,
      );
      await dialog.getByLabel('Permission preset', { exact: true }).selectOption('full');
      await expect(dialog.getByLabel('Actions', { exact: true })).toHaveValue('write');
      await expect(
        dialog.getByRole('link', { name: 'Generate token on GitHub' }),
      ).not.toHaveAttribute('href', /administration/);
      await dialog.getByLabel('Request Pages create or update configuration').check();
      await expect(dialog.getByRole('button', { name: 'Generate token on GitHub' })).toBeDisabled();
      await dialog.getByLabel('Pages configuration repository (owner/name)').fill('dyne/one');
      await dialog.getByLabel('I accept Administration write for this one repository').check();
      const link = dialog.getByRole('link', { name: 'Generate token on GitHub' });
      const url = new URL((await link.getAttribute('href'))!);
      expect(url.origin).toBe('https://github.com');
      expect(url.searchParams.get('name')).toBe('Public & café + #42');
      expect(url.searchParams.get('administration')).toBe('write');
      expect(url.searchParams.has('repositories')).toBe(false);
      expect(url.searchParams.has('checks')).toBe(false);
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(dialog.getByText('Requested permissions · not verified')).toBeVisible();
      await expect(dialog.getByLabel('Pages builds and deployments', { exact: true })).toHaveValue(
        'write',
      );
      await expect(
        dialog.getByLabel('Pages builds and deployments', { exact: true }),
      ).toBeDisabled();
      const controls = dialog
        .locator('.token-preset')
        .locator('input:not(:disabled), textarea, select:not(:disabled), a');
      // Traverse native keyboard order, retaining the assertions for every enabled control.
      await page.keyboard.press('Tab');
      await controls.first().focus();
      for (const control of await controls.all()) {
        await expect(control).toBeFocused();
        await expect(control).toBeInViewport({ ratio: 1 });
        const geometry = () =>
          control.evaluate((el) => {
            const box = el.getBoundingClientRect();
            const content = el.closest('.configuration-content')!.getBoundingClientRect();
            const css = getComputedStyle(el);
            const outline =
              Number.parseFloat(css.outlineWidth) + Number.parseFloat(css.outlineOffset);
            return {
              id: el.id || el.textContent,
              box: box.toJSON(),
              content: content.toJSON(),
              focused: document.activeElement === el,
              outline: css.outlineStyle,
              visible:
                box.left - outline >= content.left &&
                box.right + outline <= content.right &&
                box.top - outline >= content.top &&
                box.bottom + outline <= content.bottom &&
                css.outlineStyle !== 'none',
            };
          });
        await expect.poll(async () => (await geometry()).visible).toBe(true);
        await info.attach(
          `focus-${(await control.getAttribute('id')) || (await control.textContent())}`,
          {
            body: JSON.stringify(await geometry()),
            contentType: 'application/json',
          },
        );
        await page.keyboard.press('Tab');
      }
      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await dialog.getByLabel('Token name', { exact: true }).focus();
      await page.screenshot({
        path: screenshotPath(
          `github-controls-1-${viewport.width}x${viewport.height}-${scale}-name-focus.png`,
        ),
      });
      await link.focus();
      await expect(link).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: screenshotPath(
          `github-controls-1-${viewport.width}x${viewport.height}-${scale}-generate-focus.png`,
        ),
      });
      expect(
        await dialog
          .locator('.configuration-content')
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    });
  }
}

test('github-controls-1 custom expiry, selected reads and elevated consent reset', async ({
  page,
}) => {
  const dialog = await open(page);
  await dialog.getByLabel('Resource owner', { exact: true }).fill('dyne');
  await dialog.getByLabel('Actions', { exact: true }).selectOption('read');
  await dialog.getByLabel('Expiry', { exact: true }).selectOption('custom');
  const days = dialog.getByLabel('Custom expiry in days');
  await days.fill('367');
  await expect(dialog.getByRole('button', { name: 'Generate token on GitHub' })).toBeDisabled();
  await days.fill('7');
  const link = dialog.getByRole('link', { name: 'Generate token on GitHub' });
  await expect(link).toHaveAttribute('href', /expires_in=7/);
  await expect(link).toHaveAttribute('href', /actions=read/);
  await expect(link).not.toHaveAttribute('href', /contents=/);
  await dialog.getByLabel('Request Pages create or update configuration').check();
  await dialog.getByLabel('Pages configuration repository (owner/name)').fill('dyne/one');
  await dialog.getByLabel('I accept Administration write for this one repository').check();
  await expect(link).toHaveAttribute('href', /administration=write/);
  await expect(dialog.getByLabel('Pages builds and deployments', { exact: true })).toHaveValue(
    'write',
  );
  await dialog.getByLabel('Permission preset', { exact: true }).selectOption('inspection');
  await expect(dialog.getByLabel('Request Pages create or update configuration')).not.toBeChecked();
  await expect(link).not.toHaveAttribute('href', /administration=/);
  await expect(dialog.getByLabel('Pages builds and deployments', { exact: true })).toHaveValue(
    'none',
  );
  await dialog.getByLabel('Request Pages create or update configuration').check();
  await dialog.getByLabel('Pages configuration repository (owner/name)').fill('dyne/one');
  await dialog.getByLabel('I accept Administration write for this one repository').check();
  await dialog.getByLabel('Resource owner', { exact: true }).fill('other');
  await expect(
    dialog.getByLabel('I accept Administration write for this one repository'),
  ).not.toBeChecked();
  await expect(dialog.getByLabel('Pages configuration repository (owner/name)')).toHaveValue('');
  await expect(dialog.getByRole('button', { name: 'Generate token on GitHub' })).toBeDisabled();
  await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  await dialog.getByRole('tab', { name: 'GitHub accounts', exact: true }).click();
  await expect(dialog.getByLabel('Resource owner', { exact: true })).toHaveValue('');
});
