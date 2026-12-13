/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgPlanModelDefaults } from '../../../platform/plans/org-plan-model-defaults.js';
import { registerOrgPlanModels } from './endpoint.js';

it('reads hand edits, validates against the live catalog and saves each role independently', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'role-defaults-'));
  const file = join(directory, 'org-plan-models.json');
  const app = Fastify();
  const store = new OrgPlanModelDefaults(directory);
  const review = { model: 'review-model', reasoningEffort: 'high' };
  const executor = { model: 'coding-model', reasoningEffort: 'minimal' };
  const url = '/api/configuration/org-plan-models';
  const save = (pair: unknown) =>
    app.inject({ method: 'PUT', url, payload: { role: 'executor', pair } });
  try {
    registerOrgPlanModels(app, {
      read: () => store.read(),
      save: (role, pair) => store.save(role, pair),
      catalog: async () => [{ id: 'coding-model', reasoningEfforts: ['minimal'] }],
    });
    expect((await app.inject(url)).json().defaults).toEqual({});
    writeFileSync(file, JSON.stringify({ terminalReview: review }));
    expect((await app.inject(url)).json().defaults.terminalReview).toEqual(review);
    expect((await save({ ...executor, reasoningEffort: 'high' })).statusCode).toBe(400);
    expect((await save(executor)).statusCode).toBe(200);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ executor, terminalReview: review });
    expect((await save(null)).json().defaults).toEqual({ terminalReview: review });
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
