/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it } from 'vitest';
import { managedCodexRequest, managedCodexResult } from './managed-codex-translation.js';

it('represents absent initialization capabilities without weakening or mutating requested capabilities', () => {
  const input = { clientInfo: { name: 'synthetic', version: '1' }, capabilities: null };
  expect(managedCodexRequest('initialize', input)).toEqual({ ...input, capabilities: {} });
  expect(input.capabilities).toBeNull();
  const explicit = { ...input, capabilities: { experimentalApi: true } };
  expect(managedCodexRequest('initialize', explicit)).toBe(explicit);
});

it('normalizes only the omitted diagnostics in the manager skills projection', () => {
  const input = { data: [{ cwd: '/synthetic/workspace', skills: [] }] };
  expect(managedCodexResult('skills/list', input)).toEqual({
    data: [{ ...input.data[0], errors: [] }],
  });
  expect(input.data[0]).not.toHaveProperty('errors');
  const malformed = { data: [{ cwd: '/synthetic/workspace', skills: [], errors: 'invalid' }] };
  expect(managedCodexResult('skills/list', malformed)).toEqual(malformed);
});

it('retains required policy, tools and correlation fields for explicit compatibility admission', () => {
  const request = {
    cwd: '/synthetic/workspace',
    config: {
      'tools.update_plan.enabled': true,
      skills: { config: [{ path: '/synthetic/skills/a/SKILL.md', enabled: true }] },
    },
    dynamicTools: [{ name: 'synthetic-tool' }],
  };
  expect(managedCodexRequest('thread/start', request)).toBe(request);
  expect(managedCodexRequest('thread/resume', request)).toBe(request);
  const turn = {
    threadId: 'thread-a',
    input: [{ type: 'text', text: 'synthetic', text_elements: [] }],
    clientUserMessageId: 'request-a',
    effort: 'medium',
  };
  expect(managedCodexRequest('turn/start', turn)).toBe(turn);
});
