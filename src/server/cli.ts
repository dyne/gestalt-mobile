/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { readPlaywrightComponent } from './platform/codex/playwright-component.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { composeRelayApp } from './composition.js';
import { CliUsageError, createRelyingPartyConfig, parseConfig } from './config.js';
import {
  AuthorizationHostnameMismatchError,
  checkAuthorizationHostname,
  resetAuthorizationHostname,
} from './platform/auth/sqlite-authorization-store.js';
import { LauncherProfileCatalog } from './platform/catalog/launcher-profile-catalog.js';
import {
  FilesystemSkillProfileStore,
  profileHome,
} from './platform/skills/filesystem-skill-profile-store.js';
import { loadPwaIcon } from './platform/pwa/load-pwa-icon.js';
import type { ComponentVersion } from '../shared/contracts/component-version.js';
import {
  exportControlPlaneTrace,
  formatControlPlaneTrace,
} from './features/control-plane-trace/export-trace.js';
import { compactRelayDatabase } from './platform/persistence/relay-database-compaction.js';
import { relayStatePath, resolveStateDatabasePath } from './platform/persistence/state-path.js';
import {
  initializeOriginHostConfig,
  readOriginHostConfig,
} from './platform/persistence/origin-host-config.js';
import { initializePreviewHostConfig } from './platform/previews/host-config.js';

const runFile = promisify(execFile);

export const usage = `Usage: gestalt-mobile [options]
       gestalt-mobile trace <session-id> [--json] [--cwd <path>] [--data-dir <path>]
       gestalt-mobile state compact [--cwd <path>] [--data-dir <path>] [--apply]
       gestalt-mobile reset-passkeys --public-origin <origin> --confirm

Options:
  --cwd <path>       Workspace root (default: saved root or current directory)
  --host <address>   Listen address (default: 127.0.0.1)
  --port <number>    Listen port (default: 3000)
  --public-origin <origin> Exact HTTPS browser origin for passkeys (localhost may use HTTP)
  --preview-origin <origin> Enable previews for this HTTPS origin (include any non-default public port)
  --preview-gateway-port <number> Loopback port Caddy forwards to (default: 8080)
  --preview-target-port <number> Loopback dev server port (default: 5173)
  --disable-passkey-auth Disable passkey access control (unsafe on shared or network hosts)
  --data-dir <path>  Directory for persistent application data
  --icon <path>      SVG or PNG used as the installed PWA application icon
  --disable-test-runner Disable host tests (default: runtime .gestalt/host-tests.json suites)
  --skills <profile> Use a global skill profile for every session
  --skills list      List saved global skill profiles without starting the server
  --help             Show this help
  --version          Show the installed version`;

type Output = Pick<NodeJS.WriteStream, 'write'>;

export type CliDependencies = {
  args?: string[];
  cwd?: string;
  moduleUrl?: string;
  stdout?: Output;
  stderr?: Output;
  signalSource?: Pick<NodeJS.Process, 'once' | 'removeListener'>;
  probeCodexVersion?: () => Promise<string | null>;
  readPlaywrightComponent?: typeof readPlaywrightComponent;
  compose?: typeof composeRelayApp;
  homeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  exportTrace?: typeof exportControlPlaneTrace;
};

function managedVersion(value: string | undefined): string | null {
  return value && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,99}$/.test(value) ? value : null;
}

function semanticVersion(value: string | undefined): string | null {
  return value && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
}

export function componentVersions(
  mobileVersion: string,
  codexVersion: string | null,
  environment: NodeJS.ProcessEnv = process.env,
  playwright: ComponentVersion = {
    id: 'playwright',
    label: 'Playwright MCP',
    version: null,
    status: 'unverified',
  },
): readonly ComponentVersion[] {
  return [
    {
      id: 'gestalt',
      label: 'Gestalt manager',
      version: managedVersion(environment.GESTALT_MANAGER_VERSION),
    },
    { id: 'gestalt-mobile', label: 'Gestalt Mobile', version: mobileVersion },
    {
      id: 'gestalt-agents',
      label: 'Gestalt Agents',
      version: managedVersion(environment.GESTALT_AGENTS_VERSION),
    },
    {
      id: 'context-mode',
      label: 'Context Mode',
      version: managedVersion(environment.GESTALT_CONTEXT_MODE_VERSION),
    },
    { id: 'codex', label: 'Codex CLI', version: codexVersion },
    { id: 'serena', label: 'Serena', version: semanticVersion(environment.GESTALT_SERENA_VERSION) },
    playwright,
    { id: 'uv', label: 'uv', version: semanticVersion(environment.GESTALT_UV_VERSION) },
    {
      id: 'serena-python',
      label: 'Serena Python',
      version: /^3\.13\.\d+$/.test(environment.GESTALT_SERENA_PYTHON_VERSION ?? '')
        ? environment.GESTALT_SERENA_PYTHON_VERSION!
        : null,
    },
  ];
}

export function packageRoot(moduleUrl: string): string {
  let directory = dirname(fileURLToPath(moduleUrl));
  while (true) {
    if (existsSync(resolve(directory, 'package.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) throw new Error('Gestalt Mobile package root is unavailable');
    directory = parent;
  }
}

export function packagedClientDir(moduleUrl: string): string | undefined {
  const directory = resolve(packageRoot(moduleUrl), 'dist/client');
  return existsSync(resolve(directory, 'index.html')) ? directory : undefined;
}

export async function packageVersion(moduleUrl: string): Promise<string> {
  const manifest = JSON.parse(
    await readFile(resolve(packageRoot(moduleUrl), 'package.json'), 'utf8'),
  ) as { version?: unknown };
  if (typeof manifest.version !== 'string') throw new Error('Package version is unavailable');
  return manifest.version;
}

export async function probeCodexVersion(): Promise<string | null> {
  return runFile('codex', ['--version'])
    .then(({ stdout }) => stdout.trim() || null)
    .catch(() => null);
}

export function installShutdownHandlers(
  app: { close: () => Promise<unknown> },
  signalSource: Pick<NodeJS.Process, 'once' | 'removeListener'> = process,
): () => Promise<unknown> {
  let closing: Promise<unknown> | undefined;
  let signalled = false;
  const shutdown = () => {
    closing ??= Promise.resolve()
      .then(() => app.close())
      .finally(() => {
        signalSource.removeListener('SIGINT', onInterrupt);
        signalSource.removeListener('SIGTERM', onTerminate);
      });
    return closing;
  };
  const onSignal = () => {
    if (signalled) return;
    signalled = true;
    void shutdown().catch((error: unknown) => {
      process.exitCode = 1;
      console.error(error instanceof Error ? error.message : 'Shutdown failed');
    });
  };
  // Keep intercepting repeated console interrupts until graceful cleanup settles.
  const onInterrupt = () => {
    signalSource.once('SIGINT', onInterrupt);
    onSignal();
  };
  const onTerminate = () => {
    signalSource.once('SIGTERM', onTerminate);
    onSignal();
  };
  signalSource.once('SIGINT', onInterrupt);
  signalSource.once('SIGTERM', onTerminate);
  return shutdown;
}

function parseInvocation(
  args: string[],
  cwd: string,
):
  | { command: 'run' }
  | { command: 'help' }
  | { command: 'version' }
  | { command: 'list' }
  | { command: 'compact'; root: string; dataDir?: string; apply: boolean }
  | { command: 'reset-passkeys'; rpId: string }
  | {
      command: 'trace';
      sessionId: string;
      json: boolean;
      root: string;
      dataDir?: string;
    } {
  if (args[0] === 'reset-passkeys') {
    const options = args.slice(1);
    const originIndex = options.indexOf('--public-origin');
    const origin = options[originIndex + 1];
    if (
      options.length !== 3 ||
      originIndex < 0 ||
      !origin ||
      origin.startsWith('--') ||
      !options.includes('--confirm')
    )
      throw new CliUsageError('Passkey reset requires --public-origin <origin> and --confirm');
    return { command: 'reset-passkeys', rpId: createRelyingPartyConfig(origin).rpId };
  }
  if (args[0] === 'state') {
    if (args[1] !== 'compact') throw new CliUsageError('Expected state compact');
    let root = cwd;
    let dataDir: string | undefined;
    let apply = false;
    const seen = new Set<string>();
    for (let index = 2; index < args.length; index += 1) {
      const option = args[index]!;
      if (seen.has(option)) throw new CliUsageError(`Duplicate option: ${option}`);
      seen.add(option);
      if (option === '--apply') {
        apply = true;
        continue;
      }
      if (option !== '--cwd' && option !== '--data-dir')
        throw new CliUsageError(`Unknown state compact option: ${option}`);
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new CliUsageError(`Missing value for ${option}`);
      if (option === '--cwd') root = resolve(cwd, value);
      else dataDir = resolve(cwd, value);
    }
    return { command: 'compact', root, dataDir, apply };
  }
  if (args[0] === 'trace') {
    const sessionId = args[1];
    if (!sessionId || sessionId.startsWith('--'))
      throw new CliUsageError('trace requires a session ID');
    let json = false;
    let root = cwd;
    let dataDir: string | undefined;
    for (let index = 2; index < args.length; index += 1) {
      const option = args[index];
      if (option === '--json') {
        if (json) throw new CliUsageError('Duplicate option: --json');
        json = true;
        continue;
      }
      if (option !== '--cwd' && option !== '--data-dir')
        throw new CliUsageError(`Unknown trace option: ${option}`);
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new CliUsageError(`Missing value for ${option}`);
      if (option === '--cwd') root = resolve(cwd, value);
      else dataDir = resolve(cwd, value);
    }
    return { command: 'trace', sessionId, json, root, ...(dataDir ? { dataDir } : {}) };
  }
  if (args.includes('--help')) {
    if (args.length !== 1)
      throw new CliUsageError('--help cannot be combined with other arguments');
    return { command: 'help' };
  }
  if (args.includes('--version')) {
    if (args.length !== 1)
      throw new CliUsageError('--version cannot be combined with other arguments');
    return { command: 'version' };
  }
  const skills = args.indexOf('--skills');
  if (skills !== -1 && args[skills + 1] === 'list') {
    if (args.length !== 2)
      throw new CliUsageError('--skills list cannot be combined with other arguments');
    return { command: 'list' };
  }
  return { command: 'run' };
}

async function listSkillProfiles(
  store: FilesystemSkillProfileStore,
  stdout: Output,
  stderr: Output,
): Promise<number> {
  let failed = false;
  for (const name of await store.listGlobalProfileNames()) {
    try {
      const profile = await store.readGlobalProfile(name);
      if (!profile) continue;
      stdout.write(`${profile.name}\n  ${store.globalProfilePath(name)}\n`);
      for (const skill of [...profile.skills]
        .filter((entry) => entry.enabled)
        .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)))
        stdout.write(`  ${skill.name}\t${skill.path}\n`);
    } catch (error) {
      failed = true;
      stderr.write(
        `${name}: ${error instanceof Error ? error.message : 'Invalid skill profile.'}\n`,
      );
    }
  }
  return failed ? 1 : 0;
}

function reportHostnameMismatch(
  error: unknown,
  publicOrigin: string,
  launcher: string,
  stderr: Output,
): number {
  if (!(error instanceof AuthorizationHostnameMismatchError)) throw error;
  // A WHATWG URL can accept characters with special meaning in a shell.
  const originArgument = /^https?:\/\/[a-z\d.-]+(?::\d+)?$/i.test(publicOrigin)
    ? publicOrigin
    : '"<new-origin>"';
  stderr.write(
    `${error.message}. Stop every Gestalt Mobile relay on this account.\n` +
      'Run the local reset command to revoke existing passkeys and browser sessions and enroll a new first device.\n' +
      `  ${launcher} reset-passkeys --public-origin ${originArgument} --confirm\n`,
  );
  return 1;
}

export async function runCli(dependencies: CliDependencies = {}): Promise<number> {
  const args = dependencies.args ?? process.argv.slice(2);
  const cwd = dependencies.cwd ?? process.cwd();
  const moduleUrl = dependencies.moduleUrl ?? import.meta.url;
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const home = dependencies.homeDirectory ?? homedir();
  const launcher = (dependencies.environment ?? process.env).GESTALT_MANAGER_VERSION
    ? 'gestalt mobile'
    : 'gestalt-mobile';
  let invocation: ReturnType<typeof parseInvocation>;

  try {
    invocation = parseInvocation(args, cwd);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    stderr.write(`${error.message}\n\n${usage}\n`);
    return error.exitCode;
  }

  if (invocation.command === 'help') {
    stdout.write(`${usage}\n`);
    return 0;
  }
  if (invocation.command === 'version') {
    stdout.write(`${await packageVersion(moduleUrl)}\n`);
    return 0;
  }
  if (invocation.command === 'reset-passkeys') {
    try {
      const result = resetAuthorizationHostname(home, invocation.rpId);
      if (result === 'reset')
        stdout.write(
          'Passkeys and browser sessions cleared. Start Mobile with the new origin and enroll your first device.\n',
        );
      else if (result === 'alreadyConfigured')
        stdout.write('The passkey hostname already matches the requested origin.\n');
      else
        stdout.write(
          'There is no passkey hostname to reset. Start Mobile with the requested origin.\n',
        );
      return 0;
    } catch (error) {
      stderr.write(
        `Unable to reset passkeys: ${error instanceof Error ? error.message : 'unknown error'}\n`,
      );
      return 1;
    }
  }
  if (invocation.command === 'compact') {
    const stateHome =
      (dependencies.environment ?? process.env).XDG_STATE_HOME ?? resolve(home, '.local/state');
    const file = invocation.dataDir
      ? resolve(invocation.dataDir, 'relay.sqlite')
      : resolveStateDatabasePath(invocation.root, stateHome);
    const result = await compactRelayDatabase(file, { apply: invocation.apply });
    const mib = (result.bytes / 1048576).toFixed(2);
    const message = {
      preview: `Approximately ${mib} MiB reclaimable. Use --apply to compact.`,
      compacted: `Reclaimed ${mib} MiB.`,
      unchanged: 'No unused space to reclaim.',
      missing: 'No relay database for this workspace.',
      busy: 'Database busy. Retry when Mobile is idle.',
      lowSpace: 'Insufficient free disk space for SQLite compaction.',
      unavailable: 'Could not compact or inspect the relay database.',
    }[result.status];
    const failed = ['busy', 'lowSpace', 'unavailable'].includes(result.status);
    (failed ? stderr : stdout).write(`Relay database: ${message}\n`);
    return failed ? 1 : 0;
  }
  if (invocation.command === 'trace') {
    const stateHome =
      dependencies.environment?.XDG_STATE_HOME ??
      process.env.XDG_STATE_HOME ??
      resolve(dependencies.homeDirectory ?? homedir(), '.local/state');
    const databasePath = invocation.dataDir
      ? resolve(invocation.dataDir, 'relay.sqlite')
      : relayStatePath(invocation.root, stateHome);
    try {
      const trace = (dependencies.exportTrace ?? exportControlPlaneTrace)(
        databasePath,
        invocation.sessionId,
      );
      stdout.write(
        invocation.json ? `${JSON.stringify(trace, null, 2)}\n` : formatControlPlaneTrace(trace),
      );
      return 0;
    } catch (error) {
      stderr.write(
        `Unable to export control-plane trace: ${error instanceof Error ? error.message : 'unknown error'}\n`,
      );
      return 1;
    }
  }
  const skillProfiles = new FilesystemSkillProfileStore(
    home,
    profileHome(dependencies.homeDirectory, dependencies.environment),
  );
  if (invocation.command === 'list') return listSkillProfiles(skillProfiles, stdout, stderr);

  let config;
  let saved;
  try {
    saved = await readOriginHostConfig(home);
    config = parseConfig(args, cwd, saved);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    stderr.write(`${error.message}\n\n${usage}\n`);
    return error.exitCode;
  }
  if (config.passkeyAuthEnabled) {
    try {
      checkAuthorizationHostname(home, config.relyingParty.rpId);
    } catch (error) {
      return reportHostnameMismatch(error, config.relyingParty.publicOrigin, launcher, stderr);
    }
  }
  if (!config.passkeyAuthEnabled)
    stderr.write(
      'WARNING: Passkey access control is disabled; anyone who can reach this server has full access.\n',
    );
  let explicitSkillProfile;
  try {
    explicitSkillProfile = config.skillsProfile
      ? await skillProfiles.readGlobalProfile(config.skillsProfile)
      : undefined;
  } catch {
    stderr.write(`Invalid skill profile: ${config.skillsProfile}\n\n${usage}\n`);
    return 2;
  }
  if (config.skillsProfile && !explicitSkillProfile) {
    stderr.write(`Unknown skill profile: ${config.skillsProfile}\n\n${usage}\n`);
    return 2;
  }
  let pwaIcon;
  try {
    pwaIcon = config.iconPath ? await loadPwaIcon(config.iconPath) : undefined;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : 'Invalid --icon file'}\n\n${usage}\n`);
    return 2;
  }
  const installedCodexVersion = await (dependencies.probeCodexVersion ?? probeCodexVersion)();
  const mobileVersion = await packageVersion(moduleUrl);
  const initialDefaults = {
    origin: config.relyingParty.publicOrigin,
    host: config.host,
    port: config.port,
    cwd: config.root,
    icon: config.iconPath,
  };
  const app = await (dependencies.compose ?? composeRelayApp)({
    root: config.root,
    startupConfig: {
      cwdOverride: config.cwdOverride,
      initialDefaults,
      ...(saved?.httpProxy ? { httpProxy: saved.httpProxy } : {}),
    },
    launchEnvironment: dependencies.environment,
    dataDir: config.dataDir,
    testRunnerEnabled: config.testRunnerEnabled,
    relyingParty: config.relyingParty,
    passkeyAuthEnabled: config.passkeyAuthEnabled,
    relayPort: config.port,
    ...(config.preview ? { preview: config.preview } : {}),
    staticDir: packagedClientDir(moduleUrl),
    pwaIcon,
    profiles: new LauncherProfileCatalog(),
    installedCodexVersion,
    componentVersions: componentVersions(
      mobileVersion,
      installedCodexVersion,
      dependencies.environment,
      await (dependencies.readPlaywrightComponent ?? readPlaywrightComponent)(
        dependencies.environment,
      ),
    ),
    startAppServers: true,
    homeDirectory: dependencies.homeDirectory,
    explicitSkillProfile,
    planMeasurementBaseUrl: `http://${isIP(config.host) === 6 ? `[${config.host}]` : config.host}:${config.port}`,
  }).catch((error: unknown) => {
    reportHostnameMismatch(error, config.relyingParty.publicOrigin, launcher, stderr);
    return null;
  });
  if (!app) return 1;
  installShutdownHandlers(app, dependencies.signalSource);
  let address: string;
  try {
    address = await app.listen({ host: config.host, port: config.port });
    if (config.preview)
      await initializePreviewHostConfig(home, config.relyingParty.publicOrigin, config.preview);
    await initializeOriginHostConfig(home, initialDefaults);
  } catch (error) {
    await app.close();
    throw error;
  }
  stdout.write(`Gestalt Mobile listening on ${address}\n`);
  if (config.passkeyAuthEnabled && address !== config.relyingParty.publicOrigin)
    stdout.write(`Open ${config.relyingParty.publicOrigin} in your browser.\n`);
  return 0;
}
