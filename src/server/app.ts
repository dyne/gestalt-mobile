/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { registerChatTransportDiagnostics } from './platform/http/chat-transport-diagnostics.js';
import type { TransportDiagnostic } from '../shared/contracts/chat-transport-diagnostics.js';

import { basename } from 'node:path';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import fastify, { type FastifyInstance } from 'fastify';

import { registerGetHealth, type HealthReader } from './features/health/get-health/endpoint.js';
import { registerCatalogRoutes } from './features/catalog/register-routes.js';
import { registerConfigurationRoutes } from './features/configuration/register-routes.js';
import type { HostStatusReader } from './features/configuration/get-host-status/use-case.js';
import type { StartupSettings } from './features/configuration/startup-settings/use-case.js';
import type { SessionDefaultsStore } from '../shared/contracts/session-defaults.js';
import { registerAuthRoutes } from './features/auth/register-routes.js';
import { registerGitRoutes } from './features/git/register-routes.js';
import type { BootstrapDependencies } from './features/catalog/get-bootstrap/use-case.js';
import type {
  ModelCatalog,
  ProfileCatalog,
  WorkspaceCatalog,
} from './features/catalog/application/ports.js';
import { registerPlanRoutes } from './features/plans/register-routes.js';
import type { RecentThread } from './features/sessions/list-recent-threads/endpoint.js';
import { registerSessionRoutes } from './features/sessions/register-routes.js';
import type { InteractionReplyResult } from './features/sessions/respond-interaction/endpoint.js';
import type { SupervisedPlan } from './features/plans/domain/supervised-plan.js';
import type {
  WorkspacePlanCatalogSource,
  WorkspacePlanArchiveSource,
} from './features/plans/application/ports.js';
import type { RelaySessionSnapshot } from './features/sessions/model/relay-session.js';
import type { AgentActivitySnapshot } from './features/agent-activity/model.js';
import type { SessionEvent } from '../shared/contracts/session-event.js';
import type {
  SafeInteractionOutcome,
  SafeInteractionSnapshot,
} from '../shared/contracts/chat-snapshot.js';
import { registerProblemHandler } from './platform/http/problem-handler.js';
import {
  registerAuthorizationBoundary,
  authorizationSessionDevice,
} from './platform/http/authorization-boundary.js';
import { createGitHubEntryAuthority } from './features/configuration/github-accounts/entry-authority.js';
import type { StartSessionSettings } from './features/sessions/application/start-settings.js';
import type { RestoreSessionResult } from './platform/codex/session-runtime.js';
import type { WriterAcquisition } from './features/sessions/application/writer-acquisition.js';
import type { SkillCatalog, SkillProfileStore } from './features/skills/application/ports.js';
import type { SkillProfile } from './features/skills/model/skill-profile.js';
import type { GitSummary, GitWorkspaceResolver } from './features/git/application/ports.js';
import { registerSkillRoutes } from './features/skills/register-routes.js';
import { registerOrgPlanAttentionRoutes } from './features/org-plan-attention/register-routes.js';
import type { OrgPlanAttentionReader } from './features/org-plan-attention/application/ports.js';
import type { ListAvailableSkillsDependencies } from './features/skills/list-available/endpoint.js';
import type { ListSkillProfilesDependencies } from './features/skills/list-profiles/endpoint.js';
import type { ReplaceSkillProfileDependencies } from './features/skills/replace-profile/endpoint.js';
import type { DeleteSkillProfileDependencies } from './features/skills/delete-profile/endpoint.js';
import type { TestPlaywrightDependencies } from './features/skills/test-playwright/endpoint.js';
import type {
  AuthorizationRepository,
  Clock,
  RandomBytes,
  WebAuthnCeremonyService,
} from './features/auth/application/ports.js';
import type { CeremonyAttemptGate } from './features/auth/application/ceremony-attempts.js';
import { registerAutopilotRoutes } from './features/autopilot/register-routes.js';
import type { AutopilotCoordinator } from './features/autopilot/application/service.js';
import { registerFileRoutes } from './features/files/register-routes.js';
import type { WorkspaceFileSource } from './features/files/application/ports.js';
import { registerMaintenanceRoutes } from './features/maintenance/register-routes.js';
import { registerPreviewRoutes, type PreviewRoutes } from './features/previews/register-routes.js';
import type { LlmProvider } from '../shared/contracts/llm-provider.js';
import { registerPwaRoutes, type PwaIcon } from './features/pwa/register-routes.js';
import { registerSelfDebug, type SelfDebugDependencies } from './features/self-debug/endpoint.js';

export type AppDependencies = {
  tmpCleanup?: import('./features/sessions/clean-tmp/endpoint.js').TmpCleanupPort;
  transportDiagnostic?(sessionId: string, event: TransportDiagnostic): void;
  upgrade?: import('./features/maintenance/upgrade/endpoint.js').UpgradePort;
  sessionDefaults?: SessionDefaultsStore;
  hostStatus?: HostStatusReader;
  gitCommitSettings?: import('./features/configuration/git-commit/endpoint.js').GitCommitConfiguration;
  codexAccounts?: import('./features/configuration/codex-accounts/use-case.js').CodexAccounts;
  githubAccounts?: import('./features/configuration/github-accounts/use-case.js').GitHubAccounts;
  orgPlanModels?: import('./features/configuration/org-plan-models/endpoint.js').OrgPlanModels;
  goalSettings?: import('./features/configuration/goal-supervision/endpoint.js').GoalSettings;
  startupSettings?: StartupSettings;
  httpProxySettings?: import('./features/configuration/http-proxy/use-case.js').HttpProxySettings;
  selfDebug?: SelfDebugDependencies;
  health: HealthReader;
  codexAllowance?: import('./features/catalog/get-codex-allowance/endpoint.js').CodexAllowanceReader;
  codexAutoReset?: import('./features/catalog/codex-auto-reset/endpoint.js').CodexAutoResetPreferences;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  staticDir?: string;
  pwaIcon?: PwaIcon;
  bootstrap?: BootstrapDependencies;
  recentThreads?: { list(): Promise<RecentThread[]> };
  sessionRoutes?: {
    accountChoices?: import('./features/sessions/account-choice/use-case.js').SessionAccountChoices;
    accounts?: Parameters<
      typeof import('./features/sessions/start-session/use-case.js').startSession
    >[1]['accounts'];
    reserveAccount?: Parameters<
      typeof import('./features/sessions/start-session/use-case.js').startSession
    >[1]['reserveAccount'];
    catalogsForSession?: Parameters<
      typeof import('./features/sessions/start-session/use-case.js').startSession
    >[1]['catalogsForSession'];
    sessionModelsFor?(session: RelaySessionSnapshot): Promise<string[]>;
    validateRestore?(session: RelaySessionSnapshot): Promise<RelaySessionSnapshot>;
    createId(): string;
    now(): string;
    save(session: RelaySessionSnapshot): void;
    publish?(session: RelaySessionSnapshot): Promise<void>;
    replace?: Parameters<
      typeof import('./features/sessions/start-session/use-case.js').startSession
    >[1]['replace'];
    deliverHandoff?: Parameters<
      typeof import('./features/sessions/start-session/use-case.js').startSession
    >[1]['deliverHandoff'];
    find(id: string): RelaySessionSnapshot | null;
    list?(): RelaySessionSnapshot[];
    workspaces: Pick<WorkspaceCatalog, 'resolve'>;
    profiles: Pick<ProfileCatalog, 'require'>;
    skillProfiles: Pick<SkillProfileStore, 'readGlobalProfile' | 'readWorkspaceDefault'>;
    skillCatalog(provider: LlmProvider, profile: string): Pick<SkillCatalog, 'list'>;
    defaultSkillProfile?: SkillProfile;
    activate?(
      session: RelaySessionSnapshot,
      settings: StartSessionSettings,
    ): Promise<RelaySessionSnapshot>;
    startTurn?(
      session: RelaySessionSnapshot,
      text: string,
      clientUserMessageId?: string,
    ): Promise<RelaySessionSnapshot>;
    submitTurn?: import('./features/sessions/start-turn/use-case.js').SubmitSessionTurn;
    ensureWriter?(session: RelaySessionSnapshot): Promise<WriterAcquisition>;
    releaseWriter?(id: string): void | Promise<void>;
    onTurnStarted?(session: RelaySessionSnapshot): void;
    models?: Pick<ModelCatalog, 'list'>;
    sessionModels?: Pick<ModelCatalog, 'list'>;
    impeccableAvailable?(id: string): Promise<boolean>;
    close?(id: string): void | Promise<void>;
    forget?(
      id: string,
      keepFilesFor?: string,
    ): Promise<import('../shared/contracts/session-forget.js').SessionForgetOperation | null>;
    forgetOperation?(
      id: string,
    ): import('../shared/contracts/session-forget.js').SessionForgetOperation | null;
    remove?(id: string): void;
    replyInteraction?(sessionId: string, requestId: string, value: unknown): InteractionReplyResult;
    readHistory?(session: RelaySessionSnapshot): Promise<{
      turns: import('./features/sessions/get-history/history-mapper.js').HistoryTurn[];
      activeTurnId: string | null;
    }>;
    currentSequence?(sessionId: string): number;
    activityHistory?(
      sessionId: string,
      throughSequence: number,
    ): readonly import('../shared/contracts/session-event.js').SessionEvent[];
    agentActivity?(sessionId: string): AgentActivitySnapshot;
    toolEfficiency?(
      sessionId: string,
    ): import('../shared/contracts/tool-efficiency.js').ToolEfficiencySnapshot;
    autopilotSnapshot?(
      sessionId: string,
    ): import('./features/autopilot/domain/autopilot-session.js').AutopilotSnapshot;
    plan?(sessionId: string): SupervisedPlan | null;
    autopilotControlTurns?(sessionId: string): ReadonlyMap<string, string>;
    autopilotAudit?(
      sessionId: string,
      limit: number,
    ):
      | readonly import('../shared/contracts/session-event.js').SessionEvent[]
      | {
          events: readonly import('../shared/contracts/session-event.js').SessionEvent[];
          truncated: boolean;
        };
    refreshActivity?(sessionId: string): Promise<void>;
    retrievalReadiness?(
      sessionId: string,
    ): Promise<
      import('../shared/contracts/retrieval-readiness.js').SessionRetrievalReadiness | null
    >;
    interruptTurn?(session: RelaySessionSnapshot, turnId: string): Promise<void>;
    queueTurnInput?(
      session: RelaySessionSnapshot,
      turnId: string,
      text: string,
      clientUserMessageId?: string,
    ): Promise<void>;
    restore?(session: RelaySessionSnapshot): Promise<RestoreSessionResult | RelaySessionSnapshot>;
    cleanupFailedRestore?(
      recovery: RelaySessionSnapshot,
      stillCurrent: () => boolean,
    ): void | Promise<void>;
    ownsWriter?(sessionId: string): boolean;
    promoteRecent?(thread: RecentThread): Promise<RelaySessionSnapshot>;
    release?(session: RelaySessionSnapshot): RelaySessionSnapshot;
    idempotency?: {
      get(scope: string, key: string): { statusCode: number; body: string } | null;
      put(scope: string, key: string, statusCode: number, body: string): void;
    };
    interactionResolved?(
      sessionId: string,
      requestId: string,
      occurredAt: string,
      outcome: SafeInteractionOutcome,
    ): void;
  };
  sessionEvents?: {
    exists(id: string): boolean;
    replay(id: string, after: number): import('./platform/events/replay.js').SessionReplay;
    subscribe(id: string, listener: (event: SessionEvent) => void): () => void;
  };
  planRoutes?: {
    exists(id: string): boolean;
    find(id: string): SupervisedPlan | null;
    refresh(id: string): Promise<SupervisedPlan | null>;
    open(
      id: string,
      planName: string,
    ): Promise<import('./features/plans/domain/workspace-plan-catalog.js').WorkspacePlanReadResult>;
    removeStatus(id: string): Promise<void>;
    clear(id: string): void;
    closed(id: string): void;
  };
  workspacePlanRoutes?: {
    workspaces: Pick<WorkspaceCatalog, 'resolve'>;
    plans: WorkspacePlanCatalogSource;
    archiver?: WorkspacePlanArchiveSource;
  };
  prepareOrgPlanRoutes?: {
    prepare(
      reference: import('../shared/contracts/org-plan-execution.js').OrgPlanReference,
      expectedRevision?: string,
      skillProfile?: string,
    ): Promise<import('../shared/contracts/org-plan-execution.js').OrgPlanPreparation>;
  };
  executeOrgPlanRoutes?: import('./features/plans/execute-plan/endpoint.js').ExecuteOrgPlanRoutes;
  downloadOrgPlanRoutes?: import('./features/plans/download-plan/endpoint.js').DownloadOrgPlanDependencies;
  workspaceFileRoutes?: {
    workspaces: Pick<WorkspaceCatalog, 'resolve'>;
    files: WorkspaceFileSource;
    readLinkedFile?(
      root: string,
      path: string,
    ): Promise<import('./features/files/application/ports.js').FilePreviewResult>;
    openLinkedFile?(
      root: string,
      path: string,
    ): Promise<import('./features/files/application/ports.js').FileContentResult>;
  };
  planMeasurementRoutes?: {
    exists(id: string): boolean;
    authorize(id: string, authorization: string | undefined): boolean;
    read(
      id: string,
    ): Promise<
      import('./features/plans/application/measurement-snapshot.js').PlanMeasurementSnapshot
    >;
  };
  interactions?: {
    resolve(
      sessionId: string,
      requestId: string,
      resolvedAt: string,
      outcome: SafeInteractionOutcome,
    ): boolean;
    validate?(sessionId: string, requestId: string, value: Record<string, unknown>): boolean;
    alreadyResolved?(
      sessionId: string,
      requestId: string,
    ): { resolvedAt: string; outcome: SafeInteractionOutcome } | null;
    snapshot?(sessionId: string): SafeInteractionSnapshot[];
    pending?(sessionId: string, requestId: string): boolean;
  };
  orgPlanAttention?: {
    exists(id: string): boolean;
    reader: OrgPlanAttentionReader;
    resolver: import('./features/org-plan-attention/application/ports.js').OrgPlanAttentionResolver;
    transitions: import('./features/org-plan-attention/application/ports.js').OrgPlanAttentionTransitions;
  };
  autopilot?: AutopilotCoordinator;
  gitSummary?: {
    workspaces: GitWorkspaceResolver;
    inspect(path: string): Promise<GitSummary>;
    inspectForPush?(path: string): Promise<GitSummary>;
    push(path: string, upstream: string | null): Promise<void>;
    refresh(path: string): Promise<void>;
    pull?(path: string): Promise<void>;
    checkout?(path: string, branch: string): Promise<void>;
    clone?(path: string, address: string): Promise<void>;
    idempotency?: {
      get(scope: string, key: string): { statusCode: number; body: string } | null;
      put(scope: string, key: string, statusCode: number, body: string): void;
    };
  };
  skills?: ListAvailableSkillsDependencies &
    ListSkillProfilesDependencies &
    ReplaceSkillProfileDependencies &
    DeleteSkillProfileDependencies &
    Partial<Pick<TestPlaywrightDependencies, 'testPlaywright'>>;
  auth?: {
    repository: AuthorizationRepository;
    clock: Clock;
    random: RandomBytes;
    identifiers: import('./features/auth/application/ports.js').AuthorizationIdentifiers;
    webauthn: WebAuthnCeremonyService;
    relyingParty: { publicOrigin: string; rpId: string; rpName: string };
    ceremonyAttempts?: CeremonyAttemptGate;
  };
  passkeyAuthDisabled?: boolean;
  preview?: PreviewRoutes;
};

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  // Keep the default boundary finite even when an endpoint forgot a narrower schema.
  const app = fastify({ logger: false, bodyLimit: 1024 * 1024 });
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/configuration/github-accounts'))
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
    );
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    // WebAuthn is same-origin; explicitly allow only this origin's ceremony calls.
    reply.header(
      'Permissions-Policy',
      'publickey-credentials-get=(self), publickey-credentials-create=(self)',
    );
    return payload;
  });
  if (deps.transportDiagnostic) registerChatTransportDiagnostics(app, deps.transportDiagnostic);
  await app.register(fastifyCookie);
  if (deps.pwaIcon) registerPwaRoutes(app, deps.pwaIcon);
  if (deps.staticDir) {
    await app.register(fastifyStatic, {
      root: deps.staticDir,
      setHeaders(reply, path) {
        if (/^ui-icons-[\w-]+\.svg$/.test(basename(path))) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }
  if (deps.auth)
    registerAuthorizationBoundary(app, {
      repository: deps.auth.repository,
      clock: deps.auth.clock,
      publicOrigin: deps.auth.relyingParty.publicOrigin,
    });
  registerGetHealth(app, deps.health);
  const githubAuthority = createGitHubEntryAuthority(
    () => deps.auth?.clock.now().getTime() ?? Date.now(),
  );
  registerAuthRoutes(app, deps, githubAuthority.verified);
  registerCatalogRoutes(app, {
    bootstrap: deps.bootstrap,
    sessionDefaults: deps.sessionDefaults,
    codexAllowance: deps.codexAllowance,
    codexAutoReset: deps.codexAutoReset,
  });
  registerConfigurationRoutes(
    app,
    deps.hostStatus,
    deps.startupSettings,
    deps.httpProxySettings,
    deps.goalSettings,
    deps.orgPlanModels,
    deps.gitCommitSettings,
    deps.codexAccounts,
    deps.githubAccounts
      ? {
          accounts: deps.githubAccounts,
          security: {
            publicOrigin: deps.auth?.relyingParty.publicOrigin ?? null,
            authority: githubAuthority,
            session: (request) =>
              deps.auth && authorizationSessionDevice(request.headers.cookie, deps.auth) !== null
                ? (request.cookies.gestalt_mobile_session ?? null)
                : null,
          },
        }
      : undefined,
  );
  registerSessionRoutes(app, deps);
  if (deps.selfDebug) registerSelfDebug(app, deps.selfDebug);
  if (deps.autopilot)
    registerAutopilotRoutes(
      app,
      deps.autopilot,
      deps.sessionRoutes?.idempotency,
      deps.sessionRoutes ? (id) => deps.sessionRoutes?.find(id)?.provider : undefined,
    );
  if (deps.orgPlanAttention) registerOrgPlanAttentionRoutes(app, deps.orgPlanAttention);
  registerPlanRoutes(app, deps);
  registerFileRoutes(app, deps);
  registerGitRoutes(app, deps);
  registerSkillRoutes(app, deps);
  registerMaintenanceRoutes(app, deps.upgrade);
  if (deps.auth && deps.preview) registerPreviewRoutes(app, deps.preview);
  registerProblemHandler(app, Boolean(deps.staticDir));
  return app;
}
