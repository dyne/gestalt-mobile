/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { ChatRelayFixture } from './chat-relay-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';
import { screenshotPath } from './screenshot-path.js';

test('Ready duration advances locally and survives switching tabs', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.clock.install({ time: new Date('2026-10-18T12:00:00Z') });
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'ready',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: null,
      pendingInteractions: [],
    },
  ]);
  fixture.snapshot('session-1', chatSnapshot());
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Ready since less than a minute ago');
  const historyReads = fixture.protocol.filter((entry) => entry.kind === 'history').length;
  await page.clock.fastForward(90_000);
  await expect(page.getByRole('status')).toHaveText('Ready since 1 minute ago');
  expect(fixture.protocol.filter((entry) => entry.kind === 'history')).toHaveLength(historyReads);
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page.clock.fastForward(60_000);
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Ready since 2 minutes ago');
  fixture.event('session-1', 1, 'session.updated', { activeTurnId: 'turn-1' });
  await expect(page.getByRole('status')).toHaveText('Codex is working…');
  fixture.event('session-1', 2, 'turnCompleted', null);
  await expect(page.getByRole('status')).toHaveText('Ready since less than a minute ago');
});

async function waitForSettledScroll(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let stableFrames = 0;
        let previous = window.scrollY;
        const observe = () => {
          const current = window.scrollY;
          stableFrames = current === previous ? stableFrames + 1 : 0;
          previous = current;
          if (stableFrames === 3) resolve();
          else requestAnimationFrame(observe);
        };
        requestAnimationFrame(observe);
      }),
  );
}

test('the first prompt remains at the bottom after refreshing a turn with queued input', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'new-session',
      state: 'ready',
      threadId: 'new-thread',
      workspaceId: 'workspace',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: null,
    },
  ]);
  fixture.snapshot('new-session', chatSnapshot());
  fixture.deferTurn('new-session').resolve({
    kind: 'fulfill',
    status: 201,
    body: { activeTurnId: 'first-turn' },
  });
  await page.route('**/api/sessions/new-session/turns/first-turn/queue', (route) =>
    route.fulfill({ json: { activeTurnId: 'first-turn' } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('Review the workspace');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(prompt).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Choose prompt action' })).toBeVisible();
  await prompt.fill('Focus on the tests');
  await page.getByRole('button', { name: 'Choose prompt action' }).click();
  await page.getByRole('button', { name: 'Queue message' }).click();
  await expect(prompt).toHaveValue('');

  fixture.snapshot(
    'new-session',
    chatSnapshot({
      items: [
        { id: 'first', kind: 'user', text: 'Review the workspace', turnId: 'first-turn' },
        { id: 'next', kind: 'user', text: 'Focus on the tests', turnId: 'first-turn' },
        {
          id: 'answer',
          kind: 'agent',
          text: Array.from({ length: 50 }, (_, i) => `Workspace review paragraph ${i + 1}.`).join(
            '\n\n',
          ),
          phase: 'final_answer',
          turnId: 'first-turn',
        },
      ],
    }),
  );
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByText(/Workspace review paragraph 1\./)).toBeAttached();
  const transcript = page.getByRole('list', { name: 'Chat messages' });
  await expect(transcript.getByText('Focus on the tests', { exact: true })).toHaveCount(1);
  const oldest = transcript.locator(':scope > li').last();
  await expect(oldest).toContainText('Review the workspace');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(oldest).toBeInViewport();
});

async function centerEvidence(page: Page, target: Locator): Promise<void> {
  await target.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'auto' }));
  await waitForSettledScroll(page);
  const [targetBox, headerBox, navigationBox] = await Promise.all([
    target.boundingBox(),
    page.locator('.app-header').boundingBox(),
    page.getByLabel('Primary').boundingBox(),
  ]);
  expect(targetBox).not.toBeNull();
  expect(headerBox).not.toBeNull();
  expect(navigationBox).not.toBeNull();
  expect(targetBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
  expect(targetBox!.y + targetBox!.height).toBeLessThanOrEqual(navigationBox!.y);
}

const multiTurnItems = [
  {
    id: 'prompt-1',
    kind: 'user',
    text: 'first canonical prompt',
    turnId: 'turn-1',
    operationId: 'client-turn-1',
    occurredAt: Date.parse('2026-01-01T12:00:00.000Z'),
  },
  {
    id: 'answer-1',
    kind: 'agent',
    text: 'first canonical answer',
    turnId: 'turn-1',
    phase: 'final_answer',
    occurredAt: Date.parse('2026-01-01T12:01:00.000Z'),
  },
  {
    id: 'prompt-2',
    kind: 'user',
    text: 'second canonical prompt',
    turnId: 'turn-2',
    operationId: 'client-turn-2',
    occurredAt: Date.parse('2026-01-01T12:03:00.000Z'),
  },
  {
    id: 'answer-2',
    kind: 'agent',
    text: 'second canonical answer',
    turnId: 'turn-2',
    phase: 'final_answer',
    occurredAt: Date.parse('2026-01-01T12:05:00.000Z'),
  },
];

async function expectTimeline(page: Page, labels: string[]): Promise<void> {
  const entries = page.getByLabel('Chat messages').getByRole('listitem');
  await expect(entries).toHaveCount(labels.length);
  const actual = await entries.allTextContents();
  labels.toReversed().forEach((label, index) => expect(actual[index]).toContain(label));
}

test('queues an active turn with Ctrl+Enter or replaces it from the action control', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'turnActive',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: 'turn-1',
      pendingInteractions: [],
    },
  ]);
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      activeTurnId: 'turn-1',
      items: [{ id: 'prompt-1', kind: 'user', text: 'working prompt', turnId: 'turn-1' }],
    }),
  );
  const queued: Array<{ body: unknown; idempotencyKey: string | null }> = [];
  let interrupts = 0;
  await page.route('**/api/sessions/session-1/turns/turn-1/queue', async (route) => {
    queued.push({
      body: route.request().postDataJSON(),
      idempotencyKey: await route.request().headerValue('idempotency-key'),
    });
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ accepted: true, activeTurnId: 'turn-1' }),
    });
  });
  await page.route('**/api/sessions/session-1/turns/turn-1/interrupt', async (route) => {
    interrupts++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accepted: true }),
    });
  });
  const replacement = fixture.deferTurn('session-1');

  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await expect(page.getByRole('button', { name: 'Choose prompt action' })).toBeVisible();
  await prompt.fill('focus on tests');
  await expect(page.getByRole('button', { name: 'Choose prompt action' })).toBeVisible();
  await prompt.press('Control+Enter');
  await expect.poll(() => queued.length).toBe(1);
  expect(queued[0]?.body).toEqual({ text: 'focus on tests' });
  expect(queued[0]?.idempotencyKey).toBeTruthy();
  await expect(prompt).toHaveValue('');
  await expect(page.getByText('focus on tests')).toBeVisible();

  await prompt.fill('start over');
  await page.getByRole('button', { name: 'Choose prompt action' }).click();
  await page.getByRole('button', { name: 'Interrupt and send' }).click();
  await expect.poll(() => interrupts).toBe(1);
  await expect.poll(() => fixture.commands.length).toBe(1);
  expect(fixture.commands[0]?.body).toEqual({ text: 'start over' });
  replacement.resolve({ kind: 'fulfill', status: 202, body: { activeTurnId: 'turn-2' } });
  await expect(page.getByText('start over')).toBeVisible();
});

for (const viewport of [
  { name: 'mobile-100', width: 390, height: 844, fontScale: 100 },
  { name: 'tablet-200', width: 768, height: 1024, fontScale: 200 },
]) {
  test(`restores an interleaved canonical timeline with timings (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await mockAuthenticatedStatus(page);
    const fixture = new ChatRelayFixture(page);
    await fixture.install([
      {
        id: 'session-1',
        state: 'ready',
        threadId: 'thread-1',
        workspaceId: 'workspace-1',
        workspacePath: '/workspace',
        profile: 'default',
        activeTurnId: null,
        pendingInteractions: [],
      },
    ]);
    fixture.snapshot(
      'session-1',
      chatSnapshot({
        items: multiTurnItems,
        turns: [
          {
            id: 'turn-1',
            items: [],
            startedAt: multiTurnItems[0]!.occurredAt,
            completedAt: multiTurnItems[1]!.occurredAt,
          },
          {
            id: 'turn-2',
            items: [],
            startedAt: multiTurnItems[2]!.occurredAt,
            completedAt: multiTurnItems[3]!.occurredAt,
          },
        ],
      }),
    );
    await page.goto('/');
    if (viewport.fontScale === 200)
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
    await page.getByRole('button', { name: 'Chat' }).click();
    const labels = [
      'first canonical prompt',
      'first canonical answer',
      'second canonical prompt',
      'second canonical answer',
    ];
    await expectTimeline(page, labels);
    const messageTimes = page.getByLabel('Chat messages').locator('time');
    const before = await messageTimes.evaluateAll((times) => times.map((time) => time.dateTime));
    expect(before).toEqual(
      [
        '2026-01-01T12:00:00.000Z',
        '2026-01-01T12:01:00.000Z',
        '2026-01-01T12:03:00.000Z',
        '2026-01-01T12:05:00.000Z',
      ].toReversed(),
    );
    await expect(page.getByLabel('Chat messages')).toContainText('1 minute later');
    await expect(page.getByLabel('Chat messages')).toContainText('2 minutes later');
    await page.reload();
    await page.getByRole('button', { name: 'Chat' }).click();
    await expectTimeline(page, labels);
    expect(await messageTimes.evaluateAll((times) => times.map((time) => time.dateTime))).toEqual(
      before,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: screenshotPath(`chat-timeline-restored-${viewport.name}.png`),
      fullPage: false,
    });
  });
}

for (const viewport of [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
]) {
  test(
    `converges a live item through an overlapping snapshot, reconnect, and refresh (${viewport.name})`,
    { tag: '@smoke' },
    async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockAuthenticatedStatus(page);
      const fixture = new ChatRelayFixture(page);
      await fixture.install([
        {
          id: 'session-1',
          state: 'ready',
          threadId: 'thread-1',
          workspaceId: 'workspace-1',
          workspacePath: '/workspace',
          profile: 'default',
          activeTurnId: null,
          pendingInteractions: [],
        },
      ]);
      const turn = fixture.deferTurn('session-1');
      await page.goto('/');
      await page.getByRole('button', { name: 'Chat' }).click();
      await page.getByRole('textbox', { name: 'Prompt' }).fill('live convergence prompt');
      await page.getByRole('button', { name: 'Send prompt' }).click();
      await expect(page.getByText('live convergence prompt')).toBeVisible();
      await expect.poll(() => fixture.commands.length).toBe(1);
      expect(fixture.commands[0]).toMatchObject({
        kind: 'turn',
        sessionId: 'session-1',
        body: { text: 'live convergence prompt' },
      });
      turn.resolve({ kind: 'fulfill', status: 202, body: { activeTurnId: 'turn-live' } });
      await expect(page.getByRole('button', { name: 'Choose prompt action' })).toBeVisible();
      const startedAt = '2026-01-01T12:10:00.000Z';
      fixture.event(
        'session-1',
        1,
        'agentMessageStarted',
        {
          itemId: 'answer-live',
          turnId: 'turn-live',
          text: '',
          phase: 'final_answer',
        },
        startedAt,
      );
      fixture.event(
        'session-1',
        2,
        'agentMessageDelta',
        {
          itemId: 'answer-live',
          turnId: 'turn-live',
          text: 'first ',
          phase: 'final_answer',
        },
        '2026-01-01T12:10:10.000Z',
      );
      await expect(page.getByText('first ', { exact: true })).toBeVisible();
      fixture.snapshot(
        'session-1',
        chatSnapshot({
          baseSequence: 2,
          currentSequence: 2,
          activeTurnId: 'turn-live',
          items: [
            {
              id: 'prompt-live',
              kind: 'user',
              text: 'live convergence prompt',
              turnId: 'turn-live',
              operationId: fixture.commands[0]!.idempotencyKey!,
              occurredAt: Date.parse('2026-01-01T12:09:00.000Z'),
            },
          ],
        }),
      );
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      fixture.event(
        'session-1',
        3,
        'agentMessageDelta',
        {
          itemId: 'answer-live',
          turnId: 'turn-live',
          text: 'second ',
          phase: 'final_answer',
        },
        '2026-01-01T12:10:20.000Z',
      );
      fixture.event(
        'session-1',
        4,
        'agentMessageCompleted',
        {
          itemId: 'answer-live',
          turnId: 'turn-live',
          text: 'first second final',
          phase: 'final_answer',
        },
        '2026-01-01T12:10:30.000Z',
      );
      await expect(page.getByText('first second final', { exact: true })).toBeVisible();
      const datetime = await page
        .getByText('first second final', { exact: true })
        .locator('xpath=ancestor::li')
        .locator('time')
        .getAttribute('datetime');
      expect(datetime).toBe(startedAt);
      fixture.snapshot(
        'session-1',
        chatSnapshot({
          baseSequence: 4,
          currentSequence: 4,
          activeTurnId: null,
          items: [
            {
              id: 'prompt-live',
              kind: 'user',
              text: 'live convergence prompt',
              turnId: 'turn-live',
              operationId: fixture.commands[0]!.idempotencyKey!,
              occurredAt: Date.parse('2026-01-01T12:09:00.000Z'),
            },
            {
              id: 'answer-live',
              kind: 'agent',
              text: 'first second final',
              turnId: 'turn-live',
              phase: 'final_answer',
              occurredAt: Date.parse(startedAt),
            },
          ],
          turns: [
            {
              id: 'turn-live',
              items: [],
              startedAt: Date.parse('2026-01-01T12:09:00.000Z'),
              completedAt: Date.parse('2026-01-01T12:10:30.000Z'),
            },
          ],
        }),
      );
      const oldSocket = fixture.sockets.get('session-1');
      fixture.close('session-1');
      await expect.poll(() => fixture.sockets.get('session-1') !== oldSocket).toBe(true);
      await expect(page.getByText('first second final', { exact: true })).toHaveCount(1);
      await expect(page.getByText('live convergence prompt', { exact: true })).toHaveCount(1);
      await page.reload();
      await page.getByRole('button', { name: 'Chat' }).click();
      await expectTimeline(page, ['live convergence prompt', 'first second final']);
      const messageTimes = page.getByLabel('Chat messages').locator('time');
      await expect(messageTimes).toHaveCount(2);
      await expect(messageTimes.first()).toHaveAttribute('datetime', startedAt);
      await expect(page.getByLabel('Chat messages')).toContainText('1 minute later');
      expect((await page.locator('.chat-tail').boundingBox())?.y ?? Infinity).toBeLessThanOrEqual(
        viewport.height,
      );
    },
  );
}

test('retains activity through foreground refresh and restores its completed disclosure', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'turnActive',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: 'turn-1',
      pendingInteractions: [],
    },
  ]);
  const prompt = { id: 'prompt-1', kind: 'user', text: 'run the checks', turnId: 'turn-1' };
  const commentary = {
    id: 'commentary-1',
    kind: 'agent',
    text: 'Checking the project.',
    phase: 'commentary',
    turnId: 'turn-1',
  };
  const answer = {
    id: 'answer-1',
    kind: 'agent',
    text: 'All checks passed.',
    phase: 'final_answer',
    turnId: 'turn-1',
  };
  const activity = {
    id: 'command-1',
    label: 'Command · completed',
    detail: 'npm test',
    turnId: 'turn-1',
  };
  fixture.snapshot(
    'session-1',
    chatSnapshot({ activeTurnId: 'turn-1', items: [prompt, commentary] }),
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect.poll(() => fixture.sockets.has('session-1')).toBe(true);
  fixture.event('session-1', 1, 'activity.updated', activity);
  await expect(page.getByLabel('Current activity')).toContainText('Successful commands');
  await expect(page.getByLabel('Current activity')).toContainText('Failed commands');
  await expect(page.getByLabel('Current activity')).toContainText('1');
  await expect(page.getByLabel('Current activity')).not.toContainText('npm test');

  fixture.snapshot(
    'session-1',
    chatSnapshot({ baseSequence: 1, items: [prompt, commentary, answer] }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('All checks passed.')).toBeVisible();
  const history = page.getByText('All checks passed.').locator('xpath=ancestor::section');
  await expect(history.getByRole('button', { name: 'commentary' })).toBeVisible();
  const activityDisclosure = history.locator('details.work-details');
  await expect(activityDisclosure).toBeVisible();
  await expect(activityDisclosure).not.toHaveAttribute('open', '');
  await activityDisclosure.locator('summary').click();
  await expect(activityDisclosure).toContainText('Successful commands');
  await expect(activityDisclosure).toContainText('Failed commands');
  await expect(activityDisclosure).toContainText('1');
  await expect(activityDisclosure).not.toContainText('npm test');

  fixture.snapshot(
    'session-1',
    chatSnapshot({
      baseSequence: 1,
      items: [prompt, commentary, answer],
      activities: [activity],
    }),
  );
  await page.reload();
  await page.getByRole('button', { name: 'Chat' }).click();
  const restored = page.getByText('All checks passed.').locator('xpath=ancestor::section');
  await expect(restored.locator('details.work-details')).toBeVisible();
});

test('summarizes repeated file changes with counts and latest touch time on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'ready',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: null,
      pendingInteractions: [],
    },
  ]);
  const now = Date.now();
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      items: [
        {
          id: 'answer-1',
          kind: 'agent',
          text: 'Implemented.',
          phase: 'final_answer',
          turnId: 'turn-1',
        },
      ],
      activities: [
        {
          id: 'change-1',
          label: 'File change · completed',
          detail: 'src/client/a-very-long-feature-name.ts\nsrc/client/test.ts',
          turnId: 'turn-1',
          occurredAt: now - 4_000,
          changes: [
            { path: 'src/client/a-very-long-feature-name.ts', additions: 4, deletions: 1 },
            { path: 'src/client/test.ts', additions: 8, deletions: 0 },
          ],
        },
        {
          id: 'change-2',
          label: 'File change · completed',
          detail: 'src/client/a-very-long-feature-name.ts',
          turnId: 'turn-1',
          occurredAt: now - 1_000,
          changes: [{ path: 'src/client/a-very-long-feature-name.ts', additions: 2, deletions: 3 }],
        },
      ],
    }),
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const summary = page.getByText('2 files changed · +14 −4');
  await expect(summary).toBeVisible();
  await expect(page.getByRole('region', { name: 'Files changed' })).not.toBeVisible();
  await summary.click();
  const files = page.getByRole('region', { name: 'Files changed' });
  await expect(files.getByRole('listitem')).toHaveCount(2);
  await expect(files).toContainText('+6');
  await expect(files).toContainText('-4');
  await expect(files).toContainText(/\d+s ago/);
  await expect(files.getByText('src/client/a-very-long-feature-name.ts')).toHaveCount(1);
  expect(await files.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('retains an optimistic prompt while turn HTTP is deferred', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'ready',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: null,
      pendingInteractions: [],
    },
  ]);
  const turn = fixture.deferTurn('session-1');
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('optimistic prompt');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(prompt).toHaveValue('optimistic prompt');
  await expect(page.getByText('optimistic prompt')).toBeVisible();
  const promptHandle = await page.getByText('optimistic prompt').elementHandle();
  await expect.poll(() => fixture.commands.length).toBe(1);
  expect(fixture.commands[0]).toMatchObject({
    kind: 'turn',
    sessionId: 'session-1',
    body: { text: 'optimistic prompt' },
  });
  expect(fixture.commands[0]?.idempotencyKey).toBeTruthy();
  await expect.poll(() => fixture.sockets.has('session-1')).toBe(true);
  fixture.event('session-1', 1, 'interaction.requested', {
    requestId: 'approval-1',
    kind: 'commandApproval',
    turnId: 'turn-1',
    payload: {},
  });
  await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  expect(await promptHandle?.evaluate((node) => node.isConnected)).toBe(true);
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      baseSequence: 2,
      currentSequence: 2,
      activeTurnId: 'turn-1',
      interactions: [
        {
          requestId: 'approval-1',
          kind: 'commandApproval',
          turnId: 'turn-1',
          requestedAt: '2026-01-01T00:00:00.000Z',
          resolvedAt: null,
          payload: {},
        },
      ],
    }),
  );
  fixture.deferInteraction('approval-1');
  fixture.event('session-1', 3, 'agentMessageDelta', {
    text: 'recovered final',
    phase: 'final_answer',
  });
  await expect(page.getByText('recovered final')).toBeVisible();
  await expect(page.getByText('optimistic prompt')).toBeVisible();
  expect(await promptHandle?.evaluate((node) => node.isConnected)).toBe(true);
  turn.resolve({ kind: 'fulfill', status: 202, body: { activeTurnId: 'turn-1' } });
  await expect(prompt).toHaveValue('');
  expect(fixture.commands).toHaveLength(1);
});

test('suppresses a double-click while an interaction response is deferred', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'ready',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: 'turn-1',
      pendingInteractions: [],
    },
  ]);
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      activeTurnId: 'turn-1',
      items: [{ id: 'prompt-1', kind: 'user', text: 'prompt', turnId: 'turn-1' }],
      interactions: [
        {
          requestId: 'approval-1',
          kind: 'commandApproval',
          turnId: 'turn-1',
          requestedAt: '2026-01-01T00:00:00.000Z',
          resolvedAt: null,
          payload: {},
        },
      ],
    }),
  );
  fixture.deferInteraction('approval-1');
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const approve = page.getByRole('button', { name: 'Approve' });
  const card = await approve.locator('xpath=ancestor::article').elementHandle();
  await approve.evaluate((button) => {
    button.click();
    button.click();
  });
  await expect.poll(() => fixture.commands.length).toBe(1);
  expect(fixture.commands[0]).toMatchObject({ kind: 'interaction', requestId: 'approval-1' });
  expect(fixture.commands[0]?.idempotencyKey).toBeTruthy();
  await expect(approve).toBeDisabled();
  expect(await card?.evaluate((node) => node.isConnected)).toBe(true);
  fixture.interactions.get('approval-1')?.resolve({ kind: 'abort' });
  const retry = page.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  expect(await card?.evaluate((node) => node.isConnected)).toBe(true);
  const second = fixture.deferInteraction('approval-1');
  await retry.click();
  await expect.poll(() => fixture.commands.length).toBe(2);
  expect(fixture.commands[1]?.idempotencyKey).toBe(fixture.commands[0]?.idempotencyKey);
  expect(fixture.commands[1]?.body).toEqual(fixture.commands[0]?.body);
  second.resolve({ kind: 'fulfill', status: 202, body: { accepted: true } });
  await expect(page.locator('[data-interaction-state="resolved"]')).toContainText('Approved');
  await expect(page.getByRole('complementary', { name: 'Pending chat requests' })).toHaveCount(0);
  await expect(page.getByLabel('Chat messages').locator('#chat-request-approval-1')).toBeVisible();
  fixture.event('session-1', 1, 'interaction.requested', {
    requestId: 'approval-1',
    kind: 'commandApproval',
    turnId: 'turn-1',
    payload: {},
  });
  fixture.event('session-1', 2, 'interaction.resolved', {
    requestId: 'approval-1',
    outcome: 'approved',
  });
  await expect(page.locator('[data-interaction-state="resolved"]')).toHaveCount(1);
});

test('late A history cannot replace selected B timeline', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  const session = (id: string, path: string) => ({
    id,
    state: 'ready',
    threadId: id,
    workspaceId: id,
    workspacePath: path,
    profile: 'default',
    activeTurnId: null,
    pendingInteractions: [],
  });
  await fixture.install([session('session-a', '/A'), session('session-b', '/B')]);
  const a = fixture.deferHistory('session-a');
  const b = fixture.deferHistory('session-b');
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await page.getByRole('button', { name: 'Sessions' }).click();
  await page
    .getByLabel('Open sessions')
    .getByRole('listitem')
    .filter({ hasText: '/B' })
    .getByRole('button', { name: 'Open' })
    .click();
  b.resolve(chatSnapshot({ items: [{ id: 'b', kind: 'user', text: 'marker B', turnId: 'b' }] }));
  await expect(page.getByText('marker B')).toBeVisible();
  a.resolve(chatSnapshot({ items: [{ id: 'a', kind: 'user', text: 'marker A', turnId: 'a' }] }));
  await expect(page.getByText('marker B')).toBeVisible();
  await expect(page.getByText('marker A')).toHaveCount(0);
});

test('shows working streamed state before terminal resume recovery', async ({ page }) => {
  await mockAuthenticatedStatus(page);
  const fixture = new ChatRelayFixture(page);
  await fixture.install([
    {
      id: 'session-1',
      state: 'ready',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      workspacePath: '/workspace',
      profile: 'default',
      activeTurnId: 'turn-1',
      pendingInteractions: [],
    },
  ]);
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      activeTurnId: 'turn-1',
      items: [{ id: 'prompt', kind: 'user', text: 'resume prompt', turnId: 'turn-1' }],
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect.poll(() => fixture.sockets.has('session-1')).toBe(true);
  fixture.event('session-1', 1, 'agentMessageDelta', {
    text: 'working marker',
    phase: 'commentary',
  });
  await expect(page.getByText('working marker')).toBeAttached();
  await expect(page.getByText('resume final')).toHaveCount(0);
  fixture.snapshot(
    'session-1',
    chatSnapshot({
      baseSequence: 2,
      currentSequence: 2,
      activeTurnId: null,
      items: [
        { id: 'prompt', kind: 'user', text: 'resume prompt', turnId: 'turn-1' },
        {
          id: 'final',
          kind: 'agent',
          text: 'resume final',
          turnId: 'turn-1',
          phase: 'final_answer',
        },
      ],
      turns: [{ id: 'turn-1', items: [], startedAt: 1, completedAt: 2 }],
    }),
  );
  const promptHandle = await page.getByText('resume prompt').elementHandle();
  expect(await page.getByText('working marker').elementHandle()).toBeTruthy();
  const oldSocket = fixture.sockets.get('session-1');
  fixture.close('session-1');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('resume final')).toBeVisible();
  await expect.poll(() => fixture.sockets.get('session-1') !== oldSocket).toBe(true);
  expect(await promptHandle?.evaluate((node) => node.isConnected)).toBe(true);
  await expect(page.getByRole('button', { name: 'Choose prompt action' })).toHaveCount(0);
  const final = page.getByText('resume final');
  const finalHandle = await final.elementHandle();
  const box = await final.boundingBox();
  const scrollY = await page.evaluate(() => window.scrollY);
  fixture.event('session-1', 3, 'session.updated', { activeTurnId: null });
  fixture.event('session-1', 4, 'turnCompleted', null);
  fixture.event('session-1', 4, 'turnCompleted', null);
  await expect(final).toHaveCount(1);
  expect(await finalHandle?.evaluate((node) => node.isConnected)).toBe(true);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollY)).toBeLessThanOrEqual(2);
  expect(await final.boundingBox()).toEqual(box);
});

for (const shot of [
  { name: 'compact', width: 390, height: 844, fontScale: 100 },
  { name: 'desktop', width: 1280, height: 800, fontScale: 100 },
  { name: 'compact', width: 390, height: 844, fontScale: 200 },
])
  test(`captures ${shot.name} ${shot.fontScale} pending interaction state`, async ({ page }) => {
    await page.setViewportSize({ width: shot.width, height: shot.height });
    await mockAuthenticatedStatus(page);
    const fixture = new ChatRelayFixture(page);
    await fixture.install([
      {
        id: 'session-1',
        state: 'ready',
        threadId: 'thread-1',
        workspaceId: 'workspace-1',
        workspacePath: '/workspace',
        profile: 'default',
        activeTurnId: 'turn-1',
        pendingInteractions: [],
      },
    ]);
    fixture.snapshot(
      'session-1',
      chatSnapshot({
        activeTurnId: 'turn-1',
        items: [{ id: 'p', kind: 'user', text: 'pending prompt', turnId: 'turn-1' }],
        interactions: [
          {
            requestId: 'approval-1',
            kind: 'commandApproval',
            turnId: 'turn-1',
            requestedAt: '2026-01-01T00:00:00.000Z',
            resolvedAt: null,
            payload: {},
          },
        ],
      }),
    );
    fixture.deferInteraction('approval-1');
    await page.goto('/');
    if (shot.fontScale === 200)
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
    await page.getByRole('button', { name: 'Chat' }).click();
    const approve = page.getByRole('button', { name: 'Approve' });
    await expect(approve).toBeVisible();
    await approve.scrollIntoViewIfNeeded();
    await waitForSettledScroll(page);
    expect(
      (await approve.boundingBox())!.y + (await approve.boundingBox())!.height,
    ).toBeLessThanOrEqual(shot.height);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 100)
      await page.screenshot({
        path: screenshotPath(`chat-timeline-pending-${shot.name}-${shot.fontScale}.png`),
      });
    await approve.click();
    await expect.poll(() => fixture.commands.length).toBe(1);
    await expect(page.locator('[data-interaction-state="submitting"]')).toBeVisible();
    await expect(approve).toBeDisabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 100)
      await page.screenshot({
        path: screenshotPath(`chat-timeline-submitting-${shot.name}-${shot.fontScale}.png`),
      });
    fixture.interactions.get('approval-1')?.resolve({ kind: 'abort' });
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 100)
      await page.screenshot({
        path: screenshotPath(`chat-timeline-failed-${shot.name}-${shot.fontScale}.png`),
      });
    const replacement = fixture.deferInteraction('approval-1');
    await retry.click();
    await expect.poll(() => fixture.commands.length).toBe(2);
    expect(fixture.commands[1]?.idempotencyKey).toBe(fixture.commands[0]?.idempotencyKey);
    replacement.resolve({ kind: 'fulfill', status: 202, body: { accepted: true } });
    await expect(page.locator('[data-interaction-state="resolved"]')).toContainText('Approved');
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 200) {
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await waitForSettledScroll(page);
      const [interruptBox, navigationBox] = await Promise.all([
        page.getByRole('button', { name: 'Choose prompt action' }).boundingBox(),
        page.getByLabel('Primary').boundingBox(),
      ]);
      expect(interruptBox).not.toBeNull();
      expect(navigationBox).not.toBeNull();
      expect(interruptBox!.y).toBeGreaterThanOrEqual(0);
      expect(interruptBox!.y + interruptBox!.height).toBeLessThanOrEqual(navigationBox!.y);
      await centerEvidence(
        page,
        page.locator('[data-interaction-state="resolved"]').locator('xpath=ancestor::article'),
      );
    }
    await page.screenshot({
      path: screenshotPath(`chat-timeline-resolved-${shot.name}-${shot.fontScale}.png`),
    });
    fixture.event('session-1', 1, 'agentMessageDelta', {
      itemId: 'commentary-1',
      turnId: 'turn-1',
      text: 'working screenshot',
      phase: 'commentary',
    });
    await expect(page.getByText('working screenshot')).toBeAttached();
    await expect(page.getByText('working', { exact: true })).toBeVisible();
    await expect(page.locator('.progress-turn details')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Choose prompt action' })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 100)
      await page.screenshot({
        path: screenshotPath(`chat-timeline-working-${shot.name}-${shot.fontScale}.png`),
      });
    fixture.event('session-1', 2, 'agentMessageDelta', {
      itemId: 'answer-1',
      turnId: 'turn-1',
      text: 'finished screenshot',
      phase: 'final_answer',
    });
    fixture.event('session-1', 3, 'session.updated', { activeTurnId: null });
    fixture.event('session-1', 4, 'turnCompleted', null);
    await expect(page.getByText('finished screenshot')).toBeVisible();
    await expect(page.getByRole('button', { name: 'commentary' })).toBeVisible();
    await expect(page.getByText('working screenshot')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Choose prompt action' })).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveText('Ready since less than a minute ago');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await waitForSettledScroll(page);
    if (shot.fontScale === 200) {
      await expect(page.getByLabel('Chat controls')).toHaveCount(0);
      await expect(page.getByText(/^Agents \(/)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Autopilot/ })).toHaveCount(0);
      await page.getByRole('textbox', { name: 'Prompt' }).scrollIntoViewIfNeeded();
      await waitForSettledScroll(page);
      const [promptBox, sendBox, navigationBox] = await Promise.all([
        page.getByRole('textbox', { name: 'Prompt' }).boundingBox(),
        page.getByRole('button', { name: 'Upload files' }).boundingBox(),
        page.getByLabel('Primary').boundingBox(),
      ]);
      expect(promptBox).not.toBeNull();
      expect(sendBox).not.toBeNull();
      expect(navigationBox).not.toBeNull();
      expect(page.getByText('finished screenshot')).toBeVisible();
      expect(promptBox!.y).toBeGreaterThanOrEqual(0);
      expect(sendBox!.y).toBeGreaterThanOrEqual(0);
      expect(promptBox!.y + promptBox!.height).toBeLessThanOrEqual(navigationBox!.y);
      expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(navigationBox!.y);
      await centerEvidence(
        page,
        page.getByText('finished screenshot').locator('xpath=ancestor::section[1]'),
      );
    }
    await page.screenshot({
      path: screenshotPath(`chat-timeline-finished-${shot.name}-${shot.fontScale}.png`),
    });
  });
