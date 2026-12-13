/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  roleDefaults,
  type RoleDefaults,
  type PlanRole,
  type ModelPair,
} from '../../../shared/contracts/org-plan-models.js';

export class OrgPlanModelDefaults {
  constructor(private readonly directory: string) {}
  private get file() {
    return join(this.directory, 'org-plan-models.json');
  }
  read(): RoleDefaults {
    try {
      return roleDefaults.parse(JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }
  save(role: PlanRole, pair: ModelPair | null): RoleDefaults {
    const settings = this.read();
    if (pair) settings[role] = pair;
    else delete settings[role];
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
    return settings;
  }
}
