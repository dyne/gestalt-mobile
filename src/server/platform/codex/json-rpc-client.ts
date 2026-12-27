/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { resolvedServerRequestId } from './server-request.js';

export const CODEX_THREAD_NOT_FOUND = 'CODEX_THREAD_NOT_FOUND';
export const CODEX_JSON_RPC_ERROR = 'CODEX_JSON_RPC_ERROR';
export const CODEX_THREAD_WRITER_BUSY = 'CODEX_THREAD_WRITER_BUSY';

type CodexJsonRpcErrorKind =
  typeof CODEX_THREAD_NOT_FOUND | typeof CODEX_THREAD_WRITER_BUSY | typeof CODEX_JSON_RPC_ERROR;

/** A bounded representation of an app-server JSON-RPC failure. */
export class CodexJsonRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
    readonly kind: CodexJsonRpcErrorKind = classifyCodexJsonRpcError(code, message),
  ) {
    super(boundMessage(message));
    this.name = 'CodexJsonRpcError';
  }
}

/**
 * Codex 0.146 reports a rollout removed by an upgrade as -32600.  Keep the
 * message match deliberately narrow: other invalid-request responses must not
 * be treated as permission to replace a durable thread.
 */
export function isMissingCodexThreadRollout(error: unknown): boolean {
  return error instanceof CodexJsonRpcError && error.kind === CODEX_THREAD_NOT_FOUND;
}

/** Compatibility shim for the confirmed Codex 0.146 active-writer response. */
export function isCodexThreadWriterBusy(error: unknown): boolean {
  return error instanceof CodexJsonRpcError && error.kind === CODEX_THREAD_WRITER_BUSY;
}

function classifyCodexJsonRpcError(
  code: number | undefined,
  message: string,
): CodexJsonRpcErrorKind {
  if (code !== -32600) return CODEX_JSON_RPC_ERROR;
  if (/^no rollout found for thread id\b/i.test(message)) return CODEX_THREAD_NOT_FOUND;
  // Fixture-backed exact protocol wording: do not broaden this into a heuristic.
  if (/^thread .* already has an active writer$/i.test(message)) return CODEX_THREAD_WRITER_BUSY;
  return CODEX_JSON_RPC_ERROR;
}

function boundMessage(message: string): string {
  return message
    .replace(/((?:https?|socks[45]h?):\/\/)[^\s/?#]+@/gi, '$1[REDACTED]@')
    .replace(/((?:authorization|token|api[_ -]?key|password)\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/(authentication failed:\s*).*/i, '$1[REDACTED]')
    .slice(0, 256);
}

export class JsonRpcClient {
  private sequence = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(reason: unknown): void }
  >();
  private readonly notifications = new Set<
    (notification: { method: string; params: unknown }) => void
  >();
  private readonly serverRequests = new Set<
    (request: {
      id: number;
      method: string;
      params: unknown;
      instance?: symbol;
    }) => Promise<unknown> | unknown
  >();
  private readonly serverResponseSettlements = new Set<
    (settlement: {
      id: number;
      outcome: 'resultWritten' | 'errorWritten' | 'writeFailed';
      instance?: symbol;
    }) => void
  >();
  private readonly serverRequestInstances = new Map<string, symbol>();
  private failure: unknown = null;
  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly redactProxyCredentials?: (message: string) => string,
  ) {
    createInterface({ input, crlfDelay: Infinity }).on('line', (line) => this.receive(line));
  }
  request(method: string, params: unknown, current?: () => boolean): Promise<unknown> {
    if (current && !current()) return Promise.reject(new Error('CODEX_RESET_SESSION_CHANGED'));
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    this.output.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  fail(error: unknown): void {
    if (this.failure) return;
    this.failure = error;
    this.serverRequestInstances.clear();
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }
  onNotification(
    listener: (notification: { method: string; params: unknown }) => void,
  ): () => void {
    this.notifications.add(listener);
    return () => this.notifications.delete(listener);
  }
  onServerRequest(
    listener: (request: {
      id: number;
      method: string;
      params: unknown;
      instance?: symbol;
    }) => Promise<unknown> | unknown,
  ): () => void {
    this.serverRequests.add(listener);
    return () => this.serverRequests.delete(listener);
  }
  onServerResponseSettled(
    listener: (settlement: {
      id: number;
      outcome: 'resultWritten' | 'errorWritten' | 'writeFailed';
      instance?: symbol;
    }) => void,
  ): () => void {
    this.serverResponseSettlements.add(listener);
    return () => this.serverResponseSettlements.delete(listener);
  }
  private writeServerResponse(
    id: number,
    response: Readonly<{ result?: unknown; error?: unknown }>,
    outcome: 'resultWritten' | 'errorWritten',
    instance: symbol,
  ): void {
    if (this.serverRequestInstances.get(String(id)) !== instance) return;
    this.serverRequestInstances.delete(String(id));
    try {
      const line = `${JSON.stringify({ jsonrpc: '2.0', id, ...response })}\n`;
      this.output.write(line, (error) => {
        const settled = error ? 'writeFailed' : outcome;
        this.serverResponseSettlements.forEach((listener) =>
          listener({ id, outcome: settled, instance }),
        );
      });
    } catch {
      this.serverResponseSettlements.forEach((listener) =>
        listener({ id, outcome: 'writeFailed', instance }),
      );
    }
  }
  private receive(line: string): void {
    try {
      const message = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: unknown;
      };
      if (message.id === undefined) {
        const cleared = resolvedServerRequestId(message);
        if (cleared !== null) this.serverRequestInstances.delete(cleared);
        if (message.method)
          this.notifications.forEach((listener) =>
            listener({ method: message.method!, params: message.params }),
          );
        return;
      }
      if (message.method) {
        // An occupied wire ID still belongs to its original handler. Dispatching
        // a duplicate or replying to it would make that original result ambiguous.
        if (this.serverRequestInstances.has(String(message.id))) return;
        const listener = this.serverRequests.values().next().value as
          | ((request: {
              id: number;
              method: string;
              params: unknown;
              instance?: symbol;
            }) => Promise<unknown> | unknown)
          | undefined;
        if (!listener) return;
        // Local transport provenance only; never serialized onto the wire.
        // A numeric app-server ID may be reused after a cleared request.
        const instance = Symbol();
        this.serverRequestInstances.set(String(message.id), instance);
        let result: unknown;
        try {
          // Registration must happen in wire order, before a following line can
          // clear it. Capture synchronous handler failures without deferring it.
          result = listener({
            id: message.id!,
            method: message.method!,
            params: message.params,
            instance,
          });
        } catch (error) {
          result = Promise.reject(error);
        }
        void Promise.resolve(result).then(
          (result) => this.writeServerResponse(message.id!, { result }, 'resultWritten', instance),
          (error: unknown) =>
            this.writeServerResponse(
              message.id!,
              { error: { message: error instanceof Error ? error.message : 'REQUEST_FAILED' } },
              'errorWritten',
              instance,
            ),
        );
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const error = message.error as { code?: unknown; message?: unknown };
        const code = typeof error.code === 'number' ? error.code : undefined;
        const detail = typeof error.message === 'string' ? error.message : 'JSON_RPC_ERROR';
        pending.reject(
          new CodexJsonRpcError(
            code,
            this.redactProxyCredentials?.(detail) ?? detail,
            classifyCodexJsonRpcError(code, detail),
          ),
        );
      } else pending.resolve(message.result);
    } catch {
      /* malformed protocol messages are ignored at this boundary */
    }
  }
}
