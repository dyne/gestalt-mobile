/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdir, rm } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedStatus } from './auth-fixture.js';
import { chatSnapshot } from './chat-snapshot-fixture.js';
import { expectNoHorizontalOverflow } from './theme-evidence.js';
import { THEME_STORAGE_KEY } from '../../src/client/features/theme/theme-registry.js';

const evidence = process.env.AUTOPILOT_EVIDENCE_DIR ?? '/tmp/gestalt-autopilot-evidence';
type State =
  'disabled' | 'monitoring' | 'backoff' | 'attentionRequired' | 'safetyPaused' | 'completed';
type ContinuationPhase = 'scheduled' | 'backoff';
const viewports = [
  { name: '320x568', width: 320, height: 568 },
  { name: '390x844', width: 390, height: 844 },
  { name: '768x1024', width: 768, height: 1024 },
] as const;
const secret = 'NEVER-RENDER-AUTOPILOT-PROMPT-OR-SECRET';

const activePlan = {
  title: 'Compact session plan',
  steps: [
    {
      id: 'plan-parent',
      title: 'Ship the session progress summary',
      level: 1,
      state: 'WIP',
      priority: 'A',
      description: { effort: 'Medium' },
      children: [
        {
          id: 'plan-child',
          title: 'Verify the compact layout',
          level: 2,
          state: 'DONE',
          priority: 'A',
          description: {},
          children: [],
        },
        {
          id: 'plan-current-child',
          title: 'Present the active milestone only',
          level: 2,
          state: 'WIP',
          priority: 'A',
          description: {},
          children: [],
        },
      ],
    },
  ],
  totalSteps: 3,
  doneSteps: 1,
  allDone: false,
  currentStepId: 'plan-current-child',
} as const;

function autopilot(
  state: State,
  reason?: string,
  continuationPhase?: ContinuationPhase,
  healthyController = false,
) {
  const isScheduledContinuation = state === 'backoff' && continuationPhase === 'scheduled';
  return {
    state,
    enabled: state === 'monitoring' || state === 'backoff',
    reason,
    ...(state === 'safetyPaused' && reason === 'providerError'
      ? { providerFailure: { code: 'httpConnectionFailed', httpStatusCode: 503 } }
      : {}),
    retry: {
      position:
        state === 'backoff'
          ? isScheduledContinuation
            ? 0
            : 2
          : state === 'attentionRequired'
            ? 3
            : 0,
      limit: 3,
    },
    updatedAt: '2026-08-20T00:00:00.000Z',
    ...(healthyController
      ? {
          health: {
            healthy: true,
            phase: state === 'backoff' ? 'continuationScheduled' : 'rootWorking',
            supervision: 'active',
            wait: { present: false, wakeCategories: [] },
            nextExpectedAction: 'Wait for the next supervised action.',
            observedAt: '2026-08-20T00:00:00.000Z',
            lastTransitionAt: '2026-08-20T00:00:00.000Z',
          },
        }
      : {}),
    ...(state === 'backoff'
      ? {
          lastAutomaticAction: {
            controlId: 'control-1',
            summary: isScheduledContinuation
              ? 'Automatic continuation is scheduled.'
              : 'Automatic continuation is backing off.',
          },
        }
      : {}),
  };
}

function checkpointRecoveryAutopilot() {
  return {
    ...autopilot('monitoring'),
    health: {
      healthy: false,
      phase: 'checkpointRecovery',
      supervision: 'active',
      wait: { present: false, wakeCategories: [] },
      nextExpectedAction:
        'Checkpoint handoff failed. Autopilot is reconnecting this session automatically. If it cannot recover, restore or reopen the session.',
      observedAt: '2026-08-20T00:00:00.000Z',
      lastTransitionAt: '2026-08-20T00:00:00.000Z',
    },
  };
}

const attention = {
  requestId: 'attention-1',
  kind: 'orgPlanAttention',
  turnId: 'turn-1',
  requestedAt: '2026-08-20T00:00:00.000Z',
  payload: {
    reason: 'missingDependency',
    summary: 'A required dependency is unavailable.',
    requestedAction: 'Restore it.',
    resumeCondition: 'dependencyInstalled',
  },
};

async function install(
  page: Page,
  state: State,
  reason?: string,
  hasAttention = state === 'attentionRequired',
  onsocket?: (socket: { send(message: string): void }) => void,
  awaitingChild = false,
  continuationPhase?: ContinuationPhase,
  includePlan = false,
  healthyController = false,
  checkpointRecovery = false,
  supervisorReport?: string,
  providerScenario?: 'manual' | 'retry',
) {
  const providerFields = providerScenario
    ? {
        providerFailure: { code: 'serverOverloaded' },
        ...(providerScenario === 'retry'
          ? {
              providerRetry: {
                turnId: 'turn-1',
                attempt: 1,
                notBefore: '2026-10-19T00:00:30.000Z',
                settled: true,
                pending: true,
                resumeRoot: false,
              },
            }
          : {}),
      }
    : {};
  const session = {
    id: 'session-1',
    state: 'ready',
    threadId: 'thread-1',
    workspaceId: 'w',
    workspacePath: '/workspace',
    profile: 'default',
    model: 'gpt-5.6-sol',
    activeTurnId: null,
    lastOrgPlan: { title: activePlan.title, filename: 'compact-session-plan.org', attached: true },
    ...(awaitingChild
      ? {
          agentActivity: {
            sessionId: 'session-1',
            root: {
              state: 'awaitingAgent',
              contextUsedPercent: 23,
              observedAt: '2026-08-20T00:00:00.000Z',
              lastActivityAt: '2026-08-20T00:00:00.000Z',
            },
            subagents: [
              {
                id: 'child-1',
                nickname: 'Builder',
                role: 'explorer',
                model: 'gpt-5.6-luna',
                contextUsedPercent: 47,
                state: 'working',
                observedAt: '2026-08-20T00:00:00.000Z',
                lastActivityAt: '2026-08-20T00:00:00.000Z',
              },
            ],
            aggregateSubagents: 'working',
            confidence: 'fresh',
          },
        }
      : {}),
    autopilot: checkpointRecovery
      ? checkpointRecoveryAutopilot()
      : { ...autopilot(state, reason, continuationPhase, healthyController), ...providerFields },
    pendingInteractions: hasAttention
      ? [
          {
            ...attention,
            ...(supervisorReport
              ? {
                  supervisorReport,
                  payload: {
                    reason: 'hardBlock',
                    summary: 'Supervised execution requires human attention (hardBlock).',
                    requestedAction:
                      'Satisfy the externalStateChanged resume condition, then resume or disable Autopilot.',
                    resumeCondition: 'externalStateChanged',
                  },
                }
              : {}),
          },
        ]
      : [],
    ...(includePlan
      ? {
          plan: activePlan,
          lastOrgPlan: { title: activePlan.title, filename: 'compact-session-plan.org' },
          resumeCommand: 'codex resume thread-1',
        }
      : {}),
  };
  await mockAuthenticatedStatus(page);
  await page.route('**/api/skill-profiles', (route) => route.fulfill({ json: { profiles: [] } }));
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ workspaces: [], profiles: [], sessions: [session] }),
    }),
  );
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify([session]) }),
  );
  await page.route('**/api/sessions/session-1', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(session) }),
  );
  await page.route('**/api/sessions/session-1/history', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(
        chatSnapshot({
          items: [
            {
              id: 'automatic-1',
              kind: 'autopilot',
              controlId: 'control-1',
              occurredAt: Date.parse('2026-08-20T00:00:00.000Z'),
            },
          ],
          ...(state === 'backoff' && continuationPhase === undefined
            ? {
                autopilotAudit: Array.from({ length: 4 }, (_, index) => ({
                  id: `audit-dense-${index}`,
                  label:
                    index === 0
                      ? 'Continued execution automatically'
                      : 'Automatic continuation failed',
                  occurredAt: Date.parse('2026-08-20T00:00:00.000Z') + index * 1000,
                  controlId: `control-${index + 1}`,
                })),
              }
            : {}),
        }),
      ),
    }),
  );
  await page.route('**/api/sessions/session-1/activity/refresh', (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route('**/api/sessions/session-1/autopilot', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        autopilot: checkpointRecovery
          ? checkpointRecoveryAutopilot()
          : {
              ...autopilot(state, reason, continuationPhase, healthyController),
              ...providerFields,
            },
      }),
    }),
  );
  await page.route('**/api/sessions/session-1/attention/attention-1/resolve', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ accepted: true }) }),
  );
  await page.route('**/api/sessions/recent-threads', (route) =>
    route.fulfill({ contentType: 'application/json', body: '[]' }),
  );
  await page.routeWebSocket(/\/api\/sessions\/session-1\/events/, (socket) => onsocket?.(socket));
  return session;
}

test('links the active goal from Sessions without enabling the scheduler', async ({ page }) => {
  const session = await install(page, 'monitoring');
  const goalPlan = 'a'.repeat(64);
  Object.assign(session.autopilot, { goalPlan, goalStatus: 'conflict' });
  const requests: unknown[] = [];
  await page.route('**/api/sessions/session-1/autopilot', (route) => {
    requests.push(route.request().postDataJSON());
    Object.assign(session.autopilot, autopilot('disabled'), { goalStatus: 'active' });
    return route.fulfill({ json: { autopilot: session.autopilot } });
  });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sessions' }).click();
  await page.getByRole('button', { name: 'Link existing goal' }).click();
  await expect(page.getByRole('dialog', { name: 'Link existing goal?' })).toBeVisible();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: 'Link goal' }).click();
  await expect(page.getByRole('button', { name: 'Plan goal: active' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(requests).toEqual([{ enabled: true, linkActiveGoal: true, goalPlan }]);
});

test('offers goal commands and links and resumes a blocked plan in one confirmation', async ({
  page,
}) => {
  const session = await install(page, 'disabled');
  const goalPlan = 'b'.repeat(64);
  Object.assign(session.autopilot, { goalPlan, goalStatus: 'conflict' });
  const requests: unknown[] = [];
  await page.route('**/api/sessions/session-1/autopilot', (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    Object.assign(session.autopilot, { goalStatus: body.linkActiveGoal ? 'blocked' : 'active' });
    return route.fulfill({ json: { autopilot: session.autopilot } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('/goal');
  await page.getByRole('button', { name: /\/goal resume/ }).click();
  await prompt.press('Control+Enter');
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: 'Link and resume' }).click();
  await expect(page.getByRole('button', { name: 'Plan goal: active' })).toBeVisible();
  expect(requests).toEqual([
    { enabled: true, linkActiveGoal: true, goalPlan },
    { enabled: true, goalPlan },
  ]);
});

test('keeps goal attention visible after linking and requires a separate answer', async ({
  page,
}) => {
  const session = await install(page, 'attentionRequired', 'attentionRequired');
  const goalPlan = 'd'.repeat(64);
  Object.assign(session.autopilot, { goalPlan, goalStatus: 'conflict' });
  const requests: unknown[] = [];
  await page.route('**/api/sessions/session-1/autopilot', (route) => {
    requests.push(route.request().postDataJSON());
    Object.assign(session.autopilot, { goalStatus: 'blocked' });
    return route.fulfill({ json: { autopilot: session.autopilot } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Link existing goal?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Link and resume' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Link goal' }).click();
  await expect(page.getByRole('button', { name: 'Plan goal: blocked' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  expect(requests).toEqual([{ enabled: true, linkActiveGoal: true, goalPlan }]);
});

test('handles /sign in Chat without sending a model turn', async ({ page }) => {
  const session = await install(page, 'disabled');
  await page.route('**/api/bootstrap', (route) =>
    route.fulfill({
      json: {
        workspaces: [],
        profiles: [],
        sessions: [session],
        capabilities: { signingRefresh: true },
      },
    }),
  );
  const commands: string[] = [];
  const turns: string[] = [];
  await page.route('**/api/sessions/session-1/signing', (route) => {
    const { command } = route.request().postDataJSON();
    commands.push(command);
    return route.fulfill({
      json: {
        inherited: command === 'on',
        refreshPending: commands.length === 1,
        fingerprint: command === 'off' ? '' : 'AB'.repeat(20),
        appPublication: false,
      },
    });
  });
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/turns')) turns.push(r.url());
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await expect(page.getByText(/Shell Git settings changed/).first()).toBeVisible();
  for (const value of ['off', 'on', 'ab'.repeat(20), '']) {
    await prompt.fill(('/sign ' + value).trim());
    await prompt.press('Control+Enter');
    await expect(prompt).toHaveValue('');
  }
  await prompt.fill('/sign invalid');
  await prompt.press('Control+Enter');
  await expect(page.getByText(/full public fingerprint/).first()).toBeVisible();
  expect(commands).toEqual(['status', 'off', 'on', 'AB'.repeat(20), 'status']);
  expect(turns).toEqual([]);
});

test('links a blocked goal in Chat and waits for an explicit resume', async ({ page }) => {
  const session = await install(page, 'disabled');
  const goalPlan = 'b'.repeat(64);
  Object.assign(session.autopilot, { goalPlan, goalStatus: 'conflict' });
  const requests: unknown[] = [];
  await page.route('**/api/sessions/session-1/autopilot', (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const goalStatus = body.linkActiveGoal ? 'blocked' : body.enabled ? 'active' : 'paused';
    Object.assign(session.autopilot, { goalStatus });
    return route.fulfill({ json: { autopilot: session.autopilot } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  const command = async (value: string) => {
    await prompt.fill(value);
    await prompt.press('Control+Enter');
    await expect(prompt).toHaveValue('');
  };
  await prompt.fill('/goal abort');
  await prompt.press('Control+Enter');
  await expect(prompt).toHaveValue('/goal abort');
  await expect(page.getByText(/Unknown goal command/).first()).toBeVisible();
  await command('/goal link');
  await expect(page.getByRole('dialog', { name: 'Link existing goal?' })).toBeVisible();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: 'Link goal' }).click();
  await expect(page.getByRole('button', { name: 'Plan goal: blocked' })).toBeVisible();
  await command('/goal status');
  expect(requests).toEqual([{ enabled: true, linkActiveGoal: true, goalPlan }]);
  await command('/goal resume');
  await expect(page.getByRole('button', { name: 'Plan goal: active' })).toBeVisible();
  await command('/goal pause');
  await expect(page.getByRole('button', { name: 'Plan goal: paused' })).toBeVisible();
  expect(requests.slice(1)).toEqual([
    { enabled: true, goalPlan },
    { enabled: false, goalPlan },
  ]);
});

test('pins pending attention and restores its explanation in history after resolution', async ({
  page,
}) => {
  const report = 'The L3 checkpoint cannot identify its step. Refresh the plan before retrying.';
  const history = chatSnapshot({
    items: [
      {
        id: 'earlier',
        kind: 'user',
        text: 'Earlier work',
        occurredAt: Date.parse('2026-08-19T23:59:59Z'),
      },
      {
        id: 'explanation',
        kind: 'agent',
        turnId: 'turn-1',
        phase: 'final_answer',
        text: report,
        occurredAt: Date.parse('2026-08-20T00:00:01Z'),
      },
      {
        id: 'later',
        kind: 'user',
        text: 'Later guidance',
        occurredAt: Date.parse('2026-08-20T00:00:02Z'),
      },
    ],
    autopilotAudit: [
      {
        id: 'attention-audit',
        label: 'Needs attention',
        occurredAt: Date.parse(attention.requestedAt),
        attention: {
          requestId: attention.requestId,
          turnId: attention.turnId,
          requestedAt: attention.requestedAt,
          attention: {
            reason: 'missingDependency',
            summary: 'A required dependency is unavailable.',
            requestedAction: 'Restore it.',
            resumeCondition: 'dependencyInstalled',
          },
        },
      },
    ],
  });
  const installHistory = () =>
    page.route('**/api/sessions/session-1/history', (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(history) }),
    );
  await install(
    page,
    'attentionRequired',
    undefined,
    true,
    undefined,
    false,
    undefined,
    false,
    false,
    false,
    report,
  );
  await installHistory();
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  const entries = page.getByLabel('Chat messages').locator(':scope > li');
  const pending = page.getByRole('complementary', { name: 'Pending chat requests' });
  await expect(pending).toContainText('Autopilot needs your attention');
  await expect(pending).toContainText(report);
  await expect(page.getByLabel('Chat messages')).toContainText('Earlier work');
  await expect(entries.nth(0)).toContainText('Later guidance');
  await install(page, 'monitoring', undefined, false);
  await installHistory();
  await page.reload();
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(pending).toHaveCount(0);
  await expect(page.getByLabel('Chat messages')).toContainText('Autopilot attention request');
  await expect(page.getByLabel('Chat messages')).toContainText(report);
  await expect(entries.nth(0)).toContainText('Later guidance');
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveCount(0);
});

test('renders a healthy controller as active without exposing its control identity', async ({
  page,
}) => {
  await install(page, 'monitoring', undefined, false, undefined, false, undefined, false, true);
  await page.goto('/');
  await page.getByRole('button', { name: 'Sessions' }).click();
  await expect(page.getByRole('button', { name: /^Autopilot:/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('status', { name: 'Autopilot continuation active' })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('control-1');
  await page.screenshot({
    path: `${evidence}/session-liveness-healthy-working.png`,
    fullPage: false,
  });
});

test('Sessions keeps active plan work above the compact action row and full-width Agents control', async ({
  page,
}, testInfo) => {
  await install(page, 'monitoring', undefined, false, undefined, true, undefined, true);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sessions' }).click();

  const card = page.getByLabel('Open sessions').locator('li').first();
  const actions = card.getByLabel('Session actions');
  const icons = [
    'Open',
    'Plan for Compact session plan',
    'Copy CLI',
    'Autopilot: Monitoring',
    'Close',
  ].map((name) => actions.getByRole('button', { name, exact: true }));
  for (const button of icons) {
    await expect(button.locator('svg')).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(box.width).toBe(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  const agents = actions.getByText('Agents (2)', { exact: true });
  const agentBox = (await agents.boundingBox())!;
  expect(agentBox.width).toBeCloseTo((await actions.boundingBox())!.width, 0);
  expect(agentBox.y).toBeGreaterThan((await icons.at(-1)!.boundingBox())!.y);
  const autopilotControl = icons[3]!;
  await icons[2]!.focus();
  await page.keyboard.press('Tab');
  await expect(autopilotControl).toBeFocused();
  await expect(page.locator('.icon-tooltip')).toBeVisible();
  await expect(page.locator('.icon-tooltip')).toHaveText('Autopilot: Monitoring');
  await page.keyboard.press('Escape');
  await expect(page.locator('.icon-tooltip')).toBeHidden();
  await expect(autopilotControl).toHaveAttribute('aria-pressed', 'true');
  expect(
    await autopilotControl.evaluate((control) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--theme-accent)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(control).backgroundColor === accent;
    }),
  ).toBe(true);

  const close = actions.getByRole('button', { name: 'Close', exact: true });
  await close.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true });
  await expect(page.locator('.icon-tooltip')).toHaveText('Close');
  await close.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
  await close.dispatchEvent('click', { detail: 1 });
  await expect(page.getByRole('dialog', { name: 'Close session?' })).toBeHidden();
  const progress = card.getByRole('progressbar', {
    name: 'Plan progress for Compact session plan',
  });
  await expect(progress).toHaveAttribute('value', '1');
  await expect(
    card.getByLabel('L1: Ship the session progress summary, WIP, effort Medium'),
  ).toBeVisible();
  await expect(card.getByLabel('L1.2: Present the active milestone only, WIP')).toBeVisible();
  await expect(card.getByText('Effort: Medium')).toBeVisible();
  await expect(card.getByLabel('L1.1: DONE')).toHaveCount(0);
  const [actionsBox, titleBox, progressBox] = await Promise.all([
    actions.boundingBox(),
    card.locator('.org-plan-title').boundingBox(),
    progress.locator('..').boundingBox(),
  ]);
  expect(actionsBox).not.toBeNull();
  expect(titleBox).not.toBeNull();
  expect(progressBox).not.toBeNull();
  expect(actionsBox!.y).toBeGreaterThanOrEqual(progressBox!.y + progressBox!.height);
  await card.screenshot({ path: testInfo.outputPath('session-actions.png') });
  expect(progressBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height);
  await expectNoHorizontalOverflow(page);
});

for (const item of [
  {
    name: 'compact-active',
    state: 'monitoring' as const,
    viewport: { width: 320, height: 568 },
    zoom: 100,
  },
  {
    name: 'desktop-paused',
    state: 'safetyPaused' as const,
    viewport: { width: 1280, height: 800 },
    zoom: 200,
  },
]) {
  test(`session liveness evidence ${item.name}`, async ({ page }) => {
    await mkdir(evidence, { recursive: true });
    await install(page, item.state);
    const errors = await openEvidence(page, {
      viewport: item.viewport,
      theme: 'minimal-light',
      zoom: item.zoom,
    });
    await page.getByRole('button', { name: 'Sessions' }).click();
    await expect(page.getByRole('button', { name: /^Autopilot:/ })).toBeVisible();
    await expect(page.getByRole('status', { name: /Autopilot continuation/ })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await page.screenshot({
      path: `${evidence}/session-liveness-${item.name}.png`,
      fullPage: false,
    });
    expect(errors).toEqual([]);
  });
}

function captureBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function expectFocusedControlClearOfNavigation(
  page: Page,
  control: ReturnType<Page['getByRole']>,
) {
  await control.focus();
  await expect(control).toBeFocused();
  const [controlBox, navigationBox] = await Promise.all([
    control.boundingBox(),
    page.getByRole('navigation', { name: 'Primary' }).boundingBox(),
  ]);
  expect(controlBox).not.toBeNull();
  expect(navigationBox).not.toBeNull();
  expect(controlBox!.y + controlBox!.height).toBeLessThanOrEqual(navigationBox!.y);
}

async function openEvidence(
  page: Page,
  options: {
    viewport: { width: number; height: number };
    theme: 'minimal-light' | 'minimal-dark';
    zoom: number;
  },
) {
  const errors = captureBrowserErrors(page);
  await page.setViewportSize(options.viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(({ key, theme }) => localStorage.setItem(key, theme), {
    key: THEME_STORAGE_KEY,
    theme: options.theme,
  });
  await page.goto('/');
  if (options.zoom !== 100)
    await page.addStyleTag({ content: `html { font-size: ${options.zoom}% !important; }` });
  return errors;
}

const cases: ReadonlyArray<{
  name: string;
  state: State;
  reason?: string;
  text: string;
  attention?: boolean;
  continuationPhase?: ContinuationPhase;
}> = [
  { name: 'eligible-off', state: 'disabled', text: 'Autopilot status: Off' },
  { name: 'monitoring', state: 'monitoring', text: 'Autopilot status: Monitoring' },
  { name: 'root-awaiting-child', state: 'monitoring', text: 'Autopilot status: Monitoring' },
  {
    name: 'scheduled-continuation',
    state: 'backoff',
    text: 'Waiting to continue',
    continuationPhase: 'scheduled',
  },
  { name: 'backoff', state: 'backoff', text: 'Retry 2 of 3', continuationPhase: 'backoff' },
  {
    name: 'retry-exhaustion',
    state: 'attentionRequired',
    reason: 'noPlanProgress',
    text: 'did not make durable progress',
    attention: false,
  },
  {
    name: 'runtime-unavailable',
    state: 'attentionRequired',
    reason: 'startUnavailable',
    text: 'Restore or reopen',
    attention: false,
  },
  {
    name: 'automatic-action-limit',
    state: 'attentionRequired',
    reason: 'actionRateExceeded',
    text: 'too many automatic actions in ten minutes',
    attention: false,
  },
  {
    name: 'tool-attention',
    state: 'attentionRequired',
    text: 'Paused for attention',
    attention: true,
  },
  {
    name: 'missing-plan-conflict',
    state: 'disabled',
    reason: 'planRequired',
    text: 'incomplete supervised plan is required',
  },
  {
    name: 'complete-plan',
    state: 'completed',
    reason: 'planComplete',
    text: 'Autopilot status: Complete',
  },
  {
    name: 'resolved-attention',
    state: 'monitoring',
    text: 'Autopilot status: Monitoring',
    attention: false,
  },
];

for (const viewport of [...viewports, { name: 'desktop', width: 1280, height: 800 }]) {
  test(`Agents popup follows available space at ${viewport.name}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await install(page, 'monitoring', undefined, false, undefined, true);
    // At the smallest size an inline error leaves less room below the trigger.
    if (viewport.width === 320) {
      await page.route('**/api/skill-profiles', (route) => route.fulfill({ status: 503 }));
    }
    await page.goto('/');
    await page.getByRole('button', { name: 'Chat' }).click();
    const chatActivity = page.getByLabel('Chat controls').getByLabel('Agent activity');
    if (viewport.width === 320)
      await expect(page.getByRole('alert')).toContainText('Could not load saved skill profiles.');
    const chatButton = chatActivity.locator('summary');
    await chatButton.focus();
    await page.keyboard.press('Enter');
    const chatList = chatActivity.locator('ul');
    await expect(chatList).toBeVisible();
    await expect(async () => {
      const button = (await chatButton.boundingBox())!;
      const list = (await chatList.boundingBox())!;
      expect(list.y).toBeGreaterThan(button.y + button.height);
      const nav = (await page.getByRole('navigation', { name: 'Primary' }).boundingBox())!;
      expect(list.y + list.height).toBeLessThanOrEqual(nav.y - 7);
    }).toPass();
    await page.screenshot({ path: testInfo.outputPath('agents-chat.png') });

    await page.getByRole('button', { name: 'Sessions' }).click();
    const activity = page.getByLabel('Open sessions').getByLabel('Agent activity');
    const button = activity.locator('summary');
    // Exercise the real menu at opposite viewport edges without depending on
    // incidental session-card height or scrolling the trigger out of view.
    await activity.evaluate((element) => {
      Object.assign((element as HTMLElement).style, {
        position: 'fixed',
        top: '80px',
        bottom: 'auto',
        right: '24px',
        inlineSize: '10rem',
        zIndex: '50',
      });
    });
    await button.click();
    const list = activity.locator('ul');
    await expect(async () => {
      const trigger = (await button.boundingBox())!;
      const popup = (await list.boundingBox())!;
      expect(popup.y).toBeGreaterThan(trigger.y + trigger.height);
    }).toPass();
    // Scrolling or a viewport change must reposition an already-open menu.
    await activity.evaluate((element) => {
      Object.assign((element as HTMLElement).style, { top: 'auto', bottom: '80px' });
      window.dispatchEvent(new Event('scroll'));
    });
    await expect(async () => {
      const trigger = (await button.boundingBox())!;
      const popup = (await list.boundingBox())!;
      expect(popup.y + popup.height).toBeLessThan(trigger.y);
      expect(popup.y).toBeGreaterThanOrEqual(7);
    }).toPass();
    await page.setViewportSize({ width: viewport.width, height: viewport.height - 60 });
    await expect(async () => {
      const trigger = (await button.boundingBox())!;
      const popup = (await list.boundingBox())!;
      expect(popup.y + popup.height).toBeLessThan(trigger.y);
      expect(popup.y).toBeGreaterThanOrEqual(7);
    }).toPass();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath('agents-above.png') });
  });
}

for (const item of cases) {
  test(`${item.name} is semantic, safe, and synchronized in Chat and Sessions`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await install(
      page,
      item.state,
      item.reason,
      item.attention,
      undefined,
      item.name === 'root-awaiting-child',
      item.continuationPhase,
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Chat' }).click();
    await expect(page.getByRole('region', { name: 'Autopilot' })).toContainText(item.text);
    if (item.name === 'monitoring') {
      await expect(page.getByTestId('autopilot-live-status')).toHaveText(
        'Autopilot status: Monitoring. Autopilot is monitoring this supervised plan.',
      );
      await expect(page.getByRole('region', { name: 'Autopilot' })).not.toContainText('Retry 0');
    }
    if (item.name === 'scheduled-continuation') {
      await expect(page.getByRole('region', { name: 'Autopilot' })).toContainText(
        'Waiting to continue',
      );
      await expect(page.getByRole('region', { name: 'Autopilot' })).not.toContainText('Retry');
      await expect(page.getByLabel('Chat messages')).toContainText(
        'Continued execution automatically',
      );
      await expect(page.getByLabel('Chat messages')).not.toContainText('Scheduled a continuation');
      await expect(page.getByLabel('Chat messages')).not.toContainText('Backing off');
    }
    if (item.name === 'backoff') {
      await expect(page.getByRole('region', { name: 'Autopilot' })).toContainText('Retry 2 of 3');
      await expect(page.getByLabel('Chat messages')).toContainText(
        'Continued execution automatically',
      );
      await expect(page.getByLabel('Chat messages')).not.toContainText('Backing off');
      await expect(page.getByLabel('Chat messages')).not.toContainText('Scheduled a continuation');
    }
    if (item.name === 'root-awaiting-child') {
      const prompt = page.getByRole('textbox', { name: 'Prompt' });
      const autopilot = page.getByRole('button', { name: /^Autopilot:/ });
      const agents = page.getByText(/^Agents \(/);
      const [promptBox, autopilotBox, agentsBox] = await Promise.all([
        prompt.boundingBox(),
        autopilot.boundingBox(),
        agents.boundingBox(),
      ]);
      expect(promptBox).not.toBeNull();
      expect(autopilotBox).not.toBeNull();
      expect(agentsBox).not.toBeNull();
      expect(autopilotBox!.y - (promptBox!.y + promptBox!.height)).toBeGreaterThanOrEqual(6);
      expect(Math.abs(autopilotBox!.y - agentsBox!.y)).toBeLessThanOrEqual(1);
      const shapes = await Promise.all([
        autopilot.evaluate((element) => ({
          radius: getComputedStyle(element).borderRadius,
          height: element.getBoundingClientRect().height,
        })),
        agents.evaluate((element) => ({
          radius: getComputedStyle(element).borderRadius,
          height: element.getBoundingClientRect().height,
        })),
      ]);
      expect(shapes[0].radius).toBe(shapes[1].radius);
      expect(Math.abs(shapes[0].height - shapes[1].height)).toBeLessThanOrEqual(1);
      await agents.click();
      await expect(page.getByLabel('Agent activity')).toContainText('l0');
      await expect(page.getByLabel('Agent activity')).toContainText('waiting for child');
      await expect(page.getByLabel('Agent activity')).toContainText('(ctx: 23%)');
      await expect(page.getByLabel('Agent activity')).toContainText('(ctx: 47%)');
      await expect(page.getByLabel('Agent activity')).toContainText(
        'supervisor · Model: gpt-5.6-sol',
      );
      await expect(page.getByLabel('Agent activity')).toContainText(
        'explorer · Model: gpt-5.6-luna',
      );
    }
    const isEnabled = item.state === 'monitoring' || item.state === 'backoff';
    const control = page.getByRole('button', { name: /^Autopilot:/ });
    await expect(control).toHaveAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    if (item.attention) {
      await expect(
        page.getByRole('alert', { name: 'Autopilot needs your attention' }),
      ).toContainText('Requested action');
      await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Disable Autopilot' })).toBeVisible();
    } else
      await expect(page.getByRole('alert', { name: 'Autopilot needs your attention' })).toHaveCount(
        0,
      );
    if (item.name === 'retry-exhaustion') {
      await expect(page.getByRole('alert', { name: 'Autopilot safety stop' })).toContainText(
        'There is no pending agent attention request',
      );
      await expect(page.getByRole('button', { name: 'Retry Autopilot' })).toBeVisible();
    }
    if (item.name === 'automatic-action-limit') {
      await expect(page.getByRole('alert', { name: 'Autopilot safety stop' })).toContainText(
        'ten-minute safety window',
      );
    }
    await expect(page.locator('body')).not.toContainText(secret);
    await page.getByRole('button', { name: 'Sessions' }).click();
    const sessionAutopilot = page
      .getByLabel('Open sessions')
      .getByRole('button', { name: /^Autopilot:/ });
    await expect(sessionAutopilot.locator('svg')).toBeVisible();
    await expect(sessionAutopilot).toHaveAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    if (item.name === 'root-awaiting-child') {
      const sessionActivity = page.getByLabel('Open sessions').getByLabel('Agent activity');
      await sessionActivity.getByText(/^Agents \(/).click();
      await expect(sessionActivity).toContainText('supervisor · Model: gpt-5.6-sol');
      await expect(sessionActivity).toContainText('explorer · Model: gpt-5.6-luna');
    }
    await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
  });
}

for (const viewport of viewports)
  for (const [colorScheme, theme] of [
    ['light', 'minimal-light'],
    ['dark', 'minimal-dark'],
  ] as const) {
    test(`baseline monitoring evidence ${viewport.name} ${colorScheme}`, async ({ page }) => {
      await mkdir(evidence, { recursive: true });
      await install(page, 'monitoring');
      const errors = await openEvidence(page, { viewport, theme, zoom: 100 });
      await page.getByRole('button', { name: 'Chat' }).click();
      await expect(page.getByRole('region', { name: 'Autopilot' })).toContainText('Monitoring');
      await expectNoHorizontalOverflow(page);
      await page.screenshot({
        path: `${evidence}/baseline-monitoring-${viewport.name}-${colorScheme}.png`,
        fullPage: false,
      });
      expect(errors).toEqual([]);
    });
  }

for (const item of [
  { name: 'monitoring', state: 'monitoring' as const },
  { name: 'attention', state: 'attentionRequired' as const },
  { name: 'dense-audit', state: 'backoff' as const },
]) {
  test(
    `200 percent ${item.name} remains operable`,
    { tag: item.name === 'attention' ? '@smoke' : [] },
    async ({ page }) => {
      await mkdir(evidence, { recursive: true });
      await install(page, item.state);
      const errors = await openEvidence(page, {
        viewport: { width: 390, height: 844 },
        theme: 'minimal-dark',
        zoom: 200,
      });
      await page.getByRole('button', { name: 'Chat' }).click();
      const control = page.getByRole('button', { name: /^Autopilot:/ });
      await expectFocusedControlClearOfNavigation(page, control);
      await expect(control).toHaveCSS('min-height', '44px');
      if (item.name === 'attention') {
        const resume = page.getByRole('button', { name: 'Resume' });
        await expectFocusedControlClearOfNavigation(page, resume);
      }
      if (item.name === 'dense-audit') {
        const auditEntries = page.getByLabel('Autopilot audit entry', { exact: true });
        await expect(auditEntries).toHaveCount(4);
        await expect(auditEntries.filter({ hasText: 'Automatic continuation failed' })).toHaveCount(
          3,
        );
        await auditEntries.last().scrollIntoViewIfNeeded();
      }
      await expectNoHorizontalOverflow(page);
      await page.screenshot({
        path: `${evidence}/zoom200-${item.name}-390x844-dark.png`,
        // The focused control is deliberately above the fixed navigation; a
        // viewport capture proves the dense phone state is not obscured by it.
        fullPage: false,
      });
      expect(errors).toEqual([]);
    },
  );
}

test.beforeAll(async () => {
  await rm(evidence, { recursive: true, force: true });
});

for (const viewport of [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
]) {
  test(
    `keyboard attention action sends safe payload without disturbing focus (${viewport.name})`,
    { tag: '@smoke' },
    async ({ page }) => {
      await page.setViewportSize(viewport);
      const payloads: unknown[] = [];
      const outcomes: unknown[] = [];
      await install(page, 'attentionRequired');
      await page.route('**/api/sessions/session-1/attention/attention-1/resolve', async (route) => {
        payloads.push(route.request().postDataJSON());
        outcomes.push({
          status: 202,
          body: { accepted: true, replayed: false, resolvedAt: '2026-08-20T00:01:00.000Z' },
        });
        await route.fulfill({
          contentType: 'application/json',
          status: 202,
          body: JSON.stringify(outcomes.at(-1)!.body),
        });
      });
      await page.goto('/');
      await page.getByRole('button', { name: 'Chat' }).click();
      const control = page.getByRole('button', { name: 'Autopilot: Paused for attention' });
      await control.focus();
      await expect(control).toBeFocused();
      await page
        .getByLabel('Optional guidance for the resumed work')
        .fill('Continue after repair.');
      await page.getByRole('button', { name: 'Resume' }).press('Enter');
      await expect
        .poll(() => payloads)
        .toEqual([
          expect.objectContaining({ action: 'resume', guidance: 'Continue after repair.' }),
        ]);
      expect(outcomes).toEqual([
        {
          status: 202,
          body: { accepted: true, replayed: false, resolvedAt: '2026-08-20T00:01:00.000Z' },
        },
      ]);
    },
  );

  test(
    `keyboard toggle is idempotent and preserves focus through a socket update (${viewport.name})`,
    { tag: '@smoke' },
    async ({ page }) => {
      await page.setViewportSize(viewport);
      const payloads: unknown[] = [];
      const idempotencyKeys: string[] = [];
      await install(page, 'monitoring');
      await page.route('**/api/sessions/session-1/autopilot', async (route) => {
        payloads.push(route.request().postDataJSON());
        idempotencyKeys.push(route.request().headers()['idempotency-key'] ?? '');
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            autopilot:
              payloads.length === 1
                ? autopilot('disabled', 'manualDisabled')
                : autopilot('monitoring'),
          }),
        });
      });
      await page.goto('/');
      await page.getByRole('button', { name: 'Chat' }).click();
      const control = page.getByRole('button', { name: 'Autopilot: Monitoring' });
      await control.focus();
      await control.press('Enter');
      await expect.poll(() => payloads.length).toBe(1);
      expect(idempotencyKeys[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      const updatedControl = page.getByRole('button', { name: 'Autopilot: Off' });
      await expect(updatedControl).toBeFocused();
      await expect(updatedControl).toHaveAttribute('aria-pressed', 'false');
      await updatedControl.press('Enter');
      await expect
        .poll(() => payloads)
        .toEqual([
          expect.objectContaining({ enabled: false }),
          expect.objectContaining({ enabled: true }),
        ]);
      await expect(page.getByRole('button', { name: 'Autopilot: Monitoring' })).toBeFocused();
    },
  );
}

test('typed missing-plan conflicts remain safe and actionable after the real toggle endpoint response', async ({
  page,
}) => {
  await install(page, 'disabled', 'manualDisabled', false);
  await page.route('**/api/sessions/session-1/autopilot', (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'AUTOPILOT_PLAN_REQUIRED',
        detail: 'internal plan path: /secret',
      }),
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await page.getByRole('button', { name: 'Autopilot: Off' }).press('Enter');
  await expect(page.getByRole('alert')).toContainText(
    'An incomplete supervised plan is required before Autopilot can start.',
  );
  await expect(page.getByRole('region', { name: 'Autopilot' })).not.toContainText(
    'raw server detail',
  );
  await expect(page.locator('body')).not.toContainText('/secret');
});

test('Codex usage exhaustion explains the pause and leaves automatic execution off', async ({
  page,
}) => {
  await install(page, 'safetyPaused', 'usageLimitExceeded', false);
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.locator('.toast')).toContainText('Codex usage limit reached');
  await expect(page.locator('.toast')).toContainText('then resume Autopilot');
  await expect(page.getByRole('button', { name: /^Autopilot:/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByRole('alert', { name: 'Autopilot safety stop' })).toHaveCount(0);
});

test('terminal provider diagnostics remain visible after reload', async ({ page }) => {
  await install(page, 'safetyPaused', 'providerError', false);
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Codex execution paused' })).toContainText(
    'httpConnectionFailed (HTTP 503)',
  );
  await expect(page.locator('.toast')).toContainText('provider HTTP connection failed');
  await page.reload();
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Codex execution paused' })).toContainText(
    'httpConnectionFailed (HTTP 503)',
  );
});

test('monitoring reconciliation failure announces a warning and persistent recovery actions', async ({
  page,
}) => {
  await install(page, 'monitoring', 'reconcileFailed', false);
  await page.goto('/');
  await expect(page.getByRole('alert', { name: 'Autopilot recovery warning' })).toContainText(
    'Autopilot is recovering after a continuation or agent status check failed.',
  );
  await expect(page.locator('.toast.warning')).toContainText(
    'Autopilot is recovering after a continuation or agent status check failed.',
  );
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Autopilot recovery warning' })).toContainText(
    'restore the session',
  );
  await expect(page.getByRole('button', { name: 'Retry Autopilot' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable Autopilot' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('safety-stop recovery uses the Autopilot toggle endpoint, never an attention resolver', async ({
  page,
}) => {
  const toggles: unknown[] = [];
  await install(page, 'attentionRequired', 'reconcileFailed', false);
  await page.route('**/api/sessions/session-1/autopilot', async (route) => {
    toggles.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ autopilot: autopilot('monitoring') }),
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await page.getByRole('button', { name: 'Retry Autopilot' }).press('Enter');
  await expect.poll(() => toggles).toEqual([expect.objectContaining({ enabled: true })]);
  await expect(page.getByRole('button', { name: 'Autopilot: Monitoring' })).toBeFocused();
});

test('renders historical resolved attention as audit without resurrecting the alert', async ({
  page,
}) => {
  await install(page, 'monitoring', undefined, false);
  await page.route('**/api/sessions/session-1/history', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(
        chatSnapshot({
          autopilotAudit: [
            {
              id: 'resolved-attention',
              label: 'Attention resolved',
              occurredAt: Date.parse('2026-08-20T00:01:00.000Z'),
            },
          ],
        }),
      ),
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByLabel('Autopilot audit entry')).toContainText('Attention resolved');
  await expect(page.getByRole('alert', { name: 'Autopilot needs your attention' })).toHaveCount(0);
});

test('selected Chat receives live autopilot and attention journal events without a duplicate socket', async ({
  page,
}) => {
  let socket: { send(message: string): void } | undefined;
  await install(page, 'disabled', undefined, false, (connection) => (socket = connection));
  const errors = captureBrowserErrors(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect.poll(() => socket).toBeDefined();
  const control = page.getByRole('button', { name: 'Autopilot: Off' });
  await control.focus();
  socket!.send(
    JSON.stringify({
      type: 'relay.event',
      event: {
        sequence: 1,
        type: 'autopilot.updated',
        occurredAt: '2026-08-20T00:00:01.000Z',
        payload: autopilot('monitoring'),
      },
    }),
  );
  await expect(page.getByRole('button', { name: 'Autopilot: Monitoring' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: 'Autopilot: Monitoring' })).toBeFocused();
  await expect(page.getByTestId('autopilot-live-status')).toHaveText(
    'Autopilot status: Monitoring. Autopilot is monitoring this supervised plan.',
  );
  await expect(page.getByRole('region', { name: 'Autopilot' })).not.toContainText('Retry 0');
  socket!.send(
    JSON.stringify({
      type: 'relay.event',
      event: {
        sequence: 2,
        type: 'org-plan.attention-required',
        occurredAt: '2026-08-20T00:00:02.000Z',
        payload: attention,
      },
    }),
  );
  await expect(page.getByRole('alert', { name: 'Autopilot needs your attention' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Pending chat requests' })).toContainText(
    'Autopilot needs your attention',
  );
  await expect(page.getByText('Autopilot needs your attention.')).toHaveCount(1);
  const report = 'The checkpoint cannot identify L1.2. Refresh the plan state before retrying.';
  socket!.send(
    JSON.stringify({
      type: 'relay.event',
      event: {
        sequence: 3,
        type: 'agentMessageCompleted',
        occurredAt: '2026-08-20T00:00:03.000Z',
        payload: { itemId: 'blocker-final', turnId: 'turn-1', phase: 'final_answer', text: report },
      },
    }),
  );
  await expect(page.getByRole('alert', { name: 'Autopilot needs your attention' })).toContainText(
    report,
  );
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

for (const viewport of [
  { name: 'mobile', width: 320, height: 568 },
  { name: 'desktop', width: 1440, height: 900 },
]) {
  test(`blocked-work explanation survives reload and remains actionable on ${viewport.name}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const report =
      'Supervision is blocked: the checkpoint could not identify the completed L1.2 milestone.\n\nThe implementation and tests passed. Refresh plan state, then retry the checkpoint with the same executor.';
    await install(
      page,
      'attentionRequired',
      undefined,
      true,
      undefined,
      false,
      undefined,
      false,
      false,
      false,
      report,
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Chat' }).click();
    const alert = page
      .locator('.chat-view')
      .getByRole('alert', { name: 'Autopilot needs your attention' });
    const pending = page.getByRole('complementary', { name: 'Pending chat requests' });
    await expect(pending).toContainText('checkpoint could not identify the completed L1.2');
    await expect(pending.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Review Autopilot blocker' })).toHaveCount(0);
    await expect(alert).toContainText('checkpoint could not identify the completed L1.2');
    await page.reload();
    await expect(
      page.getByRole('list', { name: 'Open sessions' }).getByRole('alert', {
        name: 'Autopilot needs your attention',
      }),
    ).toContainText('Refresh plan state, then retry the checkpoint');
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await expect(alert).toContainText('Refresh plan state, then retry the checkpoint');
    await expect(alert.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
    await expect(alert.getByRole('button', { name: 'Disable Autopilot' })).toBeEnabled();
    await expect(alert.getByLabel('Optional guidance for the resumed work')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await mkdir(evidence, { recursive: true });
    await page.screenshot({
      path: `${evidence}/blocker-explanation-${viewport.name}.png`,
      fullPage: true,
    });
  });

  test(`checkpoint handoff recovery is truthful and clears after automatic recovery on ${viewport.name}`, async ({
    page,
  }) => {
    let socket: { send(message: string): void } | undefined;
    // The initial bootstrap is the same durable snapshot a restarted relay
    // exposes. It must not be misrepresented as an agent-event wait.
    await install(
      page,
      'monitoring',
      undefined,
      false,
      (connection) => (socket = connection),
      false,
      undefined,
      false,
      false,
      true,
    );
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.getByRole('button', { name: 'Chat' }).click();
    await expect.poll(() => socket).toBeDefined();
    const region = page.locator('.chat-view').getByRole('region', { name: 'Autopilot' });
    await expect(region).toContainText('Recovering checkpoint handoff');
    await expect(region).toContainText('If it cannot recover, restore or reopen the session.');
    await expect(region).not.toContainText('waiting for agent event');
    // A live failure publication uses the same persisted snapshot shape and
    // enters the shared notification queue exactly once.
    socket!.send(
      JSON.stringify({
        type: 'relay.event',
        event: {
          sequence: 1,
          type: 'autopilot.updated',
          occurredAt: '2026-08-20T00:00:01.000Z',
          payload: checkpointRecoveryAutopilot(),
        },
      }),
    );
    await expect(page.getByRole('alert')).toContainText(
      'Checkpoint handoff failed. Autopilot is reconnecting this session automatically.',
    );
    socket!.send(
      JSON.stringify({
        type: 'relay.event',
        event: {
          sequence: 2,
          type: 'autopilot.updated',
          occurredAt: '2026-08-20T00:00:01.000Z',
          payload: autopilot('monitoring'),
        },
      }),
    );
    await expect(region.getByRole('button', { name: 'Autopilot: Monitoring' })).toBeVisible();
    await expect(region).not.toContainText('Recovering checkpoint handoff');
    await expectNoHorizontalOverflow(page);
  });
}

test('a sequenced plan update merges into its owning Session card without a page reload', async ({
  page,
}) => {
  let socket: { send(message: string): void } | undefined;
  await install(page, 'monitoring', undefined, false, (connection) => (socket = connection));
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect.poll(() => socket).toBeDefined();
  const updatedPlan = { ...activePlan, title: 'Socket merged plan', doneSteps: 2, allDone: false };
  socket!.send(
    JSON.stringify({
      type: 'relay.event',
      event: {
        sequence: 1,
        type: 'plan.updated',
        occurredAt: '2026-08-20T00:00:41.000Z',
        payload: updatedPlan,
      },
    }),
  );
  await page.getByRole('button', { name: 'Sessions' }).click();
  const card = page.getByLabel('Open sessions').locator('li').first();
  await expect(
    card.getByRole('progressbar', { name: 'Plan progress for Socket merged plan' }),
  ).toHaveAttribute('value', '2');
  await expect(page).toHaveURL(/\/$/);
});

test('coordinator-derived event fixture, replay gap, and a Sessions-origin toggle converge without synthetic labels', async ({
  page,
}) => {
  let socket: { send(message: string): void } | undefined;
  const toggles: unknown[] = [];
  let refreshes = 0;
  await install(page, 'disabled', undefined, false, (connection) => (socket = connection));
  await page.route('**/api/sessions/session-1/activity/refresh', async (route) => {
    refreshes += 1;
    await route.fulfill({ status: 204 });
  });
  await page.route('**/api/sessions/session-1/autopilot', async (route) => {
    toggles.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ autopilot: autopilot('monitoring') }),
    });
  });
  const errors = captureBrowserErrors(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Sessions' }).click();
  await page
    .getByLabel('Open sessions')
    .getByRole('button', { name: 'Autopilot: Off' })
    .press('Enter');
  await expect.poll(() => toggles).toEqual([expect.objectContaining({ enabled: true })]);
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect.poll(() => socket).toBeDefined();
  for (const event of [
    { sequence: 1, type: 'autopilot.updated', payload: autopilot('monitoring') },
    { sequence: 2, type: 'autopilot.continuation-scheduled', payload: { controlId: 'control-1' } },
    { sequence: 3, type: 'autopilot.control-issued', payload: { controlId: 'control-1' } },
    { sequence: 4, type: 'autopilot.turn-started', payload: { controlId: 'control-1' } },
    {
      sequence: 5,
      type: 'autopilot.turn-failed',
      payload: { controlId: 'control-2', code: 'START_FAILED' },
    },
    // Deliberately skip 6: activity reconciliation owns this single refresh.
    { sequence: 7, type: 'autopilot.updated', payload: autopilot('backoff') },
    { sequence: 8, type: 'autopilot.updated', payload: autopilot('completed', 'planComplete') },
  ])
    socket!.send(
      JSON.stringify({
        type: 'relay.event',
        event: { ...event, occurredAt: '2026-08-20T00:00:01.000Z' },
      }),
    );
  await expect(page.getByRole('region', { name: 'Autopilot' })).toContainText('Complete');
  await expect(page.getByLabel('Chat messages')).toContainText('Continued execution automatically');
  await expect(page.getByLabel('Chat messages')).not.toContainText('Scheduled a continuation');
  await expect(page.getByLabel('Chat messages')).not.toContainText(
    'Issued an automatic continuation',
  );
  await expect(page.getByLabel('Chat messages')).not.toContainText('plan changed');
  await expect(page.getByLabel('Chat messages')).toContainText('Automatic continuation failed');
  await expect.poll(() => refreshes).toBe(1);
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

test('manual provider failure preserves Off and gives manual recovery guidance', async ({
  page,
}) => {
  await install(
    page,
    'disabled',
    'manualDisabled',
    false,
    undefined,
    false,
    undefined,
    false,
    false,
    false,
    undefined,
    'manual',
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Codex request failed' })).toContainText(
    'Automatic supervision was not running',
  );
  await expect(page.getByRole('button', { name: 'Retry Autopilot', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Codex request failed' })).toBeVisible();
});
test('pending overload retry explains the cap and offers cancellation', async ({ page }) => {
  await install(
    page,
    'safetyPaused',
    'providerError',
    false,
    undefined,
    false,
    undefined,
    false,
    false,
    false,
    undefined,
    'retry',
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('alert', { name: 'Codex execution paused' })).toContainText(
    'attempt 1 of 2',
  );
  await expect(page.getByRole('button', { name: 'Retry Autopilot', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Disable Autopilot', exact: true })).toBeEnabled();
});
