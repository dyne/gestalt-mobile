/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import {
  isGitHubWrite,
  parseGitHubOperation,
  type GitHubOperationRequest,
} from '../../../shared/contracts/github-operation.js';

const ref = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const callerSchema = z.strictObject({
  callerRef: ref,
  sessionRef: ref,
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  workspaceRef: ref,
  repositoryRef: ref,
});
export type GitHubOperationCaller = Readonly<z.infer<typeof callerSchema>>;
export type GitHubCallerContext = Readonly<{
  sessionRef: string;
  workspaceRef: string;
  workspacePath: string;
  callerRef: string;
  turnRef: string;
  rootRef: string;
  runtimeRef: string;
}>;
const receiptSchema = z.strictObject({
  outcome: z.enum(['confirmed', 'not-dispatched', 'unknown']),
  targetId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  state: z.enum(['open', 'closed', 'queued', 'in_progress', 'completed']).nullable(),
  resourceId: z
    .string()
    .regex(/^(?:[1-9][0-9]{0,19}|[0-9a-f]{40})$/)
    .optional(),
  log: z
    .strictObject({
      text: z
        .string()
        .refine(
          (value) =>
            Buffer.byteLength(value) <= 65536 && !/[\p{Cc}]/u.test(value.replace(/[\n\r\t]/g, '')),
        ),
      truncated: z.boolean(),
    })
    .optional(),
});

/** Private host composition only. No workspace config or model input constructs
 * this connection. The owner authenticates Mobile, resolves its durable inventory,
 * independently authorizes exact operations and enforces native isolation.
 * broker is structurally compatible with M createGitHubOperationBroker: bind its
 * caller option to the supplied closure, retaining resolver, journal and authorizer.
 */
export interface GitHubHostConnection {
  /** Optional private operator management. No management method is admitted as
   * an agent tool, and its presence does not enable native isolation. */
  management?: import('../../features/configuration/github-accounts/use-case.js').GitHubManagementHost;
  hello(input: {
    api: 'github-host';
    versions: [1];
    requiredCapabilities: ['github-operations-v1'];
  }): Promise<unknown>;
  /** Resolve the selected repository/account epoch, never infer from Codex identity.
   * Epoch is protected host state: advance it on selected account/repository,
   * credential or authorization changes, and deny revoked bindings until fresh
   * operator authorization. A relay restart never supplies that authorization. */
  resolveCaller(context: GitHubCallerContext): Promise<unknown>;
  broker(caller: () => Promise<GitHubOperationCaller>): {
    execute(request: GitHubOperationRequest, signal?: AbortSignal): Promise<unknown>;
  };
  /** Native authenticated operator confirmation for this exact caller, epoch,
   * repository and complete request. Never model assent or a reusable grant.
   * Missing capability denies writes; changing selection invalidates approval.
   */
  confirmWrite?(
    caller: GitHubOperationCaller,
    request: GitHubOperationRequest,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /** Private, independently authorized delegation. No inheritance of root grants;
   * unknown or read-only reviewers must be denied affected writes. Rechecked at
   * each manager caller guard, including receipt delivery. */
  authorizeDescendant?(
    context: GitHubCallerContext,
    caller: GitHubOperationCaller,
    request: GitHubOperationRequest,
  ): Promise<boolean>;
  /** Subscribe to this exact selected binding/epoch. Must close the subscribe vs
   * revocation race (deliver an already invalidated binding immediately). Events
   * contain identifiers only. No account/provider bytes or global event stream. */
  watch(caller: GitHubOperationCaller, invalidated: (event: unknown) => void): () => void;
}

const helloSchema = z.strictObject({
  version: z.literal(1),
  capabilities: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).max(64),
  installationRef: ref,
  runtimeRef: ref,
});
const safeCodes = new Set([
  'REQUEST_INVALID',
  'CALLER_DENIED',
  'REQUEST_CONFLICT',
  'ISOLATION_UNPROVEN',
  'CANCELLED',
  'BINDING_INVALID',
  'MAPPING_CHANGED',
  'MAPPING_INVALID',
  'MAPPING_AMBIGUOUS',
  'SELECTION_REQUIRED',
  'SCOPE_MISMATCH',
  'CREDENTIAL_STALE',
  'REVOKED',
  'ACCOUNT_UNAVAILABLE',
  'ACCESS_UNVERIFIED',
  'TARGET_MISMATCH',
  'REMOTE_DENIED',
  'REDIRECT_DENIED',
  'RESPONSE_INVALID',
  'JOURNAL_UNAVAILABLE',
  'PERMISSION_REQUIRED',
  'ELEVATION_REQUIRED',
  'ARTIFACT_REQUIRED',
  'OIDC_REQUIRED',
  'APP_REQUIRED',
  'LOGS_UNAVAILABLE',
  'BRANCH_CHANGED',
]);
function denied(): never {
  throw new Error('CALLER_DENIED');
}

const invalidationSchema = callerSchema.extend({ kind: z.enum(['revoked', 'selectionChanged']) });

/** Local resources are private to a physical runtime, caller and turn. They
 * never cache authorization, receipts or remote state across sessions/restarts.
 * M remains the owner of the durable write journal and read-only reconciliation. */
export class ScopedGitHubOperations {
  private closed = false;
  private readonly pending = new Map<
    symbol,
    { context: GitHubCallerContext; abort: AbortController }
  >();
  async execute(
    host: GitHubHostConnection | undefined,
    context: GitHubCallerContext,
    active: (write: boolean) => boolean,
    input: unknown,
    requestSignal?: AbortSignal,
  ) {
    if (this.closed) return { error: 'CANCELLED' };
    if (
      [...this.pending.values()].filter((item) => item.context.sessionRef === context.sessionRef)
        .length >= 64
    )
      return { error: 'REQUEST_LIMIT' };
    const key = Symbol();
    const abort = new AbortController();
    this.pending.set(key, { context, abort });
    try {
      return await executeScopedGitHubOperation(
        host,
        context,
        active,
        input,
        requestSignal ? AbortSignal.any([abort.signal, requestSignal]) : abort.signal,
      );
    } finally {
      this.pending.delete(key);
    }
  }
  closeSession(sessionRef: string) {
    for (const resource of this.pending.values())
      if (resource.context.sessionRef === sessionRef) resource.abort.abort();
  }
  closeTurn(sessionRef: string, runtimeRef: string, callerRef: string, turnRef: string) {
    for (const resource of this.pending.values()) {
      const context = resource.context;
      if (
        context.sessionRef === sessionRef &&
        context.runtimeRef === runtimeRef &&
        context.callerRef === callerRef &&
        context.turnRef === turnRef
      )
        resource.abort.abort();
    }
  }
  close() {
    this.closed = true;
    for (const resource of this.pending.values()) resource.abort.abort();
  }
}

export async function executeScopedGitHubOperation(
  host: GitHubHostConnection | undefined,
  context: GitHubCallerContext,
  active: (write: boolean) => boolean,
  input: unknown,
  signal?: AbortSignal,
) {
  const command = parseGitHubOperation(input);
  if (!command) return { error: 'REQUEST_INVALID' };
  if (!host) return { error: 'HOST_UNAVAILABLE' };
  const write = isGitHubWrite(command);
  // Capture before the first await; caller and connector changes invalidate all
  // subsequent guards, including manager checks before actual network dispatch.
  let connector: string | undefined;
  let selected: string | undefined;
  const abort = new AbortController();
  const operationSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let invalidation = 'CANCELLED';
  let unwatch: (() => void) | undefined;
  let enteredBroker = false;
  function fail(code: string): never {
    throw new Error(code);
  }
  function whileAuthorized<T>(operation: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancelled = () => reject(new Error(invalidation));
      operationSignal.addEventListener('abort', cancelled, { once: true });
      if (operationSignal.aborted) cancelled();
      operation
        .then(resolve, reject)
        .finally(() => operationSignal.removeEventListener('abort', cancelled));
    });
  }
  try {
    const caller = async (): Promise<GitHubOperationCaller> => {
      if (operationSignal.aborted) fail(invalidation);
      if (!active(write)) denied();
      const hello = helloSchema.safeParse(
        await whileAuthorized(
          host.hello({
            api: 'github-host',
            versions: [1],
            requiredCapabilities: ['github-operations-v1'],
          }),
        ),
      );
      if (
        !hello.success ||
        !hello.data.capabilities.includes('github-operations-v1') ||
        new Set(hello.data.capabilities).size !== hello.data.capabilities.length
      )
        fail('CONNECTOR_MISMATCH');
      const identity = JSON.stringify([hello.data.installationRef, hello.data.runtimeRef]);
      if (connector !== undefined && connector !== identity) fail('CONNECTOR_MISMATCH');
      connector = identity;
      if (!active(write)) denied();
      if (operationSignal.aborted) fail(invalidation);
      const result = callerSchema.safeParse(
        await whileAuthorized(host.resolveCaller(Object.freeze({ ...context }))),
      );
      if (!active(write)) denied();
      if (
        !result.success ||
        result.data.callerRef !== context.callerRef ||
        result.data.sessionRef !== context.sessionRef ||
        result.data.workspaceRef !== context.workspaceRef
      )
        denied();
      const identityOfSelection = JSON.stringify(result.data);
      if (selected !== undefined && selected !== identityOfSelection) fail('MAPPING_CHANGED');
      selected = identityOfSelection;
      if (context.callerRef !== context.rootRef) {
        if (
          !host.authorizeDescendant ||
          (await whileAuthorized(
            host.authorizeDescendant(
              Object.freeze({ ...context }),
              Object.freeze(result.data),
              structuredClone(command),
            ),
          )) !== true
        )
          denied();
        if (!active(write)) denied();
        if (operationSignal.aborted) fail(invalidation);
      }
      return Object.freeze(result.data);
    };
    const initial = await caller();
    if (typeof host.watch !== 'function') fail('ISOLATION_UNPROVEN');
    unwatch = host.watch(initial, (event) => {
      const parsed = invalidationSchema.safeParse(event);
      if (!parsed.success) return;
      const { kind, ...scope } = parsed.data;
      if (JSON.stringify(scope) !== JSON.stringify(initial)) return;
      invalidation = kind === 'revoked' ? 'REVOKED' : 'MAPPING_CHANGED';
      abort.abort();
    });
    if (typeof unwatch !== 'function') fail('ISOLATION_UNPROVEN');
    await caller();
    if (write) {
      if (
        !host.confirmWrite ||
        (await whileAuthorized(
          host.confirmWrite(initial, structuredClone(command), operationSignal),
        )) !== true
      )
        fail('CONFIRMATION_REQUIRED');
      await caller();
    }
    enteredBroker = true;
    const result = await host.broker(caller).execute(command, operationSignal);
    await caller();
    const parsed = receiptSchema.safeParse(result);
    if (
      !parsed.success ||
      parsed.data.targetId !== command.target.id ||
      (parsed.data.log && command.operation !== 'actions.run.logs')
    )
      fail('RESPONSE_INVALID');
    return parsed.data;
  } catch (error) {
    // M uses AccountStoreError.code. Never forward provider messages, paths or bodies.
    const code = operationSignal.aborted
      ? invalidation
      : error && typeof error === 'object' && 'code' in error
        ? error.code
        : error instanceof Error
          ? error.message
          : '';
    return {
      error:
        typeof code === 'string' &&
        (safeCodes.has(code) || ['CONNECTOR_MISMATCH', 'CONFIRMATION_REQUIRED'].includes(code))
          ? code
          : 'ACCESS_UNVERIFIED',
      // Once M may have entered a write, loss of authority cannot establish
      // non-dispatch. Preserve uncertainty and the original request reference;
      // only M's durable journal may reconcile after fresh authorization.
      ...(write && enteredBroker
        ? { outcome: 'unknown' as const, requestRef: command.requestRef }
        : {}),
    };
  } finally {
    try {
      unwatch?.();
    } catch {
      /* No private provider failure reaches diagnostics. */
    }
  }
}
