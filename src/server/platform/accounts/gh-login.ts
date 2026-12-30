/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process';

// Only the host's GitHub CLI owns credential storage. Never capture diagnostics,
// send the token as an argument or inherit a workspace as the process cwd.
export async function ghLogin(
  home: string,
  host: NodeJS.ProcessEnv,
  token: Uint8Array,
  signal: AbortSignal,
) {
  if (host.GH_TOKEN || host.GITHUB_TOKEN || signal.aborted) throw new Error('GH_LOGIN_UNAVAILABLE');
  const env = { ...host, HOME: home, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('GH_LOGIN_UNAVAILABLE'));
    const child = spawn(
      'gh',
      ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--with-token'],
      {
        cwd: home,
        env: { ...env, GH_DEBUG: undefined, GH_HOST: undefined },
        signal,
        timeout: 30000,
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.once('close', (code) => (code === 0 && !signal.aborted ? resolve() : fail()));
    child.stdin.end(token);
  });
}
