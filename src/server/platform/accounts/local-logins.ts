/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { accountListSchema } from '../../../shared/contracts/codex-accounts.js';
import type { LocalLogin } from '../../features/sessions/model/account-binding.js';

// Only the installed manager knows where profiles live. Paths and provider
// diagnostics stay on the host. A browser supplies only an opaque selection.
export function localLogins(env: NodeJS.ProcessEnv) {
  const manager = env.GESTALT_MANAGER_BIN;
  if (env.GESTALT_LOCAL_LOGINS_VERSION !== '1' || !manager || !isAbsolute(manager)) return;
  const run = async (...args: string[]) => {
    try {
      const { stdout } = await promisify(execFile)(manager, ['__local-login', ...args], {
        env,
        timeout: 15000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      });
      return stdout;
    } catch {
      throw new Error('ACCOUNT_UNAVAILABLE');
    }
  };
  return {
    async list() {
      return accountListSchema.parse(JSON.parse(await run('list', '--json')));
    },
    async resolve(login: LocalLogin) {
      const home = await run('resolve', login.label, login.accountRef);
      if (!isAbsolute(home)) throw new Error('ACCOUNT_UNAVAILABLE');
      return home;
    },
  };
}
