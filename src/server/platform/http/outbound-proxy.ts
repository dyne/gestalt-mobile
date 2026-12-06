/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const proxyVariables = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const;
const loopback = [
  'localhost',
  '.localhost',
  'localhost.',
  '.localhost.',
  '127.0.0.1',
  '127.0.0.0/8',
  '::1',
  '::ffff:127.0.0.0/104',
];

export function inheritsHttpProxy(environment: NodeJS.ProcessEnv): boolean {
  return proxyVariables.some((name) =>
    Boolean(environment[name]?.trim() || environment[name.toLowerCase()]?.trim()),
  );
}

export function proxyDiagnosticRedactor(
  environment: NodeJS.ProcessEnv,
): ((message: string) => string) | undefined {
  const credentials = new Set<string>();
  for (const name of proxyVariables) {
    for (const address of [environment[name], environment[name.toLowerCase()]]) {
      if (!address) continue;
      const url = URL.parse(address.includes('://') ? address : 'http://' + address);
      if (!url || (!url.username && !url.password)) continue;
      const user = decodeCredential(url.username);
      const password = decodeCredential(url.password);
      for (const value of [
        url.username,
        url.password,
        user,
        password,
        Buffer.from(user + ':' + password).toString('base64'),
      ]) {
        if (value) credentials.add(value);
      }
    }
  }
  if (credentials.size === 0) return undefined;
  const tokens = [...credentials]
    .sort((left, right) => right.length - left.length)
    .map((value) => value.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'))
    .join('|');
  const pattern = new RegExp('(?<![\\w-])(?:' + tokens + ')(?![\\w-])', 'g');
  return (message) => message.replace(pattern, '[REDACTED]');
}

function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** These settings belong to relay-owned transport children, never the relay's global environment. */
export function httpProxyOverrides(
  saved: string,
  environment: NodeJS.ProcessEnv,
  localControlOrigin?: string,
): Record<string, string> {
  const controlHost = localControlOrigin
    ? URL.parse(localControlOrigin)?.hostname.replace(/^\[(.*)\]$/, '$1')
    : undefined;
  const bypass = [environment.no_proxy, environment.NO_PROXY, ...loopback, controlHost]
    .flatMap((value) => value?.split(',') ?? [])
    .map((value) => value.trim())
    .filter(Boolean);
  // libcurl recognizes the all-host bypass when the list is exactly '*'.
  const noProxy = bypass.includes('*') ? '*' : [...new Set(bypass)].join(',');
  return {
    HTTP_PROXY: saved,
    http_proxy: saved,
    HTTPS_PROXY: saved,
    https_proxy: saved,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}
