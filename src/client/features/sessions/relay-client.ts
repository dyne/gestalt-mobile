/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { HistoryObservation } from '../../../shared/contracts/chat-transport-diagnostics.js';
import {
  orgPlanLaunchConflictSchema,
  orgPlanLaunchInvalidRequestSchema,
  type OrgPlanPreparation,
  type OrgPlanReference,
  type OrgPlanLaunchRequest,
  type OrgPlanLaunchResult,
} from '../../../shared/contracts/org-plan-execution.js';
import type { SupervisedPlan } from '../plans/contracts.js';
import type { UpgradeStatus } from '../../../shared/contracts/upgrade.js';
import type { CleanTmpOptions, CleanTmpResult } from '../../../shared/contracts/tmp-cleanup.js';
import type { SessionForgetOperation } from '../../../shared/contracts/session-forget.js';
import type {
  ChatSnapshot,
  SafeInteractionOutcome,
} from '../../../shared/contracts/chat-snapshot.js';
import type { LlmProvider } from '../../../shared/contracts/llm-provider.js';
import type { DebugConfirmation, SelfDebugSession } from '../../../shared/contracts/self-debug.js';
import type { AgentActivitySnapshot } from '../agent-activity/contracts.js';
import type { AutopilotAction, AutopilotSnapshot } from '../autopilot/contracts.js';
import type { ProfileCapabilities } from '../../../shared/contracts/profile-capabilities.js';
import type { PlaywrightDiagnostic } from '../../../shared/contracts/managed-playwright.js';

export type WorkspacePlanEntry = Readonly<{
  planName: string;
  title: string;
  subtitle?: string;
  date?: string;
  keywords?: string;
  previewAvailable: boolean;
  totalSteps?: number;
  doneSteps?: number;
  allDone?: boolean;
  archived?: boolean;
}>;

export type WorkspaceOrgPreview = Readonly<{
  kind: 'org-source';
  planName: string;
  title: string;
  source: string;
  sourcePath?: string;
}>;

export type RelayWorkspaceFile = Readonly<{
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'symlink';
  size?: number;
  modifiedAt?: string;
}>;
export type RelayWorkspaceDirectory = Readonly<{
  directory: string;
  entries: readonly RelayWorkspaceFile[];
  nextCursor?: string;
}>;

export type RelaySession = {
  id: string;
  state: string;
  desiredState?: 'active' | 'stopped';
  forgetOperation?: SessionForgetOperation;
  workspaceId?: string;
  workspacePath?: string;
  provider?: LlmProvider;
  profile?: string;
  model?: string;
  branch?: string;
  threadId?: string | null;
  resumeCommand?: string | null;
  activeTurnId?: string | null;
  pendingHandoffFile?: string;
  pendingInteractions?: Array<{ requestId: string; kind: string; payload: unknown }>;
  createdAt?: string;
  updatedAt?: string;
  effectiveSkillSelection?: {
    capabilities?: ProfileCapabilities;
    selectedProfileName?: string;
    mandatorySkillsOnly?: true;
    skills: Array<{ name: string; path: string; enabled: boolean }>;
    warnings?: string[];
  };
  lastOrgPlan?: { filename: string; title: string; path?: string; attached?: boolean };
  selfDebug?: SelfDebugSession;
  plan?: SupervisedPlan;
  agentActivity?: AgentActivitySnapshot;
  toolEfficiency?: import('../../../shared/contracts/tool-efficiency.js').ToolEfficiencySnapshot;
  currentSequence?: number;
  autopilot?: AutopilotSnapshot;
  sessionStatus?: {
    state: 'working' | 'idle';
    reason:
      | 'needsYou'
      | 'complete'
      | 'rootTurn'
      | 'agent'
      | 'process'
      | 'autopilot'
      | 'incompleteWithoutContinuation'
      | 'stopped'
      | 'processExited'
      | 'disconnected'
      | 'unknown';
    confidence: 'fresh' | 'stale' | 'reconciling';
    observedAt: string;
    nextExpectedAction: string;
  };
};
export type RestoreSessionResult = RelaySession & {
  recovery?: { historyUnavailable: true; replacementCreated: true };
};
export type RelayInteractionResponse = {
  accepted: true;
  resolvedAt: string;
  outcome: SafeInteractionOutcome;
};
export type RelayRequestError = Error & {
  code?: string;
  status?: number;
  replaceAllowed?: boolean;
};
export type RecentSession = {
  id: string;
  cwd: string;
  recencyAt: number | null;
  /** Owning llm service; absent denotes a codex thread from before providers. */
  provider?: LlmProvider;
  /** CLI resume command, when the provider supplies one. */
  resumeCommand?: string;
  model?: string;
  skillProfile?: string;
  orgPlanFilename?: string;
};
export type StartSessionSettings =
  import('../../../shared/contracts/session-model-settings.js').SessionModelSettings & {
    provider?: LlmProvider;
    model?: string;
    sandbox?: 'workspace-git' | 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'untrusted' | 'on-request' | 'never';
    skillProfile?: string;
    mandatorySkillsOnly?: true;
    replaceSessionId?: string;
    selection?: { accountRef: string };
    independent?: import('../../../shared/contracts/session-account-choice.js').IndependentSession;
  };

export type RelayHistoryItem = Record<string, unknown> & {
  id: string;
  kind: string;
  text?: string;
  occurredAt?: number;
};
export type RelayHistory = Partial<Omit<ChatSnapshot, 'items'>> & {
  items: RelayHistoryItem[];
  /** Lower-bound sequence captured before the history read. */
  baseSequence?: number;
  currentSequence?: number;
};
export type RelayGitSummary = {
  available: boolean;
  branch: string | null;
  branches?: string[];
  upstream: string | null;
  originUrl?: string | null;
  ahead: number;
  behind: number;
  dirty: { staged: number; unstaged: number; untracked: number };
  commits: Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authoredAt: string;
  }>;
  fetchedAt: string | null;
};

export type RelayAvailableSkill = {
  provenance?: {
    kind: 'gestalt-verified';
    repository: 'dyne/gestalt-skills';
    revision: string;
  };
  name: string;
  description?: string;
  shortDescription?: string;
  displayName?: string;
  interfaceShortDescription?: string;
  iconSmall?: string;
  iconLarge?: string;
  brandColor?: string;
  defaultPrompt?: string;
  dependencies?: {
    tools?: Array<{
      type: string;
      value: string;
      description?: string;
      transport?: string;
      command?: string;
      url?: string;
    }>;
  };
  path: string;
  scope?: string;
  nativeEnabled: boolean;
  effectiveEnabled: boolean;
  alwaysAdvertised: boolean;
};

export type RelaySkillList = {
  capabilities?: ProfileCapabilities;
  source: 'native' | 'project';
  errors: Array<{ message: string }>;
  skills: RelayAvailableSkill[];
};

export type RelaySkillProfile = {
  version: 1 | 2;
  capabilities?: ProfileCapabilities;
  name: string;
  path: string;
  skills: Array<{ name: string; path: string; enabled: boolean }>;
};

export type RelaySkillProfileList = {
  profiles: Array<
    | RelaySkillProfile
    | { name: string; path: string; error: { code: 'INVALID_SKILL_PROFILE'; message: string } }
  >;
};

export function createRelayClient(fetcher: typeof fetch = fetch) {
  async function failure(response: Response): Promise<RelayRequestError> {
    const body = (await response.json().catch(() => null)) as {
      code?: unknown;
      detail?: unknown;
      title?: unknown;
      replaceAllowed?: unknown;
      sessionId?: unknown;
    } | null;
    const safeCode =
      typeof body?.code === 'string' && /^[A-Z0-9_]+$/.test(body.code) ? body.code : undefined;
    const message =
      safeCode?.startsWith('AUTOPILOT_') && response.status === 409
        ? `Relay request failed (${response.status}).`
        : typeof body?.detail === 'string' && body.detail.length <= 600
          ? body.detail
          : typeof body?.title === 'string'
            ? body.title
            : `Relay request failed (${response.status}).`;
    return Object.assign(new Error(message), {
      ...(safeCode ? { code: safeCode } : {}),
      ...(typeof body?.replaceAllowed === 'boolean' ? { replaceAllowed: body.replaceAllowed } : {}),
      status: response.status,
      ...(typeof body?.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
    });
  }
  async function request<T>(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetcher(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }
  async function put<T>(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const response = await fetcher(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }
  async function upload<T>(
    path: string,
    body: Blob,
    key: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetcher(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'idempotency-key': key },
      body,
      signal,
    });
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }
  async function deleteJson<T>(path: string, body: unknown, key: string): Promise<T> {
    const response = await fetcher(path, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }
  async function remove(path: string): Promise<void> {
    const response = await fetcher(path, { method: 'DELETE' });
    if (!response.ok) throw await failure(response);
  }
  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await fetcher(path, signal ? { signal } : undefined);
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }
  async function getOptional<T>(path: string, signal: AbortSignal): Promise<T | null> {
    const response = await fetcher(path, { signal });
    if (response.status === 204) return null;
    if (!response.ok) throw await failure(response);
    return response.json() as Promise<T>;
  }

  return {
    sessionSigning: (id: string, command: string) =>
      request<import('../../../shared/contracts/git-commit.js').SigningStatus>(
        `/api/sessions/${encodeURIComponent(id)}/signing`,
        { command },
      ),
    impeccableAvailable: (id: string, signal: AbortSignal) =>
      get<{ available: boolean }>(`/api/sessions/${encodeURIComponent(id)}/impeccable`, signal),
    openPreview: (id: string, impeccable = false) =>
      request<import('../../../shared/contracts/preview.js').OpenPreview>(
        `/api/sessions/${encodeURIComponent(id)}/preview`,
        impeccable ? { impeccable: true } : {},
      ),
    stopPreview: (id: string) => remove(`/api/sessions/${encodeURIComponent(id)}/preview`),
    debugConfirmation: (id: string, attentionRequestId?: string) =>
      get<DebugConfirmation>(
        `/api/sessions/${encodeURIComponent(id)}/debug${attentionRequestId ? `?attentionRequestId=${encodeURIComponent(attentionRequestId)}` : ''}`,
      ),
    startSelfDebug: (id: string, confirmationId: string) =>
      request<RelaySession>(`/api/sessions/${encodeURIComponent(id)}/debug`, { confirmationId }),
    readDebugTrace: (id: string, signal?: AbortSignal) =>
      get<unknown>(`/api/sessions/${encodeURIComponent(id)}/debug/trace`, signal),
    quit: () => request<{ accepted: true }>('/api/maintenance/quit', {}),
    upgrade: () => request<UpgradeStatus>('/api/maintenance/upgrade', {}),
    cleanTmp: (options: CleanTmpOptions = {}) =>
      request<CleanTmpResult>('/api/maintenance/clean-tmp', options),
    upgradeStatus: (signal: AbortSignal) => get<UpgradeStatus>('/api/maintenance/upgrade', signal),
    listSessions: (signal?: AbortSignal) => get<RelaySession[]>('/api/sessions', signal),
    checkWorkspaceFileReferences: (workspaceId: string, paths: string[], signal?: AbortSignal) =>
      request<{ paths: string[] }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/references`,
        { paths },
        {},
        signal,
      ),
    getSessionFilePreview: (sessionId: string, path: string, signal?: AbortSignal) =>
      get<import('../files/file-preview.js').FilePreview>(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/preview?${new URLSearchParams({ path })}`,
        signal,
      ),
    getWorkspaceFilePreview: (workspaceId: string, path: string, signal?: AbortSignal) =>
      get<import('../files/file-preview.js').FilePreview>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/preview?${new URLSearchParams({ path })}`,
        signal,
      ),
    listWorkspaceDirectory: (
      workspaceId: string,
      input: { directory?: string; cursor?: string; limit?: number } = {},
      signal?: AbortSignal,
    ) => {
      const query = new URLSearchParams();
      if (input.directory !== undefined) query.set('directory', input.directory);
      if (input.cursor !== undefined) query.set('cursor', input.cursor);
      if (input.limit !== undefined) query.set('limit', String(input.limit));
      const suffix = query.size === 0 ? '' : `?${query}`;
      return get<RelayWorkspaceDirectory>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files${suffix}`,
        signal,
      );
    },
    copyWorkspaceEntry: (
      workspaceId: string,
      input: {
        source: string;
        destinationDirectory: string;
        conflict: 'reject' | 'replace' | 'keep-both';
      },
      key: string,
    ) =>
      request<{ path: string; kind: string }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/copy`,
        input,
        { 'idempotency-key': key },
      ),
    moveWorkspaceEntry: (
      workspaceId: string,
      input: {
        source: string;
        newName?: string;
        destinationDirectory: string;
        conflict: 'reject' | 'replace' | 'keep-both';
      },
      key: string,
    ) =>
      request<{ path: string; kind: string }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/move`,
        input,
        { 'idempotency-key': key },
      ),
    uploadWorkspaceFile: (
      workspaceId: string,
      input: {
        directory: string;
        filename: string;
        conflict: 'reject' | 'replace' | 'keep-both';
        file: Blob;
      },
      key: string,
      signal?: AbortSignal,
    ) => {
      const query = new URLSearchParams({
        directory: input.directory,
        filename: input.filename,
        conflict: input.conflict,
      });
      return upload<{ path: string; kind: string }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/upload?${query}`,
        input.file,
        key,
        signal,
      );
    },
    createWorkspaceDirectory: (
      workspaceId: string,
      input: { directory: string; name: string },
      key: string,
    ) =>
      request<{ path: string; entryKind: 'directory' }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/directories`,
        input,
        { 'idempotency-key': key },
      ),
    deleteWorkspaceEntry: (workspaceId: string, path: string, key: string) =>
      deleteJson<{ path: string; kind: string }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files`,
        { path, recursive: true },
        key,
      ),
    getSession: (sessionId: string, signal?: AbortSignal) =>
      get<RelaySession>(`/api/sessions/${encodeURIComponent(sessionId)}`, signal),
    refreshActivity: (sessionId: string) =>
      request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/activity/refresh`, {}),
    setAutopilot: (
      sessionId: string,
      action: Exclude<AutopilotAction, 'linkAndResume'>,
      key?: string,
      goalPlan?: string,
    ) =>
      put<{ autopilot: AutopilotSnapshot }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/autopilot`,
        {
          ...(action === 'link' ? { enabled: true, linkActiveGoal: true } : { enabled: action }),
          ...(goalPlan ? { goalPlan } : {}),
        },
        key ? { 'idempotency-key': key } : {},
      ),
    resolveAttention: (
      sessionId: string,
      requestId: string,
      input: { operationKey: string; action: 'resume' | 'disableAutopilot'; guidance?: string },
    ) =>
      request<unknown>(
        `/api/sessions/${encodeURIComponent(sessionId)}/attention/${encodeURIComponent(requestId)}/resolve`,
        input,
      ),
    listRecentSessions: () => get<RecentSession[]>('/api/sessions/recent-threads'),
    openRecentSession: (threadId: string, cwd: string, provider: LlmProvider = 'codex') =>
      request<RelaySession>('/api/sessions/recent-threads/open', { threadId, cwd, provider }),
    /** Resolves models when the user explicitly chooses a provider for a new session. */
    listSessionModels: (provider: LlmProvider) =>
      request<{ models: string[] }>(`/api/session-models/${encodeURIComponent(provider)}`, {}),
    startSession: (workspaceId: string, settings: StartSessionSettings = {}, key?: string) =>
      request<RelaySession>(
        '/api/sessions',
        { workspaceId, profile: 'default', provider: 'codex', ...settings },
        key ? { 'idempotency-key': key } : {},
      ),
    prepareOrgPlanSupervision: async (
      reference: OrgPlanReference,
      expectedRevision?: string,
      skillProfile?: string,
      signal?: AbortSignal,
    ): Promise<OrgPlanPreparation> => {
      const response = await fetcher('/api/plans/prepare', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...reference, expectedRevision, skillProfile }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
          : AbortSignal.timeout(20_000),
      });
      if (response.ok || response.status === 409)
        return response.json() as Promise<OrgPlanPreparation>;
      throw await failure(response);
    },
    startOrgPlanSupervision: async (input: OrgPlanLaunchRequest): Promise<OrgPlanLaunchResult> => {
      const response = await fetcher('/api/plans/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (response.ok) return response.json() as Promise<OrgPlanLaunchResult>;
      if (response.status === 409 || response.status === 400) {
        const body: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        const parsed = (
          response.status === 409 ? orgPlanLaunchConflictSchema : orgPlanLaunchInvalidRequestSchema
        ).safeParse(body);
        if (parsed.success) return parsed.data;
      }
      throw await failure(response);
    },
    startTurn: (sessionId: string, text: string, key?: string) =>
      request<{ activeTurnId?: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/turns`,
        {
          text,
        },
        key ? { 'idempotency-key': key } : {},
      ),
    selectModel: (sessionId: string, model: string) =>
      request<RelaySession>(`/api/sessions/${encodeURIComponent(sessionId)}/model`, { model }),
    interruptTurn: (sessionId: string, turnId: string) =>
      request<void>(
        `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/interrupt`,
        {},
      ),
    queueTurnInput: (sessionId: string, turnId: string, text: string, key?: string) =>
      request<{ activeTurnId: string }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/queue`,
        { text },
        key ? { 'idempotency-key': key } : {},
      ),
    restoreSession: (sessionId: string) =>
      request<RestoreSessionResult>(`/api/sessions/${encodeURIComponent(sessionId)}/restore`, {}),
    releaseSession: (sessionId: string) =>
      request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/release`, {}),
    forgetSession: (sessionId: string, keepFilesFor?: string) =>
      fetcher(
        `/api/sessions/${encodeURIComponent(sessionId)}${keepFilesFor ? '/keep-temporary-files/' + encodeURIComponent(keepFilesFor) : ''}`,
        { method: 'DELETE' },
      ).then(async (response) => {
        if (!response.ok) throw await failure(response);
        if (response.headers.get('x-gestalt-scratch-retained') === 'true')
          return 'retained' as const;
      }),
    getHistory: async (sessionId: string, observation?: HistoryObservation) => {
      const response = await fetcher(
        `/api/sessions/${encodeURIComponent(sessionId)}/history`,
        observation
          ? {
              headers: {
                'x-gestalt-history-attempts': String(observation.attempts),
                'x-gestalt-history-coalesced': String(observation.coalesced),
              },
            }
          : undefined,
      );
      if (!response.ok) throw await failure(response);
      return response.json() as Promise<RelayHistory>;
    },
    downloadOrgPlan: async (reference: OrgPlanReference, signal?: AbortSignal) => {
      const response = await fetcher('/api/plans/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reference),
        signal,
      });
      if (!response.ok) throw await failure(response);
      const filename = response.headers
        .get('content-disposition')
        ?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      if (!filename) throw new Error('The Org file download did not include a filename.');
      return { filename: decodeURIComponent(filename), blob: await response.blob() };
    },
    getPlan: (sessionId: string, signal: AbortSignal) =>
      getOptional<SupervisedPlan>(`/api/sessions/${encodeURIComponent(sessionId)}/plan`, signal),
    closePlan: (sessionId: string) => remove(`/api/sessions/${encodeURIComponent(sessionId)}/plan`),
    listWorkspacePlans: (workspaceId: string, signal?: AbortSignal) =>
      get<WorkspacePlanEntry[]>(`/api/workspaces/${encodeURIComponent(workspaceId)}/plans`, signal),
    archiveWorkspacePlan: (workspaceId: string, planName: string) =>
      request<void>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planName)}/archive`,
        {},
      ),
    getWorkspacePlan: (workspaceId: string, planName: string, signal?: AbortSignal) =>
      get<SupervisedPlan | WorkspaceOrgPreview>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planName)}`,
        signal,
      ),
    openSessionPlan: (sessionId: string, planName: string) =>
      put<SupervisedPlan | WorkspaceOrgPreview>(
        `/api/sessions/${encodeURIComponent(sessionId)}/plan`,
        { planName },
      ),
    getGitSummary: (workspaceId: string, signal?: AbortSignal) =>
      get<RelayGitSummary>(`/api/git/repositories/${encodeURIComponent(workspaceId)}`, signal),
    cloneGitRepository: (workspaceId: string, address: string) =>
      request<void>('/api/git/clone', { workspaceId, address }),
    refreshGit: (workspaceId: string, key?: string) =>
      request<void>(
        `/api/git/repositories/${encodeURIComponent(workspaceId)}/refresh`,
        {},
        key ? { 'idempotency-key': key } : {},
      ),
    pullGit: (workspaceId: string, key?: string, signal?: AbortSignal) =>
      request<void>(
        `/api/git/repositories/${encodeURIComponent(workspaceId)}/pull`,
        {},
        key ? { 'idempotency-key': key } : {},
        signal,
      ),
    checkoutGitBranch: (workspaceId: string, branch: string, signal?: AbortSignal) =>
      request<void>(
        `/api/git/repositories/${encodeURIComponent(workspaceId)}/checkout`,
        {
          branch,
        },
        {},
        signal,
      ),
    pushGit: (workspaceId: string, key?: string) =>
      request<void>(
        `/api/git/repositories/${encodeURIComponent(workspaceId)}/push`,
        {},
        key ? { 'idempotency-key': key } : {},
      ),
    listAvailableSkills: (
      workspaceId: string,
      profile: string,
      refresh = false,
      signal?: AbortSignal,
    ) =>
      get<RelaySkillList>(
        `/api/skills?${new URLSearchParams({
          workspaceId,
          profile,
          ...(refresh ? { refresh: 'true' } : {}),
        }).toString()}`,
        signal,
      ),
    listSkillProfiles: (signal?: AbortSignal) =>
      get<RelaySkillProfileList>('/api/skill-profiles', signal),
    testPlaywright: (workspaceId: string) =>
      request<PlaywrightDiagnostic>('/api/skills/playwright/test', { workspaceId }),
    replaceSkillProfile: (
      name: string,
      profile: Pick<RelaySkillProfile, 'version' | 'name' | 'skills' | 'capabilities'>,
    ) => put<RelaySkillProfile>(`/api/skill-profiles/${encodeURIComponent(name)}`, profile),
    deleteSkillProfile: (name: string) => remove(`/api/skill-profiles/${encodeURIComponent(name)}`),
    respondInteraction: (sessionId: string, requestId: string, value: unknown, key?: string) =>
      request<RelayInteractionResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(requestId)}`,
        value,
        key ? { 'idempotency-key': key } : {},
      ),
  };
}
