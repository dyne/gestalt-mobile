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

// Every test in this file disables all automatic recording, including failure
// traces/screenshots. Manual matrix captures contain only empty/public fields.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const path = '/api/configuration/github-accounts';
const origin = 'https://relay.example';
const marker = 'github_pat_SYNTHETIC_L122_BROWSER_ONLY';
const sample = () => ({
  available: true,
  browserEntryAvailable: true,
  defaultAccountRef: 'work',
  accounts: [
    {
      accountRef: 'work',
      label: 'Work connection',
      status: 'active',
      reading: {
        accountRef: 'work',
        status: 'active',
        credentialGeneration: 1,
        profile: {
          host: 'github.com',
          actorId: '101',
          ownerId: '201',
          repositoryIds: ['301'],
          expiresAt: 1798416000000,
          expirationSource: 'github-header',
          lastCheckedAt: 1798329600000,
        },
        expired: false,
        revokeUrl: 'https://github.com/settings/personal-access-tokens',
      },
    },
  ],
  repositories: [{ workspaceRef: 'workspace', repositoryRef: 'repo', label: 'Work / project' }],
  reminders: {
    due: [{ accountRef: 'work', credentialGeneration: 1, days: 1, expiresAt: 1798416000000 }],
    nextAt: 1798416000000,
  },
});

async function setup(
  page: Page,
  secure = false,
  workerFree = true,
  readSnapshot: () => unknown = sample,
) {
  if (secure) {
    // Secure-context synthetic delivery; no external host or credentials involved.
    await page.route(`${origin}/**`, async (route) => {
      const request = new URL(route.request().url());
      const response = await route.fetch({
        url: `http://127.0.0.1:4173${request.pathname}${request.search}`,
      });
      await route.fulfill({ response });
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'credentials', {
        value: {
          get: async () => ({
            id: 'Y3JlZGVudGlhbA',
            rawId: Uint8Array.of(1).buffer,
            type: 'public-key',
            response: {
              clientDataJSON: Uint8Array.of(1).buffer,
              authenticatorData: Uint8Array.of(2).buffer,
              signature: Uint8Array.of(3).buffer,
              userHandle: null,
            },
            getClientExtensionResults: () => ({}),
          }),
        },
      });
    });
  }
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await mockHostStatus(page);
  await new ChatRelayFixture(page).install([]);
  let method: string | null = null;
  const identity = {
    name: 'Developer',
    email: 'test@example.invalid',
    fingerprint: 'AB'.repeat(20),
  };
  await page.route('**/api/configuration/git-commit', (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      if (body.githubMethod === 'github-app' && body.confirmUnsignedFor !== identity.fingerprint)
        return route.fulfill({ status: 409 });
      method = body.githubMethod;
    }
    return route.fulfill({ json: { ...identity, ...(method ? { githubMethod: method } : {}) } });
  });
  if (secure)
    await page.route('**/api/auth/status', (route) =>
      route.fulfill({ json: { status: 'authenticated', publicOrigin: origin } }),
    );
  await page.route('**/api/auth/login/options', (route) =>
    route.fulfill({
      json: {
        options: {
          challenge: 'c3ludGhldGlj',
          rpId: 'relay.example',
          userVerification: 'required',
          allowCredentials: [],
        },
      },
    }),
  );
  await page.route('**/api/auth/login/verify', (route) =>
    route.fulfill({ json: { status: 'authenticated' } }),
  );
  const actions: string[] = [];
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() === 'GET') {
      const value = readSnapshot();
      return route.fulfill({
        status: value === null ? 503 : 200,
        json: value === null ? { code: 'GITHUB_ACCOUNT_UNAVAILABLE' } : value,
        headers: { 'cache-control': 'no-store' },
      });
    }
    const body = route.request().postDataJSON();
    actions.push(body.action);
    return route.fulfill({
      json:
        body.action === 'diagnose'
          ? {
              diagnostic: {
                identity: 'verified',
                repositoryRead: 'verified',
                writes: 'untested',
                reason: 'ok',
                remediation: 'none',
                actorId: '101',
                ownerId: '201',
                repositoryId: '301',
                requiredPermissions: null,
                retryAt: null,
                observedAt: 1,
              },
            }
          : { completed: true },
    });
  });
  await page.route(`**${path}/entry`, (route) =>
    route.fulfill({
      json: { ticket: '11111111-1111-4111-8111-111111111111', expiresIn: 60 },
      headers: { 'cache-control': 'no-store' },
    }),
  );
  await page.goto(secure ? `${origin}/${workerFree ? '?private-token-entry=1' : ''}` : '/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Configuration' });
  await dialog.getByRole('tab', { name: 'GitHub accounts', exact: true }).click();
  if (readSnapshot() !== null && githubSnapshotAvailable(readSnapshot()))
    await dialog.getByLabel('Connection', { exact: true }).selectOption('work');
  return { dialog, actions };
}

function githubSnapshotAvailable(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'available' in value && value.available === true;
}

test('switches publication explicitly, warns beside the retained fingerprint and accepts an existing gh token', async ({
  page,
}) => {
  const { dialog } = await setup(page, true, true, () => ({
    ...sample(),
    accounts: [],
    repositories: [],
    defaultAccountRef: null,
    available: false,
    browserEntryAvailable: false,
    ghEntryAvailable: true,
  }));
  const choose = dialog.getByLabel('GitHub method');
  const save = dialog.getByRole('button', { name: 'Save GitHub method' });
  const warning = 'The Codex GitHub app cannot GPG-sign commits.';
  await choose.selectOption('github-app');
  await expect(dialog.getByText(warning)).toBeVisible();
  await expect(save).toBeDisabled();
  await dialog.getByLabel(/I confirm unsigned/).check();
  await save.click();
  await expect(dialog.getByText(/GitHub method saved/)).toBeVisible();
  await expect(dialog.getByText('Generate token', { exact: true })).toHaveCount(0);
  const gitTab = dialog.getByRole('tab', { name: 'Git and GPG' });
  await gitTab.click();
  await dialog.getByText('Git commits', { exact: true }).click();
  await expect(dialog.getByText(warning)).toBeVisible();
  await expect(dialog.getByLabel(/GPG fingerprint/)).toHaveValue('AB'.repeat(20));
  await dialog.getByRole('tab', { name: 'GitHub accounts' }).click();
  await expect(choose).toHaveValue('github-app');
  await choose.selectOption('gh');
  await save.click();
  await expect(dialog.getByText('Generate token', { exact: true })).toBeVisible();
  await expect(dialog.getByText(warning)).toHaveCount(0);
  let submitted = false;
  await page.route('**' + path + '/secret', (route) => {
    submitted = route.request().postData() === marker;
    return route.fulfill({ json: { completed: true } });
  });
  await dialog.getByLabel(/authorize changing/).check();
  await dialog.getByRole('button', { name: 'Verify passkey to enter token' }).click();
  const field = dialog.getByLabel('GitHub token (hidden)', { exact: true });
  await field.fill(marker);
  await dialog.getByRole('button', { name: 'Submit token once' }).click();
  await expect(dialog.getByText('GitHub CLI signed in on the host.')).toBeVisible();
  expect(submitted).toBe(true);
  await expect(field).toHaveCount(0);
  await gitTab.click();
  await expect(dialog.getByLabel(/GPG fingerprint/)).toHaveValue('AB'.repeat(20));
  await expect(dialog.getByText(warning)).toHaveCount(0);
});

for (const viewport of [
  { width: 360, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  for (const scale of [100, 200]) {
    test(`github-controls-2 connections and reminders ${viewport.width}x${viewport.height} font ${scale}`, async ({
      page,
    }, info) => {
      await page.setViewportSize(viewport);
      const { dialog } = await setup(page);
      await page.locator('html').evaluate((el, value) => {
        el.style.fontSize = `${value}%`;
      }, scale);
      await expect(
        dialog.getByText('Actor ID 101; owner ID 201; repository IDs 301'),
      ).toBeVisible();
      await expect(dialog.getByText(/1-day expiry reminder/)).toBeVisible();
      await expect(
        dialog.getByText(/Browser token entry requires authenticated HTTPS/),
      ).toBeVisible();
      await page.keyboard.press('Tab');
      const section = dialog.locator('.github-accounts');
      const controls = section.locator(
        'input:not(:disabled), select:not(:disabled), button:not(:disabled), a',
      );
      for (const control of await controls.all()) {
        await control.focus();
        await expect(control).toBeFocused();
        await expect(control).toBeInViewport({ ratio: 1 });
        await expect
          .poll(async () =>
            control.evaluate((el) => {
              const box = el.getBoundingClientRect(),
                container = el.closest('.configuration-content')!.getBoundingClientRect(),
                css = getComputedStyle(el);
              const outline =
                Number.parseFloat(css.outlineWidth) + Number.parseFloat(css.outlineOffset);
              return (
                css.outlineStyle !== 'none' &&
                box.left - outline >= container.left &&
                box.right + outline <= container.right &&
                box.top - outline >= container.top &&
                box.bottom + outline <= container.bottom
              );
            }),
          )
          .toBe(true);
      }
      await dialog.getByLabel('Resource owner ID', { exact: true }).focus();
      await page.screenshot({
        path: screenshotPath(
          `github-controls-2-${viewport.width}x${viewport.height}-${scale}-form-focus.png`,
        ),
      });
      await dialog.getByRole('button', { name: 'Refresh GitHub accounts' }).focus();
      await page.screenshot({
        path: screenshotPath(
          `github-controls-2-${viewport.width}x${viewport.height}-${scale}-reminders-focus.png`,
        ),
      });
      await info.attach('scope', {
        body: 'Synthetic actor 101, owner 201, repository 301. All captures contain public metadata only.',
        contentType: 'text/plain',
      });
      expect(
        await dialog
          .locator('.configuration-content')
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    });
  }
}

test('github-controls-2 trusted HTTPS write-only entry clears success, failure, tab and close without browser persistence', async ({
  page,
}) => {
  const { dialog } = await setup(page, true);
  expect(
    await page.evaluate(
      async () =>
        !navigator.serviceWorker.controller &&
        (await navigator.serviceWorker.getRegistrations()).length === 0,
    ),
  ).toBe(true);
  const publicMessages: string[] = [];
  page.on('console', (event) => publicMessages.push(event.text()));
  page.on('pageerror', (event) => publicMessages.push(event.message));
  let submissions = 0;
  let goodBody = false;
  await page.route(`**${path}/secret`, async (route) => {
    submissions++;
    goodBody = route.request().postData() === marker;
    await route.fulfill({
      status: submissions === 1 ? 200 : 409,
      json: submissions === 1 ? { completed: true } : { code: 'GITHUB_ACCOUNT_UNAVAILABLE' },
      headers: { 'cache-control': 'no-store' },
    });
  });
  async function entry() {
    const trust = dialog.getByLabel(
      'I trust this browser and confirm TLS request bodies are not captured',
    );
    await trust.check();
    await dialog.getByRole('button', { name: 'Verify passkey for write-only entry' }).click();
    return dialog.getByLabel('GitHub token (hidden)', { exact: true });
  }
  async function scan() {
    const clean = await page.evaluate(async (needle) => {
      const values = [
        document.documentElement.outerHTML,
        location.href,
        JSON.stringify(localStorage),
        JSON.stringify(sessionStorage),
        JSON.stringify(history.state),
        JSON.stringify(performance.getEntries().map((entry) => entry.name)),
      ];
      for (const info of await indexedDB.databases()) {
        if (!info.name) continue;
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const opening = indexedDB.open(info.name!);
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(new Error('Cache scan unavailable'));
        });
        try {
          for (const store of database.objectStoreNames) {
            values.push(
              JSON.stringify(
                await new Promise<unknown>((resolve, reject) => {
                  const reading = database
                    .transaction(store, 'readonly')
                    .objectStore(store)
                    .getAll();
                  reading.onsuccess = () => resolve(reading.result);
                  reading.onerror = () => reject(new Error('Cache scan unavailable'));
                }),
              ),
            );
          }
        } finally {
          database.close();
        }
      }
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          values.push(request.url);
          const response = await cache.match(request);
          if (response) values.push(await response.text());
        }
      }
      return values.every((value) => !value.includes(needle));
    }, marker);
    expect(clean).toBe(true);
    expect(publicMessages.some((message) => message.includes(marker))).toBe(false);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const field = await entry();
    await field.fill(marker);
    await dialog.getByRole('button', { name: 'Submit token once' }).click();
    await expect(field).toHaveCount(0);
    expect(goodBody).toBe(true);
    await expect(dialog.getByText('Actor ID 101; owner ID 201; repository IDs 301')).toBeVisible();
    await scan();
  }
  let field = await entry();
  await field.fill(marker);
  await dialog.getByRole('tab', { name: 'General', exact: true }).click();
  await scan();
  await dialog.getByRole('tab', { name: 'GitHub accounts', exact: true }).click();
  await dialog.getByLabel('Connection', { exact: true }).selectOption('work');
  field = await entry();
  await field.fill(marker);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await scan();
  expect(submissions).toBe(2);
});

test('github-controls-2 preserves real loopback worker registration and refuses controlled entry', async ({
  page,
}) => {
  const { dialog } = await setup(page);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await expect(
    dialog.getByRole('button', { name: 'Verify passkey for write-only entry' }),
  ).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Replace via host prompt' })).toBeEnabled();
  await expect(dialog.getByText(/Browser token entry requires authenticated HTTPS/)).toBeVisible();
});

test('github-controls-2 refuses registered workers on synthetic HTTPS without external script requests', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.serviceWorker, 'getRegistrations', { value: async () => [{}] });
  });
  const { dialog } = await setup(page, true);
  await expect(
    dialog.getByRole('button', { name: 'Verify passkey for write-only entry' }),
  ).toHaveCount(0);
  await expect(dialog.getByText(/Browser token entry requires authenticated HTTPS/)).toBeVisible();
});

test('github-controls-2 cancels verification when worker control changes and refuses a late password mount', async ({
  page,
}) => {
  const { dialog } = await setup(page, true);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await page.route('**/api/auth/login/verify', async (route) => {
    entered();
    await held;
    await route.fulfill({ json: { status: 'authenticated' } }).catch(() => {});
  });
  await dialog
    .getByLabel('I trust this browser and confirm TLS request bodies are not captured')
    .check();
  await dialog.getByRole('button', { name: 'Verify passkey for write-only entry' }).click();
  try {
    await reached;
    await page.evaluate(() => {
      Object.defineProperty(navigator.serviceWorker, 'getRegistrations', {
        value: async () => [{}],
      });
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    });
  } finally {
    release();
  }
  await expect(dialog.getByLabel('GitHub token (hidden)', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/Browser token entry requires authenticated HTTPS/)).toBeVisible();
});

test('github-controls-2 clears entry on ticket expiry and pagehide including bfcache restoration', async ({
  page,
}) => {
  await page.clock.install();
  const { dialog } = await setup(page, true);
  async function entry() {
    await dialog
      .getByLabel('I trust this browser and confirm TLS request bodies are not captured')
      .check();
    await dialog.getByRole('button', { name: 'Verify passkey for write-only entry' }).click();
    const field = dialog.getByLabel('GitHub token (hidden)', { exact: true });
    await field.fill(marker);
    return field;
  }
  const expired = await entry();
  await page.clock.fastForward(61000);
  await expect(expired).toHaveCount(0);
  const hidden = await entry();
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
  );
  await expect(hidden).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
  );
  await expect(dialog.getByLabel('GitHub token (hidden)', { exact: true })).toHaveCount(0);
  expect(
    await page.evaluate((needle) => !document.documentElement.outerHTML.includes(needle), marker),
  ).toBe(true);
});

test('github-controls-2 stable repository selection survives reorder and rejects stale refreshes and diagnostics', async ({
  page,
}) => {
  const { dialog } = await setup(page, true);
  const first = { workspaceRef: 'workspace', repositoryRef: 'repo', label: 'Work / project' };
  const second = { workspaceRef: 'workspace', repositoryRef: 'other', label: 'Work / other' };
  let inventory = [first, second];
  let bound: string | null = null;
  const diagnostic = {
    identity: 'verified',
    repositoryRead: 'verified',
    writes: 'untested',
    reason: 'ok',
    remediation: 'none',
    actorId: '101',
    ownerId: '201',
    repositoryId: '301',
    requiredPermissions: null,
    retryAt: null,
    observedAt: 1,
  };
  let holdNext = false,
    release!: () => void,
    entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() === 'GET') {
      const snapshot = { ...sample(), repositories: [...inventory] };
      if (holdNext) {
        holdNext = false;
        entered();
        await held;
      }
      return route.fulfill({ json: snapshot });
    }
    const body = route.request().postDataJSON();
    if (body.action === 'bind') bound = body.repositoryRef;
    return route.fulfill({
      json: body.action === 'diagnose' ? { diagnostic } : { completed: true },
    });
  });
  const picker = dialog.getByLabel('Host repository', { exact: true });
  const refresh = dialog.getByRole('button', { name: 'Refresh GitHub accounts' });
  const firstKey = JSON.stringify(['workspace', 'repo']);
  await refresh.click();
  await expect(picker.locator('option')).toHaveCount(3);
  await expect(picker).toHaveValue(firstKey);
  await dialog.getByRole('button', { name: 'Test selected repository' }).click();
  await expect(dialog.getByText(/Identity: verified; repository read: verified/)).toBeVisible();
  inventory = [second, first];
  await refresh.click();
  await expect(picker).toHaveValue(firstKey);
  await expect(dialog.getByText(/Identity: verified; repository read: verified/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Bind selected connection' }).click();
  await expect.poll(() => bound).toBe('repo');
  await expect(refresh).toBeEnabled();
  holdNext = true;
  await refresh.click();
  await reached;
  try {
    inventory = [second];
    await refresh.click();
    await expect(picker.locator('option')).toHaveCount(2);
    await expect(picker).toHaveValue('');
  } finally {
    release();
  }
  await expect(picker).toHaveValue('');
  await expect(dialog.getByRole('button', { name: 'Bind selected connection' })).toBeDisabled();
});

test('github-controls-2 clears retained input bytes on browser tab hiding and fences late preparation', async ({
  page,
}) => {
  const { dialog } = await setup(page, true);
  const prepare = dialog.getByRole('button', { name: 'Verify passkey for write-only entry' });
  const trust = dialog.getByLabel(
    'I trust this browser and confirm TLS request bodies are not captured',
  );
  await trust.check();
  await prepare.click();
  const field = dialog.getByLabel('GitHub token (hidden)', { exact: true });
  await field.fill(marker);
  const retained = await field.elementHandle();
  async function visibility(value: 'visible' | 'hidden') {
    await page.evaluate((state) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);
  }
  await visibility('hidden');
  expect(await retained!.evaluate((input) => (input as HTMLInputElement).value.length === 0)).toBe(
    true,
  );
  await expect(field).toHaveCount(0);
  await visibility('visible');
  await expect(field).toHaveCount(0);
  await expect(trust).not.toBeChecked();

  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await page.route('**/api/auth/login/verify', async (route) => {
    entered();
    await held;
    await route.fulfill({ json: { status: 'authenticated' } }).catch(() => {});
  });
  await trust.check();
  await prepare.click();
  try {
    await reached;
    await visibility('hidden');
  } finally {
    release();
  }
  await expect(field).toHaveCount(0);
  await visibility('visible');
  await expect(dialog.getByRole('button', { name: 'Replace via host prompt' })).toBeEnabled();
  await expect(prepare).toBeDisabled();
  await expect(trust).not.toBeChecked();
  await expect(field).toHaveCount(0);
  expect(await retained!.evaluate((input) => (input as HTMLInputElement).value.length === 0)).toBe(
    true,
  );
  await retained!.dispose();
});

test('github-controls-2 read failures replace loading and stale actions with safe retry and recover', async ({
  page,
}) => {
  let value: unknown = null;
  const { dialog, actions } = await setup(page, true, true, () => value);
  const failed = dialog.getByText(
    'GitHub connections could not be refreshed. Retry before changing connections.',
    { exact: true },
  );
  const refresh = dialog.getByRole('button', { name: 'Refresh GitHub accounts' });
  await expect(failed).toBeVisible();
  await expect(dialog.getByText('Reading GitHub connections…', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('Connection', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('alert').first()).toBeVisible();
  value = { malformed: true };
  await refresh.click();
  await expect(failed).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Use as default' })).toHaveCount(0);
  value = sample();
  await refresh.click();
  await dialog.getByLabel('Connection', { exact: true }).selectOption('work');
  await expect(dialog.getByRole('button', { name: 'Use as default' })).toBeEnabled();
  value = null;
  await refresh.click();
  await expect(failed).toBeVisible();
  for (const name of [
    'Use as default',
    'Remove locally',
    'Replace via host prompt',
    'Bind selected connection',
    'Verify passkey for write-only entry',
  ])
    await expect(dialog.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('GitHub token (hidden)', { exact: true })).toHaveCount(0);
  value = sample();
  await refresh.click();
  await expect(dialog.getByText('Actor ID 101; owner ID 201; repository IDs 301')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Use as default' })).toBeEnabled();
  expect(actions).toHaveLength(0);
});
