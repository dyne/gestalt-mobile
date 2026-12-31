<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { signingCommand } from '../shared/contracts/git-commit.js';
  import IconTooltip from './components/IconTooltip.svelte';
  import type { SessionAccountSelection } from '../shared/contracts/session-account-choice.js';
  import { createSessionAccountStatusReader } from './features/sessions/session-account-status-reader.js';
  import Icon from './components/Icon.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { selectTheme } from './features/theme/browser-theme.js';
  import { type ThemeId } from './features/theme/theme-registry.js';
  import {
    newSessionFallback,
    resolveNewSessionDefaults,
  } from '../shared/contracts/session-defaults.js';

  let {
    authorizedFetch,
    passkeyAuthEnabled,
    theme: initialTheme,
    onlock,
    oncreatepasskey = () => {},
  }: {
    authorizedFetch: typeof fetch;
    passkeyAuthEnabled: boolean;
    theme: ThemeId;
    onlock: () => void;
    oncreatepasskey?: (ticket: string) => void;
  } = $props();

  import AppHeader from './components/AppHeader.svelte';
  import AppControl from './components/AppControl.svelte';
  import { waitForUpgrade } from './features/maintenance/upgrade.js';
  import { cleanTmpFeedback } from './features/maintenance/clean-tmp-feedback.js';
  import DebugDialog from './features/self-debug/DebugDialog.svelte';
  import { visibleHeaderActions } from './features/sessions/header-actions.js';
  import type { DebugConfirmation } from '../shared/contracts/self-debug.js';
  import ActivityList from './features/chat/ActivityList.svelte';
  import AgentActivityIndicators from './features/agent-activity/AgentActivityIndicators.svelte';
  import ToolEfficiencyDetails from './features/agent-activity/ToolEfficiencyDetails.svelte';
  import type { ToolEfficiencySnapshot } from '../shared/contracts/tool-efficiency.js';
  import AgentActivityEvidence from './features/agent-activity/AgentActivityEvidence.svelte';
  import { AgentActivityController } from './features/agent-activity/agent-activity-controller.js';
  import type { AgentActivitySnapshot } from './features/agent-activity/contracts.js';
  import {
    AutopilotController,
    type AutopilotClientState,
  } from './features/autopilot/autopilot-controller.js';
  import AutopilotControl from './features/autopilot/AutopilotControl.svelte';
  import type { AutopilotAction } from './features/autopilot/contracts.js';
  import AutopilotSafetyStop from './features/autopilot/AutopilotSafetyStop.svelte';
  import { reconciliationRecoveryMessage } from '../shared/contracts/autopilot-recovery.js';
  import { createAttentionToastDedupe } from './features/autopilot/attention-toast-dedupe.js';
  import Composer from './features/chat/Composer.svelte';
  import { previewSetupPrompt } from './features/chat/preview-setup-prompt.js';
  import { initialiseUploads } from './features/files/upload-state.js';
  import MessageList from './features/chat/MessageList.svelte';
  import type { SessionRetrievalReadiness } from '../shared/contracts/retrieval-readiness.js';
  import { applyReadinessActivity } from './features/retrieval/readiness-activity.js';
  import { loadBootstrap, type WorkspaceOption } from './features/catalog/bootstrap-client.js';
  import {
    hasImpeccableSkill,
    impeccablePrompt,
    parseImpeccableCommand,
  } from '../shared/contracts/impeccable.js';
  import type { ComponentVersion } from '../shared/contracts/component-version.js';
  import type { LlmProvider, ProviderAvailability } from '../shared/contracts/llm-provider.js';
  import { createChatCache } from './features/chat/chat-cache.js';
  import {
    detachedChatUrl,
    detachedChatWindowName,
    readDetachedChatSession,
  } from './features/chat/detached-chat.js';
  import { ChatController, type ChatViewState } from './features/chat/chat-controller.js';
  import type { ProjectionEvent } from './features/chat/chat-projection.js';
  import { isSessionStatus } from './features/sessions/session-status.js';
  import { relayFeedback, type RelayFeedbackCode } from './features/feedback/relay-messages.js';
  import NotificationHistory from './features/feedback/NotificationHistory.svelte';
  import { createCodexResetFeedback } from './features/feedback/codex-reset-feedback.js';
  import { codexAutoResetStatusSchema } from '../shared/contracts/codex-allowance.js';
  import {
    browserNotificationHistoryStorage,
    createToastQueue,
  } from './features/feedback/toast-queue.js';
  import { serviceAvailabilityFeedback } from './features/feedback/service-availability-feedback.js';
  import { createMcpStartupFeedback } from './features/feedback/mcp-startup-feedback.js';
  import ToastEvidence from './features/feedback/ToastEvidence.svelte';
  import ToastViewport from './features/feedback/ToastViewport.svelte';
  import FilesystemTreeEvidence from './features/filesystem-tree/FilesystemTreeEvidence.svelte';
  import {
    defaultExpandedIds,
    findTreeNode,
    refreshSelection,
    treeNodePolicies,
  } from './features/filesystem-tree/tree-state.js';
  import {
    readTreeSelection,
    rememberTreeSelection,
  } from './features/filesystem-tree/selection-storage.js';
  import GitView from './features/git/GitView.svelte';
  import { GitController, type GitState } from './features/git/git-controller.js';
  import { selectAfterClone } from './features/git/post-clone-selection.js';
  import { toPermissionApprovalResponse } from './features/chat/permission-request.js';
  import {
    readUserInputQuestions,
    toUserInputResponse,
  } from './features/chat/user-input-request.js';
  import {
    formatQuizAnswerPrompt,
    type SubmittedQuizAnswer,
  } from './features/chat/quiz-submission.js';
  import {
    mapNativeUserInputToQuiz,
    parseQuiz,
    toQuizToolResponse,
  } from '../shared/contracts/quiz.js';
  import {
    createRelayClient,
    type RelayGitSummary,
    type RecentSession,
    type RelaySession,
    type StartSessionSettings,
    type WorkspaceOrgPreview,
    type WorkspacePlanEntry,
  } from './features/sessions/relay-client.js';
  import { copyText } from './features/sessions/clipboard.js';
  import { createIdempotencyKey } from './features/sessions/idempotency-key.js';
  import { createPlanController, type PlanState } from './features/plans/plan-controller.js';
  import {
    isRelayPlanUpdate,
    isSupervisedPlan,
    type SupervisedPlan,
  } from './features/plans/contracts.js';
  import { weeklyQuotaRemaining } from './features/plans/weekly-quota.js';
  import { workspacePlanNameFromHref } from './features/plans/org-plan-link.js';
  import PlansView, { type PlansCatalogState } from './features/plans/PlansView.svelte';
  import PlanOverlay from './features/plans/PlanOverlay.svelte';
  import PlanView from './features/plans/PlanView.svelte';
  import { handoffSession, SessionPresentation } from './features/sessions/session-handoff.js';
  import type { OrgPlanLaunchResult } from '../shared/contracts/org-plan-execution.js';
  import {
    createSessionCache,
    type PendingDraftOperation,
  } from './features/sessions/session-cache.js';
  import SessionsView from './features/sessions/SessionsView.svelte';
  import {
    SessionForgetting,
    type SessionForgetState,
  } from './features/sessions/session-forgetting.js';
  import { validateStartForm } from './features/sessions/start-form.js';
  import {
    SessionStartController,
    type SessionStartState,
  } from './features/sessions/session-start-controller.js';
  import { nextTab, type Tab } from './features/sessions/tab-state.js';
  import BottomNavigation from './features/sessions/BottomNavigation.svelte';
  import {
    displayWorkspacePath,
    hasAssignedOrgPlan,
    retainForgottenSession,
  } from './features/sessions/session-list.js';
  import SkillsView from './features/skills/SkillsView.svelte';
  import { ProfileManager } from './features/skills/profile-manager.svelte.js';
  import AuthorizedDevicesView from './features/auth/AuthorizedDevicesView.svelte';
  import { createDeviceClient } from './features/auth/device-client.js';
  import Scratchpad from './features/scratchpad/Scratchpad.svelte';
  import FileViewer from './features/files/FileViewer.svelte';
  import { planFileReference, type FileViewerTarget } from './features/files/file-preview.js';
  import FileBrowser from './features/files/FileBrowser.svelte';

  const detachedSessionId = readDetachedChatSession(location.search);
  let chatView = $state<ChatViewState | null>(null);
  let tab = $state<Tab>(detachedSessionId ? 'chat' : 'sessions');
  let devicesOpen = $state(false);
  let notificationsOpen = $state(false);
  let scratchpadOpen = $state(false);
  let fileViewerTarget = $state<FileViewerTarget | null>(null);
  let debugConfirmation = $state.raw<DebugConfirmation | null>(null);
  let debugLoading = $state(false);
  let debugTraceSession = $state.raw<RelaySession | null>(null);
  let debugTraceTrigger: HTMLButtonElement | null = null;
  let debugRequestGeneration = 0;
  let fileBrowserRoot = $state<WorkspaceOption | null>(null);
  let fileBrowserTrigger = $state<HTMLButtonElement | null>(null);
  let fileBrowserGitRefreshScheduled = false;
  let shellStatus = $state('Loading relay…');
  let theme = $state<ThemeId>(untrack(() => initialTheme));
  let workspaceTree = $state<WorkspaceOption[]>([]);
  const defaultSessionModel = newSessionFallback.model;
  let sessionReasoningEffort = $state<
    import('../shared/contracts/session-model-settings.js').ThinkingLevel
  >(newSessionFallback.reasoningEffort);
  let sessionModels = $state.raw<Record<LlmProvider, string[]>>({
    codex: [defaultSessionModel],
  });
  let componentVersions = $state.raw<ComponentVersion[]>([]);
  let headerMenuOpen = $state(false);
  let configurationOpen = $state(false);
  let retrievalStatus = $state.raw<SessionRetrievalReadiness | null>(null);
  let readinessLoading = $state(false);
  let readinessAbort: AbortController | undefined;

  async function refreshToolReadiness(): Promise<void> {
    readinessAbort?.abort();
    const controller = new AbortController();
    readinessAbort = controller;
    const id = sessionId;
    if (!id || !readinessEligible) return;
    readinessLoading = true;
    retrievalStatus = null;
    try {
      const response = await authorizedFetch(
        `/api/sessions/${encodeURIComponent(id)}/retrieval-readiness`,
        { signal: controller.signal },
      );
      if (response.status === 404) return;
      if (!response.ok) throw new Error('READINESS_UNAVAILABLE');
      const status = (await response.json()) as SessionRetrievalReadiness;
      if (!controller.signal.aborted && id === sessionId)
        retrievalStatus = {
          runtimeId: typeof status?.runtimeId === 'string' ? status.runtimeId : null,
          observedAt: typeof status?.observedAt === 'string' ? status.observedAt : undefined,
          connections: Array.isArray(status?.connections) ? status.connections : [],
          repositories: Array.isArray(status?.repositories) ? status.repositories : [],
        };
    } catch {
      if (!controller.signal.aborted)
        toastQueue.enqueue({
          kind: 'warning',
          message: 'Could not refresh tool readiness. Reopen the menu or refresh to retry.',
        });
    } finally {
      if (!controller.signal.aborted && id === sessionId) readinessLoading = false;
    }
  }

  $effect(() => {
    if (!headerMenuOpen || !readinessEligible || !sessionId) {
      readinessAbort?.abort();
      retrievalStatus = null;
      readinessLoading = false;
      return;
    }
    void refreshToolReadiness();
    return () => readinessAbort?.abort();
  });
  let headerIconUrl = $state<string | null>(null);
  const activeSessionProvider: LlmProvider = 'codex';
  let selectedSessionModel = $state<string>(defaultSessionModel);
  let providerCapabilities = $state.raw<ProviderAvailability | null>(null);
  let loadingSessionModels = $state(false);
  let codexProfiles = $state.raw<Array<{ name: string; state: string; status: string }>>([]);

  let sessionWorkspaceId = $state('');
  let savingSessionDefaults = $state(false);
  let sessionAdvancedExpanded = $state(false);
  let sessionExpandedIds = $state<Set<string>>(new Set());
  let treeSelectionsLoaded = $state(false);
  let sessionId = $state<string | null>(null);
  let sessions = $state<RelaySession[]>([]);
  let forgettingStates = $state.raw<ReadonlyMap<string, SessionForgetState>>(new Map());
  let selectedSessionForgetting = $derived(sessionId ? forgettingStates.get(sessionId) : undefined);
  let activitySnapshots = $state.raw<ReadonlyMap<string, AgentActivitySnapshot>>(new Map());
  let efficiencySnapshots = $state.raw<ReadonlyMap<string, ToolEfficiencySnapshot>>(new Map());
  let chatGoalControl = $state<{ confirmGoalLink(): void }>();
  let autopilotState = $state.raw<AutopilotClientState>({
    snapshots: new Map(),
    attention: new Map(),
    pending: new Set(),
    errors: new Map(),
  });
  // Accepted plan reads/events own this projection, including an explicit absence.
  // A later unsequenced roster cannot replace it or undo an observed detach.
  let latestSessionPlans = $state.raw<
    ReadonlyMap<string, Readonly<{ plan: SupervisedPlan | undefined; detached: boolean }>>
  >(new Map());
  let sessionListEpoch = 0;
  let sessionRosterRevision = 0;
  let bootstrapRosterPending = $state(true);
  let rosterLoaded = $state(false);
  let sessionListAbort = $state.raw<AbortController | null>(null);
  let recentListState = $state<'loading' | 'ready' | 'error'>('loading');
  let recentListRequest: Promise<void> | null = null;
  let chatEnabled = $derived(sessions.some((session) => session.id === sessionId));
  let recentSessions = $state<RecentSession[]>([]);
  let sandbox = $state<NonNullable<StartSessionSettings['sandbox']>>(newSessionFallback.sandbox);
  let approvalPolicy = $state<NonNullable<StartSessionSettings['approvalPolicy']>>(
    newSessionFallback.approvalPolicy,
  );
  let startRequestKey = $state<string | null>(null);
  let sessionStartState = $state<SessionStartState>({ starting: false, error: null });
  let sessionReplacement = $state<{
    source: RelaySession;
    workspaceId: string;
    settings: StartSessionSettings;
  } | null>(null);
  let preparingReplacement = $state(false);
  let replacingSession = $state(false);
  let workspaceConflictSessionId = $state<string | undefined>();
  let startingSession = $derived(sessionStartState.starting);
  let openingSessionId = $state<string | null>(null);
  const sessionPresentation = new SessionPresentation((id) => {
    openingSessionId = id;
  });
  let writerFeedback = $state<string | null>(null);
  let retryOperationId = $state<string | null>(null);
  let message = $state('');
  let draftRevision = 0;
  type PendingDraftSubmission = Readonly<
    {
      sessionId: string;
    } & PendingDraftOperation
  >;
  const pendingDraftSubmissions = new Map<string, PendingDraftSubmission>();
  let planState = $state<PlanState>({ kind: 'unavailable', sessionId: null });
  let sessionPlanViewer = $state<PlanState | null>(null);
  let planOverlayOrigin = $state.raw<{
    trigger: HTMLElement | null;
    left: number;
    top: number;
  } | null>(null);
  let planOverlayOpen = $derived(planOverlayOrigin !== null);
  let sessionPlanOwner = $derived(
    sessions.find((session) => session.id === sessionPlanViewer?.sessionId) ?? null,
  );
  let plansCatalog = $state.raw<PlansCatalogState>({ kind: 'no-workspace' });
  let passivePlan = $state.raw<SupervisedPlan | WorkspaceOrgPreview | null>(null);
  let passivePlanName = $state<string | null>(null);
  let hideLivePlan = $state(false);
  let plansCatalogRequest: AbortController | null = null;
  let passivePlanRequest: AbortController | null = null;
  let plansCatalogGeneration = 0;
  let plansCatalogCache: Extract<PlansCatalogState, { kind: 'ready' }> | null = null;
  let plansCatalogRequestWorkspace: string | null = null;
  let passivePlanSessionRelative = $state(false);
  let archivingPlans = $state<readonly string[]>([]);
  let passivePlanGeneration = 0;
  let navigationFocus = $state<Tab | null>(null);
  let plansWorkspaceId = $derived(workspaceTree[0]?.id ?? null);
  let plansWorkspacePath = $derived(
    sessions.find((session) => session.id === sessionId)?.workspacePath ?? null,
  );
  let selectedSession = $derived(sessions.find((session) => session.id === sessionId) ?? null);
  let previewEnabled = $state(false);
  let legacyImpeccableLookup = $state(false);
  let signingRefreshEnabled = false;
  let legacyImpeccable = $state<{ id: string; available: boolean } | null>(null);
  let impeccableEnabled = $derived(
    selectedSession?.effectiveSkillSelection
      ? hasImpeccableSkill(selectedSession.effectiveSkillSelection.skills)
      : legacyImpeccable?.id === selectedSession?.id && legacyImpeccable?.available === true,
  );
  let openingImpeccable = false;
  const openingPreviews = new Set<string>();
  const readinessEligible = $derived(
    Boolean(
      selectedSession &&
      (selectedSession.provider ?? 'codex') === 'codex' &&
      ['ready', 'turnActive'].includes(selectedSession.state),
    ),
  );
  let desktopChat = $state(false);
  let showChatSidebars = $derived(desktopChat && tab === 'chat' && !detachedSessionId);
  function measureDesktopChat(): void {
    const fontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    desktopChat = document.documentElement.clientWidth >= 88 * fontSize;
  }
  onMount(() => {
    measureDesktopChat();
    const observer = new MutationObserver(measureDesktopChat);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    return () => observer.disconnect();
  });
  let headerActions = $derived(
    visibleHeaderActions(
      [
        {
          id: 'debug',
          label: 'DEBUG',
          icon: 'debug',
          tab: 'chat',
          available: (session) => Boolean(session.threadId),
          run: () => void openDebug(),
        },
        {
          id: 'open-preview',
          label: 'Start Preview',
          icon: 'play',
          tab: 'chat',
          available: (session) => previewEnabled && session.desiredState === 'active',
          run: () => void openPreview(),
        },
        {
          id: 'stop-preview',
          label: 'Stop Preview',
          icon: 'stop',
          tab: 'chat',
          available: (session) => previewEnabled && session.desiredState === 'active',
          run: () => void stopPreview(),
        },
      ],
      tab,
      selectedSession,
    ),
  );
  let selectedSessionPath = $derived(displayWorkspacePath(selectedSession?.workspacePath ?? ''));
  let selectedSessionModelLabel = $derived(selectedSession?.model ?? defaultSessionModel);
  function isWorkspaceOrgPreview(
    value: SupervisedPlan | WorkspaceOrgPreview,
  ): value is WorkspaceOrgPreview {
    return 'kind' in value && value.kind === 'org-source';
  }
  function observedSessions(active: RelaySession[]): RelaySession[] {
    return detachedSessionId ? active.filter((session) => session.id === sessionId) : active;
  }
  let overlayPlanState = $derived.by<PlanState | WorkspaceOrgPreview>(() => {
    if (sessionPlanViewer) return sessionPlanViewer;
    if (passivePlan && isWorkspaceOrgPreview(passivePlan)) return passivePlan;
    if (passivePlan) return { kind: 'ready', sessionId: 'catalog', plan: passivePlan };
    return { kind: 'loading', sessionId: 'catalog' };
  });
  let livePlanState = $derived.by<PlanState | null>(() => {
    if (hideLivePlan) return null;
    if (planState.kind === 'ready' || planState.kind === 'closing') return planState;
    if (planState.kind === 'error' && planState.plan) return planState;
    return null;
  });
  let weeklyQuotaRemainingValue = $derived(
    weeklyQuotaRemaining(
      planState.kind === 'ready' || planState.kind === 'closing' || planState.kind === 'error'
        ? planState.plan
        : undefined,
    ),
  );
  let gitState = $state<GitState>({
    workspaceId: null,
    summary: null,
    loading: false,
    refreshing: false,
    checkingOut: false,
    error: null,
  });
  let gitWorkspaceId = $derived(gitState.workspaceId);
  let inspectedRepositoryId: string | null = null;
  let gitExpandedIds = $state<Set<string>>(new Set());
  let pushConfirmationOpen = $state(false);
  let gitCloning = $state(false);
  let gitPushing = $state(false);
  let gitCloneStatus = $state<string | null>(null);
  let refreshRequestKey = $state<string | null>(null);
  let pushRequestKey = $state<string | null>(null);
  let userInputAnswers = $state<Record<string, string>>({});
  let submittedQuizAnswers = $state.raw<Record<string, readonly SubmittedQuizAnswer[]>>({});
  let chatTail = $state<HTMLElement | null>(null);
  let interactionAnnouncement = $derived.by(() => {
    const interaction = chatView?.interactions.findLast((item) => item.state !== 'pending');
    if (!interaction) return '';
    if (interaction.state === 'submitting') return 'Sending decision.';
    if (interaction.state === 'failed') return 'Could not send decision. Retry is available.';
    if (interaction.state === 'resolved') {
      return interaction.attemptedOutcome === 'denied'
        ? 'Decision denied.'
        : interaction.attemptedOutcome === 'dismissed'
          ? 'Request is no longer awaiting a response.'
          : interaction.attemptedOutcome === 'answered'
            ? 'Answers sent.'
            : 'Decision approved.';
    }
    return '';
  });
  const relay = createRelayClient((input, init) => authorizedFetch(input, init));
  const accountStatusReader = createSessionAccountStatusReader((input, init) =>
    authorizedFetch(input, init),
  );
  $effect(() => {
    const id = selectedSession?.id;
    const hasSelection = selectedSession?.effectiveSkillSelection !== undefined;
    if (!legacyImpeccableLookup || !id || hasSelection) return;
    const abort = new AbortController();
    void relay
      .impeccableAvailable(id, abort.signal)
      .then(({ available }) => {
        if (!abort.signal.aborted) legacyImpeccable = { id, available };
      })
      .catch(() => {});
    return () => abort.abort();
  });

  async function openPreview(impeccable = false): Promise<boolean> {
    const id = selectedSession?.id;
    if (!id || openingPreviews.has(id)) return false;
    const preview = window.open('about:blank', '_blank');
    if (!preview) {
      reportRelayError(null, 'PREVIEW_POPUP_BLOCKED');
      return false;
    }
    preview.opener = null;
    openingPreviews.add(id);
    try {
      const { url, target } = await relay.openPreview(id, impeccable);
      if (id !== sessionId || preview.closed) {
        preview.close();
        return false;
      }
      preview.location.replace(url);
      if (!impeccable) {
        const instructions = previewSetupPrompt(target);
        if (chatController.canSubmit('queue')) await chatController.queue(instructions);
        else await chatController.send(instructions);
      }
      return true;
    } catch (error) {
      preview.close();
      reportRelayError(error, 'PREVIEW_OPEN_FAILED');
      return false;
    } finally {
      openingPreviews.delete(id);
    }
  }

  async function stopPreview(): Promise<void> {
    const id = selectedSession?.id;
    if (!id) return;
    try {
      await relay.stopPreview(id);
      toastQueue.enqueue({ kind: 'success', message: 'Preview stopped.' });
    } catch (error) {
      reportRelayError(error, 'PREVIEW_STOP_FAILED');
    }
  }

  const sessionForgetting = new SessionForgetting({
    relay,
    publish: (next) => (forgettingStates = next),
    onScratchRetained: () =>
      toastQueue.enqueue({
        kind: 'info',
        message:
          'Session forgotten. Some temporary files are still in use. Run Clean TMP when that work finishes.',
      }),
    onComplete: (forgottenSession) => {
      const id = forgottenSession.id;
      sessions = sessions.filter((session) => session.id !== id);
      sessionRosterRevision += 1;
      recentSessions = retainForgottenSession(recentSessions, forgottenSession);
      chatController.forget(id);
      if (sessionId === id) {
        sessionPresentation.invalidate();
        activityController.select(null);
        sessionId = null;
        tab = 'sessions';
        void sessionCache.saveSelectedSession(null);
        planController.select(null);
      }
      void refreshSessionLists(true).then(() => {
        recentSessions = retainForgottenSession(recentSessions, forgottenSession);
      });
    },
    onError: (error) => {
      // SessionForgetting already deduplicates notifications for each operation.
      shellStatus = reportRelayError(error, 'SESSION_FORGET_FAILED', false);
    },
  });
  const autopilotController = new AutopilotController(relay, (next) => (autopilotState = next));
  const activityController = new AgentActivityController({
    relay,
    publish: (next) => (activitySnapshots = new Map(next)),
    publishEfficiency: (next) => (efficiencySnapshots = new Map(next)),
    onEvent: (id, event) => {
      autopilotController.observe(id, event);
      if (event.type === 'session.forget.updated') sessionForgetting.observe(id, event.payload);
      if (id !== sessionId) {
        if (event.type === 'plan.closed') rememberSessionPlan(id, undefined, true);
        if (event.type === 'plan.updated') {
          const plan = isRelayPlanUpdate(event.payload) ? event.payload.plan : event.payload;
          if (isSupervisedPlan(plan)) rememberSessionPlan(id, plan);
        }
      }
    },
    onAuthoritativeSnapshot: (id, snapshot) => {
      autopilotController.applyAuthoritative(id, snapshot);
      // A resync can skip the plan event. Use the sequenced session snapshot
      // for background cards while the selected plan remains owned by its controller.
      if (id === sessionId || snapshot.currentSequence === undefined) return;
      if (isSupervisedPlan(snapshot.plan)) rememberSessionPlan(id, snapshot.plan);
      else if (snapshot.plan === undefined)
        rememberSessionPlan(id, undefined, !snapshot.lastOrgPlan?.attached);
    },
  });
  const chatController = new ChatController({
    relay,
    cache: createChatCache(),
    publish: (next) => (chatView = next),
    onConnectionChange: (connected) => {
      if (connected && sessionId) {
        void activityController.hydrate(sessionId);
        void refreshSessionLists();
      }
      if (!connected) {
        readinessAbort?.abort();
        retrievalStatus = null;
        readinessLoading = false;
      } else if (headerMenuOpen && readinessEligible && !readinessLoading)
        void refreshToolReadiness();
    },
    onSessionEvent: (event) => handleChatMetadataEvent(event),
    onRelayEvent: (event) => {
      if (sessionId) activityController.observe(sessionId, event);
      if (sessionId) mcpStartupFeedback(sessionId, event);
      const availabilityId = (event.payload as { id?: unknown } | null)?.id;
      const serviceName =
        availabilityId === 'gestalt-serena-availability' ? 'gestalt-serena' : null;
      const structuredServiceFailure = chatView?.activities.some(
        (activity) =>
          activity.mcpStartup?.serverName === serviceName &&
          activity.mcpStartup.threadId === null &&
          activity.mcpStartup.failure,
      );
      const feedback = structuredServiceFailure ? null : serviceAvailabilityFeedback(event);
      if (feedback) toastQueue.enqueue(feedback);
      if (
        event.type === 'activity.updated' &&
        (event.payload as { id?: string })?.id === 'gestalt-serena-availability'
      ) {
        readinessAbort?.abort();
        retrievalStatus = null;
        readinessLoading = false;
      }
      if (readinessEligible) retrievalStatus = applyReadinessActivity(retrievalStatus, event);
    },
    onHistoryError: (error) => {
      shellStatus = reportRelayError(error, 'SESSION_HISTORY_READ_FAILED');
    },
    onSendError: (error, operationId) => {
      const feedback = relayFeedback(error, 'MESSAGE_SEND_FAILED');
      if (
        feedback.code === 'SESSION_WORKSPACE_BUSY' &&
        error instanceof Error &&
        'sessionId' in error &&
        typeof error.sessionId === 'string'
      ) {
        workspaceConflictSessionId = error.sessionId;
      }
      if (feedback.code === 'SESSION_WORKSPACE_UNAVAILABLE') {
        writerFeedback = null;
        retryOperationId = null;
        toastQueue.enqueue({ kind: 'warning', ...feedback });
        return;
      }
      const submitted = pendingDraftSubmissions.get(operationId);
      if (
        !submitted ||
        (submitted.sessionId === sessionId && submitted.revision === draftRevision)
      ) {
        writerFeedback = feedback.message;
        retryOperationId = feedback.retryable ? operationId : null;
      }
      shellStatus = reportRelayError(error, 'MESSAGE_SEND_FAILED');
    },
    onSendAccepted: (acceptedSessionId, operationId) => {
      if (retryOperationId === operationId) {
        writerFeedback = null;
        retryOperationId = null;
      }
      const submitted = pendingDraftSubmissions.get(operationId);
      if (submitted && submitted.sessionId === acceptedSessionId)
        void consumeAcceptedDraft(submitted);
    },
    onHistoryPromptAccepted: (acceptedSessionId, operationId) => {
      const submitted = pendingDraftSubmissions.get(operationId);
      if (submitted && submitted.sessionId === acceptedSessionId) {
        void consumeAcceptedDraft(submitted);
      }
    },
  });
  const sessionStartController = new SessionStartController(
    { start: relay.startSession },
    createIdempotencyKey,
    (next) => {
      sessionStartState = next;
      workspaceConflictSessionId = next.conflict?.sessionId;
    },
    (error) => {
      if (!sessionStartController.state.conflict)
        shellStatus = reportRelayError(error, 'SESSION_START_FAILED');
    },
  );
  const gitController = new GitController(
    { getSummary: relay.getGitSummary, pull: relay.pullGit, checkout: relay.checkoutGitBranch },
    (workspaceId) =>
      tab === 'git' &&
      inspectedRepositoryId === workspaceId &&
      Boolean(findTreeNode(workspaceTree, workspaceId)?.isGitRepository),
    (next) => (gitState = next),
    (error, code) => reportRelayError(error, code),
  );
  const deviceClient = createDeviceClient((input, init) => authorizedFetch(input, init));
  function withSessionPlan(session: RelaySession): RelaySession {
    const projection = latestSessionPlans.get(session.id);
    if (!projection) return session;
    return {
      ...session,
      plan: projection.plan,
      ...(projection.detached && session.lastOrgPlan
        ? { lastOrgPlan: { ...session.lastOrgPlan, attached: false } }
        : {}),
    };
  }

  function rememberSessionPlan(
    id: string,
    plan: SupervisedPlan | undefined,
    detached = false,
  ): void {
    latestSessionPlans = new Map(latestSessionPlans).set(id, { plan, detached });
    sessions = sessions.map((item) => (item.id === id ? withSessionPlan(item) : item));
  }

  const planController = createPlanController(
    { getPlan: relay.getPlan, closePlan: relay.closePlan },
    (next) => {
      planState = next;
      if (next.kind === 'ready' || next.kind === 'closing') {
        rememberSessionPlan(next.sessionId, next.plan);
      } else if (next.kind === 'unavailable' && next.sessionId) {
        rememberSessionPlan(
          next.sessionId,
          undefined,
          latestSessionPlans.get(next.sessionId)?.detached,
        );
      }
    },
  );
  const sessionPlanController = createPlanController(
    { getPlan: relay.getPlan, closePlan: relay.closePlan },
    (next) => {
      sessionPlanViewer = next.sessionId ? next : null;
      if (next.sessionId && (next.kind === 'unavailable' || next.kind === 'error'))
        toastQueue.enqueue({
          kind: 'error',
          code: `SESSION_PLAN_VIEW_${next.sessionId}`,
          message: 'The plan for this session could not be opened.',
        });
    },
  );
  const sessionCache = createSessionCache();
  const toastQueue = createToastQueue({ historyStorage: browserNotificationHistoryStorage() });
  const profileManager = new ProfileManager(relay, toastQueue);
  const showCodexResets = createCodexResetFeedback(toastQueue, browserNotificationHistoryStorage());
  const codexResetUrl = $derived(
    '/api/codex/allowance/auto-reset' +
      (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''),
  );
  let useWhenOver = $state<boolean | null>(null);
  let independentSourceId = $state<string | null>(null);
  let savingAutoReset = $state(false);
  let autoResetRevision = 0;
  let autoResetRequest: AbortController;

  async function saveCodexAutoReset(enabled: boolean): Promise<void> {
    if (savingAutoReset || useWhenOver === null) return;
    savingAutoReset = true;
    const request = autoResetRequest;
    ++autoResetRevision;
    try {
      const response = await authorizedFetch(codexResetUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
        signal: request.signal,
      });
      if (!response.ok) throw new Error('CODEX_AUTO_RESET_SAVE_FAILED');
      const state = codexAutoResetStatusSchema.parse(await response.json());
      if (!request.signal.aborted) {
        useWhenOver = state.enabled;
        showCodexResets(state.resets);
      }
    } catch {
      if (!request.signal.aborted)
        toastQueue.enqueue({
          kind: 'error',
          message: 'Could not save the Codex reset credit preference.',
        });
    } finally {
      if (!request.signal.aborted) savingAutoReset = false;
    }
  }

  $effect(() => {
    const url = codexResetUrl;
    const request = new AbortController();
    autoResetRequest = request;
    savingAutoReset = false;
    useWhenOver = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const revision = autoResetRevision;
      try {
        const response = await authorizedFetch(url, { signal: request.signal });
        if (!response.ok) return;
        const state = codexAutoResetStatusSchema.parse(await response.json());
        if (!request.signal.aborted) {
          if (revision === autoResetRevision && !savingAutoReset) useWhenOver = state.enabled;
          showCodexResets(state.resets);
        }
      } catch {
        // The next poll can recover without repeatedly notifying about a disconnected relay.
      } finally {
        if (!request.signal.aborted) timer = setTimeout(() => void poll(), 15_000);
      }
    };
    void poll();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  });
  const mcpStartupFeedback = createMcpStartupFeedback(toastQueue);
  const evidenceContext = new URLSearchParams(location.search).get('tree-evidence');
  const toastEvidence = new URLSearchParams(location.search).get('toast-evidence');
  const activityEvidence = new URLSearchParams(location.search).get('activity-evidence');
  // This tracks already-announced server request IDs; it does not drive rendering.
  const attentionToasts = createAttentionToastDedupe(window.sessionStorage);
  const announcedAutopilotErrors = new Set<string>();

  $effect(() => {
    for (const [id, attention] of autopilotState.attention) {
      const key = `${id}:${attention.requestId}`;
      if (attentionToasts.claim(key)) {
        toastQueue.enqueue({
          kind: 'error',
          code: `AUTOPILOT_ATTENTION_${attention.requestId}`,
          message: 'Autopilot needs your attention.',
        });
      }
    }
  });

  $effect(() => {
    const active = new Set<string>();
    for (const [id, message] of autopilotState.errors) {
      const key = `${id}:${message}`;
      active.add(key);
      if (announcedAutopilotErrors.has(key)) continue;
      announcedAutopilotErrors.add(key);
      toastQueue.enqueue({
        kind: message === reconciliationRecoveryMessage ? 'warning' : 'error',
        message,
      });
    }
    for (const key of announcedAutopilotErrors) {
      if (!active.has(key)) announcedAutopilotErrors.delete(key);
    }
  });

  function openScratchpad(): void {
    scratchpadOpen = true;
  }

  function closeScratchpad(): void {
    scratchpadOpen = false;
    void tick().then(() => document.querySelector<HTMLButtonElement>('.menu-trigger')?.focus());
  }

  function closeNotifications(): void {
    notificationsOpen = false;
    void tick().then(() => document.querySelector<HTMLButtonElement>('.menu-trigger')?.focus());
  }

  let cleanTmpPending = $state(false);
  async function cleanTmp(): Promise<void> {
    if (cleanTmpPending) return;
    cleanTmpPending = true;
    try {
      toastQueue.enqueue(cleanTmpFeedback(await relay.cleanTmp({ includeClosedSessions: true })));
    } catch (error) {
      reportRelayError(error, 'TMP_CLEANUP_UNAVAILABLE');
    } finally {
      cleanTmpPending = false;
    }
  }

  async function quit(): Promise<void> {
    try {
      await relay.quit();
    } catch (error) {
      reportRelayError(error, 'QUIT_FAILED');
      throw error;
    }
  }

  const upgradeController = new AbortController();
  async function upgrade(): Promise<void> {
    try {
      const started = await relay.upgrade();
      await waitForUpgrade(started.instanceId, relay.upgradeStatus, upgradeController.signal);
      window.location.reload();
    } catch (error) {
      if (!upgradeController.signal.aborted) reportRelayError(error, 'UPGRADE_FAILED');
      throw error;
    }
  }

  $effect(() => {
    if (!treeSelectionsLoaded) return;
    rememberTreeSelection(sessionWorkspaceId || null);
  });

  onMount(() => {
    if (
      evidenceContext === 'sessions' ||
      evidenceContext === 'git' ||
      toastEvidence === 'error' ||
      toastEvidence === 'stacked'
    )
      return;
    if (!detachedSessionId) void refreshRecentSessions();
    // Fast bootstraps already include the roster. Give slow catalogs a head start
    // of one short interval before requesting the roster independently.
    const rosterTimer = setTimeout(() => {
      if (!detachedSessionId && bootstrapRosterPending && !rosterLoaded && !sessionListAbort)
        void refreshSessions(true).catch(() => {}); // Bootstrap still owns startup errors.
    }, 150);
    void initializeSessionContext();
    return () => {
      clearTimeout(rosterTimer);
      sessionListAbort?.abort();
      recentListRequest = null;
    };
  });

  async function initializeSessionContext() {
    const bootstrapRevision = sessionRosterRevision;
    try {
      const bootstrap = await loadBootstrap(authorizedFetch);
      // Publish the roster before optional catalogs or local storage can delay it.
      // Preserve a roster updated since bootstrap began, even if another refresh fails.
      if (sessionRosterRevision === bootstrapRevision)
        sessions = sessionForgetting.reconcile(bootstrap.sessions).map(withSessionPlan);
      rosterLoaded = true;
      bootstrapRosterPending = false;
      sessionWorkspaceId =
        refreshSelection(
          sessionWorkspaceId || null,
          workspaceTree,
          bootstrap.workspaces,
          treeNodePolicies.sessionBase,
        ) ?? '';
      workspaceTree = bootstrap.workspaces;
      codexProfiles = bootstrap.profiles;
      sessionModels = {
        codex: [...new Set(bootstrap.models?.codex ?? [defaultSessionModel])],
      };
      providerCapabilities = bootstrap.capabilities?.providers ?? null;
      previewEnabled = bootstrap.capabilities?.preview === true;
      legacyImpeccableLookup = bootstrap.capabilities?.impeccable === true;
      signingRefreshEnabled = bootstrap.capabilities?.signingRefresh === true;
      try {
        if (bootstrap.sessionDefaultsError) throw new Error('SESSION_DEFAULTS_READ_FAILED');
        const saved = bootstrap.sessionDefaults;
        if (saved) {
          const defaults = resolveNewSessionDefaults(
            saved,
            saved?.provider ?? 'codex',
            sessionModels[saved?.provider ?? 'codex'],
          );
          sandbox = defaults.sandbox;
          approvalPolicy = defaults.approvalPolicy;
          profileManager.selected = defaults.skillProfile;
          sessionReasoningEffort = defaults.reasoningEffort;
          selectedSessionModel = defaults.model;
          if (findTreeNode(bootstrap.workspaces, defaults.workspaceId))
            sessionWorkspaceId = defaults.workspaceId;
          if (!sessionModels[defaults.provider].includes(defaults.model)) {
            sessionModels = {
              ...sessionModels,
              [defaults.provider]: [defaults.model, ...sessionModels[defaults.provider]],
            };
          }
        } else if (selectedSessionModel === defaultSessionModel) {
          selectedSessionModel = resolveNewSessionDefaults(
            null,
            'codex',
            sessionModels.codex,
          ).model;
        }
      } catch (error) {
        reportRelayError(error, 'SESSION_DEFAULTS_READ_FAILED');
      }
      componentVersions = bootstrap.versions ?? [];
      if (
        !detachedSessionId &&
        providerCapabilities?.codex.available &&
        !bootstrap.models?.codex?.length
      ) {
        void refreshSessionModels('codex', bootstrap.sessionDefaults?.provider === 'codex');
      }
      headerIconUrl = bootstrap.branding?.headerIconUrl ?? null;
      sessionWorkspaceId = readTreeSelection(workspaceTree, sessionWorkspaceId) ?? '';
      treeSelectionsLoaded = true;
      if (tab === 'git') restoreGitSelection();
      if (!detachedSessionId) void profileManager.refresh();
      sessionExpandedIds = defaultExpandedIds(workspaceTree);
      gitExpandedIds = defaultExpandedIds(workspaceTree);
      const remembered = detachedSessionId ? null : await sessionCache.readSelectedSession();
      if (!sessionId)
        sessionId = detachedSessionId
          ? (sessions.find((session) => session.id === detachedSessionId)?.id ?? null)
          : sessions.some((session) => session.id === remembered)
            ? remembered
            : (sessions[0]?.id ?? null);
      const selectedAtBootstrap = sessionId;
      if (selectedAtBootstrap) {
        void checkSigningRefresh(selectedAtBootstrap);
        const envelope = await sessionCache.readDraftEnvelope(selectedAtBootstrap);
        if (sessionId === selectedAtBootstrap) {
          message = envelope.text;
          draftRevision = envelope.revision;
          restorePendingDrafts(selectedAtBootstrap, envelope.pending);
        }
      }
      const active = observedSessions(
        sessions.filter((session) => ['ready', 'turnActive'].includes(session.state)),
      );
      activityController.bootstrap(active, sessionId);
      autopilotController.bootstrap(active);
      planController.select(sessionId);
      if (sessionId) {
        chatController.select(sessionId);
      } else if (detachedSessionId) {
        shellStatus = 'This session is no longer open in Gestalt Mobile.';
      }
    } catch (error) {
      bootstrapRosterPending = false;
      shellStatus = reportRelayError(error, 'RELAY_UNAVAILABLE');
    }
  }

  function enterChatContext(): void {
    if (planOverlayOpen) resetPlanOverlay();
    tab = 'chat';
    scrollTabIntoInitialPosition('chat');
    focusChatPrompt();
  }

  function setTheme(value: ThemeId): void {
    theme = selectTheme(value);
  }

  function detachChat(): void {
    if (!sessionId) return;
    const detachedWindow = window.open(
      detachedChatUrl(location.href, sessionId),
      detachedChatWindowName(sessionId),
      'popup,width=760,height=900',
    );
    if (!detachedWindow) {
      toastQueue.enqueue({
        kind: 'error',
        message: 'The Chat window was blocked. Allow pop-ups for this site and try again.',
      });
      return;
    }
    try {
      detachedWindow.opener = null;
    } catch {
      // The named window may already have navigated away; focusing it is still safe.
    }
    detachedWindow.focus();
  }

  onDestroy(() => {
    sessionPresentation.dispose();
    upgradeController.abort();
    plansCatalogRequest?.abort();
    passivePlanRequest?.abort();
    chatController.dispose();
    sessionForgetting.dispose();
    activityController.dispose();
    autopilotController.dispose();
    planController.dispose();
    sessionPlanController.dispose();
    gitController.dispose();
    sessionStartController.dispose();
    profileManager.dispose();
  });

  async function refreshSessionModels(provider: LlmProvider, keepSelection = true): Promise<void> {
    if (loadingSessionModels) return;
    loadingSessionModels = true;
    try {
      const resolved = await relay.listSessionModels(provider);
      if (!resolved.models?.length) throw new Error('SESSION_MODELS_READ_FAILED');
      const selected =
        (keepSelection && selectedSessionModel) ||
        resolveNewSessionDefaults(null, provider, resolved.models).model;
      sessionModels = {
        ...sessionModels,
        [provider]: resolved.models.includes(selected)
          ? resolved.models
          : [selected, ...resolved.models],
      };
      selectedSessionModel = selected;
    } catch (error) {
      reportRelayError(error, 'SESSION_MODELS_READ_FAILED');
    } finally {
      loadingSessionModels = false;
    }
  }

  async function startSession(accounts?: SessionAccountSelection) {
    if (!sessionWorkspaceId || startingSession || preparingReplacement) return;
    const provider = activeSessionProvider;
    const errors = validateStartForm({
      workspaceId: sessionWorkspaceId,
      profile: 'default',
      profileState: 'ok',
    });
    if (errors.profile) {
      shellStatus = errors.profile;
      return;
    }
    const settings: StartSessionSettings = {
      ...accounts,
      provider,
      sandbox,
      approvalPolicy,
      model: selectedSessionModel || undefined,
      ...(provider === 'codex'
        ? {
            reasoningEffort: sessionReasoningEffort,
          }
        : {}),
      ...(profileManager.selected
        ? { skillProfile: profileManager.selected }
        : { mandatorySkillsOnly: true }),
    };
    await startSelectedSession(sessionWorkspaceId, settings);
  }

  async function startSelectedSession(workspaceId: string, settings: StartSessionSettings) {
    const isCurrent = sessionHandoffLease();
    shellStatus = settings.replaceSessionId ? 'Preparing session handoff…' : 'Starting session…';
    const session = await sessionStartController.start(workspaceId, settings);
    const conflict = sessionStartController.state.conflict;
    if (!session && conflict && settings.replaceSessionId) {
      shellStatus = reportRelayError(
        new Error('SESSION_REPLACEMENT_CHANGED'),
        'SESSION_START_FAILED',
      );
    }
    if (
      !session &&
      conflict &&
      !settings.replaceSessionId &&
      !settings.independent &&
      isCurrent()
    ) {
      preparingReplacement = true;
      try {
        const source = await relay.getSession(conflict.sessionId);
        if (isCurrent() && sessionWorkspaceId === workspaceId) {
          sessionReplacement = { source, workspaceId, settings };
          shellStatus = 'A session is already running in this workspace.';
        }
      } catch (error) {
        shellStatus = reportRelayError(error, 'SESSION_START_FAILED');
      } finally {
        preparingReplacement = false;
      }
    }
    if (!session) return;
    if (settings.independent) independentSourceId = null;
    try {
      await presentStartedSession(session, settings.replaceSessionId ? 'load' : 'empty', isCurrent);
      if (session.pendingHandoffFile) {
        toastQueue.enqueue({
          kind: 'warning',
          code: 'SESSION_HANDOFF_PENDING',
          message: `The handoff is saved at ${session.pendingHandoffFile}. Ask the new session to read it.`,
        });
      }
    } catch (error) {
      reportRelayError(error, 'SESSION_START_FAILED');
    }
  }

  async function confirmSessionReplacement() {
    const replacement = sessionReplacement;
    if (!replacement || startingSession) return;
    sessionReplacement = null;
    replacingSession = true;
    try {
      await startSelectedSession(replacement.workspaceId, {
        ...replacement.settings,
        replaceSessionId: replacement.source.id,
      });
    } finally {
      replacingSession = false;
    }
  }

  function sessionHandoffLease(): () => boolean {
    const isCurrent = sessionPresentation.begin();
    const origin = tab;
    return () => isCurrent() && tab === origin;
  }

  async function presentStartedSession(
    session: RelaySession,
    history: 'empty' | 'load',
    isCurrent: () => boolean,
  ): Promise<void> {
    await handoffSession(
      session,
      {
        publish: (created) => {
          const existing = sessions.find((item) => item.id === created.id);
          sessions = existing
            ? sessions.map((item) => (item.id === created.id ? { ...item, ...created } : item))
            : [...sessions, created];
          sessionRosterRevision += 1;
        },
        warn: (message) =>
          toastQueue.enqueue({ kind: 'warning', code: 'SKILL_PROFILE_MISSING_SKILL', message }),
        select: (created, mode) => {
          sessionId = created.id;
          writerFeedback = null;
          retryOperationId = null;
          message = '';
          draftRevision = 0;
          planController.select(created.id);
          chatController.select(created.id, mode === 'empty' ? { history: 'empty' } : {});
          activityController.select(created.id);
        },
        saveSelectedSession: (id) => sessionCache.saveSelectedSession(id),
        refreshRoster: async () => {
          try {
            await refreshSessions();
          } catch (error) {
            reportRelayError(error, 'SESSION_REFRESH_FAILED');
          }
        },
        readDraft: (id) => sessionCache.readDraftEnvelope(id),
        restoreDraft: (id, envelope) => {
          message = envelope.text;
          draftRevision = envelope.revision;
          restorePendingDrafts(id, envelope.pending);
        },
      },
      {
        history,
        isCurrent,
        present: () => {
          enterChatContext();
          shellStatus = 'Session started.';
        },
      },
    );
  }

  async function acceptPlanLaunch(result: OrgPlanLaunchResult): Promise<void> {
    if (result.kind !== 'started' && result.kind !== 'partial') return;
    const isCurrent = sessionHandoffLease();
    try {
      let session: RelaySession;
      try {
        session = await relay.getSession(result.session.id);
      } catch (error) {
        // The receipt is a real persisted identity. Normal controllers can recover it.
        reportRelayError(error, 'SESSION_REFRESH_FAILED');
        session = result.session;
      }
      await presentStartedSession(session, 'load', isCurrent);
    } catch (error) {
      reportRelayError(error, 'SESSION_START_FAILED');
      void refreshSessionLists();
    }
  }

  let debugTrigger: HTMLButtonElement | undefined;
  async function openDebug(
    attentionRequestId?: string,
    id = selectedSession?.id,
    trigger?: HTMLButtonElement,
  ): Promise<void> {
    if (!id || debugLoading || (!attentionRequestId && !selectedSession?.threadId)) return;
    const selection = sessionId;
    const view = tab;
    debugTrigger =
      trigger ?? document.querySelector<HTMLButtonElement>('.menu-trigger') ?? undefined;
    const generation = ++debugRequestGeneration;
    debugLoading = true;
    try {
      const confirmation = await relay.debugConfirmation(id, attentionRequestId);
      if (generation === debugRequestGeneration && sessionId === selection && tab === view)
        debugConfirmation = confirmation;
    } catch (error) {
      reportRelayError(error, 'DEBUG_CONTEXT_FAILED');
    } finally {
      if (generation === debugRequestGeneration) debugLoading = false;
    }
  }

  function closeDebug(): void {
    debugConfirmation = null;
    queueMicrotask(() => debugTrigger?.focus());
  }

  async function confirmDebug(): Promise<void> {
    const confirmation = debugConfirmation;
    if (!confirmation) return;
    try {
      const debug = await relay.startSelfDebug(
        confirmation.context.mobileSession,
        confirmation.confirmationId,
      );
      debugConfirmation = null;
      await refreshSessions();
      await openSession(debug.id);
    } catch (error) {
      reportRelayError(error, 'DEBUG_START_FAILED');
      void refreshSessionLists();
      throw error;
    }
  }

  function openDebugTrace(session: RelaySession, trigger: HTMLButtonElement): void {
    debugTraceTrigger = trigger;
    debugTraceSession = session;
  }

  function closeDebugTrace(): void {
    debugTraceSession = null;
    queueMicrotask(() => debugTraceTrigger?.focus());
  }

  async function refreshSessions(initial = false) {
    const epoch = ++sessionListEpoch;
    const revision = sessionRosterRevision;
    sessionListAbort?.abort();
    const abort = new AbortController();
    sessionListAbort = abort;
    try {
      const next = await relay.listSessions(abort.signal);
      if (epoch !== sessionListEpoch || abort.signal.aborted) return;
      if (initial && (rosterLoaded || revision !== sessionRosterRevision)) return;
      sessions = sessionForgetting.reconcile(next).map(withSessionPlan);
      rosterLoaded = true;
      sessionRosterRevision += 1;
      const active = observedSessions(
        sessions.filter((session) => ['ready', 'turnActive'].includes(session.state)),
      );
      // Activity owns getSession reconciliation. Bootstrap seeds the shared
      // projection only; a late list can never replace sequenced authority.
      activityController.bootstrap(active, sessionId);
      autopilotController.bootstrap(active);
    } catch (error) {
      if (abort.signal.aborted || isAbortError(error)) return;
      throw error;
    } finally {
      if (sessionListAbort === abort) sessionListAbort = null;
    }
  }

  async function toggleAutopilot(id: string, action: AutopilotAction): Promise<void> {
    if (sessionForgetting.isBusy(id)) return;
    await autopilotController.toggle(id, action);
    if (
      (action === 'link' || action === 'linkAndResume') &&
      id === sessionId &&
      !autopilotState.errors.has(id)
    ) {
      const status = autopilotState.snapshots.get(id)?.goalStatus;
      if (status && ['active', 'paused', 'blocked'].includes(status))
        toastQueue.enqueue({
          kind: 'info',
          message: autopilotState.attention.has(id)
            ? 'Goal linked. Review the attention request and choose Resume when ready.'
            : status === 'active'
              ? 'Goal linked and active.'
              : `Goal linked and ${status}. Use /goal resume when ready.`,
        });
    }
    if (id === sessionId) void refreshSessions().catch(() => {});
  }
  async function recoverAutopilot(id: string): Promise<void> {
    await toggleAutopilot(id, true);
    await tick();
    if (id === sessionId)
      document.getElementById(`chat-autopilot-${id}-button`)?.focus({ preventScroll: true });
  }
  async function resolveAutopilotAttention(
    id: string,
    action: 'resume' | 'disableAutopilot',
    guidance?: string,
  ): Promise<void> {
    if (sessionForgetting.isBusy(id)) return;
    if (action === 'resume' && autopilotState.snapshots.get(id)?.goalStatus === 'conflict') {
      // Keep the request and its guidance intact until the goal is connected.
      if (id === sessionId && chatGoalControl) chatGoalControl.confirmGoalLink();
      else document.getElementById(`session-autopilot-${id}-button`)?.click();
      return;
    }
    await autopilotController.resolve(id, action, guidance);
    if (id === sessionId) void refreshSessions().catch(() => {});
  }

  function refreshRecentSessions(force = false): Promise<void> {
    if (recentListRequest && !force) return recentListRequest;
    if (recentListState === 'error') recentListState = 'loading';
    const request = relay
      .listRecentSessions()
      .then(
        (next) => {
          if (recentListRequest !== request) return;
          recentSessions = next;
          recentListState = 'ready';
        },
        () => {
          if (recentListRequest !== request) return;
          if (recentListState !== 'ready') recentListState = 'error';
          toastQueue.enqueue({
            kind: 'warning',
            code: 'RECENT_SESSIONS_READ_FAILED',
            message: 'Recent sessions could not be refreshed.',
          });
        },
      )
      .finally(() => {
        if (recentListRequest === request) recentListRequest = null;
      });
    recentListRequest = request;
    return request;
  }

  async function refreshSessionLists(afterMutation = false) {
    try {
      await Promise.all([refreshSessions(), refreshRecentSessions(afterMutation)]);
    } catch (error) {
      shellStatus = reportRelayError(error, 'SESSION_REFRESH_FAILED');
    }
  }

  async function openSession(id: string) {
    if (sessionForgetting.isBusy(id)) return;
    // History is read-only. The relay checks workspace ownership when a turn starts.
    shellStatus = 'Opening session…';
    const opening = sessionPresentation.beginOpen(id);
    try {
      sessionId = id;
      writerFeedback = null;
      retryOperationId = null;
      planController.select(id);
      void checkSigningRefresh(id);
      void sessionCache.saveSelectedSession(id);
      chatController.select(id);
      activityController.select(id);
      enterChatContext();
      const envelope = await sessionCache.readDraftEnvelope(id);
      if (opening.isCurrent() && sessionId === id) {
        message = envelope.text;
        draftRevision = envelope.revision;
        restorePendingDrafts(id, envelope.pending);
      }
    } catch (error) {
      shellStatus = reportRelayError(error, 'SESSION_HISTORY_READ_FAILED');
    } finally {
      opening.finish();
    }
  }

  async function openRecentSession(recent: RecentSession) {
    shellStatus = 'Opening recent session…';
    try {
      const session = await relay.openRecentSession(
        recent.id,
        recent.cwd,
        recent.provider ?? 'codex',
      );
      if (!sessions.some((item) => item.id === session.id)) {
        sessions = [...sessions, session];
        sessionRosterRevision += 1;
      }
      void refreshSessionLists(true);
      await openSession(session.id);
    } catch (error) {
      shellStatus = reportRelayError(error, 'SESSION_HISTORY_READ_FAILED');
    }
  }

  async function closeSession(id: string) {
    if (sessionForgetting.isBusy(id)) return;
    shellStatus = 'Closing session…';
    try {
      await relay.releaseSession(id);
      if (sessionId === id) {
        sessionPresentation.invalidate();
        sessionId = null;
        tab = 'sessions';
        void sessionCache.saveSelectedSession(null);
        chatController.select(null);
        activityController.select(null);
        planController.select(null);
      }
      await refreshSessionLists(true);
      shellStatus = 'Session closed.';
    } catch (error) {
      shellStatus = reportRelayError(error, 'SESSION_CLOSE_FAILED');
    }
  }

  async function saveSessionDefaults() {
    savingSessionDefaults = true;
    try {
      const response = await authorizedFetch('/api/session-defaults', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: sessionWorkspaceId,
          skillProfile: profileManager.selected,
          provider: activeSessionProvider,
          model: selectedSessionModel,
          reasoningEffort: sessionReasoningEffort,
          sandbox,
          approvalPolicy,
        }),
      });
      if (!response.ok) throw new Error('SESSION_DEFAULTS_SAVE_FAILED');
      shellStatus = 'Session defaults saved.';
      toastQueue.enqueue({ kind: 'success', message: 'Session defaults saved.' });
    } catch (error) {
      reportRelayError(error, 'SESSION_DEFAULTS_SAVE_FAILED');
    } finally {
      savingSessionDefaults = false;
    }
  }

  async function forgetSession(id: string, keepFilesFor?: string) {
    const forgottenSession = sessions.find((session) => session.id === id);
    if (forgottenSession) await sessionForgetting.forget(forgottenSession, keepFilesFor);
  }

  async function copyResumeCommand(command: string) {
    if (await copyText(command)) {
      shellStatus = 'Resume command copied.';
      toastQueue.enqueue({ kind: 'success', message: shellStatus });
    } else {
      shellStatus = reportRelayError(new Error('SESSION_COPY_FAILED'), 'SESSION_COPY_FAILED');
    }
  }

  async function selectSessionModel(model: string): Promise<void> {
    if (!sessionId || sessionForgetting.isBusy(sessionId) || chatView?.activeTurnId) return;
    try {
      const updated = await relay.selectModel(sessionId, model);
      sessions = sessions.map((session) =>
        session.id === updated.id ? { ...session, ...updated } : session,
      );
      message = '';
      shellStatus = `Model changed to ${model}; it applies to the next turn.`;
    } catch (error) {
      shellStatus = `Could not change model: ${errorMessage(error)}`;
    }
  }

  function runGoalCommand(id: string, action: string) {
    const snapshot = autopilotState.snapshots.get(id);
    const status = snapshot?.goalStatus;
    if (!status || !snapshot.goalPlan || !chatGoalControl) {
      toastQueue.enqueue({
        kind: 'warning',
        message: 'Select a Codex session with an attached plan goal.',
      });
      return;
    }
    if (autopilotState.pending.has(id)) {
      toastQueue.enqueue({ kind: 'info', message: 'A plan goal update is in progress.' });
      return;
    }
    if (!['status', 'link', 'resume', 'pause'].includes(action)) {
      toastQueue.enqueue({
        kind: 'warning',
        message: 'Unknown goal command. Use /goal status, /goal link, /goal resume or /goal pause.',
      });
      return;
    }
    updateDraft('');
    if (status === 'conflict' && (action === 'link' || action === 'resume')) {
      chatGoalControl.confirmGoalLink();
    } else if (action === 'resume' && autopilotState.attention.has(id)) {
      toastQueue.enqueue({
        kind: 'info',
        message: 'Review the attention request and choose Resume when ready.',
      });
    } else if (
      action === 'resume' &&
      ['off', 'unavailable', 'blocked', 'paused'].includes(status)
    ) {
      void toggleAutopilot(id, true);
    } else if (action === 'pause' && status === 'active') {
      void toggleAutopilot(id, false);
    } else {
      toastQueue.enqueue({
        kind: 'info',
        message: `Plan goal: ${status}. Use /goal link for a conflict, /goal resume to start or resume, or /goal pause to pause.`,
      });
    }
  }

  const signingPending = new Set<string>();
  const refreshMessage =
    'Shell Git settings changed. Mobile will refresh them at the next safe turn. Host commits already use the current settings.';
  async function checkSigningRefresh(id: string) {
    if (!signingRefreshEnabled) return;
    try {
      const state = await relay.sessionSigning(id, 'status');
      if (id === sessionId && state.refreshPending)
        toastQueue.enqueue({ kind: 'warning', message: refreshMessage });
    } catch {
      // Session history remains available offline. Explicit /sign reports errors.
    }
  }
  async function runSigningCommand(id: string, argument: string) {
    if (signingPending.has(id)) return;
    const command = signingCommand.safeParse(argument.trim().toLowerCase() || 'status');
    if (!command.success) return reportRelayError(null, 'INVALID_SIGNING_COMMAND');
    const revision = draftRevision;
    signingPending.add(id);
    try {
      const state = await relay.sessionSigning(id, command.data);
      if (id !== sessionId) return;
      if (revision === draftRevision) updateDraft('');
      const key = state.fingerprint ? `on (…${state.fingerprint.slice(-12)})` : 'off';
      if (state.refreshPending) toastQueue.enqueue({ kind: 'warning', message: refreshMessage });
      toastQueue.enqueue({
        kind: 'info',
        message: `Host signing ${key} for this session. ${state.inherited ? 'Using app settings.' : 'Session override.'}${state.appPublication ? ' GitHub app publication remains unsigned.' : ''}`,
      });
    } catch (error) {
      reportRelayError(error, 'GIT_SETTINGS_UNAVAILABLE');
    } finally {
      signingPending.delete(id);
    }
  }

  async function submitDraft(kind: 'send' | 'queue' | 'interrupt-send'): Promise<void> {
    if (
      !sessionId ||
      sessionForgetting.isBusy(sessionId) ||
      !message.trim() ||
      !chatController.canSubmit(kind)
    )
      return;
    const sign = message.trim().match(/^\/sign(?:\s+([\s\S]*))?$/i);
    if (sign) {
      await runSigningCommand(sessionId, sign[1] ?? '');
      return;
    }
    const goal = message.trim().match(/^\/goal(?:\s+([\s\S]*))?$/i);
    if (goal) {
      runGoalCommand(sessionId, goal[1]?.toLowerCase() ?? 'status');
      return;
    }
    const command = impeccableEnabled ? parseImpeccableCommand(message) : null;
    if (command && !command.action) {
      if (message.trim().toLowerCase() !== '/impeccable')
        reportRelayError(null, 'IMPECCABLE_ACTION_UNKNOWN');
      return;
    }
    const id = sessionId;
    const revision = draftRevision;
    const remoteLive = command?.action?.name === 'live' && previewEnabled;
    if (remoteLive) {
      if (openingImpeccable) return;
      openingImpeccable = true;
      try {
        if (!(await openPreview(true))) return;
      } finally {
        openingImpeccable = false;
      }
      if (id !== sessionId || revision !== draftRevision || !chatController.canSubmit(kind)) return;
    }
    const duplicate = [...pendingDraftSubmissions.values()].find(
      (entry) => entry.sessionId === sessionId && entry.revision === draftRevision,
    );
    if (duplicate) {
      if (duplicate.operationId === retryOperationId && duplicate.kind === kind) await retrySend();
      return;
    }
    const operationId = createIdempotencyKey();
    const text = command?.action
      ? impeccablePrompt(command.action, command.target, remoteLive)
      : message;
    const submitted = { sessionId, revision: draftRevision, text, operationId, kind };
    pendingDraftSubmissions.set(operationId, submitted);
    void sessionCache.addPendingDraftOperation(sessionId, submitted);
    if (kind === 'send') void chatController.send(submitted.text, operationId);
    else if (kind === 'queue') void chatController.queue(submitted.text, operationId);
    else void chatController.interruptAndSend(submitted.text, operationId);
  }

  const sendMessage = () => submitDraft('send');
  const queueMessage = () => submitDraft('queue');
  const interruptAndSendMessage = () => submitDraft('interrupt-send');

  async function consumeAcceptedDraft(submitted: PendingDraftSubmission): Promise<void> {
    // Acknowledgement can arrive after a session change. Tombstone that session only if
    // its stored revision is still the immutable submitted revision.
    const consumed = await sessionCache.consumeAcceptedDraft(
      submitted.sessionId,
      submitted.revision,
      submitted.operationId,
    );
    if (consumed) pendingDraftSubmissions.delete(submitted.operationId);
    if (consumed && submitted.sessionId === sessionId && submitted.revision === draftRevision) {
      if (retryOperationId === submitted.operationId) {
        retryOperationId = null;
        writerFeedback = null;
      }
      message = '';
      draftRevision = consumed.revision;
      revealChatPrompt();
    } else if (submitted.sessionId === sessionId && submitted.revision === draftRevision) {
      writerFeedback = null;
      retryOperationId = submitted.operationId;
      toastQueue.enqueue({
        kind: 'warning',
        code: `PROMPT_LOCAL_RECOVERY_${submitted.operationId}`,
        message:
          'The accepted prompt could not be saved locally. Keep this text until recovery completes. Retry is available.',
      });
    }
  }

  function restorePendingDrafts(
    restoredSessionId: string,
    pending: readonly PendingDraftOperation[] | undefined,
  ): void {
    for (const operation of pending ?? [])
      pendingDraftSubmissions.set(operation.operationId, {
        sessionId: restoredSessionId,
        ...operation,
      });
    // Older operations can still be acknowledged, but cannot own the visible draft.
    const current = pending?.find((operation) => operation.revision === draftRevision);
    if (restoredSessionId === sessionId && current) {
      writerFeedback = null;
      retryOperationId = current.operationId;
      toastQueue.enqueue({
        kind: 'warning',
        code: `PROMPT_RECOVERY_${retryOperationId}`,
        message:
          'A submitted prompt is being recovered. It will not be sent again automatically. Retry is available.',
      });
    }
  }

  async function retrySend(): Promise<void> {
    if (!retryOperationId) return;
    const recovered = pendingDraftSubmissions.get(retryOperationId);
    if (recovered && !chatController.canSubmit(recovered.kind)) {
      toastQueue.enqueue({
        kind: 'warning',
        message:
          'The turn has changed. Check the conversation and edit the draft to send it as a new message.',
      });
      return;
    }
    writerFeedback = null;
    if (!recovered) {
      await chatController.retryPrompt(retryOperationId);
      return;
    }
    if (recovered.kind === 'send') await chatController.send(recovered.text, recovered.operationId);
    else if (recovered.kind === 'queue')
      await chatController.queue(recovered.text, recovered.operationId);
    else await chatController.interruptAndSend(recovered.text, recovered.operationId);
  }

  async function interruptTurn() {
    await chatController.interrupt();
  }

  async function uploadChatFiles(files: File[]): Promise<void> {
    const workspaceId = selectedSession?.workspaceId;
    if (!workspaceId) {
      toastQueue.enqueue({
        kind: 'error',
        message: 'Select a session workspace before uploading.',
      });
      return;
    }
    for (const outcome of initialiseUploads(files)) {
      if (outcome.status === 'too-large') {
        toastQueue.enqueue({
          kind: 'error',
          message: `${outcome.file.name} exceeds the 100 MiB file limit.`,
        });
        continue;
      }
      try {
        const directory = /\.org$/i.test(outcome.file.name) ? '.gestalt' : '';
        const result = await relay.uploadWorkspaceFile(
          workspaceId,
          { directory, filename: outcome.file.name, conflict: 'keep-both', file: outcome.file },
          createIdempotencyKey(),
        );
        toastQueue.enqueue({
          kind: 'success',
          message: directory
            ? `Uploaded ${result.path}.`
            : `Uploaded ${result.path} to workspace root.`,
        });
        scheduleFileBrowserGitRefresh();
      } catch (error) {
        reportRelayError(error, 'WORKSPACE_FILES_UPLOAD_FAILED');
      }
    }
  }

  function reconcileVisibleHistory(): void {
    if (tab === 'chat' && sessionId) chatController.refresh();
  }

  function selectTab(next: Tab): void {
    if (detachedSessionId) return;
    if (next === 'chat' && !chatEnabled) return;
    const changedTab = tab !== next;
    if (changedTab) sessionPresentation.invalidate();
    tab = next;
    scrollTabIntoInitialPosition(next);
    if (next === 'chat') {
      reconcileVisibleHistory();
      if (changedTab) focusChatPrompt();
    }
    if (next === 'git') restoreGitSelection();
    if (next === 'plan') {
      if (!changedTab) refreshPlanSurface();
      else if (sessionId) planController.refresh(sessionId);
    }
    if (next === 'sessions') {
      void profileManager.close(false);
      void refreshSessionLists();
      if (sessionId) planController.refresh(sessionId);
    }
  }

  $effect(() => {
    const workspaceId = plansWorkspaceId;
    if (tab !== 'plan' || detachedSessionId) return;
    untrack(() => loadPlansCatalog(workspaceId));
  });

  let externalRefreshQueued = false;

  function queueVisibleExternalRefresh(): void {
    if (document.visibilityState !== 'visible' || externalRefreshQueued) return;
    externalRefreshQueued = true;
    queueMicrotask(() => {
      externalRefreshQueued = false;
      if (document.visibilityState !== 'visible') return;
      if (tab === 'git' && gitWorkspaceId) void gitController.refresh();
      if (tab === 'sessions' || showChatSidebars) {
        void refreshSessionLists();
        if (sessionId) planController.refresh(sessionId);
      }
    });
  }

  function focusNavigationTab(next: Tab): void {
    navigationFocus = next;
    queueMicrotask(() => (navigationFocus = null));
  }

  let swipeStart: Readonly<{ pointerId: number; x: number; y: number }> | null = null;

  function isInteractiveTarget(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      target.closest(
        'button, input, textarea, select, a, summary, [contenteditable], .configuration-dialog',
      ) !== null
    );
  }

  function beginTabSwipe(event: PointerEvent): void {
    if (event.pointerType !== 'touch' || isInteractiveTarget(event.target)) return;
    swipeStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function completeTabSwipe(event: PointerEvent): void {
    if (!swipeStart || event.pointerId !== swipeStart.pointerId) return;
    const start = swipeStart;
    swipeStart = null;
    const horizontal = event.clientX - start.x;
    const vertical = event.clientY - start.y;
    if (Math.abs(horizontal) < 48 || Math.abs(horizontal) <= Math.abs(vertical)) return;
    selectTab(nextTab(tab, horizontal < 0 ? 1 : -1, { chatEnabled }));
  }

  function cancelTabSwipe(event: PointerEvent): void {
    if (swipeStart?.pointerId === event.pointerId) swipeStart = null;
  }

  function loadPlansCatalog(workspaceId = plansWorkspaceId): void {
    if (plansCatalogRequest && plansCatalogRequestWorkspace === workspaceId) return;
    plansCatalogRequest?.abort();
    if (!workspaceId) {
      plansCatalog = { kind: 'no-workspace' };
      return;
    }
    const request = new AbortController();
    plansCatalogRequest = request;
    plansCatalogRequestWorkspace = workspaceId;
    const generation = ++plansCatalogGeneration;
    plansCatalog =
      plansCatalogCache?.workspaceId === workspaceId
        ? { ...plansCatalogCache, refreshing: true }
        : { kind: 'loading', workspaceId };
    void relay
      .listWorkspacePlans(workspaceId, request.signal)
      .then((entries) => {
        if (generation !== plansCatalogGeneration || request.signal.aborted) return;
        plansCatalogCache = { kind: 'ready', workspaceId, entries };
        plansCatalog = plansCatalogCache;
      })
      .catch((error: unknown) => {
        if (generation !== plansCatalogGeneration || request.signal.aborted) return;
        if (!planOverlayOpen && !livePlanState)
          toastQueue.enqueue({
            kind: 'error',
            code: 'WORKSPACE_PLANS_READ_FAILED',
            message: 'Workspace Org files could not be listed. Try opening the Plan tab again.',
          });
        plansCatalog =
          plansCatalogCache?.workspaceId === workspaceId
            ? plansCatalogCache
            : {
                kind: 'error',
                workspaceId,
                error: error instanceof Error ? error.message : 'Could not load workspace plans.',
              };
      })
      .finally(() => {
        if (plansCatalogRequest === request) plansCatalogRequest = null;
      });
  }

  function openWorkspacePlan(planName: string, sessionRelative = false, refresh = false): void {
    const workspaceId = sessionRelative ? selectedSession?.workspaceId : plansWorkspaceId;
    if (!workspaceId) return;
    if (!refresh) {
      sessionPresentation.invalidate();
      if (tab === 'plan' && !sessionRelative) hideLivePlan = true;
      passivePlan = null;
      passivePlanName = planName;
      showPlanOverlay();
    }
    if (sessionPlanViewer) sessionPlanController.select(null);
    passivePlanRequest?.abort();
    const request = new AbortController();
    passivePlanRequest = request;
    const generation = ++passivePlanGeneration;
    passivePlanSessionRelative = sessionRelative;
    const opened =
      sessionRelative && sessionId
        ? relay.openSessionPlan(sessionId, planName)
        : relay.getWorkspacePlan(workspaceId, planName, request.signal);
    void opened
      .then((plan) => {
        if (generation !== passivePlanGeneration || request.signal.aborted) return;
        passivePlan = plan;
        passivePlanName = planName;
      })
      .catch(() => {
        if (generation !== passivePlanGeneration || request.signal.aborted) return;
        if (!passivePlan) resetPlanOverlay();
        toastQueue.enqueue({
          kind: 'error',
          code: `WORKSPACE_PLAN_OPEN_${planName}`,
          message: 'This Org file could not be opened. Check that it is readable and try again.',
        });
      })
      .finally(() => {
        if (passivePlanRequest === request) passivePlanRequest = null;
      });
  }

  function openLinkedOrgPlan(href: string): void {
    const workspaceId = selectedSession?.workspaceId;
    const workspacePath = plansWorkspacePath;
    const planName = workspacePath ? workspacePlanNameFromHref(href, workspacePath) : null;
    if (!workspaceId || !planName) {
      toastQueue.enqueue({
        kind: 'error',
        code: 'ORG_LINK_OUTSIDE_WORKSPACE',
        message: 'This Org file is not inside the selected workspace and cannot be opened.',
      });
      return;
    }

    openWorkspacePlan(planName, true);
  }

  function closePlanViewer(): void {
    sessionPresentation.invalidate();
    hideLivePlan = true;
    loadPlansCatalog();
  }

  function resetPlanOverlay(): void {
    planOverlayOrigin = null;
    if (sessionPlanViewer) sessionPlanController.select(null);
    passivePlanRequest?.abort();
    passivePlanRequest = null;
    ++passivePlanGeneration;
    passivePlan = null;
    passivePlanName = null;
  }

  function showPlanOverlay(): void {
    const trigger = document.activeElement;
    planOverlayOrigin ??= {
      trigger: trigger instanceof HTMLElement ? trigger : null,
      left: window.scrollX,
      top: window.scrollY,
    };
  }

  function closePlanOverlay(): void {
    const origin = planOverlayOrigin;
    sessionPresentation.invalidate();
    resetPlanOverlay();
    void tick().then(() => {
      if (planOverlayOpen || !origin?.trigger?.isConnected) return;
      origin.trigger.focus({ preventScroll: true });
      window.scrollTo({ left: origin.left, top: origin.top, behavior: 'instant' });
    });
    if (tab === 'plan') loadPlansCatalog();
  }

  function openSelectedPlan(): void {
    if (sessionId) openSessionPlanViewer(sessionId);
  }

  function openSessionPlanViewer(id: string): void {
    if (!hasAssignedOrgPlan(sessions.find((session) => session.id === id))) return;
    sessionPresentation.invalidate();
    passivePlanRequest?.abort();
    ++passivePlanGeneration;
    passivePlan = null;
    passivePlanName = null;
    sessionPlanController.select(id);
    showPlanOverlay();
  }

  function refreshPlanSurface(): void {
    if (sessionPlanViewer?.sessionId) sessionPlanController.refresh(sessionPlanViewer.sessionId);
    if (sessionId) planController.refresh(sessionId);
    if (passivePlanName) openWorkspacePlan(passivePlanName, passivePlanSessionRelative, true);
    loadPlansCatalog();
  }

  async function archiveWorkspacePlan(planName: string): Promise<void> {
    const workspaceId = plansWorkspaceId;
    if (!workspaceId || archivingPlans.includes(planName)) return;
    archivingPlans = [...archivingPlans, planName];
    try {
      await relay.archiveWorkspacePlan(workspaceId, planName);
      if (plansCatalogCache?.workspaceId === workspaceId) {
        plansCatalogRequest?.abort();
        plansCatalogRequest = null;
        plansCatalogCache = {
          ...plansCatalogCache,
          entries: plansCatalogCache.entries.map((entry) =>
            entry.planName === planName ? { ...entry, archived: true } : entry,
          ),
        };
        plansCatalog = plansCatalogCache;
        loadPlansCatalog(workspaceId);
      }
      toastQueue.enqueue({ kind: 'success', message: 'Plan archived.' });
    } catch {
      toastQueue.enqueue({
        kind: 'error',
        code: 'PLAN_ARCHIVE_FAILED',
        message: 'The plan could not be archived. Check that it is writable and try again.',
      });
    } finally {
      archivingPlans = archivingPlans.filter((name) => name !== planName);
    }
  }

  async function openProfileManager(): Promise<void> {
    const workspaceId = sessionWorkspaceId || workspaceTree[0]?.id || '';
    const profile = codexProfiles.find((item) => item.state === 'ok')?.name ?? '';
    if (!workspaceId || !profile) {
      shellStatus =
        'Choose a workspace and available Codex profile before managing skill profiles.';
      toastQueue.enqueue({
        kind: 'error',
        code: 'SKILL_PROFILE_OPERATION_FAILED',
        message: shellStatus,
      });
      return;
    }
    await profileManager.open(workspaceId, profile);
  }

  function focusOnAttach(element: HTMLElement): void {
    queueMicrotask(() => element.focus());
  }

  function scrollTabIntoInitialPosition(target: Tab): void {
    requestAnimationFrame(() => {
      if (tab !== target) return;
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
  }

  function revealChatPrompt(): void {
    scrollTabIntoInitialPosition('chat');
  }

  function focusChatPrompt(): void {
    // Avoid summoning a virtual keyboard when opening Chat to read.
    if (!window.matchMedia?.('(pointer: fine) and (hover: hover)').matches) return;
    void tick().then(() => {
      if (tab === 'chat') document.getElementById('message')?.focus({ preventScroll: true });
    });
  }

  function restoreGitSelection(): void {
    const node = findTreeNode(workspaceTree, sessionWorkspaceId);
    if (node && node.id === gitWorkspaceId) {
      void gitController.refresh();
      return;
    }
    inspectedRepositoryId = null;
    gitController.select(node?.id ?? null);
    pushConfirmationOpen = false;
  }

  function selectGitWorkspace(node: WorkspaceOption): void {
    sessionWorkspaceId = node.id;
    inspectedRepositoryId = node.isGitRepository ? node.id : null;
    gitController.select(node.id);
    pushConfirmationOpen = false;
  }

  async function checkPlanFileReferences(
    paths: string[],
    signal: AbortSignal,
    overlay: boolean,
  ): Promise<string[]> {
    const sessionRelative = !overlay || !passivePlanName || passivePlanSessionRelative;
    const workspaceId =
      overlay && sessionPlanViewer
        ? sessionPlanOwner?.workspaceId
        : sessionRelative
          ? selectedSession?.workspaceId
          : plansWorkspaceId;
    const planName = passivePlanName ?? '';
    if (!workspaceId) return [];
    const resolve = (path: string) => (sessionRelative ? path : planFileReference(planName, path));
    const existing = new Set<string>();
    try {
      for (let index = 0; index < paths.length; index += 64) {
        if (signal.aborted) return [];
        const result = await relay.checkWorkspaceFileReferences(
          workspaceId,
          paths.slice(index, index + 64).map(resolve),
          signal,
        );
        result.paths.forEach((path) => existing.add(path));
      }
      return paths.filter((path) => existing.has(resolve(path)));
    } catch (error) {
      if (!signal.aborted) reportRelayError(error, 'WORKSPACE_FILES_READ_FAILED');
      return [];
    }
  }

  function openPlanFileReference(path: string, overlay: boolean): void {
    const sessionRelative = !overlay || !passivePlanName || passivePlanSessionRelative;
    const workspaceId =
      overlay && sessionPlanViewer
        ? sessionPlanOwner?.workspaceId
        : sessionRelative
          ? selectedSession?.workspaceId
          : plansWorkspaceId;
    if (!workspaceId) return;
    fileViewerTarget = {
      workspaceId,
      path: sessionRelative ? path : planFileReference(passivePlanName ?? '', path),
    };
  }

  function openFileBrowser(trigger: HTMLButtonElement): void {
    const selected = gitWorkspaceId ? findTreeNode(workspaceTree, gitWorkspaceId) : null;
    if (!selected) return;
    fileBrowserRoot = selected;
    fileBrowserTrigger = trigger;
  }

  async function closeFileBrowser(): Promise<void> {
    fileBrowserRoot = null;
    await tick();
    fileBrowserTrigger?.focus({ preventScroll: true });
  }

  function scheduleFileBrowserGitRefresh(): void {
    if (fileBrowserGitRefreshScheduled) return;
    fileBrowserGitRefreshScheduled = true;
    queueMicrotask(() => {
      fileBrowserGitRefreshScheduled = false;
      if (gitWorkspaceId) void gitController.refresh();
    });
  }

  async function pullGit() {
    const workspaceId = gitWorkspaceId;
    if (!workspaceId || !findTreeNode(workspaceTree, workspaceId)?.isGitRepository) return;
    refreshRequestKey ??= createIdempotencyKey();
    await gitController.pull(refreshRequestKey);
    if (!gitState.error) refreshRequestKey = null;
  }

  async function cloneGitRepository(address: string) {
    if (gitCloning) return;
    const destination = gitWorkspaceId ? findTreeNode(workspaceTree, gitWorkspaceId) : undefined;
    if (!destination || destination.isGitRepository) {
      gitCloneStatus = null;
      toastQueue.enqueue({
        kind: 'error',
        code: 'INVALID_CLONE_DESTINATION',
        message: 'Select a non-repository folder before cloning.',
      });
      return;
    }
    const workspaceId = destination.id;
    gitCloning = true;
    gitCloneStatus = null;
    try {
      await relay.cloneGitRepository(workspaceId, address);
      const bootstrap = await loadBootstrap(authorizedFetch);
      const postClone = selectAfterClone(
        workspaceTree,
        bootstrap.workspaces,
        workspaceId,
        address,
        gitExpandedIds,
      );
      sessionWorkspaceId =
        refreshSelection(
          sessionWorkspaceId || null,
          workspaceTree,
          bootstrap.workspaces,
          treeNodePolicies.sessionBase,
        ) ?? '';
      workspaceTree = bootstrap.workspaces;
      sessionWorkspaceId = postClone.selectedId ?? sessionWorkspaceId;
      inspectedRepositoryId = postClone.selectedId;
      gitController.select(postClone.selectedId);
      gitExpandedIds = postClone.expandedIds;
      gitCloneStatus = 'Repository cloned into the selected workspace.';
      toastQueue.enqueue({ kind: 'success', message: 'Repository cloned.' });
    } catch (error) {
      reportRelayError(error, 'GIT_CLONE_FAILED');
    } finally {
      gitCloning = false;
    }
  }

  async function checkoutGitBranch(branch: string) {
    const workspaceId = gitWorkspaceId;
    if (!workspaceId) return;
    await gitController.checkout(branch);
  }

  async function pushGit() {
    const workspaceId = gitWorkspaceId;
    if (!workspaceId || gitPushing) return;
    gitPushing = true;
    pushRequestKey ??= createIdempotencyKey();
    try {
      await relay.pushGit(workspaceId, pushRequestKey);
      pushConfirmationOpen = false;
      await gitController.refresh();
      pushRequestKey = null;
    } catch (error) {
      reportRelayError(error, 'GIT_PUSH_FAILED');
    } finally {
      gitPushing = false;
    }
  }

  async function resolveInteraction(requestId: string, decision: 'accept' | 'decline') {
    await chatController.respond(requestId, { decision });
  }

  async function resolveUserInput(interaction: {
    requestId: string;
    kind: string;
    payload: unknown;
  }) {
    const quiz =
      interaction.kind === 'quiz'
        ? parseQuiz(interaction.payload)
        : mapNativeUserInputToQuiz(interaction.payload);
    if (!quiz) return;
    const answers = quiz.questions.map((question) => ({
      id: question.id,
      answer: userInputAnswers[`${interaction.requestId}:${question.id}`] ?? '',
    }));
    const submitted = quiz.questions.map((question, index) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      answer: answers[index]?.answer ?? '',
    }));
    submittedQuizAnswers = {
      ...submittedQuizAnswers,
      [interaction.requestId]: submitted,
    };
    const response =
      interaction.kind === 'quiz' ? toQuizToolResponse(answers) : toUserInputResponse(answers);
    try {
      const promptOperationId = `quiz-answer:${interaction.requestId}`;
      const prompt = chatView?.prompts.find(
        (candidate) => candidate.operationId === promptOperationId,
      );
      if (!prompt || prompt.state === 'failed') {
        const answerPrompt = formatQuizAnswerPrompt(submitted);
        if (chatView?.activeTurnId) await chatController.queue(answerPrompt, promptOperationId);
        else await chatController.send(answerPrompt, promptOperationId);
      }
      const deliveredPrompt = chatController.view.prompts.find(
        (candidate) => candidate.operationId === promptOperationId,
      );
      if (interaction.kind === 'quiz' && (!deliveredPrompt || deliveredPrompt.state === 'failed'))
        return;
      await chatController.respond(interaction.requestId, response);
    } catch {
      shellStatus = 'Could not send quiz answers. Please try again.';
    }
  }

  async function resolvePermissions(interaction: { requestId: string; payload: unknown }) {
    const response = toPermissionApprovalResponse(interaction.payload);
    if (!response) {
      shellStatus = 'Codex sent an invalid permission request.';
      return;
    }
    await chatController.respond(interaction.requestId, response);
  }

  function retryInteraction(interaction: { requestId: string; kind: string; payload: unknown }) {
    if (interaction.kind === 'quiz' || interaction.kind === 'userInput') {
      void resolveUserInput(interaction);
    } else if (interaction.kind === 'permissionsApproval') {
      void resolvePermissions(interaction);
    } else {
      void chatController.retryInteraction(interaction.requestId);
    }
  }

  function setUserInputAnswer(requestId: string, questionId: string, answer: string) {
    userInputAnswers[`${requestId}:${questionId}`] = answer;
  }

  function updateDraft(value: string) {
    if (retryOperationId && pendingDraftSubmissions.has(retryOperationId)) {
      retryOperationId = null;
      writerFeedback = null;
    }
    message = value;
    draftRevision += 1;
    const currentSessionId = sessionId;
    if (currentSessionId)
      void sessionCache.replaceDraftText(currentSessionId, value, draftRevision);
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown relay error.';
  }

  function reportRelayError(
    error: unknown,
    fallbackCode: RelayFeedbackCode,
    deduplicate = true,
  ): string {
    const { code, ...feedback } = relayFeedback(error, fallbackCode);
    toastQueue.enqueue({ kind: 'error', ...feedback, ...(deduplicate ? { code } : {}) });
    return feedback.message;
  }

  function reportChatCopy(copied: boolean, subject: 'code' | 'answer' = 'code'): void {
    const label = subject === 'answer' ? 'Answer' : 'Code';
    toastQueue.enqueue(
      copied
        ? { kind: 'success', message: `${label} copied.` }
        : {
            kind: 'error',
            message: `${label} could not be copied. Select it and copy it manually.`,
          },
    );
  }

  function isAbortError(error: unknown): boolean {
    return error instanceof DOMException
      ? error.name === 'AbortError'
      : error instanceof Error && error.name === 'AbortError';
  }

  function handleChatMetadataEvent(event: ProjectionEvent): void {
    const selectedId = sessionId;
    if (!selectedId) return;
    if (event.type === 'session.forget.updated') {
      sessionForgetting.observe(selectedId, event.payload);
      return;
    }
    if (event.type === 'agent.activity.updated') {
      return;
    }
    if (event.type === 'session.status.updated') {
      const status = event.payload;
      if (!isSessionStatus(status)) return;
      const selected = sessions.find((item) => item.id === selectedId);
      if (
        selected?.state === 'stopped' &&
        selected.sessionStatus?.reason !== 'processExited' &&
        status.reason === 'processExited'
      )
        toastQueue.enqueue({
          kind: 'warning',
          code: 'SESSION_RUNTIME_DISCONNECTED',
          message: 'The session was interrupted. Open it from Saved sessions to continue.',
        });
      sessions = sessions.map((item) =>
        item.id === selectedId ? { ...item, sessionStatus: status } : item,
      );
      return;
    }
    if (
      event.type === 'session.updated' &&
      typeof event.payload === 'object' &&
      event.payload !== null
    ) {
      const updated = event.payload as RelaySession;
      if (updated.id === selectedId)
        sessions = sessions.map((item) =>
          item.id === selectedId ? { ...item, ...updated } : item,
        );
      return;
    }
    if (event.type !== 'plan.updated' && event.type !== 'plan.closed') return;
    const previous = planState;
    planController.applyEvent(selectedId, event);
    sessionPlanController.applyEvent(selectedId, event);
    // applyEvent publishes synchronously only when its session/sequence fences
    // accept the event. Never reapply a rejected replay outside that authority.
    if (event.type === 'plan.closed' && planState !== previous) {
      rememberSessionPlan(selectedId, undefined, true);
    }
  }
</script>

{#snippet planSurface(overlay: boolean)}
  {@const closeLabel =
    tab === 'chat'
      ? 'Close plan and return to chat'
      : tab === 'sessions'
        ? 'Close plan and return to sessions'
        : 'Close plan and return to list'}
  <PlansView
    catalog={plansCatalog}
    state={overlay ? overlayPlanState : livePlanState}
    closeLabel={overlay ? closeLabel : undefined}
    executeReference={overlay && sessionPlanViewer?.sessionId
      ? { kind: 'retained-session', sessionId: sessionPlanViewer.sessionId }
      : overlay && passivePlanName
        ? passivePlanSessionRelative && sessionId
          ? { kind: 'session', sessionId, planName: passivePlanName }
          : plansWorkspaceId
            ? { kind: 'workspace', workspaceId: plansWorkspaceId, planName: passivePlanName }
            : undefined
        : sessionId
          ? { kind: 'retained-session', sessionId }
          : undefined}
    executeTransport={detachedSessionId ? undefined : relay}
    downloadTransport={relay}
    ondownloaderror={(message) => toastQueue.enqueue({ kind: 'error', message })}
    onexecuteerror={(message) => toastQueue.enqueue({ kind: 'error', message })}
    onexecuteresult={(result) => void acceptPlanLaunch(result)}
    sourcePath={overlay && sessionPlanViewer
      ? sessionPlanOwner?.lastOrgPlan?.path
      : overlay && passivePlan
        ? undefined
        : selectedSession?.lastOrgPlan?.path}
    oncopyresult={(copied) =>
      toastQueue.enqueue(
        copied
          ? { kind: 'success', message: 'Org file path copied.' }
          : {
              kind: 'error',
              message: 'Org file path could not be copied. Select it and copy it manually.',
            },
      )}
    onopen={openWorkspacePlan}
    onarchive={archiveWorkspacePlan}
    {archivingPlans}
    onclose={overlay ? closePlanOverlay : closePlanViewer}
    onreference={(path) => openPlanFileReference(path, overlay)}
    checkreferences={(paths, signal) => checkPlanFileReferences(paths, signal, overlay)}
  />
{/snippet}

{#snippet sessionSurface(rosterOnly: boolean = false)}
  <SessionsView
    {rosterOnly}
    allowanceFetcher={authorizedFetch}
    accountFetcher={authorizedFetch}
    {accountStatusReader}
    onaccounterror={() => reportRelayError({ code: 'ACCOUNT_UNAVAILABLE' }, 'ACCOUNT_UNAVAILABLE')}
    {independentSourceId}
    onindependent={(id) => {
      independentSourceId = id;
      selectTab('sessions');
    }}
    {useWhenOver}
    {savingAutoReset}
    onautoreset={(enabled) => void saveCodexAutoReset(enabled)}
    onallowanceerror={() =>
      toastQueue.enqueue({
        kind: 'warning',
        message: 'Could not refresh Codex allowance. Retrying automatically.',
      })}
    {sessions}
    rosterState={rosterLoaded
      ? 'ready'
      : bootstrapRosterPending || sessionListAbort
        ? 'loading'
        : 'error'}
    {recentListState}
    {forgettingStates}
    {recentSessions}
    selectedSessionId={sessionId}
    {activitySnapshots}
    autopilotSnapshots={autopilotState.snapshots}
    autopilotPending={autopilotState.pending}
    autopilotAttention={autopilotState.attention}
    {workspaceTree}
    workspaceId={sessionWorkspaceId}
    expandedIds={sessionExpandedIds}
    {sandbox}
    {approvalPolicy}
    models={sessionModels[activeSessionProvider]}
    selectedModel={selectedSessionModel}
    reasoningEffort={sessionReasoningEffort}
    onreasoningchange={(value) => (sessionReasoningEffort = value)}
    modelsLoading={loadingSessionModels}
    onrefreshmodels={() => void refreshSessionModels(activeSessionProvider)}
    skillProfiles={profileManager.profiles}
    selectedSkillProfile={profileManager.selected}
    skillProfileError={profileManager.error}
    startingSession={startingSession || preparingReplacement}
    {replacingSession}
    {workspaceConflictSessionId}
    replacementSource={sessionReplacement?.source}
    oncancelreplacement={() => (sessionReplacement = null)}
    onconfirmreplacement={() => void confirmSessionReplacement()}
    {openingSessionId}
    savingDefaults={savingSessionDefaults}
    bind:advancedExpanded={sessionAdvancedExpanded}
    onsavedefaults={() => void saveSessionDefaults()}
    onworkspacechange={(value) => {
      sessionWorkspaceId = value;
      workspaceConflictSessionId = undefined;
    }}
    onexpandedchange={(value) => (sessionExpandedIds = value)}
    onsandboxchange={(value) => (sandbox = value)}
    onapprovalpolicychange={(value) => (approvalPolicy = value)}
    onmodelchange={(value) => (selectedSessionModel = value)}
    onskillprofilechange={(value) => (profileManager.selected = value)}
    onmanageprofiles={() => void openProfileManager()}
    onopen={openSession}
    onselectopen={openSession}
    onplan={openSessionPlanViewer}
    onclose={(id) => void closeSession(id)}
    onautopilottoggle={toggleAutopilot}
    onactivityopen={(id) => void activityController.resync(id)}
    onautopilotresolve={resolveAutopilotAttention}
    onattentiondebug={(id, requestId, trigger) => void openDebug(requestId, id, trigger)}
    debugPending={debugLoading}
    onopenrecent={(session) => void openRecentSession(session)}
    onforget={forgetSession}
    oncopyresume={(command) => void copyResumeCommand(command)}
    onstart={(accounts) => void startSession(accounts)}
    ondebugtrace={(session, trigger) => void openDebugTrace(session, trigger)}
  />
{/snippet}

<IconTooltip />
<svelte:head>
  <title
    >{detachedSessionId && selectedSessionPath
      ? `Chat · ${selectedSessionPath} · Gestalt Mobile`
      : 'Gestalt Mobile'}</title
  >
</svelte:head>

<svelte:window onfocus={queueVisibleExternalRefresh} onresize={measureDesktopChat} />
<svelte:document onvisibilitychange={queueVisibleExternalRefresh} />

{#if activityEvidence === 'true'}
  <AgentActivityEvidence />
{:else if toastEvidence === 'error' || toastEvidence === 'stacked'}
  <ToastEvidence variant={toastEvidence} />
{:else if evidenceContext === 'sessions' || evidenceContext === 'git'}
  <main class="evidence-mode">
    <FilesystemTreeEvidence context={evidenceContext} />
  </main>
{:else}
  <main
    class="swipe-surface"
    class:wide-chat={showChatSidebars && !devicesOpen && !notificationsOpen}
    onpointerdown={beginTabSwipe}
    onpointerup={completeTabSwipe}
    onpointercancel={cancelTabSwipe}
  >
    {#if !devicesOpen && !notificationsOpen && !detachedSessionId}<AppHeader
        {theme}
        sessionPath={tab === 'chat'
          ? displayWorkspacePath(
              sessions.find((session) => session.id === sessionId)?.workspacePath ?? '',
            )
          : null}
        sessionModel={tab === 'chat' ? selectedSessionModelLabel : null}
        weeklyQuotaRemaining={weeklyQuotaRemainingValue}
        brandIconUrl={headerIconUrl}
        {componentVersions}
        retrieval={selectedSession && (selectedSession.provider ?? 'codex') === 'codex'
          ? retrievalStatus
          : undefined}
        {readinessLoading}
        onreadinessrefresh={() => void refreshToolReadiness()}
        onmenuchange={(open) => (headerMenuOpen = open)}
        onconfigurationchange={(open) => (configurationOpen = open)}
        configurationToastQueue={toastQueue}
        contextualActions={headerActions}
        {passkeyAuthEnabled}
        {onlock}
        ondevices={() => (devicesOpen = true)}
        onnotifications={() => (notificationsOpen = true)}
        onscratchpad={openScratchpad}
        oncleantmp={cleanTmp}
        {cleanTmpPending}
        onquit={quit}
        onupgrade={upgrade}
        onthemechange={setTheme}
        ondetach={tab === 'chat' && sessionId ? detachChat : undefined}
        oncopytocli={tab === 'chat' && selectedSession
          ? () => {
              if (selectedSession?.resumeCommand)
                void copyResumeCommand(selectedSession.resumeCommand);
            }
          : undefined}
        copyToCliAvailable={!!selectedSession?.resumeCommand}
      />{/if}
    {#if detachedSessionId}
      <header class="detached-chat-header">
        <div class="detached-chat-context">
          <span>Chat</span>
          <strong title={selectedSessionPath || detachedSessionId}
            >{selectedSessionPath || detachedSessionId}</strong
          >
        </div>
        {#if selectedSession?.model}
          <span class="detached-chat-model">{selectedSession.model}</span>
        {/if}
        {#if selectedSession && hasAssignedOrgPlan(selectedSession)}
          <AppControl
            compact
            icon="plan"
            label="Plan for this session"
            onclick={() => openSessionPlanViewer(selectedSession!.id)}
          />
        {/if}
      </header>
    {/if}
    <!-- At phone widths the viewport becomes part of the document flow, so a
         readable notification never covers the header or an active control. -->
    {#if !planOverlayOpen && !configurationOpen}<ToastViewport queue={toastQueue} />{/if}
    {#if devicesOpen && passkeyAuthEnabled}
      <AuthorizedDevicesView
        client={deviceClient}
        onclose={() => {
          devicesOpen = false;
          void tick().then(() =>
            document.querySelector<HTMLButtonElement>('.menu-trigger')?.focus(),
          );
        }}
        {onlock}
        oncreatepasskey={(ticket) => oncreatepasskey(ticket)}
      />
    {:else if notificationsOpen}
      <NotificationHistory queue={toastQueue} onclose={closeNotifications} />
    {:else}
      {#if tab === 'chat'}
        <div class="chat-layout" class:with-sidebars={showChatSidebars}>
          {#if showChatSidebars}
            <aside class="chat-context chat-sessions" aria-label="Chat sessions and usage">
              {@render sessionSurface(true)}
            </aside>
          {/if}
          <section class="chat-view" aria-labelledby="chat-title">
            <h2 id="chat-title" class="visually-hidden">Chat</h2>
            {#snippet autopilotSafety()}
              <AutopilotSafetyStop
                autopilot={sessionId ? (autopilotState.snapshots.get(sessionId) ?? null) : null}
                attention={sessionId ? (autopilotState.attention.get(sessionId) ?? null) : null}
                controlId={`chat-autopilot-safety-${sessionId ?? 'none'}`}
                pending={sessionId ? autopilotState.pending.has(sessionId) : false}
                onrecover={() => sessionId && void recoverAutopilot(sessionId)}
                ondisable={() => sessionId && toggleAutopilot(sessionId, false)}
              />
            {/snippet}
            <p class="visually-hidden" aria-live="polite" aria-atomic="true">
              {interactionAnnouncement}
            </p>
            {#if sessionId}
              <div
                class="chat-composer"
                inert={selectedSessionForgetting !== undefined &&
                  selectedSessionForgetting.phase !== 'failed'}
              >
                <Composer
                  newEmpty={chatView?.newEmpty ?? false}
                  status={chatView?.status ?? shellStatus}
                  readySince={chatView?.readySince ?? null}
                  {message}
                  activeTurnId={chatView?.activeTurnId ?? null}
                  starting={chatView?.starting ?? false}
                  detached={Boolean(
                    sessions.find((session) => session.id === sessionId) &&
                    !['ready', 'turnActive'].includes(
                      sessions.find((session) => session.id === sessionId)?.state ?? '',
                    ),
                  )}
                  retryMessage={writerFeedback}
                  retryable={retryOperationId !== null}
                  models={sessionModels[
                    sessions.find((session) => session.id === sessionId)?.provider ?? 'codex'
                  ]}
                  impeccable={impeccableEnabled}
                  planGoal={Boolean(autopilotState.snapshots.get(sessionId)?.goalPlan)}
                  onchange={updateDraft}
                  onrevealprompt={revealChatPrompt}
                  onmodelselect={(model) => void selectSessionModel(model)}
                  onsend={() => void sendMessage()}
                  onqueue={() => void queueMessage()}
                  oninterruptsend={() => void interruptAndSendMessage()}
                  onretry={() => void retrySend()}
                  oninterrupt={() => void interruptTurn()}
                  onuploadfiles={uploadChatFiles}
                />
                {#if hasAssignedOrgPlan(selectedSession)}
                  <div class="chat-controls" aria-label="Chat controls">
                    {#if !detachedSessionId}
                      <AppControl
                        compact
                        icon="plan"
                        label="Plan for this session"
                        onclick={() => openSessionPlanViewer(sessionId!)}
                      />
                    {/if}
                    {#if (selectedSession?.provider ?? 'codex') === 'codex'}
                      <AutopilotControl
                        bind:this={chatGoalControl}
                        compact
                        autopilot={autopilotState.snapshots.get(sessionId) ?? null}
                        controlId={`chat-autopilot-${sessionId}`}
                        pending={autopilotState.pending.has(sessionId)}
                        ontoggle={(enabled) => sessionId && toggleAutopilot(sessionId, enabled)}
                      />
                    {/if}
                    <AgentActivityIndicators
                      compact
                      popupPlacement="below"
                      activity={activitySnapshots.get(sessionId) ?? null}
                      rootModel={sessions.find((session) => session.id === sessionId)?.model ??
                        defaultSessionModel}
                      plan={sessions.find((session) => session.id === sessionId)?.plan}
                      onopen={() => sessionId && void activityController.resync(sessionId)}
                    />
                  </div>
                {/if}
                {#if (selectedSession?.provider ?? 'codex') === 'codex'}
                  {#key sessionId}
                    <ToolEfficiencyDetails
                      {sessionId}
                      snapshot={efficiencySnapshots.get(sessionId) ?? null}
                      activity={activitySnapshots.get(sessionId) ?? null}
                    />
                  {/key}
                {/if}
              </div>
              <MessageList
                attention={autopilotState.attention.get(sessionId) ?? null}
                attentionPending={autopilotState.pending.has(sessionId)}
                onattentionresolve={(action, guidance) =>
                  resolveAutopilotAttention(sessionId!, action, guidance)}
                onattentiondebug={(requestId, trigger) =>
                  void openDebug(requestId, sessionId!, trigger)}
                debugPending={debugLoading}
                footer={autopilotSafety}
                messages={chatView ? [...chatView.messages] : []}
                activities={chatView ? [...chatView.activities] : []}
                activeTurnId={chatView?.activeTurnId ?? null}
                autopilotAuditTruncated={chatView?.autopilotAuditTruncated ?? false}
                interactions={chatView ? [...chatView.interactions] : []}
                answers={userInputAnswers}
                submittedAnswers={submittedQuizAnswers}
                onanswer={setUserInputAnswer}
                onquiz={(interaction) => void resolveUserInput(interaction)}
                onpermission={(interaction) => void resolvePermissions(interaction)}
                ondecision={(id, decision) => void resolveInteraction(id, decision)}
                onretry={retryInteraction}
                onopenorg={openLinkedOrgPlan}
                onopenfile={(path, line) => {
                  if (selectedSession?.workspaceId)
                    fileViewerTarget = {
                      workspaceId: selectedSession.workspaceId,
                      sessionId: selectedSession.id,
                      path,
                      line,
                    };
                }}
                oncopyresult={reportChatCopy}
              />
              <div bind:this={chatTail} class="chat-tail" aria-hidden="true"></div>
            {:else}
              <p>
                {detachedSessionId
                  ? shellStatus
                  : 'Start a session from the Sessions tab to chat with Codex.'}
              </p>
            {/if}
          </section>
          {#if showChatSidebars}
            <aside class="chat-context chat-plan" aria-label="Chat plan summary">
              <PlanView state={planState} compact onopenfull={openSelectedPlan} />
            </aside>
          {/if}
        </div>
      {:else if tab === 'plan'}
        {@render planSurface(false)}
      {:else if tab === 'git'}
        <GitView
          {workspaceTree}
          selectedWorkspace={gitWorkspaceId
            ? (findTreeNode(workspaceTree, gitWorkspaceId) ?? null)
            : null}
          expandedIds={gitExpandedIds}
          summary={gitState.summary}
          loading={gitState.loading}
          refreshing={gitState.refreshing}
          checkingOut={gitState.checkingOut}
          cloning={gitCloning}
          pushing={gitPushing}
          error={gitState.error}
          cloneStatus={gitCloneStatus}
          confirmingPush={pushConfirmationOpen}
          onpull={() => void pullGit()}
          oncheckout={(branch) => void checkoutGitBranch(branch)}
          onopenpushconfirmation={() => (pushConfirmationOpen = true)}
          onpush={() => void pushGit()}
          oncancelpush={() => (pushConfirmationOpen = false)}
          onselect={selectGitWorkspace}
          onexpandedchange={(value) => (gitExpandedIds = value)}
          onbrowsefiles={openFileBrowser}
          onclone={(address) => void cloneGitRepository(address)}
        />
      {:else}
        {#if profileManager.editor}
          <section class="session-profile-manager" aria-labelledby="session-profile-manager-title">
            <div class="session-profile-manager-header">
              <h2 id="session-profile-manager-title" tabindex="-1" {@attach focusOnAttach}>
                Manage skill profiles
              </h2>
              <button
                type="button"
                class="close-profile-manager"
                aria-label="Close skill profile editor"
                title="Close skill profile editor"
                onclick={() => void profileManager.close()}><Icon name="close" /></button
              >
            </div>
            <SkillsView
              skillsState={profileManager.editor}
              ontestplaywright={profileManager.testPlaywright}
              onrefresh={(state) => state.refresh()}
              onprofileschange={() => void profileManager.refresh()}
              heading="Skill profile editor"
            />
          </section>
        {:else}
          {@render sessionSurface()}
        {/if}
      {/if}
      {#if debugConfirmation}
        <DebugDialog
          confirmation={debugConfirmation}
          onconfirm={confirmDebug}
          onclose={closeDebug}
        />
      {/if}
      {#if debugTraceSession?.selfDebug}
        {@const debugSession = debugTraceSession}
        <FileViewer
          target={{
            workspaceId: debugSession.workspaceId ?? debugSession.id,
            path: debugSession.selfDebug!.tracePath,
          }}
          readFile={async (_workspaceId, path, signal) => {
            const content = JSON.stringify(
              await relay.readDebugTrace(debugSession.id, signal),
              null,
              2,
            );
            return {
              kind: 'file',
              path,
              content,
              size: new TextEncoder().encode(content).byteLength,
            };
          }}
          listDirectory={relay.listWorkspaceDirectory}
          onclose={closeDebugTrace}
          onerror={(error) => reportRelayError(error, 'DEBUG_TRACE_FAILED')}
        />
      {/if}
      {#if fileBrowserRoot}
        <FileBrowser
          root={fileBrowserRoot}
          onview={(path) => {
            if (fileBrowserRoot) fileViewerTarget = { workspaceId: fileBrowserRoot.id, path };
          }}
          listDirectory={relay.listWorkspaceDirectory}
          copyEntry={relay.copyWorkspaceEntry}
          moveEntry={relay.moveWorkspaceEntry}
          deleteEntry={relay.deleteWorkspaceEntry}
          uploadFile={relay.uploadWorkspaceFile}
          createDirectory={relay.createWorkspaceDirectory}
          onclose={() => void closeFileBrowser()}
          onerror={(error) => reportRelayError(error, 'WORKSPACE_FILES_READ_FAILED')}
          onsuccess={(message) => toastQueue.enqueue({ kind: 'success', message })}
          onmutation={scheduleFileBrowserGitRefresh}
        />
      {/if}

      {#if planOverlayOrigin}
        <PlanOverlay onclose={closePlanOverlay}>
          <ToastViewport queue={toastQueue} inline />
          {#if overlayPlanState.kind === 'loading' || overlayPlanState.kind === 'unavailable' || (overlayPlanState.kind === 'error' && !overlayPlanState.plan)}
            <AppControl onclick={closePlanOverlay}>Close plan</AppControl>
          {/if}
          {@render planSurface(true)}
        </PlanOverlay>
      {/if}

      {#if fileViewerTarget}
        <FileViewer
          target={fileViewerTarget}
          readFile={(workspaceId, path, signal) =>
            fileViewerTarget?.sessionId
              ? relay.getSessionFilePreview(fileViewerTarget.sessionId, path, signal)
              : relay.getWorkspaceFilePreview(workspaceId, path, signal)}
          listDirectory={relay.listWorkspaceDirectory}
          fetchFile={authorizedFetch}
          onclose={() => {
            fileViewerTarget = null;
          }}
          onerror={(error) => reportRelayError(error, 'WORKSPACE_FILES_READ_FAILED')}
        />
      {/if}

      {#if !detachedSessionId}
        <BottomNavigation
          activeTab={tab}
          {chatEnabled}
          focusTab={navigationFocus}
          onselect={selectTab}
        />
      {/if}
    {/if}
  </main>
  {#if scratchpadOpen}<Scratchpad onclose={closeScratchpad} />{/if}
{/if}

<style>
  main.wide-chat {
    max-inline-size: 96rem;
  }
  .chat-layout.with-sidebars {
    display: grid;
    grid-template-columns: minmax(18rem, 1fr) minmax(0, 42rem) minmax(20rem, 1fr);
    gap: 1rem;
    align-items: start;
  }
  .chat-layout.with-sidebars .chat-view {
    min-inline-size: 0;
    margin-inline: 0;
  }
  .chat-context {
    position: sticky;
    inset-block-start: var(--sticky-header-clearance);
    max-block-size: calc(
      100dvh - var(--sticky-header-clearance) - var(--bottom-navigation-clearance) - 1rem
    );
    min-inline-size: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    padding: 0.25rem;
    box-sizing: border-box;
  }
  .chat-view {
    margin-inline: calc(0.25rem - var(--page-inline-padding));
  }

  .detached-chat-header {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    box-sizing: border-box;
    inline-size: 100vw;
    margin: calc(-1rem - env(safe-area-inset-top)) calc(50% - 50vw) 1.5rem;
    padding: calc(1rem + env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) 0.75rem
      max(1rem, env(safe-area-inset-left));
    background: color-mix(in srgb, var(--theme-page) 88%, transparent);
    border-block-end: 1px solid color-mix(in srgb, var(--theme-border) 72%, transparent);
    box-shadow: 0 0.35rem 1rem color-mix(in srgb, var(--theme-shadow) 28%, transparent);
    -webkit-backdrop-filter: blur(0.75rem) saturate(1.2);
    backdrop-filter: blur(0.75rem) saturate(1.2);
  }

  .detached-chat-context {
    display: flex;
    align-items: baseline;
    min-inline-size: 0;
    gap: 0.75rem;
  }

  .detached-chat-context span {
    flex: 0 0 auto;
    font-family: var(--theme-font-display);
    font-weight: 700;
  }

  .detached-chat-context strong {
    min-inline-size: 0;
    overflow: hidden;
    font-size: 0.875rem;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .detached-chat-model {
    flex: 0 0 auto;
    color: var(--theme-text-muted);
    font-family: var(--theme-font-code);
    font-size: 0.75rem;
  }

  main:has(.detached-chat-header) {
    padding-block-end: max(1rem, env(safe-area-inset-bottom));
  }

  main:has(.detached-chat-header) .chat-tail {
    scroll-margin-block-end: max(1rem, env(safe-area-inset-bottom));
  }

  @media (max-width: 32rem) {
    .detached-chat-model {
      display: none;
    }
  }

  .chat-tail {
    block-size: 1px;
    scroll-margin-block-end: var(--bottom-navigation-clearance);
  }

  .chat-composer {
    margin-block-end: 1rem;
  }

  @media (max-width: 30rem) {
    .swipe-surface:has(> :global(.toast-viewport:not(:empty))) .chat-composer {
      --prompt-notification-space: 5.75rem;
    }
  }

  .chat-controls {
    display: flex;
    flex-wrap: nowrap;
    align-items: flex-start;
    gap: 0.35rem;
    min-inline-size: 0;
    margin-block-start: 0.625rem;
  }

  .chat-controls > :global(.agent-activity) {
    flex: 1 1 0;
    min-inline-size: 0;
  }

  .swipe-surface {
    touch-action: pan-y;
  }

  .evidence-mode {
    box-sizing: border-box;
    inline-size: 100%;
    min-inline-size: 0;
    padding: 0;
  }

  .session-profile-manager-header {
    box-sizing: border-box;
    display: flex;
    align-items: safe center;
    justify-content: space-between;
    gap: 1rem;
    inline-size: 100%;
    min-inline-size: 0;
    padding-inline: max(1rem, env(safe-area-inset-left)) max(1rem, env(safe-area-inset-right));
  }

  .session-profile-manager-header h2 {
    margin: 0;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .close-profile-manager {
    flex: 0 0 auto;
    inline-size: 2.5rem;
    min-block-size: 2.5rem;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font-size: 2rem;
    line-height: 1;
  }
</style>
