/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it, vi } from 'vitest';
import { ProfileManager } from './profile-manager.svelte.js';
import type { RelaySkillProfileList } from '../sessions/relay-client.js';

function setup() {
  const request = Promise.withResolvers<RelaySkillProfileList>();
  const enqueue = vi.fn();
  const client = {
    listSkillProfiles: vi
      .fn()
      .mockReturnValueOnce(request.promise)
      .mockResolvedValue({ profiles: [] }),
    listAvailableSkills: vi.fn().mockResolvedValue({ source: 'native', skills: [], errors: [] }),
    replaceSkillProfile: vi.fn(),
    deleteSkillProfile: vi.fn(),
    testPlaywright: vi.fn(),
  };
  return { manager: new ProfileManager(client, { enqueue }), request, enqueue };
}

it('does not reopen an editor closed during discovery', async () => {
  const { manager, request } = setup();
  const opening = manager.open('w', 'default');
  await manager.close(false);
  request.resolve({ profiles: [] });
  await opening;
  expect(manager.editor).toBeNull();
});

it('reports a profile load failure once without exposing the response in the picker', async () => {
  const { manager, request, enqueue } = setup();
  const refresh = manager.refresh();
  request.reject(new SyntaxError('unexpected response body'));
  await refresh;
  expect(manager.error).toBe('');
  expect(enqueue).toHaveBeenCalledExactlyOnceWith({
    kind: 'error',
    code: 'SKILL_PROFILE_OPERATION_FAILED',
    message: 'Could not load saved skill profiles. Reload the page to try again.',
  });
});

it('ignores a stale refresh failure after a newer list has arrived', async () => {
  const { manager, request, enqueue } = setup();
  const first = manager.refresh();
  await manager.refresh();
  request.reject(new Error('stale'));
  await first;
  expect(manager.error).toBe('');
  expect(enqueue).not.toHaveBeenCalled();
});
