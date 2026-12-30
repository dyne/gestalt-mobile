/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { it, expect, onTestFinished } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ghLogin } from './gh-login.js';

it.skipIf(process.platform === 'win32')(
  'passes an existing token only on stdin and discards gh diagnostics',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'gh-host-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const env = { PATH: home, GH_DEBUG: 'api' };
    const signal = new AbortController().signal;
    const token = Buffer.from('synthetic-fixture');
    await writeFile(
      join(home, 'gh'),
      `#!${process.execPath}
const input=require('node:fs').readFileSync(0,'utf8');
if (input !== 'synthetic-fixture' || process.env.GH_DEBUG || Object.values(process.env).includes(input) ||
  process.argv.slice(2).join(' ') !== 'auth login --hostname github.com --git-protocol https --with-token') process.exit(1);
`,
      { mode: 0o700 },
    );
    await ghLogin(home, env, token, signal);
    await expect(ghLogin(home, { ...env, GH_TOKEN: 'set' }, token, signal)).rejects.toThrow(
      'GH_LOGIN_UNAVAILABLE',
    );
    await writeFile(join(home, 'gh'), '#!/bin/sh\ncat >&2\nexit 1\n');
    await expect(ghLogin(home, env, token, signal)).rejects.toThrow(/^GH_LOGIN_UNAVAILABLE$/);
  },
);
