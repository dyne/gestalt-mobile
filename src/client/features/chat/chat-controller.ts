/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { HistoryObservation } from '../../../shared/contracts/chat-transport-diagnostics.js';
import type {
  ChatSnapshot,
  SafeInteractionOutcome,
} from '../../../shared/contracts/chat-snapshot.js';
import { createIdempotencyKey } from '../sessions/idempotency-key.js';
import { autopilotAuditAttention } from '../../../shared/contracts/autopilot-audit.js';
import { parseToolEfficiencySnapshot } from '../../../shared/contracts/tool-efficiency.js';
import { parseMcpStartupStatus } from '../../../shared/contracts/mcp-startup-failure.js';
import { isRetiredServiceActivity } from './activity-summary.js';
import {
  acceptSnapshot,
  applyProjectionEvent,
  beginInteraction,
  beginSnapshot,
  createChatProjection,
  deriveStatus,
  failInteraction,
  failPrompt,
  hydrateCache,
  promotePrompt,
  queueActivePrompt,
  queuePrompt,
  replayBuffered,
  resolveInteraction,
  type ChatProjection,
  type ProjectionEvent,
} from './chat-projection.js';

type Timer = ReturnType<typeof setTimeout>;
export type ChatViewState = Readonly<
  ChatProjection & {
    status: string;
    readySince: number | null;
    starting: boolean;
    newEmpty: boolean;
  }
>;
export type ChatSelectionOptions = Readonly<{ history?: 'load' | 'empty' }>;
export type ChatRelay = Readonly<{
  getHistory(sessionId: string, observation?: HistoryObservation): Promise<unknown>;
  startTurn(sessionId: string, text: string, key?: string): Promise<{ activeTurnId?: string }>;
  interruptTurn(sessionId: string, turnId: string): Promise<void>;
  queueTurnInput?(
    sessionId: string,
    turnId: string,
    text: string,
    key?: string,
  ): Promise<{ activeTurnId: string }>;
  respondInteraction(
    sessionId: string,
    requestId: string,
    value: unknown,
    key?: string,
  ): Promise<{ outcome?: SafeInteractionOutcome } | void>;
}>;
export type ChatCache = Readonly<{
  read(sessionId: string): Promise<unknown>;
  write(sessionId: string, projection: ChatProjection): Promise<void>;
}>;
export type ChatControllerOptions = Readonly<{
  relay: ChatRelay;
  publish(view: ChatViewState): void;
  websocket?: (url: string) => WebSocket;
  cache?: ChatCache;
  location?: Location;
  document?: Document;
  window?: Window;
  setTimeout?: (callback: () => void, delay: number) => Timer;
  clearTimeout?: (timer: Timer) => void;
  createKey?: () => string;
  now?: () => number;
  onSessionEvent?: (event: ProjectionEvent) => void;
  onRelayEvent?: (event: ProjectionEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
  onHistoryError?: (error: unknown) => void;
  onSendError?: (error: unknown, operationId: string) => void;
  onSendAccepted?: (sessionId: string, operationId: string) => void;
  onHistoryPromptAccepted?: (sessionId: string, operationId: string) => void;
}>;
const noCache: ChatCache = { read: async () => null, write: async () => {} };
const historyRetryDelays = [250, 750, 1_500] as const;
const recentSessionLimit = 5;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object';
const isFileChangeSummary = (value: unknown): boolean =>
  object(value) &&
  typeof value.path === 'string' &&
  Number.isInteger(value.additions) &&
  (value.additions as number) >= 0 &&
  Number.isInteger(value.deletions) &&
  (value.deletions as number) >= 0;
export const isChatItem = (value: unknown): value is ChatSnapshot['items'][number] =>
  object(value) && typeof value.id === 'string' && typeof value.kind === 'string';
export const isChatTurn = (value: unknown): value is ChatSnapshot['turns'][number] =>
  object(value) &&
  typeof value.id === 'string' &&
  Array.isArray(value.items) &&
  value.items.every(isChatItem) &&
  (value.startedAt === null || typeof value.startedAt === 'number') &&
  (value.completedAt === null || typeof value.completedAt === 'number');
export const isSafeInteractionSnapshot = (
  value: unknown,
): value is ChatSnapshot['interactions'][number] => {
  if (
    !object(value) ||
    typeof value.requestId !== 'string' ||
    typeof value.kind !== 'string' ||
    !(value.turnId === null || typeof value.turnId === 'string') ||
    !(value.requestedAt === null || typeof value.requestedAt === 'string')
  )
    return false;
  if (value.resolvedAt === null) return Object.hasOwn(value, 'payload');
  return (
    typeof value.resolvedAt === 'string' &&
    (value.outcome === 'approved' ||
      value.outcome === 'denied' ||
      value.outcome === 'answered' ||
      value.outcome === 'dismissed' ||
      value.outcome === 'failed') &&
    !Object.hasOwn(value, 'payload')
  );
};
const isAutopilotAuditRecord = (value: unknown): boolean =>
  object(value) &&
  typeof value.id === 'string' &&
  typeof value.label === 'string' &&
  typeof value.occurredAt === 'number' &&
  Number.isFinite(value.occurredAt) &&
  (value.controlId === undefined || typeof value.controlId === 'string') &&
  (value.attention === undefined ||
    (object(value.attention) &&
      Boolean(
        autopilotAuditAttention({
          ...value.attention,
          payload: value.attention.attention,
        }),
      )));
const isSafeActivitySnapshot = (value: unknown): boolean =>
  object(value) &&
  typeof value.id === 'string' &&
  typeof value.label === 'string' &&
  typeof value.detail === 'string' &&
  (value.changes === undefined ||
    (Array.isArray(value.changes) && value.changes.every(isFileChangeSummary))) &&
  (value.turnId === undefined || typeof value.turnId === 'string') &&
  (value.occurredAt === undefined ||
    (typeof value.occurredAt === 'number' && Number.isFinite(value.occurredAt)));
export const decodeChatSnapshot = (value: unknown): ChatSnapshot | null => {
  if (
    !object(value) ||
    !Number.isInteger(value.baseSequence) ||
    (value.baseSequence as number) < 0 ||
    !(value.activeTurnId === null || typeof value.activeTurnId === 'string') ||
    !Array.isArray(value.items) ||
    !Array.isArray(value.turns) ||
    !Array.isArray(value.interactions) ||
    !value.items.every(isChatItem) ||
    !value.turns.every(isChatTurn) ||
    !value.interactions.every(isSafeInteractionSnapshot) ||
    (value.activities !== undefined &&
      (!Array.isArray(value.activities) || !value.activities.every(isSafeActivitySnapshot))) ||
    (value.autopilotAudit !== undefined &&
      (!Array.isArray(value.autopilotAudit) ||
        !value.autopilotAudit.every(isAutopilotAuditRecord))) ||
    (value.autopilotAuditTruncated !== undefined &&
      typeof value.autopilotAuditTruncated !== 'boolean') ||
    (value.currentSequence !== undefined &&
      (!Number.isInteger(value.currentSequence) || (value.currentSequence as number) < 0))
  )
    return null;
  return value as ChatSnapshot;
};

/** One selected-session transport owner. All async publications are generation scoped. */
export class ChatController {
  #projection = createChatProjection();
  // Only previously synchronized sessions can supply a replay cursor. Never persist this map.
  #recent = new Map<string, ChatProjection>();
  #preview: ChatProjection | null = null;
  #transport = { attempts: 0, coalesced: 0, resyncs: 0, socketOpens: 0 };
  /** Current selection only; no payloads, URLs, or exception text. */
  get transportDiagnostics() {
    return { ...this.#transport };
  }
  #sessionId: string | null = null;
  #readySince: number | null = null;
  #generation = 0;
  #authoritativeGeneration = -1;
  #socket: WebSocket | null = null;
  #connectionInterrupted = false;
  #resyncSocket = false;
  #resyncSequence: number | null = null;
  #snapshot: { id: string; generation: number; promise: Promise<void> } | null = null;
  #historyRetry: Timer | null = null;
  #historyFailures = 0;
  #historyErrorReported = false;
  #historyKnownEmpty = false;
  #newEmptySessions = new Set<string>();
  #reconnect: Timer | null = null;
  #attempt = 0;
  #disposed = false;
  #commands = new Set<string>();
  #interactionCommands = new Set<string>();
  #options: Required<
    Pick<
      ChatControllerOptions,
      | 'websocket'
      | 'cache'
      | 'location'
      | 'document'
      | 'window'
      | 'setTimeout'
      | 'clearTimeout'
      | 'createKey'
      | 'now'
    >
  > &
    ChatControllerOptions;
  constructor(options: ChatControllerOptions) {
    this.#options = {
      ...options,
      websocket: options.websocket ?? ((url) => new WebSocket(url)),
      cache: options.cache ?? noCache,
      location: options.location ?? location,
      document: options.document ?? document,
      window: options.window ?? window,
      setTimeout: options.setTimeout ?? ((fn, delay) => setTimeout(fn, delay)),
      clearTimeout: options.clearTimeout ?? ((timer) => clearTimeout(timer)),
      createKey: options.createKey ?? createIdempotencyKey,
      now: options.now ?? Date.now,
    };
    this.#options.document.addEventListener('visibilitychange', this.#foreground);
    this.#options.window.addEventListener('focus', this.#foreground);
  }
  get view(): ChatViewState {
    const loading =
      this.#projection.snapshotting &&
      this.#authoritativeGeneration !== this.#generation &&
      !this.#historyKnownEmpty &&
      !hasConversationContent(this.#projection);
    return Object.freeze({
      ...this.#projection,
      messages: this.#preview?.messages ?? this.#projection.messages,
      status: this.#connectionInterrupted
        ? 'Connection interrupted. Reconnecting…'
        : loading
          ? 'Loading conversation…'
          : deriveStatus(this.#projection),
      readySince: this.#readySince,
      starting: this.#projection.lifecycle === 'starting',
      newEmpty: this.#historyKnownEmpty && !hasConversationContent(this.#projection),
    });
  }
  canSubmit(kind: 'send' | 'queue' | 'interrupt-send'): boolean {
    if (!this.#sessionId) return false;
    if (kind === 'send') return !this.#projection.activeTurnId;
    return Boolean(
      this.#projection.activeTurnId && (kind !== 'queue' || this.#options.relay.queueTurnInput),
    );
  }
  select(sessionId: string | null, options: ChatSelectionOptions = {}): void {
    if (this.#disposed || this.#sessionId === sessionId) return;
    const recent =
      sessionId && options.history !== 'empty' ? this.#recent.get(sessionId) : undefined;
    if (sessionId) this.#recent.delete(sessionId);
    this.#rememberSelection();
    this.#stop();
    this.#sessionId = sessionId;
    this.#readySince = null;
    if (sessionId && options.history === 'empty') this.#newEmptySessions.add(sessionId);
    this.#historyKnownEmpty = sessionId !== null && this.#newEmptySessions.has(sessionId);
    const generation = ++this.#generation;
    this.#projection = recent ?? createChatProjection(sessionId);
    if (recent || this.#historyKnownEmpty) this.#authoritativeGeneration = generation;
    this.#preview = recent ?? null;
    this.#publish();
    if (sessionId) void this.#hydrate(sessionId, generation);
  }
  forget(sessionId: string): void {
    if (this.#sessionId === sessionId) this.select(null);
    this.#recent.delete(sessionId);
    this.#newEmptySessions.delete(sessionId);
  }
  #rememberSelection(): void {
    const id = this.#sessionId;
    if (!id || this.#historyKnownEmpty || this.#authoritativeGeneration !== this.#generation)
      return;
    // Keep contiguous events even if the user leaves during a refresh. Reacquire
    // turn state and actionable interactions from the relay on the next visit.
    const { cursor, messages, prompts, activities, autopilotAuditTruncated } =
      this.#preview ?? replayBuffered(this.#projection);
    this.#recent.set(id, {
      ...createChatProjection(id),
      cursor,
      messages,
      prompts,
      activities,
      autopilotAuditTruncated,
    });
    if (this.#recent.size > recentSessionLimit)
      this.#recent.delete(this.#recent.keys().next().value!);
  }
  async send(text: string, operationId = this.#options.createKey()): Promise<void> {
    const id = this.#sessionId;
    const generation = this.#generation;
    const command = `${id}:${generation}:${operationId}`;
    if (!id || !text.trim() || this.#projection.activeTurnId || this.#commands.has(command)) return;
    this.#commands.add(command);
    this.#set(queuePrompt(this.#projection, operationId, text.trim(), this.#options.now()));
    try {
      const turn = await this.#options.relay.startTurn(id, text.trim(), operationId);
      if (this.#current(id, generation)) {
        this.#conversationStarted(id);
        this.#set(promotePrompt(this.#projection, operationId, turn.activeTurnId ?? null));
      }
      // Settlement belongs to the captured session even when its view was replaced.
      this.#options.onSendAccepted?.(id, operationId);
    } catch (error: unknown) {
      if (this.#current(id, generation)) {
        this.#set(failPrompt(this.#projection, operationId));
        this.#options.onSendError?.(error, operationId);
      }
    } finally {
      this.#commands.delete(command);
    }
  }
  async retryPrompt(operationId: string): Promise<void> {
    const prompt = this.#projection.prompts.find((item) => item.operationId === operationId);
    if (prompt?.state === 'failed') await this.send(prompt.text, operationId);
  }
  async queue(text: string, operationId = this.#options.createKey()): Promise<void> {
    const id = this.#sessionId;
    const turn = this.#projection.activeTurnId;
    const queueTurnInput = this.#options.relay.queueTurnInput;
    const generation = this.#generation;
    const command = `${id}:${generation}:${operationId}`;
    if (!id || !turn || !queueTurnInput || !text.trim() || this.#commands.has(command)) return;
    this.#commands.add(command);
    this.#set(queueActivePrompt(this.#projection, operationId, text.trim(), this.#options.now()));
    try {
      const accepted = await queueTurnInput(id, turn, text.trim(), operationId);
      if (this.#current(id, generation)) {
        this.#set(promotePrompt(this.#projection, operationId, accepted.activeTurnId));
      }
      this.#options.onSendAccepted?.(id, operationId);
    } catch (error: unknown) {
      if (this.#current(id, generation)) {
        this.#set(failPrompt(this.#projection, operationId));
        this.#options.onSendError?.(error, operationId);
      }
    } finally {
      this.#commands.delete(command);
    }
  }
  async interruptAndSend(text: string, operationId = this.#options.createKey()): Promise<void> {
    const id = this.#sessionId;
    const turn = this.#projection.activeTurnId;
    const generation = this.#generation;
    const command = `${id}:${generation}:${operationId}`;
    if (!id || !turn || !text.trim() || this.#commands.has(command)) return;
    this.#commands.add(command);
    this.#set(queuePrompt(this.#projection, operationId, text.trim(), this.#options.now()));
    try {
      await this.#options.relay.interruptTurn(id, turn).catch(() => undefined);
      const started = await this.#startAfterInterrupt(id, generation, text.trim(), operationId);
      if (this.#current(id, generation)) {
        this.#set(promotePrompt(this.#projection, operationId, started.activeTurnId ?? null));
      }
      this.#options.onSendAccepted?.(id, operationId);
    } catch (error: unknown) {
      if (this.#current(id, generation)) {
        this.#set(failPrompt(this.#projection, operationId));
        this.#options.onSendError?.(error, operationId);
      }
    } finally {
      this.#commands.delete(command);
    }
  }
  async interrupt(): Promise<void> {
    const id = this.#sessionId;
    const turn = this.#projection.activeTurnId;
    if (!id || !turn) return;
    try {
      await this.#options.relay.interruptTurn(id, turn);
    } catch {
      /* ambiguity converges through snapshot/event replay */
    }
  }
  async respond(
    requestId: string,
    value: unknown,
    operationId = this.#options.createKey(),
  ): Promise<void> {
    const id = this.#sessionId;
    const generation = this.#generation;
    const interaction = this.#projection.interactions.find((item) => item.requestId === requestId);
    const key = interaction?.operationId ?? operationId;
    const command = `${id}:${generation}:${key}`;
    if (
      !id ||
      !interaction ||
      interaction.state === 'resolved' ||
      interaction.state === 'submitting' ||
      this.#interactionCommands.has(command)
    )
      return;
    this.#interactionCommands.add(command);
    this.#set(beginInteraction(this.#projection, requestId, key));
    try {
      const result = await this.#options.relay.respondInteraction(id, requestId, value, key);
      const outcome =
        result &&
        (result.outcome === 'approved' ||
          result.outcome === 'denied' ||
          result.outcome === 'answered' ||
          result.outcome === 'dismissed' ||
          result.outcome === 'failed')
          ? result.outcome
          : value;
      if (
        this.#current(id, generation) &&
        this.#projection.interactions.find((item) => item.requestId === requestId)?.state !==
          'resolved'
      )
        this.#set(resolveInteraction(this.#projection, requestId, outcome, this.#options.now()));
    } catch {
      if (this.#current(id, generation))
        this.#set(failInteraction(this.#projection, requestId, value));
    } finally {
      this.#interactionCommands.delete(command);
    }
  }
  async retryInteraction(requestId: string, replacementValue?: unknown): Promise<void> {
    const interaction = this.#projection.interactions.find((item) => item.requestId === requestId);
    if (interaction?.state !== 'failed' || !interaction.operationId) return;
    const attempted = replacementValue ?? interaction.attemptedOutcome;
    const value =
      attempted === 'approved'
        ? { decision: 'accept' }
        : attempted === 'denied'
          ? { decision: 'decline' }
          : attempted;
    if (value === undefined) return;
    await this.respond(requestId, value, interaction.operationId);
  }
  refresh(): void {
    if (this.#sessionId && !this.#historyKnownEmpty)
      void this.#takeSnapshot(this.#sessionId, this.#generation);
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stop();
    this.#recent.clear();
    this.#options.document.removeEventListener('visibilitychange', this.#foreground);
    this.#options.window.removeEventListener('focus', this.#foreground);
  }
  #foreground = (): void => {
    if (this.#options.document.visibilityState === 'visible') this.refresh();
  };
  async #hydrate(id: string, generation: number): Promise<void> {
    const historyKnownEmpty = this.#historyKnownEmpty;
    if (!historyKnownEmpty) void this.#takeSnapshot(id, generation);
    this.#open(id, generation, false);
    if (historyKnownEmpty || this.#authoritativeGeneration === generation) return;
    const cached = await this.#options.cache.read(id).catch(() => null);
    if (
      !this.#current(id, generation) ||
      this.#authoritativeGeneration === generation ||
      hasConversationContent(this.#projection) ||
      this.#projection.cursor > 0 ||
      !cached
    )
      return;
    this.#projection = {
      ...hydrateCache(id, cached),
      // Cached content is provisional: only this transport owns replay progress.
      cursor: this.#projection.cursor,
      snapshotting: this.#projection.snapshotting,
      buffered: this.#projection.buffered,
    };
    this.#publish();
  }
  #open(id: string, generation: number, snapshotOnOpen = true): void {
    if (!this.#current(id, generation) || this.#socket) return;
    const scheme = this.#options.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket;
    try {
      socket = this.#options.websocket(
        `${scheme}//${this.#options.location.host}/api/sessions/${encodeURIComponent(id)}/events?after=${this.#projection.cursor}`,
      );
    } catch {
      this.#options.onConnectionChange?.(false);
      this.#connectionInterrupted = true;
      this.#publish();
      this.#reconnect = this.#options.setTimeout(
        () => this.#open(id, generation),
        Math.min(1000 * 2 ** this.#attempt++, 10_000),
      );
      return;
    }
    this.#transport.socketOpens++;
    this.#socket = socket;
    socket.onopen = () => {
      if (this.#current(id, generation) && this.#socket === socket) {
        this.#options.onConnectionChange?.(true);
        const interrupted = this.#connectionInterrupted;
        this.#connectionInterrupted = false;
        this.#attempt = 0;
        if (interrupted) this.#publish();
        if (snapshotOnOpen && !this.#historyKnownEmpty) void this.#takeSnapshot(id, generation);
      }
    };
    socket.onmessage = (event) => this.#receive(id, generation, String(event.data));
    socket.onclose = () => {
      if (!this.#current(id, generation) || this.#socket !== socket) return;
      this.#socket = null;
      this.#options.onConnectionChange?.(false);
      // Resync owns the replacement until its required snapshot is available.
      // A competing reconnect would open again from the obsolete cursor.
      if (this.#resyncSocket) {
        void this.#takeSnapshot(id, generation);
        return;
      }
      this.#connectionInterrupted = true;
      this.#publish();
      this.#reconnect = this.#options.setTimeout(
        () => this.#open(id, generation),
        Math.min(1000 * 2 ** this.#attempt++, 10_000),
      );
    };
  }
  #receive(id: string, generation: number, raw: string): void {
    if (!this.#current(id, generation)) return;
    let envelope: { type?: unknown; event?: unknown; currentSequence?: unknown };
    try {
      envelope = JSON.parse(raw) as typeof envelope;
    } catch {
      return;
    }
    if (envelope.type === 'relay.resyncRequired') {
      this.#transport.resyncs++;
      this.#resyncSocket = true;
      if (
        typeof envelope.currentSequence === 'number' &&
        Number.isSafeInteger(envelope.currentSequence) &&
        envelope.currentSequence >= 0
      )
        this.#resyncSequence = Math.max(this.#resyncSequence ?? 0, envelope.currentSequence);
      void this.#takeSnapshot(id, generation);
      return;
    }
    if (envelope.type !== 'relay.event' || !envelope.event || typeof envelope.event !== 'object')
      return;
    let event = envelope.event as ProjectionEvent;
    if (
      !Number.isInteger(event.sequence) ||
      typeof event.type !== 'string' ||
      !this.#validEvent(event)
    )
      return;
    if (event.type === 'tool.efficiency.updated') {
      const owner = (event as { sessionId?: unknown }).sessionId;
      if (owner !== undefined && owner !== this.#projection.sessionId) return;
      const payload = parseToolEfficiencySnapshot(event.payload, this.#projection.sessionId ?? '');
      if (!payload) return;
      // Buffer/cache only the public fact contract, never unknown response fields.
      event = { sequence: event.sequence, type: event.type, payload };
    }
    if (
      [
        'agentMessageDelta',
        'agentMessageStarted',
        'agentMessageCompleted',
        'interaction.requested',
        'interaction.resolved',
        'turnCompleted',
        'turnInterrupted',
      ].includes(event.type) ||
      (event.type === 'activity.updated' && isConversationActivity(event.payload)) ||
      (event.type === 'session.updated' &&
        typeof (event.payload as { activeTurnId?: unknown }).activeTurnId === 'string')
    )
      this.#conversationStarted(id);
    const next = applyProjectionEvent(this.#projection, event);
    // Display contiguous replay immediately during a warm read. The snapshot still
    // reconciles against the original cut and drains the real buffer exactly once.
    if (this.#preview) {
      this.#preview =
        this.#preview.snapshotting && event.sequence === this.#preview.cursor + 1
          ? replayBuffered(next)
          : applyProjectionEvent(this.#preview, event);
    }
    this.#set(next);
    this.#options.onRelayEvent?.(event);
    if (
      event.type === 'session.updated' ||
      event.type === 'plan.updated' ||
      event.type === 'plan.closed' ||
      event.type === 'agent.activity.updated' ||
      event.type === 'session.status.updated' ||
      event.type === 'autopilot.updated' ||
      event.type === 'org-plan.attention-required' ||
      event.type === 'org-plan.attention-resolved'
    )
      this.#options.onSessionEvent?.(event);
    if (next.snapshotting) void this.#takeSnapshot(id, generation);
  }
  #validEvent(event: ProjectionEvent): boolean {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object')
      return (
        event.type === 'turnCompleted' ||
        event.type === 'turnInterrupted' ||
        event.type === 'plan.closed'
      );
    const value = payload as Record<string, unknown>;
    if (event.type === 'agentMessageDelta') return typeof value.text === 'string';
    if (event.type === 'agentMessageStarted' || event.type === 'agentMessageCompleted')
      return typeof value.text === 'string';
    if (event.type === 'interaction.requested')
      return typeof value.requestId === 'string' && typeof value.kind === 'string';
    if (event.type === 'interaction.resolved') return typeof value.requestId === 'string';
    if (event.type === 'session.updated')
      return value.activeTurnId === null || typeof value.activeTurnId === 'string';
    if (event.type === 'activity.updated')
      return (
        typeof value.id === 'string' &&
        typeof value.label === 'string' &&
        typeof value.detail === 'string'
      );
    if (event.type === 'agent.activity.updated')
      return (
        typeof value.sessionId === 'string' && Boolean(value.root) && Array.isArray(value.subagents)
      );
    if (event.type === 'session.status.updated')
      return typeof value.state === 'string' && typeof value.reason === 'string';
    if (event.type === 'tool.efficiency.updated')
      return parseToolEfficiencySnapshot(payload, this.#projection.sessionId ?? '') !== null;
    // Supervision metadata shares the chat journal's sequence. Even events
    // without a chat rendering must reach both cursors to avoid false gaps.
    return (
      event.type === 'plan.updated' ||
      event.type === 'plan.closed' ||
      event.type.startsWith('autopilot.') ||
      event.type.startsWith('org-plan.')
    );
  }
  #takeSnapshot(id: string, generation: number): Promise<void> {
    if (this.#snapshot?.id === id && this.#snapshot.generation === generation) {
      this.#transport.coalesced++;
      return this.#snapshot.promise;
    }
    if (!this.#current(id, generation)) return Promise.resolve();
    const recovering = this.#projection.snapshotting && this.#projection.buffered.size > 0;
    this.#projection = beginSnapshot(this.#projection);
    this.#publish();
    this.#transport.attempts++;
    const promise = this.#options.relay
      .getHistory(id, { attempts: this.#transport.attempts, coalesced: this.#transport.coalesced })
      .then((history) => {
        const decoded = decodeChatSnapshot(history);
        if (!this.#current(id, generation)) return;
        if (!decoded) {
          this.#historyUnavailable();
          return;
        }
        // A request already in flight when resync arrived can legitimately
        // carry an older lower-bound cut. Reuse bounded history recovery, not
        // a socket from that cut which would immediately need another resync.
        if (this.#resyncSequence !== null && decoded.baseSequence < this.#resyncSequence)
          throw new Error('CHAT_SNAPSHOT_BEHIND_RESYNC');
        this.#historyFailures = 0;
        this.#historyErrorReported = false;
        if (this.#historyRetry) this.#options.clearTimeout(this.#historyRetry);
        this.#historyRetry = null;
        this.#authoritativeGeneration = generation;
        const base =
          this.#preview && decoded.activeTurnId && !this.#projection.activeTurnId
            ? { ...this.#projection, lifecycle: 'working' as const }
            : this.#projection;
        this.#preview = null;
        this.#set(acceptSnapshot(base, decoded));
        for (const item of decoded.items)
          if (item.kind === 'user' && typeof item.operationId === 'string')
            this.#options.onHistoryPromptAccepted?.(id, item.operationId);
        if (recovering || this.#resyncSocket) {
          this.#resyncSocket = false;
          this.#resyncSequence = null;
          this.#replaceSocket(id, generation);
        }
      })
      .catch((error: unknown) => {
        if (this.#current(id, generation)) {
          this.#historyUnavailable();
          const delay = historyRetryDelays[this.#historyFailures++];
          if (delay !== undefined) this.#scheduleHistoryRetry(id, generation, delay);
          else if (!this.#historyKnownEmpty && !this.#historyErrorReported) {
            this.#historyErrorReported = true;
            this.#options.onHistoryError?.(error);
          }
        }
      })
      .finally(() => {
        if (this.#snapshot?.promise === promise) {
          this.#snapshot = null;
          if (this.#current(id, generation) && this.#projection.snapshotting)
            void this.#takeSnapshot(id, generation);
        }
      });
    this.#snapshot = { id, generation, promise };
    return promise;
  }
  #historyUnavailable(): void {
    const current = this.#preview ? replayBuffered(this.#projection) : this.#projection;
    this.#preview = null;
    this.#set({ ...current, snapshotting: false, lifecycle: 'recoverable' });
  }
  #scheduleHistoryRetry(id: string, generation: number, delay: number): void {
    if (this.#historyRetry) this.#options.clearTimeout(this.#historyRetry);
    const timer = this.#options.setTimeout(() => {
      if (this.#historyRetry !== timer) return;
      this.#historyRetry = null;
      if (this.#current(id, generation)) void this.#takeSnapshot(id, generation);
    }, delay);
    this.#historyRetry = timer;
  }
  #replaceSocket(id: string, generation: number): void {
    const socket = this.#socket;
    this.#socket = null;
    this.#options.onConnectionChange?.(false);
    socket?.close();
    if (this.#reconnect) this.#options.clearTimeout(this.#reconnect);
    this.#reconnect = null;
    this.#open(id, generation, false);
  }
  #set(next: ChatProjection): void {
    // A local submission changed the timeline while the read was pending.
    if (this.#preview && next.messages !== this.#projection.messages)
      this.#preview = replayBuffered(next);
    if (this.#sessionId && hasConversationContent(next)) this.#conversationStarted(this.#sessionId);
    this.#projection = next;
    this.#publish();
    if (this.#sessionId)
      void this.#options.cache.write(this.#sessionId, this.#projection).catch(() => {});
  }
  #publish(): void {
    // Keep the ready episode across snapshots; only lifecycle changes reset it.
    if (
      this.#projection.sessionId &&
      this.#projection.lifecycle === 'finished' &&
      !this.#projection.activeTurnId
    )
      this.#readySince ??= this.#options.now();
    else this.#readySince = null;
    this.#options.publish(this.view);
  }
  #conversationStarted(id: string): void {
    this.#newEmptySessions.delete(id);
    if (this.#sessionId === id) this.#historyKnownEmpty = false;
  }
  #current(id: string, generation: number): boolean {
    return !this.#disposed && this.#sessionId === id && this.#generation === generation;
  }
  async #startAfterInterrupt(
    id: string,
    generation: number,
    text: string,
    operationId: string,
  ): Promise<{ activeTurnId?: string }> {
    let lastError: unknown;
    for (const delay of [0, 50, 150, 300]) {
      if (!this.#current(id, generation)) throw new Error('SESSION_CHANGED');
      if (delay) await this.#delay(delay);
      try {
        return await this.#options.relay.startTurn(id, text, operationId);
      } catch (error: unknown) {
        if (!hasCode(error, 'SESSION_TURN_ACTIVE')) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
  #delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => this.#options.setTimeout(resolve, milliseconds));
  }
  #stop(): void {
    this.#preview = null;
    this.#options.onConnectionChange?.(false);
    this.#connectionInterrupted = false;
    this.#transport = { attempts: 0, coalesced: 0, resyncs: 0, socketOpens: 0 };
    this.#resyncSocket = false;
    this.#resyncSequence = null;
    if (this.#reconnect) this.#options.clearTimeout(this.#reconnect);
    this.#reconnect = null;
    if (this.#historyRetry) this.#options.clearTimeout(this.#historyRetry);
    this.#historyRetry = null;
    this.#historyFailures = 0;
    this.#historyErrorReported = false;
    this.#historyKnownEmpty = false;
    const socket = this.#socket;
    this.#socket = null;
    socket?.close();
  }
}

function hasConversationContent(view: ChatProjection): boolean {
  return Boolean(
    view.activeTurnId ||
    view.messages.length ||
    view.activities.some(isConversationActivity) ||
    view.prompts.length ||
    view.interactions.length,
  );
}

/** Tool startup is observable before Codex has created any conversation history. */
function isConversationActivity(value: unknown): boolean {
  if (isRetiredServiceActivity(value)) return false;
  const activity = value as { mcpStartup?: unknown; turnId?: unknown; actorTurnId?: unknown };
  return Boolean(
    !parseMcpStartupStatus(activity.mcpStartup) ||
    typeof activity.turnId === 'string' ||
    typeof activity.actorTurnId === 'string',
  );
}

function hasCode(error: unknown, code: string): boolean {
  return object(error) && error.code === code;
}
