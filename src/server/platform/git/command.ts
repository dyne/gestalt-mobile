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

function gitUrlLookup(args: string[]): string[] | undefined {
  // Match the Git command forms issued by workspace operations and Self DEBUG.
  switch (args[0]) {
    case 'clone':
      return args[1] === '--' ? ['ls-remote', '--get-url', '--', args[2]!] : undefined;
    case 'fetch':
      return ['ls-remote', '--get-url', '--', args.at(-1)!];
    case 'pull':
      return ['ls-remote', '--get-url'];
    case 'push':
      return ['remote', 'get-url', '--push', '--all', '--', args.at(-2)!];
  }
}

function mappedLoopbackHosts(address: string): string[] {
  const literal =
    /^(?:https?::)?https?:\/\/(?:[^/?#]*@)?\[([a-f0-9:.]+)(?:%25[^\]/?#]+)?\](?=[:/?#]|$)/i.exec(
      address,
    )?.[1];
  if (!literal) return [];
  const canonical = URL.parse(`http://[${literal}]`)?.hostname;
  const mapped = /^\[::ffff:(7f[0-9a-f]{2}):([0-9a-f]{1,4})\]$/.exec(canonical ?? '');
  if (!mapped) return [];
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  // libcurl accepts exact IPv6 entries, including the two forms it can use for
  // mapped addresses, but ignores the mapped CIDR in the shared bypass list.
  return [
    literal,
    `::ffff:${mapped[1]}:${mapped[2]}`,
    `::ffff:127.${high & 255}.${low >> 8}.${low & 255}`,
  ];
}

async function gitProxyEnvironment(
  cwd: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const existingBypass = environment.no_proxy;
  if (existingBypass === '*') return environment;
  const lookup = gitUrlLookup(args);
  if (!lookup) return environment;
  // Resolve aliases and push URLs with the same Git configuration as the real
  // command. Lookup errors leave Git to report the original operation failure.
  const urls = await git(cwd, lookup, undefined, environment).catch(() => '');
  const bypass = new Set(urls.trim().split('\n').flatMap(mappedLoopbackHosts));
  if (bypass.size === 0) return environment;
  const noProxy = [existingBypass, ...bypass].filter(Boolean).join(',');
  return { ...environment, NO_PROXY: noProxy, no_proxy: noProxy };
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
      const requestEnvironment = configuredProxy
        ? await gitProxyEnvironment(cwd, args, childEnvironment)
        : childEnvironment;
      return await git(cwd, args, timeout, requestEnvironment);
    } catch (error) {
      if (!configuredProxy && !authenticated) throw error;
      // Git/curl diagnostics can quote an authenticated proxy URL.
      throw new Error('Git remote operation failed.');
    }
  };
}
