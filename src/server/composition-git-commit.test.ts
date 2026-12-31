/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeRelayApp } from './composition.js';
import { defaultGitCommitSettings } from '../shared/contracts/git-commit.js';
import { gitSettingsStore } from './platform/persistence/git-commit-settings.js';

it('loads Git identity for writers and accepts staged commits only from a current session turn', async () => {
  const base = await mkdtemp(join(tmpdir(), 'git-settings-'));
  onTestFinished(() => rm(base, { force: true, recursive: true }));
  const root = join(base, 'root'),
    cwd = join(root, 'repo'),
    home = join(base, 'home');
  await mkdir(cwd, { recursive: true });
  const git = async (...args: string[]) =>
    (await promisify(execFile)('git', args, { cwd })).stdout.trim();
  await git('init', '--quiet', '--template=');
  await writeFile(join(cwd, 'change'), 'example');
  await git('add', 'change');
  let dispatch:
    ((request: { id: number; method: string; params: unknown }) => Promise<unknown>) | undefined;
  let notify: ((message: { method: string; params: unknown }) => void) | undefined;
  let launched: Readonly<Record<string, string>> | undefined;
  const origin = 'http://localhost:3000';
  const app = await composeRelayApp({
    root,
    homeDirectory: home,
    launchEnvironment: { ...process.env, GNUPGHOME: join(home, 'missing-keyring') },
    dataDir: join(base, 'state'),
    passkeyAuthEnabled: false,
    relyingParty: { publicOrigin: origin, rpId: 'localhost', rpName: 'Gestalt Mobile' },
    installedCodexVersion: 'codex-cli 0.179.0',
    startAppServers: true,
    profiles: {
      list: async () => [],
      require: async () => ({ name: 'default', state: 'ok', status: 'ready' }),
    },
    launchAppServer: (input) => ({
      rpc: {
        request: async (method, params) => {
          if (method === 'thread/resume') {
            launched = input.environment;
            return { thread: { id: 'root', turns: [] } };
          }
          if (method === 'thread/start') {
            launched = input.environment;
            expect((params as { dynamicTools: { name: string }[] }).dynamicTools).toContainEqual(
              expect.objectContaining({ name: 'gestalt_git_commit' }),
            );
            expect((params as { dynamicTools: { name: string }[] }).dynamicTools).toContainEqual(
              expect.objectContaining({ name: 'gestalt_github_route' }),
            );
            return { thread: { id: 'root' } };
          }
          if (method === 'turn/start') return { turn: { id: 'turn' } };
          if (method === 'model/list') return { data: [{ id: 'fixture' }] };
          if (method === 'skills/list') return { data: [{ cwd, skills: [], errors: [] }] };
          if (method === 'thread/read')
            return { thread: { id: 'root', status: { type: 'idle' }, turns: [] } };
          return {};
        },
        onNotification: (listener) => {
          notify = listener;
          return () => {};
        },
        onServerRequest: (listener) => {
          dispatch = listener;
          return () => {};
        },
      },
      close: () => {},
      onExit: () => () => {},
    }),
  });
  onTestFinished(() => app.close());
  const path = '/api/configuration/git-commit';
  const save = (payload: object) =>
    app.inject({ method: 'PUT', url: path, headers: { origin }, payload });
  expect((await app.inject(path)).json()).toEqual(defaultGitCommitSettings);
  const settings = { name: 'Fixture', email: 'git@example.invalid', fingerprint: '' };
  for (const invalid of [
    { name: '' },
    { email: 'bad' },
    { fingerprint: 'deadbeef' },
    { sign: false },
    { privateKey: 'unwanted' },
  ]) {
    expect((await save({ ...settings, ...invalid })).statusCode).toBe(400);
  }
  expect((await save({ ...settings, fingerprint: 'ab '.repeat(20) })).json().fingerprint).toBe(
    'AB'.repeat(20),
  );
  expect(await gitSettingsStore(home).read()).toMatchObject({ name: 'Fixture' });
  expect((await stat(join(home, '.codex-gestalt/gestalt-mobile/git.json'))).mode & 0o777).toBe(
    0o600,
  );
  const bootstrap = (await app.inject('/api/bootstrap')).json();
  const workspaceId = bootstrap.workspaces[0].children.find(
    (child: { name: string }) => child.name === 'repo',
  ).id;
  const sessionId = (
    await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { origin },
      payload: { workspaceId, profile: 'default', provider: 'codex' },
    })
  ).json().id;
  const signingIndex = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  await vi.waitFor(() =>
    expect(launched).toMatchObject({
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: settings.email,
      [`GIT_CONFIG_KEY_${signingIndex}`]: 'commit.gpgSign',
      [`GIT_CONFIG_VALUE_${signingIndex}`]: 'true',
    }),
  );
  const sign = (command: string) =>
    app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/signing`,
      headers: { origin },
      payload: { command },
    });
  expect((await sign('status')).json()).toMatchObject({
    inherited: true,
    fingerprint: 'AB'.repeat(20),
  });
  for (const command of ['test', 'list']) expect((await sign(command)).statusCode).toBe(400);
  expect((await sign('off')).json()).toMatchObject({ inherited: false, fingerprint: '' });
  expect((await sign('status')).json()).toMatchObject({ refreshPending: true });
  expect((await sign('deadbeef')).statusCode).toBe(400);
  expect((await sign('status')).json()).toMatchObject({ inherited: false, fingerprint: '' });
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/sessions/' + sessionId + '/turns',
        headers: { origin },
        payload: { text: 'Test' },
      })
    ).statusCode,
  ).toBe(202);
  const turnId = (await app.inject('/api/sessions/' + sessionId)).json().activeTurnId;
  expect(launched).toMatchObject({ [`GIT_CONFIG_VALUE_${signingIndex}`]: 'false' });
  let id = 0;
  const commit = async (turn: string, threadId = 'root') => {
    const response = (await dispatch!({
      id: ++id,
      method: 'item/tool/call',
      params: {
        threadId,
        turnId: turn,
        tool: 'gestalt_git_commit',
        arguments: { repository: '.', message: 'test: staged fixture' },
      },
    })) as { contentItems: { text: string }[] };
    return JSON.parse(response.contentItems[0]!.text);
  };
  expect(await commit('stale')).toEqual({ error: 'INACTIVE_CALLER' });
  const route = async (args: Record<string, string> = {}) => {
    const response = (await dispatch!({
      id: ++id,
      method: 'item/tool/call',
      params: { threadId: 'root', turnId, tool: 'gestalt_github_route', arguments: args },
    })) as { contentItems: { text: string }[] };
    return JSON.parse(response.contentItems[0]!.text);
  };
  expect(await route()).toMatchObject({ publication: 'host', hostSigningRequired: false });
  expect((await route({ repository: '.' })).preflight).toContain(
    'No single supported GitHub origin. Check the push destination.',
  );
  expect((await sign('status')).json().refreshPending).toBeUndefined();
  expect((await sign('cd '.repeat(32))).json()).toMatchObject({
    inherited: false,
    fingerprint: 'CD'.repeat(32),
  });
  expect(await route()).toMatchObject({ hostSigningRequired: true });
  expect(await commit(turnId)).toEqual({ error: 'SIGNING_FAILED' });
  expect(await git('diff', '--cached', '--name-only')).toBe('change');
  expect((await app.inject(path)).json().fingerprint).toBe('AB'.repeat(20));
  expect((await sign('on')).json()).toMatchObject({
    inherited: true,
    fingerprint: 'AB'.repeat(20),
  });
  await save(settings);
  expect((await sign('on')).statusCode).toBe(409);
  await sign('off');
  expect((await sign('inherit')).json()).toMatchObject({ inherited: true, fingerprint: '' });
  expect(await route()).toMatchObject({ hostSigningRequired: false });
  const fingerprint = 'AB'.repeat(20);
  await save({ ...settings, fingerprint });
  const method = { githubMethod: 'github-app' };
  expect((await save(method)).statusCode).toBe(409);
  expect((await save({ ...method, confirmUnsignedFor: 'EF'.repeat(20) })).statusCode).toBe(409);
  expect((await save({ ...settings, ...method })).statusCode).toBe(400);
  expect((await save({ ...method, confirmUnsignedFor: fingerprint })).json()).toEqual({
    ...settings,
    fingerprint,
    ...method,
  });
  expect(await route()).toMatchObject({ publication: 'github-app', hostSigningRequired: true });
  expect(await commit(turnId)).toMatchObject({ error: 'GITHUB_APP_SELECTED' });
  expect(await git('diff', '--cached', '--name-only')).toBe('change');
  expect((await save({ ...settings, fingerprint })).json()).toEqual({
    ...settings,
    fingerprint,
    ...method,
  });
  expect((await save({ githubMethod: 'gh' })).json()).toEqual({
    ...settings,
    fingerprint,
    githubMethod: 'gh',
  });
  expect(await route()).toMatchObject({ publication: 'gh', hostSigningRequired: true });
  await save({ ...method, confirmUnsignedFor: fingerprint });
  expect((await save({ ...settings, fingerprint: 'EF'.repeat(20) })).json()).not.toHaveProperty(
    'githubMethod',
  );
  await save(settings);
  const result = await commit(turnId);
  expect(result).toHaveProperty('signed', false);
  expect(result.hash).toBe(await git('rev-parse', 'HEAD'));
  expect(await git('log', '-1', '--format=%ce')).toBe(settings.email);
  await writeFile(join(cwd, 'change'), 'child');
  await git('add', 'change');
  expect(await commit('child-turn', 'child')).toEqual({ error: 'INACTIVE_CALLER' });
  notify!({
    method: 'item/completed',
    params: {
      threadId: 'root',
      turnId,
      item: { type: 'collabAgentToolCall', tool: 'spawn_agent', receiverThreadIds: ['child'] },
    },
  });
  notify!({ method: 'turn/started', params: { threadId: 'child', turn: { id: 'child-turn' } } });
  expect(await commit('child-turn', 'child')).toHaveProperty('signed', false);
  notify!({
    method: 'turn/completed',
    params: { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } },
  });
  expect(await commit('child-turn', 'child')).toEqual({ error: 'INACTIVE_CALLER' });
  await save(defaultGitCommitSettings);
  expect(await commit(turnId)).toEqual({ error: 'NOT_CONFIGURED' });
});
