/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test, type Page } from '@playwright/test';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '../../src/server/cli.js';
import { composeRelayApp } from '../../src/server/composition.js';
import { workspaceId } from '../../src/server/platform/catalog/workspace-id.js';
import type { AppServer } from '../../src/server/platform/codex/session-runtime.js';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { hostStatusRoute, hostStatusSample, mockHostStatus } from './host-status-fixture.js';
import {
  mockStartupSettings,
  startupSettingsRoute,
  startupSettingsSample,
} from './startup-settings-fixture.js';

async function openConfiguration(page: Page) {
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  return page.getByRole('dialog', { name: 'Configuration' });
}

test('chooses independent Org Plan models and offers the selected model’s supported depths', async ({
  page,
}) => {
  await mockAuthenticatedStatus(page);
  await new ChatRelayFixture(page).install([]);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  const defaults: Record<string, { model: string; reasoningEffort: string }> = {};
  const models = [
    { id: 'coding', reasoningEfforts: ['minimal', 'medium'] },
    { id: 'auditing', reasoningEfforts: ['high', 'xhigh'] },
  ];
  await page.route('**/api/configuration/org-plan-models', (route) => {
    if (route.request().method() === 'PUT') {
      const { role, pair } = route.request().postDataJSON();
      if (pair) defaults[role] = pair;
      else delete defaults[role];
    }
    return route.fulfill({ json: { models, defaults } });
  });
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await dialog.getByRole('tab', { name: 'Agents and models', exact: true }).click();
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  const executor = dialog.getByRole('group', { name: 'L1 executor' });
  const reviewer = dialog.getByRole('group', { name: 'Terminal reviewer' });
  await executor.getByRole('combobox', { name: 'Model', exact: true }).selectOption('coding');
  await executor
    .getByRole('combobox', { name: 'Thinking depth', exact: true })
    .selectOption('minimal');
  await executor.getByRole('button').click();
  await reviewer.getByRole('combobox', { name: 'Model', exact: true }).selectOption('auditing');
  await expect(
    reviewer.getByRole('combobox', { name: 'Thinking depth', exact: true }).locator('option'),
  ).toHaveText(['high', 'xhigh']);
  await reviewer
    .getByRole('combobox', { name: 'Thinking depth', exact: true })
    .selectOption('xhigh');
  await reviewer.getByRole('button').click();
  await expect(reviewer.getByRole('button')).toBeDisabled();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openConfiguration(page);
  await dialog.getByRole('tab', { name: 'Agents and models', exact: true }).click();
  await dialog.getByText('Org Plan agents', { exact: true }).click();
  await expect(executor.getByRole('combobox', { name: 'Thinking depth', exact: true })).toHaveValue(
    'minimal',
  );
  await expect(reviewer.getByRole('combobox', { name: 'Thinking depth', exact: true })).toHaveValue(
    'xhigh',
  );
});
test('opts into goal supervision and retains the selection when Configuration reopens', async ({
  page,
}) => {
  await mockAuthenticatedStatus(page);
  await new ChatRelayFixture(page).install([]);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  await page.goto('/');
  const dialog = await openConfiguration(page);
  await dialog.getByRole('tab', { name: 'Agents and models', exact: true }).click();
  const control = dialog.getByRole('checkbox', { name: /Use Codex goals/ });
  await expect(control).toBeEnabled();
  await expect(control).not.toBeChecked();
  await control.click();
  await expect(control).toBeChecked();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await openConfiguration(page);
  await dialog.getByRole('tab', { name: 'Agents and models', exact: true }).click();
  await expect(control).toBeEnabled();
  await expect(control).toBeChecked();
});

test('retains the startup draft after host polling and a failed save', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  await mockStartupSettings(page);
  await new ChatRelayFixture(page).install([]);
  await page.clock.install();
  let requests = 0;
  let submitted: unknown;
  const refreshedAt = '2026-12-06T12:00:15.000Z';
  await page.route(hostStatusRoute, (route) =>
    route.fulfill({
      json: requests++ === 0 ? hostStatusSample : { ...hostStatusSample, observedAt: refreshedAt },
    }),
  );
  await page.route(startupSettingsRoute, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: startupSettingsSample });
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 400, json: { code: 'INVALID_WORKSPACE_ROOT' } });
  });

  await page.goto('/');
  const dialog = await openConfiguration(page);
  const input = dialog.getByRole('textbox', { name: 'Startup default' });
  const hostStatus = dialog.getByRole('region', { name: 'Host status', includeHidden: true });
  const draft = '/srv/another workspace';
  await expect(hostStatus.locator('time')).toHaveAttribute('datetime', hostStatusSample.observedAt);
  await input.fill(draft);
  await page.clock.fastForward(15_000);
  await expect(hostStatus.locator('time')).toHaveAttribute('datetime', refreshedAt);
  await expect(input).toHaveValue(draft);
  const save = dialog.getByRole('button', { name: 'Save workspace', exact: true });
  await save.click();
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('Enter an absolute directory path the relay can read');
  await expect(alert).toBeInViewport();
  expect(submitted).toEqual({ workspaceRoot: draft });
  await expect(input).toHaveValue(draft);
  await expect(save).toBeEnabled();
  await expect(dialog.getByText(startupSettingsSample.savedRoot, { exact: true })).toBeVisible();
  expect(requests).toBe(2);
});

test('reports clipboard failure and leaves the full data path selectable', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  await new ChatRelayFixture(page).install([]);
  await mockHostStatus(page);
  await mockStartupSettings(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async () => {
        throw new Error('test denied clipboard permission');
      },
    });
    Object.defineProperty(document, 'execCommand', { value: () => false });
  });

  await page.goto('/');
  const dialog = await openConfiguration(page);
  const copy = dialog.getByRole('button', { name: 'Copy data directory' });
  await copy.click();
  await expect(dialog.getByRole('alert')).toContainText('The data directory could not be copied.');
  const path = dialog.getByText(startupSettingsSample.effectiveDataDir, { exact: true });
  await expect(path).toBeVisible();
  await expect(path).not.toHaveCSS('user-select', 'none');
  await expect(copy).toBeFocused();
});

test('saves from the menu, retains a running turn and uses the workspace default on the next CLI launch', async ({
  page,
  request,
}) => {
  const fixture = await mkdtemp(join(tmpdir(), 'gestalt-startup-flow-'));
  const root = join(fixture, 'current');
  const workspace = join(root, 'workspace');
  const nextRoot = join(fixture, 'next workspace');
  const dataDir = join(fixture, 'relay data');
  const writers: string[][] = [];
  let app: Awaited<ReturnType<typeof composeRelayApp>> | undefined;
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(nextRoot);
    const port = await reservePort();
    const url = `http://127.0.0.1:${port}`;
    const start = async (rootOverride?: string) => {
      const signals = new EventEmitter() as Pick<NodeJS.Process, 'once' | 'removeListener'>;
      const result = await runCli({
        args: [
          '--port',
          String(port),
          '--data-dir',
          dataDir,
          '--disable-passkey-auth',
          '--disable-test-runner',
          ...(rootOverride ? ['--cwd', rootOverride] : []),
        ],
        cwd: fixture,
        homeDirectory: join(fixture, 'home'),
        moduleUrl: new URL('../../dist/server/server/main.js', import.meta.url).href,
        signalSource: signals,
        stdout: { write: () => true },
        stderr: { write: () => true },
        probeCodexVersion: async () => 'codex-cli 0.144.3',
        readPlaywrightComponent: async () => ({
          id: 'playwright',
          label: 'Playwright MCP',
          version: null,
        }),
        compose: async (options) => {
          app = await composeRelayApp({
            ...options,
            staticDir: resolve('dist/client'),
            profiles: {
              list: async () => [{ name: 'default', state: 'ok', status: 'ready' }],
              require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
            },
            launchAppServer: () => browserFixtureWriter(writers),
          });
          return app;
        },
      });
      expect(result).toBe(0);
    };
    await start(root);
    const created = await request.post(`${url}/api/sessions`, {
      data: { workspaceId: workspaceId(workspace), profile: 'default', provider: 'codex' },
    });
    expect(created.status()).toBe(202);
    const session = (await created.json()) as { id: string };
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
    await page.goto(url);
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    const composer = page.getByRole('textbox', { name: 'Prompt' });
    await expect(composer).toBeEditable();

    const dialog = await openConfiguration(page);
    const workspaceSettings = dialog.getByRole('region', { name: 'Workspace root' });
    await expect(workspaceSettings.getByText(root, { exact: true })).toBeVisible();
    await expect(workspaceSettings.getByText(/This launch uses/)).toBeVisible();
    await expect(workspaceSettings.getByText('Saved for next start')).toHaveCount(0);
    const input = workspaceSettings.getByRole('textbox', { name: 'Startup default' });
    await expect(input).toHaveValue(root);
    await input.fill(nextRoot);
    await workspaceSettings.getByRole('button', { name: 'Save workspace', exact: true }).click();
    await expect(dialog.getByText('Workspace default saved for next start.')).toBeInViewport();
    await expect(workspaceSettings.getByText('Saved for next start')).toBeVisible();
    for (const path of [root, nextRoot])
      await expect(workspaceSettings.getByText(path, { exact: true })).toBeVisible();

    await dialog.getByRole('button', { name: 'Copy data directory' }).click();
    await expect(dialog.getByText('Data directory copied.')).toBeInViewport();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(dataDir);

    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const turn = page.waitForResponse(`${url}/api/sessions/${session.id}/turns`);
    const prompt = 'Synthetic prompt after saving the workspace default';
    await composer.fill(prompt);
    await page.getByRole('button', { name: 'Send prompt' }).click();
    expect((await turn).status()).toBe(202);
    const startedThreads = writers.filter((writer) => writer.includes('thread/start'));
    expect(startedThreads).toHaveLength(1);
    expect(startedThreads[0]).toContain('turn/start');

    const running = async () => (await request.get(`${url}/api/sessions/${session.id}`)).json();
    const beforeProxyChanges = await running();
    expect(beforeProxyChanges.activeTurnId).toBe('settings-browser-turn');
    const proxyDialog = await openConfiguration(page);
    await proxyDialog.getByRole('tab', { name: 'Advanced', exact: true }).click();
    const proxySettings = proxyDialog.getByRole('region', { name: 'HTTP proxy' });
    await proxySettings
      .getByRole('textbox', { name: 'Proxy URL' })
      .fill('http://proxy.invalid:8080');
    await proxySettings.getByRole('button', { name: 'Save proxy' }).click();
    await expect(proxySettings.getByText('http://proxy.invalid:8080')).toBeVisible();
    expect(await running()).toMatchObject({
      threadId: beforeProxyChanges.threadId,
      activeTurnId: beforeProxyChanges.activeTurnId,
    });
    const clearProxy = proxySettings.getByRole('button', { name: 'Clear saved proxy' });
    await clearProxy.click();
    await expect(proxySettings.getByText('http://proxy.invalid:8080')).toHaveCount(0);
    await expect(clearProxy).toBeDisabled();
    expect(await running()).toMatchObject({
      threadId: beforeProxyChanges.threadId,
      activeTurnId: beforeProxyChanges.activeTurnId,
    });
    expect(writers.filter((writer) => writer.includes('thread/start'))).toHaveLength(1);

    await page.goto('about:blank');
    await app?.close();
    await start();
    await page.goto(url);
    const relaunched = await openConfiguration(page);
    const relaunchedRoot = relaunched.getByRole('region', { name: 'Workspace root' });
    await expect(relaunchedRoot.getByText(nextRoot, { exact: true })).toBeVisible();
    await expect(relaunchedRoot.getByText('Saved for next start')).toHaveCount(0);
    await expect(relaunchedRoot.getByText(/This launch uses/)).toHaveCount(0);
    await expect(relaunchedRoot.getByRole('textbox', { name: 'Startup default' })).toHaveValue(
      nextRoot,
    );
  } finally {
    await page.goto('about:blank').catch(() => undefined);
    await app?.close();
    await rm(fixture, { recursive: true, force: true });
  }
});

async function reservePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return address.port;
}

function browserFixtureWriter(writers: string[][]): AppServer {
  const calls: string[] = [];
  writers.push(calls);
  return {
    rpc: {
      request: async (method, params) => {
        calls.push(method);
        if (method === 'model/list') return { data: [{ id: 'gpt-5.6-terra' }] };
        if (method === 'thread/start') return { thread: { id: 'settings-browser-thread' } };
        if (method === 'thread/read')
          return {
            thread: { id: 'settings-browser-thread', status: { type: 'idle' }, turns: [] },
          };
        if (method === 'turn/start') return { turn: { id: 'settings-browser-turn' } };
        if (method === 'skills/list')
          return {
            data: [{ cwd: (params as { cwds: string[] }).cwds[0], skills: [], errors: [] }],
          };
        return {};
      },
      onNotification: () => () => {},
      onServerRequest: () => () => {},
    },
    close() {},
    closeAndWait: async () => {},
    onExit: () => () => {},
  };
}
