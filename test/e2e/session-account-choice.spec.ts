/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Locator, type TestInfo } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';

const accounts = [
  { accountRef: 'a', label: 'Work account with a long descriptive label' },
  { accountRef: 'b', label: 'Personal account' },
  {
    accountRef: 'c',
    label: 'Work account with a long descriptive label for research',
  },
];
const source = {
  id: 'source',
  workspaceId: 'old-base',
  workspacePath: '/project/original',
  provider: 'codex',
  profile: 'default',
  model: 'gpt-6.1-sol',
  state: 'attentionRequired',
  desiredState: 'active',
  threadId: 'original-thread',
  lastOrgPlan: { filename: 'original.org', title: 'Original plan', attached: true },
};
async function setup(page: Page) {
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([source]);
  fixture.snapshot(
    'source',
    chatSnapshot({ items: [{ id: 'old', kind: 'agent', text: 'Original transcript marker' }] }),
  );
  const state = {
    allowed: true,
    unavailable: false,
    defaultAccountRef: 'a',
    requests: [] as Record<string, unknown>[],
    busy: false,
    denyAtCreate: false,
  };
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({
      json: {
        workspaces: [
          { id: 'base', name: 'project', relativePath: '.', isGitRepository: false, children: [] },
        ],
        profiles: [],
        sessions: [source],
        models: { codex: ['gpt-6.1-sol'] },
      },
    }),
  );
  await page.route('**/api/session-accounts', (route) =>
    route.fulfill(
      state.unavailable
        ? { status: 503, json: { code: 'ACCOUNT_UNAVAILABLE' } }
        : {
            json: {
              available: true,
              defaultAccountRef: state.defaultAccountRef,
              accounts,
              pinned: null,
              limited: false,
              episodeRef: null,
            },
          },
    ),
  );
  await page.route('**/api/sessions/source/account-choice', (route) =>
    route.fulfill({
      json: {
        available: true,
        defaultAccountRef: state.defaultAccountRef,
        accounts: state.allowed ? [accounts[1]] : [],
        pinned: { label: accounts[0].label, managed: true },
        limited: true,
        episodeRef: 'a'.repeat(64),
      },
    }),
  );
  await page.route('**/api/sessions/source', (route) => route.fulfill({ json: source }));
  const fresh = {
    id: 'fresh',
    workspaceId: 'base',
    workspacePath: '/project/new',
    provider: 'codex',
    state: 'ready',
    desiredState: 'active',
    threadId: 'fresh-thread',
  };
  fixture.snapshot('fresh', chatSnapshot());
  await page.route('**/api/sessions/fresh', (route) => route.fulfill({ json: fresh }));
  await page.route('**/api/sessions', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: fixture.sessions });
    const request = route.request().postDataJSON();
    state.requests.push(request);
    if (state.denyAtCreate)
      return route.fulfill({ status: 403, json: { code: 'INDEPENDENT_SESSION_DENIED' } });
    if (state.busy)
      return route.fulfill({
        status: 409,
        json: { code: 'SESSION_WORKSPACE_BUSY', sessionId: 'source' },
      });
    fixture.sessions.push(fresh);
    return route.fulfill({ status: 202, json: fresh });
  });
  await page.goto('/');
  const picker = page.getByRole('region', { name: 'Session account choice' });
  const pinned = page
    .locator('[data-session-id="source"]')
    .getByRole('region', { name: 'Pinned session account' });
  await expect(picker.getByLabel('Account for this new session')).toBeVisible();
  await expect(
    pinned.getByText('Work account with a long descriptive label', { exact: true }),
  ).toBeVisible();
  return { state, fixture, picker, pinned };
}
async function capture(
  page: Page,
  target: Locator,
  info: TestInfo,
  name: string,
  companion?: Locator,
) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect(target).toBeEnabled();
  await target.scrollIntoViewIfNeeded();
  await page.keyboard.press('Tab');
  await target.focus();
  if (companion) await companion.evaluate((element) => element.scrollIntoView({ block: 'end' }));
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  const measurements = await target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const bounds = parent.getBoundingClientRect();
      if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
        clip.left = Math.max(clip.left, bounds.left + parent.clientLeft);
        clip.right = Math.min(clip.right, bounds.left + parent.clientLeft + parent.clientWidth);
      }
      if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
        clip.top = Math.max(clip.top, bounds.top + parent.clientTop);
        clip.bottom = Math.min(clip.bottom, bounds.top + parent.clientTop + parent.clientHeight);
      }
    }
    const style = getComputedStyle(element);
    return {
      focused: element === document.activeElement,
      focusVisible: element.matches(':focus-visible'),
      outline: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      bounds: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      clip,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
      textScale: getComputedStyle(document.documentElement).fontSize,
      unobscured: [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + rect.width / 2, rect.top + 2],
        [rect.left + rect.width / 2, rect.bottom - 2],
        [rect.left + 2, rect.top + rect.height / 2],
        [rect.right - 2, rect.top + rect.height / 2],
      ].every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit === element || (hit !== null && element.contains(hit));
      }),
      overflow: Array.from(document.querySelectorAll('body *'))
        .flatMap((node) => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && (r.right > innerWidth || r.left < 0)
            ? [
                {
                  tag: node.tagName,
                  class: node.className,
                  width: r.width,
                  left: r.left,
                  right: r.right,
                },
              ]
            : [];
        })
        .slice(0, 20),
    };
  });
  await writeFile(info.outputPath(`${name}.json`), JSON.stringify(measurements, null, 2));
  expect(measurements.focusVisible).toBe(true);
  expect(parseFloat(measurements.textScale)).toBe(info.title.includes('font 200%') ? 32 : 16);
  expect(measurements.unobscured).toBe(true);
  expect(measurements.outline).not.toBe('none');
  expect(parseFloat(measurements.outlineWidth)).toBeGreaterThan(0);
  expect(measurements.horizontalOverflow).toBe(false);
  expect(measurements.bounds.left).toBeGreaterThanOrEqual(measurements.clip.left);
  expect(measurements.bounds.right).toBeLessThanOrEqual(measurements.clip.right);
  expect(measurements.bounds.top).toBeGreaterThanOrEqual(measurements.clip.top);
  expect(measurements.bounds.bottom).toBeLessThanOrEqual(measurements.clip.bottom);
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  const afterCapture = await target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  });
  expect(afterCapture).toEqual(measurements.bounds);
  await writeFile(
    info.outputPath(`${name}.json`),
    JSON.stringify({ ...measurements, afterCapture }, null, 2),
  );
}
for (const { width, height } of [
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const scale of [100, 200])
    test(`codex-controls-2 picker and notice ${width}×${height} font ${scale}%`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height });
      const { state, picker, pinned } = await setup(page);
      await page.locator('html').evaluate((element, value) => {
        element.style.fontSize = `${value}%`;
      }, scale);
      await capture(
        page,
        picker.getByLabel('Account for this new session'),
        info,
        'picker-account',
      );
      const select = picker.getByLabel('Account for this new session');
      const placeholderFit = await select.evaluate((element) => {
        const style = getComputedStyle(element);
        const context = document.createElement('canvas').getContext('2d')!;
        context.font = style.font;
        const requiredWidth =
          context.measureText('Select').width +
          parseFloat(style.paddingLeft) +
          parseFloat(style.paddingRight) +
          32;
        return {
          text: 'Select',
          requiredWidth,
          availableWidth: element.clientWidth,
          fits: requiredWidth <= element.clientWidth,
        };
      });
      await writeFile(
        info.outputPath('placeholder-fit.json'),
        JSON.stringify(placeholderFit, null, 2),
      );
      expect(placeholderFit.fits).toBe(true);
      await select.selectOption('a');
      await expect(picker.locator('.selected-account')).toHaveText(
        `Selected account: ${accounts[0].label}`,
      );
      await select.selectOption('c');
      const fullLabel = picker.locator('.selected-account');
      await expect(fullLabel).toHaveText(`Selected account: ${accounts[2].label}`);
      await capture(page, select, info, 'picker-selected-label', fullLabel);
      const labelMeasurements = await fullLabel.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const bounds = element.getBoundingClientRect();
        const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0);
        return {
          text: element.textContent?.trim(),
          wraps: bounds.height > parseFloat(getComputedStyle(element).fontSize) * 1.5,
          unclipped: lines.every((r) => r.left >= bounds.left - 1 && r.right <= bounds.right + 1),
          unobscured: lines.every((r) => {
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return hit === element || (hit !== null && element.contains(hit));
          }),
        };
      });
      expect(labelMeasurements.unclipped).toBe(true);
      expect(labelMeasurements.unobscured).toBe(true);
      if (width === 360 && scale === 200) expect(labelMeasurements.wraps).toBe(true);
      await writeFile(
        info.outputPath('selected-label-readability.json'),
        JSON.stringify(labelMeasurements, null, 2),
      );
      await select.selectOption('');
      await capture(
        page,
        pinned.getByRole('button', { name: 'Wait for usage reset' }),
        info,
        'limit-wait',
      );
      await pinned.getByRole('button', { name: 'Wait for usage reset' }).click();
      await expect(pinned.getByText(/automation settings are unchanged/)).toBeVisible();
      await capture(
        page,
        pinned.getByRole('button', { name: 'Choose an independent session' }),
        info,
        'limit-permitted',
      );
      await pinned.getByRole('button', { name: 'Choose an independent session' }).click();
      await expect(picker.getByLabel('Account for this new session').locator('option')).toHaveText([
        'Select',
        'Personal account',
      ]);
      await picker.getByLabel('Account for this new session').selectOption('b');
      const consent = picker.getByRole('checkbox');
      await consent.check();
      await capture(page, consent, info, 'picker-independent-confirm');
      await page.getByRole('button', { name: 'Cancel independent session' }).click();
      state.allowed = false;
      await page.reload();
      await page.locator('html').evaluate((element, value) => {
        element.style.fontSize = `${value}%`;
      }, scale);
      await expect(
        pinned.getByRole('button', { name: 'Choose an independent session' }),
      ).toHaveCount(0);
      await expect(
        pinned.getByText(/not permitted by current host\/provider policy/),
      ).toBeVisible();
      await capture(
        page,
        pinned.getByRole('button', { name: 'Wait for usage reset' }),
        info,
        'limit-denied',
      );
      state.unavailable = true;
      await picker.getByRole('button', { name: 'Refresh account choices' }).click();
      await expect(picker.getByText(/Account identity or policy is unavailable/)).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('Accounts could not be refreshed');
      await page.getByRole('button', { name: 'Dismiss error notification' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Create session', exact: true }),
      ).toBeDisabled();
      await capture(
        page,
        picker.getByRole('button', { name: 'Refresh account choices' }),
        info,
        'picker-unavailable',
      );
      expect(state.requests).toEqual([]);
    });
}
test('local Codex login selection is submitted with the new session', async ({ page }) => {
  const { state, picker } = await setup(page);
  const work = 'local_11111111-2222-4333-8444-555555555555';
  await page.route('**/api/session-accounts', (route) =>
    route.fulfill({
      json: {
        available: true,
        local: true,
        defaultAccountRef: 'local_default',
        accounts: [
          { accountRef: 'local_default', label: 'default' },
          { accountRef: work, label: 'work' },
        ],
        limited: false,
        pinned: null,
        episodeRef: null,
      },
    }),
  );
  await picker.getByRole('button', { name: 'Refresh account choices' }).click();
  const select = picker.getByLabel('Account for this new session');
  await expect(select.locator('option')).toHaveText(['Select', 'default', 'work']);
  await select.selectOption(work);
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect.poll(() => state.requests.length).toBe(1);
  expect(state.requests[0]).toMatchObject({ selection: { accountRef: work } });
});
test('explicit choice survives a concurrent default change and independent consent starts empty without replacement', async ({
  page,
}) => {
  const { state, picker, pinned, fixture } = await setup(page);
  const select = picker.getByLabel('Account for this new session');
  await select.selectOption('a');
  state.defaultAccountRef = 'b';
  await picker.getByRole('button', { name: 'Refresh account choices' }).click();
  await expect(select).toHaveValue('a');
  await pinned.getByRole('button', { name: 'Choose an independent session' }).click();
  await expect(select.locator('option')).toHaveText(['Select', 'Personal account']);
  await select.selectOption('b');
  const create = page.getByRole('button', { name: 'Create session', exact: true });
  await expect(create).toBeDisabled();
  await picker.getByRole('checkbox').check();
  await create.click();
  await expect.poll(() => state.requests.length).toBe(1);
  expect(state.requests[0]).toMatchObject({
    selection: { accountRef: 'b' },
    independent: { sourceSessionId: 'source', episodeRef: 'a'.repeat(64), confirmed: true },
  });
  for (const key of ['replaceSessionId', 'transcript', 'lastOrgPlan', 'queuedTurn'])
    expect(state.requests[0]).not.toHaveProperty(key);
  await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue('');
  expect(fixture.commands).toEqual([]);
  expect(fixture.sessions[0]).toEqual(source);
});
test('busy independent creation cannot offer or trigger session replacement', async ({ page }) => {
  const { state, picker, pinned } = await setup(page);
  state.busy = true;
  await pinned.getByRole('button', { name: 'Choose an independent session' }).click();
  await picker.getByLabel('Account for this new session').selectOption('b');
  await picker.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect.poll(() => state.requests.length).toBe(1);
  await expect(page.getByRole('dialog', { name: 'Replace the running session?' })).toHaveCount(0);
  expect(state.requests[0]).not.toHaveProperty('replaceSessionId');
});

test('a policy denial after confirmation uses the shared error channel and preserves the original', async ({
  page,
}) => {
  const { state, picker, pinned, fixture } = await setup(page);
  await pinned.getByRole('button', { name: 'Choose an independent session' }).click();
  await picker.getByLabel('Account for this new session').selectOption('b');
  await picker.getByRole('checkbox').check();
  state.denyAtCreate = true;
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(
    'An independent session is not permitted by current host or provider policy. Wait for usage to reset; the original session remains pinned.',
  );
  expect(state.requests).toHaveLength(1);
  expect(fixture.sessions).toEqual([source]);
  expect(fixture.commands).toEqual([]);
  await expect(page.getByRole('dialog', { name: 'Replace the running session?' })).toHaveCount(0);
});

test('a missing account-choice endpoint cannot imply verified legacy identity', async ({
  page,
}) => {
  const { picker, state } = await setup(page);
  await page.route('**/api/session-accounts', (route) => route.fulfill({ status: 404 }));
  await picker.getByRole('button', { name: 'Refresh account choices' }).click();
  await expect(picker.getByText(/Account identity or policy is unavailable/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create session', exact: true })).toBeDisabled();
  expect(state.requests).toEqual([]);
});
