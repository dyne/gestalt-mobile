/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { mockHostStatus } from './host-status-fixture.js';
import {
  mockStartupSettings,
  startupSettingsRoute,
  startupSettingsSample,
} from './startup-settings-fixture.js';

const labels = [
  'General',
  'Codex accounts',
  'GitHub accounts',
  'Git and GPG',
  'Agents and models',
  'Advanced',
];

async function setup(page: Page) {
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await mockHostStatus(page);
  await new ChatRelayFixture(page).install([]);
  await page.route('**/api/configuration/codex-accounts', (route) =>
    route.fulfill({ json: { available: false, defaultAccountRef: null, accounts: [] } }),
  );
  await page.goto('/');
}

async function open(page: Page) {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  return page.getByRole('dialog', { name: 'Configuration' });
}

for (const { width, height } of [
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const fontScale of [100, 200]) {
    test(`configuration-2 keyboard navigation ${width}×${height} font ${fontScale}%`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height });
      await setup(page);
      await page.locator('html').evaluate((el, scale) => {
        el.style.fontSize = `${scale}%`;
      }, fontScale);
      const dialog = await open(page);
      const list = dialog.getByRole('tablist', { name: 'Configuration sections' });
      await expect(list.getByRole('tab')).toHaveText(labels);
      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      const first = list.getByRole('tab', { name: 'General', exact: true });
      await expect(first).toBeFocused();
      for (const [index, name] of labels.entries()) {
        const tab = list.getByRole('tab', { name, exact: true });
        await expect(tab).toBeFocused();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(tab).toBeInViewport({ ratio: 1 });
        await expect(list.locator('[tabindex="0"]')).toHaveCount(1);
        await expect(dialog.getByRole('tabpanel')).toHaveCount(1);
        const panel = dialog.getByRole('tabpanel', { name, exact: true });
        await expect(tab).toHaveAttribute('aria-controls', await panel.getAttribute('id'));
        await expect(panel).toHaveAttribute('aria-labelledby', await tab.getAttribute('id'));
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({
          ratio: 1,
        });
        await page.screenshot({ path: info.outputPath(`keyboard-${index}-${name}.png`) });
        await page.keyboard.press('ArrowRight');
      }
      await expect(first).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(list.getByRole('tab', { name: 'Advanced', exact: true })).toBeFocused();
      await page.keyboard.press('Home');
      await expect(first).toBeFocused();
      await page.keyboard.press('End');
      await expect(list.getByRole('tab', { name: 'Advanced', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(dialog.getByRole('tabpanel', { name: 'Advanced' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(dialog.getByLabel('Proxy URL')).toBeFocused();
      await expect(dialog.getByLabel('Proxy URL')).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Tab');
      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(dialog.getByLabel('Proxy URL')).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Open menu' })).toBeFocused();
      await open(page);
      await expect(first).toHaveAttribute('aria-selected', 'true');
      await expect(first).toBeInViewport({ ratio: 1 });
    });
  }
}

for (const width of [320, 390]) {
  for (const fontScale of [100, 200]) {
    test(`short Configuration traps focus at ${width}px and ${fontScale}% text`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 300 });
      await setup(page);
      await page.locator('html').evaluate((el, scale) => {
        el.style.fontSize = `${scale}%`;
      }, fontScale);
      const dialog = await open(page);
      const close = dialog.getByRole('button', { name: 'Close', exact: true });
      const bounds = await close.boundingBox();
      await expect(dialog.getByRole('button', { name: 'Copy data directory' })).toBeVisible();
      await page.keyboard.press('Shift+Tab');
      await expect(dialog.getByRole('button', { name: 'Copy data directory' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(close).toBeFocused();
      for (const control of [
        dialog.getByLabel('Appearance'),
        dialog.getByLabel('Startup default'),
        dialog.getByRole('button', { name: 'Copy data directory' }),
      ]) {
        await control.focus();
        await expect(control).toBeInViewport({ ratio: 1 });
        await expect(close).toBeInViewport({ ratio: 1 });
        expect(await close.boundingBox()).toEqual(bounds);
      }
      await dialog.getByRole('tab', { name: 'General', exact: true }).focus();
      await page.keyboard.press('End');
      await dialog.getByLabel('Proxy URL').focus();
      await expect(dialog.getByLabel('Proxy URL')).toBeInViewport({ ratio: 1 });
      await expect(close).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath('short-proxy-focus.png') });
      await page
        .getByRole('button', { name: 'Sessions', exact: true })
        .evaluate((el) => el.focus());
      await expect(dialog.getByLabel('Proxy URL')).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Open menu' })).toBeFocused();
    });
  }
}

test('preserves a slow workspace save and safe drafts while clearing secret proxy drafts on tab exit', async ({
  page,
}) => {
  await setup(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: string | null = null;
  await page.route(startupSettingsRoute, async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: startupSettingsSample });
    submitted = route.request().postDataJSON().workspaceRoot;
    await held;
    await route.fulfill({ json: { ...startupSettingsSample, savedRoot: submitted } });
  });
  const dialog = await open(page);
  const draft = '/srv/slow workspace';
  const input = dialog.getByLabel('Startup default');
  await input.fill(draft);
  try {
    await dialog.getByRole('button', { name: 'Save workspace' }).click();
    await expect.poll(() => submitted).toBe(draft);
    await dialog.getByRole('tab', { name: 'Advanced' }).click();
    await dialog.getByLabel('Proxy URL').fill('https://synthetic:secret@proxy.invalid');
    await dialog.getByRole('tab', { name: 'General', exact: true }).click();
    await expect(input).toHaveValue(draft);
    await expect(dialog.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await dialog.getByRole('tab', { name: 'Advanced' }).click();
    await expect(dialog.getByLabel('Proxy URL')).toHaveValue('');
    await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  } finally {
    release();
  }
  await expect(dialog.getByText('Workspace default saved for next start.')).toBeVisible();
  await expect(input).toHaveValue(draft);
  await expect(dialog.getByText(draft, { exact: true })).toBeVisible();
});

for (const fontScale of [100, 200]) {
  for (const editor of [
    { tab: 'Advanced', label: 'Proxy URL', draft: 'https://proxy.invalid/rotation-draft' },
    { tab: 'General', label: 'Startup default', draft: '/srv/rotation-draft/workspace' },
  ]) {
    test(`keeps the active ${editor.label} editor visible through rotation and height-only resize at ${fontScale}% text`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 360, height: 800 });
      await setup(page);
      await page.locator('html').evaluate((el, scale) => {
        el.style.fontSize = `${scale}%`;
      }, fontScale);
      const dialog = await open(page);
      await dialog.getByRole('tab', { name: editor.tab, exact: true }).click();
      const input = dialog.getByLabel(editor.label, { exact: true });
      await input.fill(editor.draft);
      // Fill focuses once. Resizes must preserve that same focus and draft without intervention.
      for (const [index, viewport] of [
        { width: 360, height: 800 },
        { width: 800, height: 320 },
        { width: 800, height: 260 },
        { width: 360, height: 800 },
        { width: 360, height: 300 },
        { width: 360, height: 800 },
      ].entries()) {
        await page.setViewportSize(viewport);
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              );
            }),
        );
        await expect(input).toBeFocused();
        await expect(input).toHaveValue(editor.draft);
        await expect(input).toBeInViewport({ ratio: 1 });
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({
          ratio: 1,
        });
        await info.attach(`editor-geometry-${index}`, {
          body: JSON.stringify(
            await input.evaluate((el) => ({
              focused: document.activeElement === el,
              field: el.getBoundingClientRect().toJSON(),
              cssWidth: innerWidth,
              cssHeight: innerHeight,
              font: getComputedStyle(document.documentElement).fontSize,
            })),
          ),
          contentType: 'application/json',
        });
        await page.screenshot({ path: info.outputPath(`editor-rotation-${index}.png`) });
      }
    });
  }
}

test('keeps long tab labels and full model identifiers readable through rotation and zoom', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await setup(page);
  const model = 'fixture-model-with-a-long-label-for-accessibility-and-layout';
  await page.route('**/api/configuration/org-plan-models', (route) =>
    route.fulfill({
      json: {
        models: [{ id: model, reasoningEfforts: ['medium', 'high'] }],
        defaults: { executor: { model, reasoningEffort: 'high' } },
      },
    }),
  );
  const dialog = await open(page);
  const agents = dialog.locator('#configuration-tab-agents');
  await agents.click();
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  const selection = dialog.getByRole('group', { name: 'L1 executor' }).locator('.selected-model');
  await expect(
    dialog
      .getByRole('group', { name: 'L1 executor' })
      .getByRole('combobox', { name: 'Model', exact: true }),
  ).toHaveAccessibleDescription(new RegExp(model));
  const label = 'Agents and models with long descriptive configuration labels';
  await agents.evaluate((el, text) => {
    el.textContent = text;
  }, label);
  await agents.focus();
  for (const viewport of [
    { width: 320, height: 800 },
    { width: 800, height: 320 },
    { width: 800, height: 260 },
    { width: 320, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    for (const scale of [100, 200]) {
      await page.locator('html').evaluate((el, value) => {
        el.style.fontSize = `${value}%`;
      }, scale);
      await expect(agents).toBeFocused();
      await expect(agents).toBeInViewport({ ratio: 1 });
      await info.attach(`navigation-geometry-${viewport.width}-${scale}`, {
        body: JSON.stringify(
          await agents.evaluate((el) => {
            const list = el.closest('[role="tablist"]')!;
            return {
              tab: el.getBoundingClientRect().toJSON(),
              list: list.getBoundingClientRect().toJSON(),
              scrollLeft: list.scrollLeft,
              scrollWidth: list.scrollWidth,
              clientWidth: list.clientWidth,
              focused: document.activeElement === el,
            };
          }),
        ),
        contentType: 'application/json',
      });
      await expect(agents).toHaveAttribute('aria-selected', 'true');
      await expect(selection).toContainText(model);
      expect(await selection.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({
        path: info.outputPath(
          `long-navigation-${viewport.width}x${viewport.height}-font${scale}.png`,
        ),
      });
    }
  }
});

test('short enlarged Configuration keeps old-server notices and recovery controls reachable', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 320, height: 300 });
  await setup(page);
  await page.route('**/api/configuration/**', (route) => route.fulfill({ status: 404 }));
  await page.locator('html').evaluate((el) => {
    el.style.fontSize = '200%';
  });
  const dialog = await open(page);
  await expect(dialog.getByRole('alert').first()).toBeVisible();
  await dialog.getByRole('tab', { name: 'Advanced' }).click();
  const retry = dialog.getByRole('button', { name: 'Reload proxy settings' });
  await retry.focus();
  await page.screenshot({ path: info.outputPath('short-error-recovery-focus.png') });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await expect(retry).toBeFocused();
  const dismiss = dialog.getByRole('button', { name: 'Dismiss error notification' }).first();
  await dismiss.focus();
  await expect(dismiss).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('short-error-notice-focus.png') });
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeFocused();
});

test('2x viewport and DPR reflow preserves focus through rotation without refocusing', async ({
  browser,
}, info) => {
  const context = await browser.newContext({
    viewport: { width: 720, height: 450 },
    deviceScaleFactor: 2,
    baseURL: 'http://127.0.0.1:4173',
  });
  try {
    const page = await context.newPage();
    await setup(page);
    const dialog = await open(page);
    await page.keyboard.press('Tab');
    await page.keyboard.press('End');
    const selected = dialog.getByRole('tab', { name: 'Advanced' });
    for (const viewport of [
      { width: 720, height: 450 },
      { width: 450, height: 720 },
      { width: 720, height: 450 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(selected).toBeFocused();
      await expect(selected).toBeInViewport({ ratio: 1 });
      const evidence = await page.evaluate(() => ({
        cssWidth: innerWidth,
        cssHeight: innerHeight,
        dpr: devicePixelRatio,
        font: getComputedStyle(document.documentElement).fontSize,
      }));
      expect(evidence).toEqual({
        cssWidth: viewport.width,
        cssHeight: viewport.height,
        dpr: 2,
        font: '16px',
      });
      await info.attach(`2x-reflow-${viewport.width}`, {
        body: JSON.stringify({
          referencePhysicalViewport: { width: 1440, height: 900 },
          equivalentZoom: 2,
          ...evidence,
        }),
        contentType: 'application/json',
      });
      await page.screenshot({
        path: info.outputPath(`2x-reflow-${viewport.width}x${viewport.height}.png`),
      });
    }
  } finally {
    await context.close();
  }
});

test.describe('touch navigation', () => {
  test.use({ hasTouch: true });
  test('keeps tab and experimental goal targets usable at 320px and enlarged text', async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await setup(page);
    await page.locator('html').evaluate((el) => {
      el.style.fontSize = '200%';
    });
    const dialog = await open(page);
    for (const name of labels) {
      const tab = dialog.getByRole('tab', { name, exact: true });
      await tab.scrollIntoViewIfNeeded();
      await tab.tap();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      const box = (await tab.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await dialog.getByRole('tab', { name: 'Agents and models' }).tap();
    const goal = dialog.getByRole('checkbox', { name: /Use Codex goals/ });
    const label = goal.locator('..');
    await label.scrollIntoViewIfNeeded();
    await label.tap();
    await expect(goal).toBeChecked();
    const box = (await goal.boundingBox())!;
    expect(box.width).toBe(box.height);
    expect(box.width).toBeLessThanOrEqual(40);
    expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath('touch-goal-320-font200.png') });
  });
});
