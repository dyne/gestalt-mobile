/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, test } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';

test('opens an isolated preview tab and stops the selected chat preview', async ({
  page,
  context,
}) => {
  const origin = 'https://preview.example:8443';
  const methods: string[] = [];
  const fixture = new ChatRelayFixture(page);
  await mockAuthenticatedStatus(page);
  await fixture.install([
    {
      id: 'preview-session',
      state: 'ready',
      desiredState: 'active',
      threadId: 'thread',
      workspaceId: 'workspace',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: null,
      pendingInteractions: [],
    },
  ]);
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({
      json: {
        workspaces: [],
        profiles: [],
        sessions: fixture.sessions,
        capabilities: { preview: true },
      },
    }),
  );
  await page.route('**/api/sessions/preview-session/preview', (route) => {
    const method = route.request().method();
    methods.push(method);
    return method === 'POST'
      ? route.fulfill({
          json: {
            url: `${origin}/.gestalt-preview#one-time-code`,
            target: { origin, targetPort: 6417 },
          },
        })
      : route.fulfill({ status: 204 });
  });
  await context.route(`${origin}/.gestalt-preview`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>Local preview</h1>' }),
  );

  fixture
    .deferTurn('preview-session')
    .resolve({ kind: 'fulfill', status: 202, body: { activeTurnId: 'setup' } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const menu = page.getByRole('button', { name: 'Open menu' });
  const draft = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await draft.fill('Keep this draft');
  await menu.click();
  const start = page.getByRole('button', { name: 'Start Preview', exact: true });
  await expect(start.locator('svg[aria-hidden="true"] use')).toHaveAttribute('href', /#play$/);
  const opened = context.waitForEvent('page');
  await start.click();
  const preview = await opened;
  await expect(preview.getByRole('heading', { name: 'Local preview' })).toBeVisible();
  expect(await preview.evaluate(() => window.opener === null)).toBe(true);
  await expect.poll(() => fixture.commands.length).toBe(1);
  const [command] = fixture.commands;
  expect(command).toMatchObject({ kind: 'turn', sessionId: 'preview-session' });
  const { text } = command!.body as { text: string };
  for (const fragment of [
    '127.0.0.1:6417',
    origin,
    'preview.example',
    '--strictPort',
    'vite.server',
    'Host header set to preview.example:8443',
    'Hugo',
    'Astro',
  ])
    expect(text).toContain(fragment);
  expect(text).not.toContain('one-time-code');
  await expect(draft).toHaveValue('Keep this draft');

  const queued = page.waitForRequest('**/api/sessions/preview-session/turns/setup/queue');
  await page.route('**/api/sessions/preview-session/turns/setup/queue', (route) =>
    route.fulfill({ json: { activeTurnId: 'setup' } }),
  );
  await menu.click();
  await start.click();
  expect((await queued).postDataJSON()).toEqual({ text });

  await menu.click();
  const stop = page.getByRole('button', { name: 'Stop Preview', exact: true });
  await expect(stop.locator('svg[aria-hidden="true"] use')).toHaveAttribute('href', /#stop$/);
  await stop.click();
  await expect(page.getByText('Preview stopped.')).toBeVisible();
  expect(methods).toEqual(['POST', 'POST', 'DELETE']);
});
