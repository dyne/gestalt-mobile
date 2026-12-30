/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test, type Page, type Locator, type TestInfo } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';
import { hostStatusRoute, hostStatusSample, mockHostStatus } from './host-status-fixture.js';
import { mockStartupSettings, startupSettingsSample } from './startup-settings-fixture.js';

const sections = [
  'General',
  'Codex accounts',
  'GitHub accounts',
  'Git and GPG',
  'Agents and models',
  'Advanced',
];

async function setup(page: Page) {
  await mockAuthenticatedStatus(page);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  await new ChatRelayFixture(page).install([]);
  await page.route('**/api/configuration/codex-accounts', (route) =>
    route.fulfill({ json: { available: false, defaultAccountRef: null, accounts: [] } }),
  );
  await page.route('**/api/configuration/github-accounts', (route) =>
    route.fulfill({
      json: {
        available: false,
        browserEntryAvailable: false,
        defaultAccountRef: null,
        accounts: [],
        repositories: [],
        reminders: { due: [], nextAt: null },
      },
    }),
  );
}

async function openConfiguration(page: Page) {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  return page.getByRole('dialog', { name: 'Configuration', exact: true });
}

async function choose(dialog: Locator, name: string) {
  await dialog.getByRole('tab', { name, exact: true }).click();
}

async function capture(page: Page, dialog: Locator, target: Locator, info: TestInfo, name: string) {
  await target.scrollIntoViewIfNeeded();
  await page.keyboard.press('Tab');
  await target.focus();
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
  expect(
    await dialog
      .locator('.configuration-content')
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
}

test('opens Configuration only from Menu and restores focus after Escape or Close', async ({
  page,
}) => {
  await setup(page);
  await page.goto('/');
  const trigger = page.getByRole('button', { name: 'Open menu', exact: true });
  const entry = page.getByRole('button', { name: 'Configuration', exact: true });
  await expect(entry).toHaveCount(0);
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Menu' }).getByLabel('Appearance')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(entry).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await openConfiguration(page);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(trigger).toBeFocused();
});

for (const { width, height } of [
  { width: 320, height: 800 },
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const fontScale of [100, 200]) {
    test(`configuration-2 all panels ${width}×${height} font ${fontScale}%`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height });
      await setup(page);
      const longModel = 'fixture-model-with-a-long-label-for-accessibility-and-layout';
      await page.route('**/api/configuration/org-plan-models', (route) =>
        route.fulfill({
          json: { models: [{ id: longModel, reasoningEfforts: ['medium', 'high'] }], defaults: {} },
        }),
      );
      await page.route('**/api/configuration/git-commit', (route) =>
        route.fulfill({
          json: { name: 'Fixture', email: 'user@example.invalid', fingerprint: 'AB'.repeat(20) },
        }),
      );
      await page.goto('/');
      await page.locator('html').evaluate((el, scale) => {
        el.style.fontSize = `${scale}%`;
      }, fontScale);
      const dialog = await openConfiguration(page);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      for (const name of sections) {
        await choose(dialog, name);
        const panel = dialog.getByRole('tabpanel', { name, exact: true });
        await expect(panel).toBeVisible();
        await capture(
          page,
          dialog,
          dialog.getByRole('tab', { name, exact: true }),
          info,
          `${name}-navigation`,
        );
        if (name === 'General') {
          const heading = panel.getByRole('heading', { name: 'Data directory', exact: true });
          expect(
            await heading.evaluate(
              (el) =>
                el.getBoundingClientRect().height <=
                parseFloat(getComputedStyle(el).lineHeight) * 2 + 1,
            ),
          ).toBe(true);
          await expect(panel.getByLabel('Startup default')).toHaveValue(
            startupSettingsSample.savedRoot,
          );
          await capture(page, dialog, panel.getByLabel('Appearance'), info, 'general-appearance');
          await capture(
            page,
            dialog,
            panel.getByLabel('Startup default'),
            info,
            'general-workspace',
          );
          await capture(
            page,
            dialog,
            panel.getByRole('button', { name: 'Copy data directory' }),
            info,
            'general-data-directory',
          );
        } else if (name === 'Git and GPG') {
          await panel.getByText('Git commits', { exact: true }).click();
          for (const label of ['Committer name', 'Committer email', 'GPG fingerprint (optional)']) {
            await capture(
              page,
              dialog,
              panel.getByLabel(label, { exact: true }),
              info,
              `git-${label.replaceAll(' ', '-')}`,
            );
          }
          await capture(
            page,
            dialog,
            panel.getByRole('button', { name: 'Test signing' }),
            info,
            'git-signing',
          );
          await capture(
            page,
            dialog,
            panel.getByRole('button', { name: 'Save Git settings' }),
            info,
            'git-save',
          );
        } else if (name === 'Agents and models') {
          await capture(
            page,
            dialog,
            panel.getByRole('checkbox', { name: /Use Codex goals/ }),
            info,
            'agents-goals',
          );
          await panel.getByText('Org Plan agents', { exact: true }).click();
          for (const role of ['L1 executor', 'Terminal reviewer']) {
            const group = panel.getByRole('group', { name: role });
            await capture(
              page,
              dialog,
              group.getByRole('combobox', { name: 'Model', exact: true }),
              info,
              `${role}-model`,
            );
            await group
              .getByRole('combobox', { name: 'Model', exact: true })
              .selectOption(longModel);
            const description = group.locator('.selected-model');
            await expect(description).toContainText(longModel);
            await description.scrollIntoViewIfNeeded();
            await expect(description).toBeInViewport({ ratio: 1 });
            await page.screenshot({ path: info.outputPath(`${role}-full-model.png`) });
            await capture(
              page,
              dialog,
              group.getByRole('combobox', { name: 'Thinking depth', exact: true }),
              info,
              `${role}-depth`,
            );
            await capture(page, dialog, group.getByRole('button'), info, `${role}-save`);
          }
        } else if (name === 'Advanced') {
          await capture(page, dialog, panel.getByLabel('Proxy URL'), info, 'advanced-proxy');
          const host = panel.getByRole('region', { name: 'Host status' });
          for (const [label, value] of [
            ['Relay data', '25'],
            ['Workspace', '50'],
          ]) {
            const meter = host.getByRole('meter', { name: `Free space on ${label}` });
            await expect(meter).toHaveAttribute('value', value!);
            await expect(meter).toHaveAttribute('aria-valuetext', `${value}% free`);
          }
          await expect(host.locator('time')).toHaveAttribute(
            'datetime',
            hostStatusSample.observedAt,
          );
          for (const [index, meter] of (await host.getByRole('meter').all()).entries()) {
            await meter.scrollIntoViewIfNeeded();
            await expect(meter).toBeInViewport({ ratio: 1 });
            await page.screenshot({ path: info.outputPath(`host-meter-${index}.png`) });
          }
          await host.locator('time').scrollIntoViewIfNeeded();
          await page.screenshot({ path: info.outputPath('advanced-host-status.png') });
          const load = host.locator('.host-load');
          await load.scrollIntoViewIfNeeded();
          await expect(load.getByText('Logical CPUs', { exact: true })).toBeInViewport({
            ratio: 1,
          });
          await page.screenshot({ path: info.outputPath('advanced-host-load.png') });
        } else {
          if (name === 'GitHub accounts') {
            await expect(panel.getByLabel('GitHub method')).toBeEnabled();
            await expect(panel.getByText('Generate token', { exact: true })).toHaveCount(0);
            expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
            continue;
          }
          await expect(panel).toContainText('Account management is not available in this relay.');
          const guidance = panel.getByText('Account management is not available in this relay.', {
            exact: false,
          });
          await guidance.scrollIntoViewIfNeeded();
          await expect(guidance).toBeInViewport({ ratio: 1 });
          await page.screenshot({ path: info.outputPath(`${name}-capability.png`) });
        }
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
    });
  }
}

test('preserves lazy editor drafts and avoids duplicate reads when switching sections', async ({
  page,
}) => {
  await setup(page);
  const reads: Record<string, number> = {};
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/api/configuration/')) {
      const key = request.url().split('/').at(-1)!;
      reads[key] = (reads[key] ?? 0) + 1;
    }
  });
  await page.route('**/api/configuration/git-commit', (route) =>
    route.fulfill({ json: { name: '', email: '', fingerprint: '' } }),
  );
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await expect(dialog.getByLabel('Startup default')).toBeEditable();
  expect(reads['git-commit'] ?? 0).toBe(0);
  expect(reads['org-plan-models'] ?? 0).toBe(0);
  await dialog.getByLabel('Startup default').fill('/srv/unsaved workspace');
  await choose(dialog, 'Git and GPG');
  await dialog.getByText('Git commits', { exact: true }).click();
  await dialog.getByLabel('Committer name').fill('Draft identity');
  await choose(dialog, 'Agents and models');
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  const model = dialog
    .getByRole('group', { name: 'L1 executor' })
    .getByRole('combobox', { name: 'Model', exact: true });
  await model.selectOption('fixture-model');
  await choose(dialog, 'Advanced');
  await dialog.getByLabel('Proxy URL').fill('https://synthetic:secret@proxy.invalid');
  await choose(dialog, 'General');
  await expect(dialog.getByLabel('Startup default')).toHaveValue('/srv/unsaved workspace');
  await choose(dialog, 'Git and GPG');
  await expect(dialog.getByLabel('Committer name')).toHaveValue('Draft identity');
  await choose(dialog, 'Agents and models');
  await expect(model).toHaveValue('fixture-model');
  for (const key of [
    'goal-supervision',
    'startup-settings',
    'http-proxy',
    'git-commit',
    'org-plan-models',
  ])
    expect(reads[key], key).toBe(1);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openConfiguration(page);
  await choose(dialog, 'Advanced');
  await expect(dialog.getByLabel('Proxy URL')).toHaveValue('');
});

test('Configuration saves Git identity and signing and restores saved values on reopen', async ({
  page,
}) => {
  await setup(page);
  let value = { name: '', email: '', fingerprint: '' };
  await page.route('**/api/configuration/git-commit', (route) => {
    if (route.request().method() === 'PUT') value = route.request().postDataJSON();
    return route.fulfill({ json: value });
  });
  await page.route('**/api/configuration/git-commit/test', (route) =>
    route.fulfill({ json: { verified: true } }),
  );
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await choose(dialog, 'Git and GPG');
  await dialog.getByText('Git commits', { exact: true }).click();
  await dialog.getByLabel('Committer name').fill('Fixture');
  await dialog.getByLabel('Committer email').fill('user@example.invalid');
  await dialog.getByLabel(/GPG fingerprint/).fill('ab'.repeat(20));
  await dialog.getByRole('button', { name: 'Test signing' }).click();
  await expect(dialog.getByText(/Test signature verified/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Save Git settings' }).click();
  await expect(dialog.getByText('Git settings saved.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openConfiguration(page);
  await choose(dialog, 'Git and GPG');
  await dialog.getByText('Git commits', { exact: true }).click();
  await expect(dialog.getByLabel(/GPG fingerprint/)).toHaveValue('AB'.repeat(20));
  await dialog.getByLabel(/GPG fingerprint/).fill('');
  await dialog.getByRole('button', { name: 'Save Git settings' }).click();
  await expect(dialog.getByText('Git settings saved.')).toBeVisible();
  expect(value.fingerprint).toBe('');
});

test('old-server settings failures use shared notifications and retain reachable sections', async ({
  page,
}) => {
  await setup(page);
  await page.route('**/api/configuration/**', (route) => route.fulfill({ status: 404 }));
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await expect(dialog.getByRole('alert')).not.toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Reload startup settings' })).toBeEnabled();
  await choose(dialog, 'Git and GPG');
  await dialog.getByText('Git commits', { exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
  await choose(dialog, 'Agents and models');
  await expect(dialog.getByRole('checkbox', { name: /Use Codex goals/ })).toBeDisabled();
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  await expect(dialog.getByRole('group', { name: 'L1 executor' })).toHaveAttribute('disabled', '');
  await choose(dialog, 'Advanced');
  await expect(dialog.getByRole('button', { name: 'Reload proxy settings' })).toBeEnabled();
  for (const name of ['Codex accounts', 'GitHub accounts']) {
    await choose(dialog, name);
    await expect(dialog.getByRole('tabpanel', { name, exact: true })).toContainText(
      name === 'GitHub accounts' ? 'Reload GitHub method' : 'not available',
    );
  }
});

test('save and signing failures preserve drafts and report through shared notifications', async ({
  page,
}) => {
  await setup(page);
  await page.route('**/api/configuration/goal-supervision', (route) =>
    route.fulfill(
      route.request().method() === 'GET' ? { json: { enabled: false } } : { status: 503 },
    ),
  );
  await page.route('**/api/configuration/git-commit', (route) =>
    route.fulfill(
      route.request().method() === 'GET'
        ? { json: { name: 'Fixture', email: 'user@example.invalid', fingerprint: 'AB'.repeat(20) } }
        : { status: 503 },
    ),
  );
  await page.route('**/api/configuration/git-commit/test', (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.route('**/api/configuration/org-plan-models', (route) =>
    route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 503 }),
  );
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await choose(dialog, 'Agents and models');
  const goal = dialog.getByRole('checkbox', { name: /Use Codex goals/ });
  await goal.click();
  await expect(goal).not.toBeChecked();
  await expect(dialog.getByRole('alert')).toContainText('goal');
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  const executor = dialog.getByRole('group', { name: 'L1 executor' });
  await executor
    .getByRole('combobox', { name: 'Model', exact: true })
    .selectOption('fixture-model');
  await executor.getByRole('button').click();
  await expect(
    dialog.getByRole('alert').filter({ hasText: 'Org Plan setting was not saved' }),
  ).toBeVisible();
  await expect(executor.getByRole('button')).toBeEnabled();
  await choose(dialog, 'Git and GPG');
  await dialog.getByText('Git commits', { exact: true }).click();
  await dialog.getByLabel('Committer name').fill('Unsaved identity');
  await dialog.getByRole('button', { name: 'Test signing' }).click();
  await expect(
    dialog.getByRole('alert').filter({ hasText: 'Could not sign and verify' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Save Git settings' }).click();
  await expect(
    dialog.getByRole('alert').filter({ hasText: 'Could not save Git settings' }),
  ).toBeVisible();
  await expect(dialog.getByLabel('Committer name')).toHaveValue('Unsaved identity');
});

test('Configuration keeps the past sample and one shared notification during an outage', async ({
  page,
}) => {
  await setup(page);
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
  const dialog = await openConfiguration(page);
  await choose(dialog, 'Advanced');
  const host = dialog.getByRole('region', { name: 'Host status' });
  const alert = dialog.getByRole('alert');
  await expect(host.locator('time')).toHaveAttribute('datetime', hostStatusSample.observedAt);
  await page.clock.fastForward(15_000);
  await expect(alert).toContainText('Host readings could not be refreshed.');
  await expect(host).toContainText('Last reading');
  await page.clock.fastForward(15_000);
  await expect.poll(() => requests).toBe(3);
  await expect(alert).toHaveCount(1);
  await page.clock.fastForward(15_000);
  await expect(host.locator('time')).toHaveAttribute('datetime', recoveredAt);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.clock.fastForward(60_000);
  expect(requests).toBe(4);
});

test('Configuration preserves active chat, page scroll and Appearance', async ({ page }) => {
  await setup(page);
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
  const dialog = await openConfiguration(page);
  await dialog.getByLabel('Appearance').selectOption('minimal-dark');
  await page.mouse.move(350, 680);
  await page.mouse.wheel(0, 500);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(350);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Chat', pressed: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(350);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'minimal-dark');
  await openConfiguration(page);
  await expect(dialog.getByLabel('Appearance')).toHaveValue('minimal-dark');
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
