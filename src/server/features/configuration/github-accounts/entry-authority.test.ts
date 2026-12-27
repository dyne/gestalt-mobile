/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, it } from 'vitest';
import { createGitHubEntryAuthority } from './entry-authority.js';
const input = {
  action: 'replace' as const,
  accountRef: 'work',
  ownerId: '201',
  repositoryIds: ['301'],
};
it('binds one-use tickets to the verified session and replaces older tickets', () => {
  const gate = createGitHubEntryAuthority(() => 1000);
  expect(() => gate.issue('a', input)).toThrow('VERIFICATION_REQUIRED');
  gate.verified('a');
  gate.verified('b');
  const old = gate.issue('a', input),
    next = gate.issue('a', input);
  expect(gate.consume('a', old)).toBeNull();
  expect(gate.consume('b', next)).toBeNull();
  expect(gate.consume('a', next)).toBeNull();
  const valid = gate.issue('a', input);
  expect(gate.consume('a', valid)?.input).toEqual(input);
  expect(gate.consume('a', valid)).toBeNull();
});
it('expires short-lived tickets, fails closed on clock rollback and clears on close', () => {
  let now = 100000;
  const gate = createGitHubEntryAuthority(() => now);
  gate.verified('a');
  const expired = gate.issue('a', input);
  now += 60001;
  expect(gate.consume('a', expired)).toBeNull();
  const rollback = gate.issue('a', input);
  now = 0;
  expect(gate.recent('a')).toBe(false);
  expect(gate.consume('a', rollback)).toBeNull();
  gate.verified('a');
  gate.close();
  expect(gate.recent('a')).toBe(false);
});
