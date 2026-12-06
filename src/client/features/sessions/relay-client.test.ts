/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';

import { createRelayClient, type RelayAvailableSkill } from './relay-client.js';

describe('relay client', () => {
  it('downloads original Org content and decodes the attachment filename', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const source = '#+TITLE: Original\r\n# Comment and Ω\r\n';
    const client = createRelayClient(async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(source, {
        headers: { 'Content-Disposition': "attachment; filename*=UTF-8''Plan%20%C3%A9%27s.org" },
      });
    });
    const reference = { kind: 'retained-session' as const, sessionId: 's' };
    const result = await client.downloadOrgPlan(reference);
    expect(result.filename).toBe("Plan é's.org");
    expect(await result.blob.text()).toBe(source);
    expect(requests[0]).toMatchObject({
      url: '/api/plans/download',
      init: { method: 'POST', body: JSON.stringify(reference) },
    });
  });

  it('propagates failed plan downloads instead of downloading an error document', async () => {
    const client = createRelayClient(
      async () => new Response('{"code":"PLAN_NOT_FOUND"}', { status: 404 }),
    );
    await expect(
      client.downloadOrgPlan({ kind: 'retained-session', sessionId: 's' }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND', status: 404 });
  });
  it('preserves the occupied-workspace Execute conflict and existing session', async () => {
    const blocked = {
      kind: 'blocked',
      code: 'WORKSPACE_BUSY',
      reason: 'Close the running session before Execute.',
      existingSessionId: 'author',
    };
    const client = createRelayClient(
      async () => new Response(JSON.stringify(blocked), { status: 409 }),
    );
    expect(
      await client.startOrgPlanSupervision({
        reference: { kind: 'workspace', workspaceId: 'project', planName: '.gestalt/plan.org' },
        expectedRevision: 'revision',
        skillProfile: '',
        launchId: 'intent',
      }),
    ).toEqual(blocked);
  });
  it('prepares a read-only plan reference with the confirmed revision and profile and preserves conflicts', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const blocked = { kind: 'blocked', code: 'CONTEXT_CHANGED', reason: 'Refresh and confirm.' };
    const client = createRelayClient(async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify(blocked), { status: 409 });
    });
    const controller = new AbortController();
    const signal = controller.signal;
    const reference = {
      kind: 'workspace' as const,
      workspaceId: 'opaque/id',
      planName: '.gestalt/空 白.org',
    };
    expect(await client.prepareOrgPlanSupervision(reference, 'seen', '', signal)).toEqual(blocked);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('/api/plans/prepare');
    expect(requests[0]!.init?.method).toBe('POST');
    expect(requests[0]!.init?.signal?.aborted).toBe(false);
    controller.abort();
    expect(requests[0]!.init?.signal?.aborted).toBe(true);
    expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
      ...reference,
      expectedRevision: 'seen',
      skillProfile: '',
    });
  });
  it('requests global Clean TMP with an empty typed request and preserves partial counts', async () => {
    const result = {
      status: 'partial',
      folders: { removed: 2, skipped: 1, failed: 0 },
      workspaces: { cleaned: 1, removed: 1, skipped: 0, failed: 0, unavailable: 1 },
      reasons: {
        protected: 1,
        busy: 0,
        lease: 0,
        unrecognized: 0,
        unsafe: 0,
        unavailable: 1,
        io: 0,
      },
    };
    let received: { url: string; method?: string; body?: string } | undefined;
    const client = createRelayClient(async (url, init) => {
      received = { url: String(url), method: init?.method, body: init?.body as string };
      return new Response(JSON.stringify(result));
    });
    expect(await client.cleanTmp()).toEqual(result);
    expect(received).toEqual({ url: '/api/maintenance/clean-tmp', method: 'POST', body: '{}' });
  });

  it('carries additive skill provenance and accepts older skill responses without it', async () => {
    const provenance = {
      kind: 'gestalt-verified' as const,
      repository: 'dyne/gestalt-skills' as const,
      revision: 'a'.repeat(40),
    };
    const skill = {
      name: 'nuklear-gui',
      path: '/managed/SKILL.md',
      nativeEnabled: false,
      effectiveEnabled: false,
      alwaysAdvertised: false,
    };
    let current: RelayAvailableSkill = { ...skill, provenance };
    const client = createRelayClient(
      async () => new Response(JSON.stringify({ source: 'native', errors: [], skills: [current] })),
    );
    expect((await client.listAvailableSkills('w', 'default')).skills[0].provenance).toEqual(
      provenance,
    );
    current = skill;
    expect((await client.listAvailableSkills('w', 'default')).skills[0]).toEqual(skill);
  });
  it('requests a graceful relay quit through the maintenance endpoint', async () => {
    let request: { url: string; method?: string; body?: string } | undefined;
    const client = createRelayClient(async (url, init) => {
      request = { url: String(url), method: init?.method, body: init?.body as string | undefined };
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    });

    await client.quit();

    expect(request).toEqual({
      url: '/api/maintenance/quit',
      method: 'POST',
      body: '{}',
    });
  });

  it('lists a workspace directory with encoded identifiers and cancellation', async () => {
    let request: { url: string; signal?: AbortSignal | null } | undefined;
    const controller = new AbortController();
    const client = createRelayClient(async (url, init) => {
      request = { url: String(url), signal: init?.signal };
      return new Response(JSON.stringify({ directory: '', entries: [] }));
    });
    await client.listWorkspaceDirectory(
      'workspace/id',
      { directory: '文書', cursor: 'opaque', limit: 2 },
      controller.signal,
    );
    expect(request).toEqual({
      url: '/api/workspaces/workspace%2Fid/files?directory=%E6%96%87%E6%9B%B8&cursor=opaque&limit=2',
      signal: controller.signal,
    });
  });
  it('creates a selected session and submits a text turn through relay routes', async () => {
    const requests: Array<{ url: string; body?: string }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({ url: String(url), body: init?.body as string | undefined });
      return new Response(
        JSON.stringify({ id: String(url).includes('/turns') ? 'session-1' : 'session-1' }),
        { status: 202 },
      );
    });
    await client.startSession('workspace-1');
    await client.startTurn('session-1', 'hello');
    expect(requests).toEqual([
      {
        url: '/api/sessions',
        body: JSON.stringify({ workspaceId: 'workspace-1', profile: 'default', provider: 'codex' }),
      },
      { url: '/api/sessions/session-1/turns', body: JSON.stringify({ text: 'hello' }) },
    ]);
  });

  it('sends an optional named global skill profile with session creation', async () => {
    let body: string | undefined;
    const client = createRelayClient(async (_url, init) => {
      body = init?.body as string | undefined;
      return new Response(JSON.stringify({ id: 'session-1' }), { status: 202 });
    });
    await client.startSession('workspace-1', { skillProfile: 'focused' });
    expect(body).toBe(
      JSON.stringify({
        workspaceId: 'workspace-1',
        profile: 'default',
        provider: 'codex',
        skillProfile: 'focused',
      }),
    );
  });

  it('sends a turn idempotency header without exposing its body to headers', async () => {
    let headers: HeadersInit | undefined;
    const client = createRelayClient(async (_url, init) => {
      headers = init?.headers;
      return new Response(JSON.stringify({ activeTurnId: 'turn-1' }), { status: 202 });
    });
    await client.startTurn('session-1', 'private prompt', 'turn-key');
    expect(headers).toEqual({ 'content-type': 'application/json', 'idempotency-key': 'turn-key' });
  });

  it('queues text against the exact active turn with a stable client message id', async () => {
    let request: { url: string; body?: string; headers?: HeadersInit } | undefined;
    const client = createRelayClient(async (url, init) => {
      request = {
        url: String(url),
        body: init?.body as string | undefined,
        headers: init?.headers,
      };
      return new Response(JSON.stringify({ activeTurnId: 'turn/1' }), { status: 202 });
    });
    await client.queueTurnInput('session/1', 'turn/1', 'next instruction', 'message-1');
    expect(request).toEqual({
      url: '/api/sessions/session%2F1/turns/turn%2F1/queue',
      body: JSON.stringify({ text: 'next instruction' }),
      headers: { 'content-type': 'application/json', 'idempotency-key': 'message-1' },
    });
  });

  it('targets every repository operation with the exact opaque catalog ID', async () => {
    const requests: string[] = [];
    const client = createRelayClient(async (url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
      return new Response(JSON.stringify({ available: true }), { status: 200 });
    });
    await client.getGitSummary('opaque/repository id');
    await client.refreshGit('opaque/repository id');
    await client.pullGit('opaque/repository id');
    await client.checkoutGitBranch('opaque/repository id', 'topic');
    await client.pushGit('opaque/repository id');
    expect(requests).toEqual([
      'GET /api/git/repositories/opaque%2Frepository%20id',
      'POST /api/git/repositories/opaque%2Frepository%20id/refresh',
      'POST /api/git/repositories/opaque%2Frepository%20id/pull',
      'POST /api/git/repositories/opaque%2Frepository%20id/checkout',
      'POST /api/git/repositories/opaque%2Frepository%20id/push',
    ]);
  });

  it('posts a Git address and workspace destination to clone', async () => {
    let body: unknown;
    const client = createRelayClient(async (_url, init) => {
      body = init?.body;
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    });

    await client.cloneGitRepository('workspace-1', 'https://example.test/gestalt.git');

    expect(body).toBe(
      JSON.stringify({ workspaceId: 'workspace-1', address: 'https://example.test/gestalt.git' }),
    );
  });

  it('passes stable idempotency keys to Git mutations', async () => {
    const headers: Array<HeadersInit | undefined> = [];
    const client = createRelayClient(async (_url, init) => {
      headers.push(init?.headers);
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    });

    await client.pullGit('workspace-1', 'pull-key');
    await client.pushGit('workspace-1', 'push-key');

    expect(headers).toEqual([
      { 'content-type': 'application/json', 'idempotency-key': 'pull-key' },
      { 'content-type': 'application/json', 'idempotency-key': 'push-key' },
    ]);
  });

  it('lists durable sessions', async () => {
    const requests: string[] = [];
    const client = createRelayClient(async (url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
      return new Response(JSON.stringify([]), { status: 200 });
    });
    await client.listSessions();
    expect(requests).toEqual(['GET /api/sessions']);
  });

  it('gets an optional plan and closes it through its session-scoped routes', async () => {
    const requests: string[] = [];
    const client = createRelayClient(async (url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
      return new Response(null, { status: init?.method === 'DELETE' ? 204 : 204 });
    });
    await expect(client.getPlan('session/1', new AbortController().signal)).resolves.toBeNull();
    await client.closePlan('session/1');
    expect(requests).toEqual([
      'GET /api/sessions/session%2F1/plan',
      'DELETE /api/sessions/session%2F1/plan',
    ]);
  });

  it('lists, previews, and opens workspace-local plans with encoded opaque identifiers', async () => {
    const requests: Array<{ method: string; url: string; body?: string }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({
        method: init?.method ?? 'GET',
        url: String(url),
        ...(init?.body ? { body: String(init.body) } : {}),
      });
      return new Response(JSON.stringify([]), { status: 200 });
    });
    await client.listWorkspacePlans('workspace/id');
    await client.getWorkspacePlan('workspace/id', 'roadmap space.org');
    await client.openSessionPlan('session/id', 'roadmap space.org');
    expect(requests).toEqual([
      { method: 'GET', url: '/api/workspaces/workspace%2Fid/plans' },
      { method: 'GET', url: '/api/workspaces/workspace%2Fid/plans/roadmap%20space.org' },
      {
        method: 'PUT',
        url: '/api/sessions/session%2Fid/plan',
        body: JSON.stringify({ planName: 'roadmap space.org' }),
      },
    ]);
  });

  it('releases a session without forgetting it', async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        body: init?.body as string | undefined,
      });
      return new Response(JSON.stringify({ state: 'released' }), { status: 202 });
    });

    await client.releaseSession('session/1');

    expect(requests).toEqual([
      {
        url: '/api/sessions/session%2F1/release',
        method: 'POST',
        body: '{}',
      },
    ]);
  });

  it('preserves the bounded replacement recovery outcome from Open', async () => {
    const client = createRelayClient(
      async () =>
        new Response(
          JSON.stringify({
            id: 'session-1',
            state: 'ready',
            threadId: 'replacement-thread',
            recovery: { historyUnavailable: true, replacementCreated: true },
          }),
          { status: 200 },
        ),
    );
    await expect(client.restoreSession('session-1')).resolves.toMatchObject({
      state: 'ready',
      threadId: 'replacement-thread',
      recovery: { historyUnavailable: true, replacementCreated: true },
    });
  });

  it('promotes a recent Codex thread into a managed session', async () => {
    const requests: Array<{ url: string; body?: string }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({ url: String(url), body: init?.body as string | undefined });
      return new Response(JSON.stringify({ id: 'session-1' }), { status: 202 });
    });

    await client.openRecentSession('thread-1', '/work/project', 'codex');

    expect(requests).toEqual([
      {
        url: '/api/sessions/recent-threads/open',
        body: JSON.stringify({ threadId: 'thread-1', cwd: '/work/project', provider: 'codex' }),
      },
    ]);
  });

  it('preserves a relay problem detail for a failed mutation', async () => {
    const client = createRelayClient(
      async () =>
        new Response(
          JSON.stringify({
            title: 'Profile unavailable',
            detail: 'The selected profile is not logged in.',
            code: 'PROFILE_NOT_READY',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    await expect(client.startSession('workspace-1')).rejects.toThrow(
      'The selected profile is not logged in.',
    );
  });

  it('retains a stable API problem code with its diagnostic detail', async () => {
    const client = createRelayClient(
      async () =>
        new Response(
          JSON.stringify({
            detail: 'GET /api/sessions/:id/history requires an active Codex session process.',
            code: 'SESSION_HISTORY_UNAVAILABLE',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    await expect(client.getHistory('session-1')).rejects.toMatchObject({
      message: 'GET /api/sessions/:id/history requires an active Codex session process.',
      code: 'SESSION_HISTORY_UNAVAILABLE',
    });
  });

  it('submits an interaction decision with its stable idempotency key', async () => {
    const requests: Array<{
      url: string;
      method?: string;
      headers?: HeadersInit;
      body?: string;
    }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        headers: init?.headers,
        body: init?.body as string | undefined,
      });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    });
    const response = await client.respondInteraction(
      'session-1',
      'request-1',
      { decision: 'approved' },
      'interaction-key',
    );
    expect(requests).toEqual([
      {
        url: '/api/sessions/session-1/interactions/request-1',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'interaction-key' },
        body: JSON.stringify({ decision: 'approved' }),
      },
    ]);
    expect(response).toEqual({ accepted: true });
  });

  it('uses typed Skills transport routes and preserves a profile failure detail', async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const client = createRelayClient(async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        body: init?.body as string | undefined,
      });
      return new Response(JSON.stringify({ source: 'native', errors: [], skills: [] }), {
        status: 200,
      });
    });
    await client.listAvailableSkills('workspace/a', 'default profile');
    await client.listSkillProfiles();
    await client.replaceSkillProfile('team one', { version: 1, name: 'team one', skills: [] });
    await client.deleteSkillProfile('team one');

    expect(requests).toEqual([
      { url: '/api/skills?workspaceId=workspace%2Fa&profile=default+profile' },
      { url: '/api/skill-profiles' },
      {
        url: '/api/skill-profiles/team%20one',
        method: 'PUT',
        body: JSON.stringify({ version: 1, name: 'team one', skills: [] }),
      },
      { url: '/api/skill-profiles/team%20one', method: 'DELETE' },
    ]);
  });
});

it('sends only optional numeric history observations without changing the response', async () => {
  const requests: Array<RequestInit | undefined> = [];
  const client = createRelayClient(async (_url, init) => {
    requests.push(init);
    return new Response(JSON.stringify({ items: [] }));
  });
  expect(await client.getHistory('s', { attempts: 3, coalesced: 8 })).toEqual({ items: [] });
  expect(requests[0]).toEqual({
    headers: { 'x-gestalt-history-attempts': '3', 'x-gestalt-history-coalesced': '8' },
  });
  await client.getHistory('s');
  expect(requests[1]).toBeUndefined();
});
