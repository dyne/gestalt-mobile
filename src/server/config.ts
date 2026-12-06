/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { resolve } from 'node:path';
import { isIP } from 'node:net';

export type RelayConfig = {
  host: string;
  port: number;
  passkeyAuthEnabled: boolean;
  /** Stable, configuration-derived WebAuthn contract for every ceremony. */
  relyingParty: RelyingPartyConfig;
  root: string;
  /** Resolved explicit --cwd, including when it matches the saved default. */
  cwdOverride?: string;
  dataDir?: string;
  /** A validated global selection to use for every child session. */
  skillsProfile?: string;
  /** Optional PWA install icon, resolved from the invoking directory. */
  iconPath?: string;
  /** Host tests use runtime workspace configuration unless explicitly disabled. */
  testRunnerEnabled?: boolean;
  preview?: PreviewConfig;
};

export type PreviewConfig = Readonly<{ origin: string; port: number; targetPort: number }>;

export type OriginSettings = {
  origin?: string;
  host?: string;
  port?: number;
  cwd?: string;
  icon?: string;
  httpProxy?: string;
};

export type RelyingPartyConfig = Readonly<{
  /** Stable browser origin used for every WebAuthn ceremony. */
  publicOrigin: string;
  /** Derived from publicOrigin; never from request headers. */
  rpId: string;
  rpName: 'Gestalt Mobile';
}>;

export class CliUsageError extends Error {
  readonly exitCode = 2;
}

const optionNames = new Set([
  '--cwd',
  '--host',
  '--port',
  '--data-dir',
  '--public-origin',
  '--preview-origin',
  '--preview-gateway-port',
  '--preview-target-port',
  '--skills',
  '--icon',
]);
const flagNames = new Set(['--disable-passkey-auth', '--disable-test-runner']);

export function parseConfig(
  args: string[],
  cwd = process.cwd(),
  defaults: OriginSettings = {},
): RelayConfig {
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === '--xerj' || option.startsWith('--xerj='))
      throw new CliUsageError(
        'Xerj integration has been retired. Remove --xerj from this invocation.',
      );
    if (!option.startsWith('--')) throw new CliUsageError(`Unexpected argument: ${option}`);
    if (flagNames.has(option)) {
      if (flags.has(option)) throw new CliUsageError(`Duplicate option: ${option}`);
      flags.add(option);
      continue;
    }
    if (!optionNames.has(option)) throw new CliUsageError(`Unknown option: ${option}`);
    if (values.has(option)) throw new CliUsageError(`Duplicate option: ${option}`);

    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new CliUsageError(`Missing value for ${option}`);
    values.set(option, value);
    index += 1;
  }

  const portValue = values.get('--port') ?? defaults.port ?? 3000;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new CliUsageError(`Invalid --port: ${portValue}`);

  const host = values.get('--host') ?? defaults.host ?? '127.0.0.1';
  const passkeyAuthEnabled = !flags.has('--disable-passkey-auth');
  const origin = values.get('--public-origin') ?? defaults.origin;
  const publicOrigin =
    origin === undefined
      ? defaultPublicOrigin(host, port, passkeyAuthEnabled)
      : normalizePublicOrigin(origin);
  const icon = values.get('--icon') ?? defaults.icon;
  const preview = parsePreview(values, publicOrigin, port, passkeyAuthEnabled);
  const cwdOption = values.get('--cwd');
  const root = resolve(cwd, cwdOption ?? defaults.cwd ?? '.');

  return {
    host,
    port,
    passkeyAuthEnabled,
    relyingParty: createRelyingPartyConfig(publicOrigin),
    root,
    ...(cwdOption === undefined ? {} : { cwdOverride: root }),
    dataDir: values.get('--data-dir'),
    skillsProfile: values.get('--skills'),
    iconPath: icon === undefined ? undefined : resolveIconPath(cwd, icon),
    testRunnerEnabled: !flags.has('--disable-test-runner'),
    ...(preview ? { preview } : {}),
  };
}

function parsePreview(
  values: Map<string, string>,
  publicOrigin: string,
  relayPort: number,
  passkeyAuthEnabled: boolean,
): PreviewConfig | undefined {
  const originValue = values.get('--preview-origin');
  const gatewayValue = values.get('--preview-gateway-port');
  const targetValue = values.get('--preview-target-port');
  if (!originValue) {
    if (gatewayValue) throw new CliUsageError('--preview-gateway-port requires --preview-origin');
    if (targetValue) throw new CliUsageError('--preview-target-port requires --preview-origin');
    return;
  }
  return createPreviewConfig(
    {
      origin: originValue,
      gatewayPort: gatewayValue === undefined ? undefined : Number(gatewayValue),
      targetPort: targetValue === undefined ? undefined : Number(targetValue),
    },
    publicOrigin,
    relayPort,
    passkeyAuthEnabled,
  );
}

export function createPreviewConfig(
  settings: { origin: string; gatewayPort?: number; targetPort?: number },
  publicOrigin: string,
  relayPort: number,
  passkeyAuthEnabled: boolean,
): PreviewConfig {
  if (!passkeyAuthEnabled) throw new CliUsageError('Previews require passkey authentication');
  const origin = new URL(normalizePublicOrigin(settings.origin, '--preview-origin'));
  const relay = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || relay.protocol !== 'https:')
    throw new CliUsageError('Previews require HTTPS origins for Mobile and the preview site');
  if (origin.hostname === relay.hostname || origin.hostname.endsWith(`.${relay.hostname}`))
    throw new CliUsageError(
      '--preview-origin requires an independent hostname for preview content',
    );
  const port = settings.gatewayPort ?? 8080;
  if (!isUnprivilegedPort(port) || port === relayPort)
    throw new CliUsageError('--preview-gateway-port must be a distinct unprivileged local port');
  const targetPort = settings.targetPort ?? 5173;
  if (!isUnprivilegedPort(targetPort) || targetPort === relayPort || targetPort === port)
    throw new CliUsageError('--preview-target-port must be a distinct unprivileged local port');
  return { origin: origin.origin, port, targetPort };
}

function isUnprivilegedPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function resolveIconPath(cwd: string, value: string): string {
  if (!/\.(?:png|svg)$/i.test(value))
    throw new CliUsageError('--icon must reference an SVG or PNG file');
  return resolve(cwd, value);
}

export function normalizePublicOrigin(value: string, option = '--public-origin'): string {
  if (!/^[a-z][a-z\d+.-]*:\/\/[^/?#\s\\\\]+\/?$/i.test(value))
    throw new CliUsageError(`${option} must be a bare origin without a path, query, or fragment`);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliUsageError(`Invalid ${option}: ${value}`);
  }

  if (url.username || url.password)
    throw new CliUsageError(`${option} must not include credentials`);
  if (url.pathname !== '/' || url.search || url.hash)
    throw new CliUsageError(`${option} must be a bare origin without a path, query, or fragment`);

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) throw new CliUsageError(`${option} must use a hostname, not an IP address`);
  if (url.protocol === 'http:' && url.hostname === 'localhost') return url.origin;
  if (url.protocol !== 'https:')
    throw new CliUsageError(`${option} must use HTTPS, except for http://localhost`);
  return url.origin;
}

export function createRelyingPartyConfig(publicOrigin: string): RelyingPartyConfig {
  const normalizedOrigin = normalizePublicOrigin(publicOrigin);
  return {
    publicOrigin: normalizedOrigin,
    rpId: new URL(normalizedOrigin).hostname,
    rpName: 'Gestalt Mobile',
  };
}

function defaultPublicOrigin(host: string, port: number, passkeyAuthEnabled: boolean): string {
  if (passkeyAuthEnabled && !isLoopbackHost(host))
    throw new CliUsageError('--public-origin is required when --host is not a loopback address');
  return `http://localhost:${port}`;
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}
