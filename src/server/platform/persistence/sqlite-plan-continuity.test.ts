/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { DatabaseSync } from 'node:sqlite';
import { it, expect, afterEach } from 'vitest';
import { SqlitePlanContinuity } from './sqlite-plan-continuity.js';
import { migrate } from './migrate.js';
import { PlanContinuity } from '../../features/plans/application/plan-continuity.js';
import type { SupervisedPlan } from '../../features/plans/domain/supervised-plan.js';
const dbs: DatabaseSync[] = [];
afterEach(() => dbs.splice(0).forEach((db) => db.close()));
function fixture() {
  const db = new DatabaseSync(':memory:');
  dbs.push(db);
  migrate(db);
  return (done = false, key = 'plan', id = 'one') => {
    const plan: SupervisedPlan = {
      title: 'Plan',
      steps: [
        {
          id,
          title: 'Build',
          state: done ? 'DONE' : 'WIP',
          reviewStatus: done ? 'REVIEWED' : 'UNREVIEWED',
          level: 1,
          priority: 'A',
          description: {},
          children: [],
        },
      ],
      doneSteps: Number(done),
      totalSteps: 1,
      allDone: done,
      currentStepId: id,
    };
    return new PlanContinuity(new SqlitePlanContinuity(db), key, plan);
  };
}
const sample = (
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  threadId = 'root',
) => ({ threadId, total: { inputTokens, cachedInputTokens, outputTokens } });
const note = { l1Id: 'one', evidence: ['run:42'], decisions: ['target'], reviewRounds: 2 };
it('persists scoped human approval across supervisor changes and supports revocation', () => {
  const make = fixture(),
    p = make();
  p.block('session', 'q', 'permissionRequired', 0);
  const allow = '/ci allow Org/Repo verify/test';
  p.resolve('other', 'q', 10, allow);
  expect(p.snapshot(true).githubVerification).toEqual([]);
  p.resolve('session', 'q', 20, allow);
  expect(make().snapshot(true).githubVerification).toEqual([
    { repository: 'org/repo', branch: 'verify/test' },
  ]);
  expect(make(false, 'other').snapshot(true).githubVerification).toEqual([]);
  make().block('new', 'q2', 'permissionRequired', 30);
  make().resolve('new', 'q2', 35, '/ci revoke org/repo verify/test');
  expect(p.snapshot(true).githubVerification).toEqual([]);
});
it.each([
  'yes',
  '/ci allow org/repo main',
  '/ci allow org/repo verify/a..b',
  '/ci allow org/repo verify/a\nother',
])('rejects ambiguous or unsafe approval %s', (guidance) => {
  const p = fixture()();
  p.block('s', 'q', 'permissionRequired', 1);
  p.resolve('s', 'q', 2, guidance);
  expect(p.snapshot(false).githubVerification).toEqual([]);
});
it('recovers compact evidence and measures only the accepted milestone interval once', () => {
  const make = fixture(),
    p = make();
  p.observe(sample(100, 50, 5), 0);
  expect(p.record({ ...note, grants: [] })).toBe(false);
  expect(p.record(note)).toBe(true);
  expect(make().snapshot(true).current).toEqual(note);
  p.block('s', 'a', 'hardBlock', 10);
  p.block('s', 'b', 'hardBlock', 12);
  p.resolve('s', 'a', 15);
  make().resolve('s', 'b', 18);
  make(true).observe(sample(140, 72, 8), 22);
  make(true).observe(sample(160, 75, 18), 32);
  expect(make(true).snapshot(true).accepted).toEqual([
    {
      l1Id: 'one',
      title: 'Build',
      at: 22,
      blockedMs: 8,
      reviewRounds: 2,
      uncachedInput: 18,
      output: 3,
      evidence: ['run:42'],
    },
  ]);
});
it('bounds recovery and never subtracts across root replacements', () => {
  const make = fixture();
  for (let i = 0; i < 5; i++) {
    make(false, 'p', String(i)).observe(sample(1, 0, 1), i);
    make(true, 'p', String(i)).observe(sample(5, 1, 2, 'other'), i + 1);
  }
  const p = make(true, 'p', '4');
  expect(p.snapshot(true).accepted).toHaveLength(3);
  expect(p.snapshot(false).accepted).toHaveLength(5);
  expect(p.snapshot(true).accepted[0]).toMatchObject({
    uncachedInput: null,
    output: null,
    reviewRounds: null,
  });
});
