/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';
import { hostStatusRoute, hostStatusSample, mockHostStatus } from './host-status-fixture.js';
import { mockStartupSettings, startupSettingsSample } from './startup-settings-fixture.js';

test('opens Configuration only from Menu and restores focus after Escape or Close', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedStatus(page);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({ json: { workspaces: [], profiles: [], sessions: [] } }),
  );
  await page.route('**/api/skill-profiles', (route) => route.fulfill({ json: { profiles: [] } }));
  await page.goto('/');
  await expect(page.locator('html')).toHaveCSS('font-size', '16px');
  const trigger = page.getByRole('button', { name: 'Open menu', exact: true });
  const menu = page.getByRole('region', { name: 'Menu', exact: true });
  const entry = page.getByRole('button', { name: 'Configuration', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Configuration', exact: true });
  const primary = page.getByRole('navigation', { name: 'Primary' });
  await expect(entry).toHaveCount(0);
  await expect(primary.getByRole('button')).toHaveText(['Sessions', 'Git', 'Chat', 'Plan']);

  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('heading', { name: 'Menu' })).toBeVisible();
  await expect(entry).toHaveCount(1);
  await expect(menu.getByLabel('Appearance')).toHaveCount(0);
  await expect(menu.getByRole('button', { name: 'Configuration', exact: true })).toBeVisible();
  for (const name of ['Notifications', 'Scratchpad', 'Clean TMP', 'Upgrade', 'Quit'])
    await expect(menu.getByRole('button', { name, exact: true })).toBeInViewport();
  await page.keyboard.press('Tab');
  await expect(entry).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('menu-390x844-font100.png') });

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(entry).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await entry.click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(primary.getByRole('button')).toHaveText(['Sessions', 'Git', 'Chat', 'Plan']);
});

for (const { width, height, fontScale } of [
  { width: 390, height: 844, fontScale: 100 },
  { width: 1280, height: 800, fontScale: 100 },
  { width: 390, height: 844, fontScale: 200 },
]) {
  test(`Configuration fits ${width}×${height} at ${fontScale}% text`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height });
    await mockAuthenticatedStatus(page);
    await mockHostStatus(page);
    await mockStartupSettings(page);
    await new ChatRelayFixture(page).install([]);
    await page.goto('/');
    await page.locator('html').evaluate((element, scale) => {
      element.style.fontSize = `${scale}%`;
    }, fontScale);
    await expect(page.locator('html')).toHaveCSS('font-size', `${(16 * fontScale) / 100}px`);
    await page.getByRole('button', { name: 'Open menu' }).click();
    await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Configuration' });
    const host = dialog.getByRole('region', { name: 'Host status' });
    const settings = dialog.getByRole('region', { name: 'Settings' });
    const workspaceRoot = settings.getByRole('region', { name: 'Workspace root' });
    const dataMeter = host.getByRole('meter', { name: 'Free space on Relay data' });
    const workspaceMeter = host.getByRole('meter', { name: 'Free space on Workspace' });
    await expect(dataMeter).toHaveAttribute('value', '25');
    await expect(dataMeter).toHaveAttribute('aria-valuetext', '25% free');
    await expect(workspaceMeter).toHaveAttribute('value', '50');
    await expect(workspaceMeter).toHaveAttribute('aria-valuetext', '50% free');
    await expect(settings.getByLabel('Appearance')).toBeInViewport({ ratio: 1 });
    const goal = settings.getByRole('checkbox', { name: /Use Codex goals/ });
    await expect(goal).toBeInViewport({ ratio: 1 });
    const goalBox = (await goal.boundingBox())!;
    expect(goalBox.width).toBe(goalBox.height);
    expect(goalBox.width).toBeLessThanOrEqual(40);
    expect((await goal.locator('..').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (width === 1280) {
      expect((await host.boundingBox())!.x).toBeGreaterThan((await settings.boundingBox())!.x);
      await expect(dataMeter).toBeInViewport();
    } else {
      expect((await host.boundingBox())!.y).toBeGreaterThan((await settings.boundingBox())!.y);
    }
    await page.screenshot({
      path: testInfo.outputPath(`configuration-${width}x${height}-font${fontScale}.png`),
    });
    await host.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    for (const text of ['25% free', '120 GiB', '480 GiB', hostStatusSample.storage.data.path])
      await expect(host.getByText(text, { exact: true })).toBeInViewport();
    if (fontScale === 200) {
      await host.getByRole('heading', { name: 'Workspace' }).evaluate((element) => {
        element.scrollIntoView({ block: 'start' });
      });
      await page.screenshot({
        path: testInfo.outputPath('configuration-390x844-font200-scrolled.png'),
      });
    }
    for (const text of [
      '50% free',
      '384 GiB',
      '768 GiB',
      hostStatusSample.storage.workspace!.path,
      'Unavailable',
      'Logical CPUs',
      '0',
    ])
      await expect(host.getByText(text, { exact: true })).toBeInViewport();
    await expect(host.locator('time')).toHaveAttribute('datetime', hostStatusSample.observedAt);
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
    await expect(dialog.getByRole('tablist')).toHaveCount(0);
    const box = (await dialog.boundingBox())!;
    if (width === 390) expect(box).toEqual({ x: 0, y: 0, width, height });
    else {
      expect(box.x).toBeGreaterThan(0);
      expect(box.y).toBeGreaterThan(0);
      expect(box.x + box.width).toBeLessThan(width);
      expect(box.y + box.height).toBeLessThan(height);
    }
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    const content = dialog.locator('.configuration-content');
    expect(await content.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await settings.getByLabel('Appearance').scrollIntoViewIfNeeded();
    await expect(settings.getByLabel('Appearance')).toBeInViewport();
    const current = settings.getByText(startupSettingsSample.effectiveRoot, { exact: true });
    const pending = settings.getByText(startupSettingsSample.savedRoot, { exact: true });
    const override = settings.getByText(/This launch uses/);
    const data = settings.getByText(startupSettingsSample.effectiveDataDir, { exact: true });
    await expect(current).toBeVisible();
    const settingsStart =
      fontScale === 200
        ? workspaceRoot.getByText('Current', { exact: true })
        : settings.getByRole('heading', { name: 'Workspace root' });
    await settingsStart.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    for (const reading of [current, pending]) await expect(reading).toBeInViewport({ ratio: 1 });
    if (fontScale === 100) await expect(override).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: testInfo.outputPath(`startup-settings-${width}x${height}-font${fontScale}.png`),
    });
    if (fontScale === 200) {
      await override.evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await expect(override).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: testInfo.outputPath('startup-settings-390x844-font200-override.png'),
      });
    }
    await data.scrollIntoViewIfNeeded();
    await expect(data).toBeInViewport();
    await expect(settings.getByRole('button', { name: 'Copy data directory' })).toBeInViewport();
    for (const path of [current, pending, data]) {
      expect(
        await path.evaluate((element) => {
          const container = element.closest('dd, p')!;
          return container.scrollWidth <= container.clientWidth;
        }),
      ).toBe(true);
    }
    const textarea = settings.getByRole('textbox', { name: 'Startup default' });
    await expect(textarea).toHaveValue(startupSettingsSample.savedRoot);
    expect(await textarea.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    if (fontScale === 200) {
      await page.screenshot({
        path: testInfo.outputPath('startup-settings-390x844-font200-scrolled.png'),
      });
    }
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
  });
}

test('Configuration contains keyboard focus and preserves active chat, scroll and Appearance', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedStatus(page);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'configuration-session',
      state: 'ready',
      threadId: 'configuration-thread',
      workspaceId: 'configuration-workspace',
      workspacePath: '/configuration-workspace',
      profile: 'default',
      activeTurnId: null,
      pendingInteractions: [],
    },
  ]);
  fixture.snapshot(
    'configuration-session',
    chatSnapshot({
      items: Array.from({ length: 48 }, (_, index) => ({
        id: `configuration-message-${index}`,
        kind: 'user',
        text: `Configuration conversation message ${index}`,
        turnId: `configuration-turn-${index}`,
      })),
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByText('Configuration conversation message 47')).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 350, behavior: 'instant' }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(350);

  const trigger = page.getByRole('button', { name: 'Open menu' });
  await trigger.click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  const appearance = dialog.getByRole('combobox', { name: 'Appearance' });
  const copy = dialog.getByRole('button', { name: 'Copy data directory' });
  const proxy = dialog.getByRole('textbox', { name: 'Proxy URL' });
  await expect(copy).toBeVisible();
  await expect(proxy).toBeEnabled();
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(proxy).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(appearance).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('checkbox', { name: /Use Codex goals/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByText('Org Plan agents', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByText('Git commits', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('textbox', { name: 'Startup default' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(copy).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(proxy).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  const primary = page.getByRole('navigation', { name: 'Primary' });
  await primary.getByRole('button', { name: 'Sessions' }).evaluate((button) => {
    (button as HTMLButtonElement).focus();
  });
  await expect(close).toBeFocused();

  const heading = dialog.getByRole('heading', { name: 'Settings' });
  await heading.dispatchEvent('pointerdown', {
    pointerType: 'touch',
    pointerId: 7,
    clientX: 280,
    clientY: 200,
  });
  await heading.dispatchEvent('pointerup', {
    pointerType: 'touch',
    pointerId: 7,
    clientX: 80,
    clientY: 200,
  });
  await appearance.selectOption('minimal-dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'minimal-dark');
  await page.mouse.move(350, 680);
  await page.mouse.wheel(0, 500);
  await close.click();
  await expect(trigger).toBeFocused();
  await expect(page.getByRole('button', { name: 'Chat', pressed: true })).toBeVisible();
  await expect(page.getByText('Configuration conversation message 47')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(350);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'minimal-dark');
  await trigger.click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  await expect(appearance).toHaveValue('minimal-dark');
});

test('Configuration scrolls Settings within a short viewport and keeps Close visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 300 });
  await mockAuthenticatedStatus(page);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  await new ChatRelayFixture(page).install([]);
  await page.goto('/');
  await page.locator('html').evaluate((element) => {
    element.style.fontSize = '200%';
  });
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  const appearance = dialog.getByRole('combobox', { name: 'Appearance' });
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  const before = await close.boundingBox();
  await page.keyboard.press('Tab');
  await expect(appearance).toBeFocused();
  await expect(appearance).toBeInViewport({ ratio: 1 });
  const content = dialog.locator('.configuration-content');
  await dialog.getByRole('textbox', { name: 'Proxy URL' }).focus();
  await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(close).toBeInViewport();
  expect(await close.boundingBox()).toEqual(before);
});

for (const width of [320, 1280]) {
  test(`Configuration saves Git identity and signing at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await mockAuthenticatedStatus(page);
    await mockHostStatus(page);
    await mockStartupSettings(page);
    let value = { name: '', email: '', fingerprint: '' };
    await page.route('**/api/configuration/git-commit', (route) => {
      if (route.request().method() === 'PUT') value = route.request().postDataJSON();
      return route.fulfill({ json: value });
    });
    await page.route('**/api/configuration/git-commit/test', (route) =>
      route.fulfill({ json: { verified: true } }),
    );
    await new ChatRelayFixture(page).install([]);
    await page.goto('/');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Configuration' });
    const summary = dialog.getByText('Git commits', { exact: true });
    await summary.click();
    await dialog.getByLabel('Committer name').fill('Fixture');
    await dialog.getByLabel('Committer email').fill('user@example.invalid');
    const key = dialog.getByLabel(/GPG fingerprint/);
    await key.fill('ab'.repeat(20));
    await dialog.getByRole('button', { name: 'Test signing' }).click();
    await expect(dialog.getByText(/Test signature verified/)).toBeVisible();
    const save = dialog.getByRole('button', { name: 'Save Git settings' });
    await save.click();
    await expect(dialog.getByText('Git settings saved.')).toBeVisible();
    await summary.click();
    await summary.click();
    await expect(key).toHaveValue('AB'.repeat(20));
    await save.scrollIntoViewIfNeeded();
    expect(
      await dialog
        .locator('.configuration-content')
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('git-settings-' + width + '.png') });
    await key.fill('');
    await save.click();
    await expect(dialog.getByText('Git settings saved.')).toBeVisible();
    expect(value.fingerprint).toBe('');
  });
  test(`Configuration keeps Org Plan controls usable at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await mockAuthenticatedStatus(page);
    await mockHostStatus(page);
    await mockStartupSettings(page);
    await page.route('**/api/configuration/org-plan-models', (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      const { role, pair } = route.request().postDataJSON();
      return route.fulfill({ json: { defaults: { [role]: pair } } });
    });
    await new ChatRelayFixture(page).install([]);
    await page.goto('/');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Configuration' });
    const goal = dialog.getByRole('checkbox', { name: /Use Codex goals/ });
    await dialog.getByText('Use Codex goals', { exact: false }).click();
    await expect(goal).toBeChecked();
    await dialog.getByText('Org Plan agents', { exact: true }).click();
    const executor = dialog.getByRole('group', { name: 'L1 executor' });
    const model = executor.getByRole('combobox', { name: 'Model' });
    const depth = executor.getByRole('combobox', { name: 'Thinking depth' });
    await model.selectOption('fixture-model');
    await expect(depth).toBeEnabled();
    const save = executor.getByRole('button', { name: 'Save L1 executor' });
    await expect(save).toBeEnabled();
    const modelBox = (await model.boundingBox())!;
    const depthBox = (await depth.boundingBox())!;
    if (width === 320) expect(depthBox.y).toBeGreaterThan(modelBox.y + modelBox.height);
    else expect(depthBox.y).toBe(modelBox.y);
    expect(
      await dialog
        .locator('.configuration-content')
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`org-agents-${width}.png`) });
    await save.click();
    await expect(dialog.getByText('L1 executor settings saved.')).toBeVisible();
    await expect(save).toBeDisabled();
  });
}

test('Configuration keeps the past sample and one shared notification during an outage', async ({
  page,
}) => {
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await new ChatRelayFixture(page).install([]);
  await page.clock.install();
  let requests = 0;
  const recoveredAt = '2026-12-06T12:01:00.000Z';
  await page.route(hostStatusRoute, (route) => {
    requests += 1;
    if (requests === 1) return route.fulfill({ json: hostStatusSample });
    if (requests === 4)
      return route.fulfill({ json: { ...hostStatusSample, observedAt: recoveredAt } });
    return route.fulfill({ status: 503 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  const host = dialog.getByRole('region', { name: 'Host status' });
  const alert = dialog.getByRole('alert');
  await expect(host.locator('time')).toHaveAttribute('datetime', hostStatusSample.observedAt);
  await page.clock.fastForward(15_000);
  await expect(alert).toContainText('Host readings could not be refreshed.');
  await expect(host).toContainText('Last reading');
  await expect(host.locator('time')).toHaveAttribute('datetime', hostStatusSample.observedAt);
  await expect(host.getByRole('meter', { name: 'Free space on Relay data' })).toHaveAttribute(
    'value',
    '25',
  );
  await page.clock.fastForward(15_000);
  await expect.poll(() => requests).toBe(3);
  await expect(alert).toHaveCount(1);
  await expect(alert).not.toContainText('Repeated');
  await page.clock.fastForward(15_000);
  await expect(host.locator('time')).toHaveAttribute('datetime', recoveredAt);
  await expect(host).toContainText('Observed');
  await alert.getByRole('button', { name: 'Dismiss error notification' }).click();
  await page.clock.fastForward(15_000);
  await expect(alert).toContainText('Host readings could not be refreshed.');
  await expect(host.locator('time')).toHaveAttribute('datetime', recoveredAt);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.clock.fastForward(60_000);
  expect(requests).toBe(5);
});

test('Menu keeps version rows compact at normal and enlarged text sizes', async ({
  page,
}, testInfo) => {
  await mockAuthenticatedStatus(page);
  const message = `Browser diagnostics need attention. ${'long-diagnostic-reference-'.repeat(18)}`;
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({
      json: {
        workspaces: [],
        profiles: [],
        sessions: [],
        versions: [
          {
            id: 'playwright',
            label: 'Playwright MCP',
            version: '0.0.85',
            status: 'working',
            detail: message,
          },
        ],
      },
    }),
  );
  await page.route('**/api/skill-profiles', (route) => route.fulfill({ json: { profiles: [] } }));
  await page.goto('/');
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const fontScale of [100, 200]) {
      await page.locator('html').evaluate((element, scale) => {
        element.style.fontSize = `${scale}%`;
      }, fontScale);
      await page.getByRole('button', { name: 'Open menu' }).click();
      const panel = page.locator('#header-menu');
      await expect(panel).toBeVisible();
      const playwright = panel.getByText('Playwright MCP', { exact: true });
      await expect(playwright.locator('..').locator('dd')).toHaveText('0.0.85');
      await expect(panel.getByText(message, { exact: true })).toHaveCount(0);
      const metrics = await panel.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          width: bounds.width,
          fits: element.scrollWidth <= element.clientWidth,
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          textFits: [...element.querySelectorAll('p, dt, dd')].every(
            (text) => text.scrollWidth <= text.clientWidth,
          ),
        };
      });
      expect(metrics.left).toBeGreaterThanOrEqual(0);
      expect(metrics.right).toBeLessThanOrEqual(width);
      expect(metrics.fits).toBe(true);
      expect(metrics.documentFits).toBe(true);
      expect(metrics.textFits).toBe(true);
      if (width === 1440) expect(metrics.width).toBeLessThanOrEqual(fontScale === 100 ? 400 : 800);
      await playwright.scrollIntoViewIfNeeded();
      await expect(playwright).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`configuration-${width}-font${fontScale}.png`),
      });
      const quit = panel.getByRole('button', { name: 'Quit', exact: true });
      if (fontScale === 100) {
        const height = (await quit.boundingBox())!.height;
        if (width === 1440 && (await page.evaluate(() => matchMedia('(pointer: fine)').matches)))
          expect(height).toBeLessThan(44);
        else expect(height).toBeGreaterThanOrEqual(44);
      }
      await quit.focus();
      await expect(quit).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    }
  }
});
