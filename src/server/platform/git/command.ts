/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { proxyDiagnosticRedactor } from '../http/outbound-proxy.js';
import { withoutSessionScratch } from '../scratch/child-environment.js';
const execute = promisify(execFile);
export const GIT_READ_TIMEOUT_MS = 15_000;
export const GIT_FETCH_TIMEOUT_MS = 120_000;

export async function git(
  cwd: string,
  args: string[],
  timeoutMs: number = GIT_READ_TIMEOUT_MS,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return (
    await execute('git', args, {
      cwd,
      env: withoutSessionScratch(environment),
      shell: false,
      timeout: timeoutMs,
    })
  ).stdout;
}

export function gitTransport(environment: NodeJS.ProcessEnv, configuredProxy: boolean): typeof git {
  const authenticated = proxyDiagnosticRedactor(environment) !== undefined;
  const childEnvironment = authenticated
    ? {
        ...environment,
        GIT_TRACE_CURL: '0',
        GIT_TRACE2: '0',
        GIT_TRACE2_EVENT: '0',
        GIT_TRACE2_PERF: '0',
      }
    : environment;
  if (authenticated) delete childEnvironment.GIT_CURL_VERBOSE;
  return async (cwd, args, timeout) => {
    try {
      return await git(cwd, args, timeout, childEnvironment);
    } catch (error) {
      if (!configuredProxy && !authenticated) throw error;
      // Git/curl diagnostics can quote an authenticated proxy URL.
      throw new Error('Git remote operation failed.');
    }
  };
}
