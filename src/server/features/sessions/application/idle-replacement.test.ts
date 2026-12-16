/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it, vi } from 'vitest';
import { RelaySession } from '../model/relay-session.js';
import { IdleReplacements } from './idle-replacement.js';

function setup() {
  const registry = new IdleReplacements();
  const session = RelaySession.create({
    id: 'old',
    workspaceId: 'w',
    workspacePath: '/w',
    profile: 'default',
    model: 'model',
    provider: 'codex',
    effectiveSkillSelection: { skills: [] },
    now: '1',
  }).snapshot;
  let current = session;
  const occupant = vi.fn(
    () => registry.closing('/w') ?? { sessionId: 'old', replaceAllowed: true },
  );
  const release = vi.fn(() => {
    current = { ...session, desiredState: 'stopped' };
  });
  const close = vi.fn(async () => registry.closed('/w', 'old'));
  const publish = vi.fn(async () => {
    expect(registry.allows('/w', 'new')).toBe(true);
    expect(registry.allows('/w', 'other')).toBe(false);
  });
  const replace = registry.bind({
    occupant,
    find: () => current,
    blocked: () => false,
    refresh: async () => {},
    release,
    close,
    publish,
  });
  const next = { priorUpdatedAt: session.updatedAt, session: { ...session, id: 'new' } };
  return { registry, occupant, replace, release, close, publish, next };
}

it('rechecks the occupant after refresh before releasing a writer', async () => {
  const f = setup();
  f.occupant
    .mockReturnValueOnce({ sessionId: 'old', replaceAllowed: true })
    .mockReturnValueOnce({ sessionId: 'other', replaceAllowed: true });
  expect(await f.replace('/w', 'old')).toBe(false);
  expect(f.release).not.toHaveBeenCalled();
});

it('allows exactly the confirmed successor while publishing', async () => {
  const f = setup();
  expect(await f.replace('/w', 'old', f.next)).toBe(true);
  expect(f.publish).toHaveBeenCalledTimes(1);
  expect(f.registry.active).toBe(false);
});

it('retries failed close without releasing twice or admitting an unrelated writer', async () => {
  const f = setup();
  f.close.mockRejectedValueOnce(new Error('offline'));
  expect(await f.replace('/w', 'old', f.next)).toBe(false);
  expect(f.registry.allows('/w', 'new')).toBe(false);
  expect(await f.replace('/w', 'old')).toBe(true);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.publish).not.toHaveBeenCalled();
  expect(f.registry.active).toBe(false);
});
