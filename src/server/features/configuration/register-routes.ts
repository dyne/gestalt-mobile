/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { registerGitCommitSettings, type GitCommitConfiguration } from './git-commit/endpoint.js';
import type { FastifyInstance } from 'fastify';
import { registerGetHostStatus } from './get-host-status/endpoint.js';
import type { HostStatusReader } from './get-host-status/use-case.js';
import { registerHttpProxySettings } from './http-proxy/endpoint.js';
import type { HttpProxySettings } from './http-proxy/use-case.js';
import { registerStartupSettings } from './startup-settings/endpoint.js';
import type { StartupSettings } from './startup-settings/use-case.js';

import { registerGoalSettings, type GoalSettings } from './goal-supervision/endpoint.js';

import { registerOrgPlanModels, type OrgPlanModels } from './org-plan-models/endpoint.js';
import { registerCodexAccounts } from './codex-accounts/endpoint.js';
import type { CodexAccounts } from './codex-accounts/use-case.js';
import { registerGitHubAccounts, type GitHubBrowserSecurity } from './github-accounts/endpoint.js';
import type { GitHubAccounts } from './github-accounts/use-case.js';

export function registerConfigurationRoutes(
  app: FastifyInstance,
  hostStatus?: HostStatusReader,
  startupSettings?: StartupSettings,
  httpProxySettings?: HttpProxySettings,
  goalSettings?: GoalSettings,
  orgPlanModels?: OrgPlanModels,
  gitCommitSettings?: GitCommitConfiguration,
  codexAccounts?: CodexAccounts,
  github?: { accounts: GitHubAccounts; security: GitHubBrowserSecurity },
): void {
  if (github) registerGitHubAccounts(app, github.accounts, github.security);
  if (codexAccounts) registerCodexAccounts(app, codexAccounts);
  if (gitCommitSettings) registerGitCommitSettings(app, gitCommitSettings);
  if (orgPlanModels) registerOrgPlanModels(app, orgPlanModels);
  if (goalSettings) registerGoalSettings(app, goalSettings);
  if (hostStatus) registerGetHostStatus(app, hostStatus);
  if (startupSettings) registerStartupSettings(app, startupSettings);
  if (httpProxySettings) registerHttpProxySettings(app, httpProxySettings);
}
