/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { parseSessionAccount } from '../../features/sessions/model/account-binding.js';
import type { startSession } from '../../features/sessions/start-session/use-case.js';
import type { AccountBinding } from '../../features/sessions/model/account-binding.js';
import type { PreparedAccount } from '../../features/sessions/model/account-binding.js';
import type { AppServer, AppServerLaunchInput } from '../codex/session-runtime.js';
import type { CodexAllowance } from '../../../shared/contracts/codex-allowance.js';
import type { CodexAccountManager } from '../../features/configuration/codex-accounts/use-case.js';
import type { IndependentSessionHost } from '../../features/sessions/account-choice/use-case.js';

type UsageBinding = { binding: AccountBinding; workspaceId: string; workspacePath: string };
export type CatalogInput = Pick<
  PreparedAccount,
  'workspaceId' | 'workspacePath' | 'profile' | 'sandbox' | 'approvalPolicy'
> & { selection?: { accountRef: string } };
export type CatalogIdentity = Pick<
  PreparedAccount,
  'accountRef' | 'principalRef' | 'sessionEpoch' | 'credentialGeneration' | 'scopeRevision'
>;

/** Private authenticated connection, supplied by the trusted installation owner.
 * Implementations derive workspace identity from the durable association, never the path alone.
 * createBinding reserves against the manager's default in one protected transaction.
 */
export interface AccountHostConnection {
  /** Optional private M createCodexAccountManager instance, authorized by the
   * trusted host operator channel. Login material stays in its native provider.
   * Presence never grants managed process admission or changes legacy state. */
  management?: CodexAccountManager;
  independentSessions?: IndependentSessionHost;
  inspect(): Promise<'unconfigured' | 'managed'>;
  hello(request: {
    api: 'account-host';
    versions: [1];
    requiredCapabilities: Array<'binding-v1' | 'codex-runtime-v1'>;
    optionalCapabilities: [];
  }): Promise<unknown>;
  createBinding(input: {
    sessionId: string;
    workspaceId: string;
    workspacePath: string;
    selection?: { accountRef: string };
  }): Promise<unknown>;
  /** Current protected principal verification; a renewal must retain the original association. */
  validateBinding?(input: {
    binding: AccountBinding;
    workspaceId: string;
    workspacePath: string;
  }): Promise<unknown>;
  /** Native admitted host process, with confirmed closeAndWait. The host owns
   * credential/process isolation, effective-policy and thread/output association
   * checks from M's runtime contract. No raw provider errors/account events.
   * Never maps to the ambient launcher or treats Mobile metadata as authority.
   */
  launch?(
    input: AppServerLaunchInput & { binding: AccountBinding; workspaceId: string },
  ): Promise<AppServer>;
  /** Optional native read-only preparation capability. No binding, thread,
   * credential mutation or default mutation is permitted. The native adapter
   * proves isolation and principal identity at every catalog dispatch and
   * refuses unsupported policy; paths/IDs supplied here never grant authority.
   */
  catalog?: {
    read(input: CatalogInput): Promise<CatalogIdentity>;
    launch(input: CatalogInput & { expected: CatalogIdentity }): Promise<AppServer>;
  };
  /** Optional private native capability. Account methods remain forbidden on
   * the model-facing process. Revalidate native principal/generation at each
   * dispatch. claimRef is a short-lived opaque handle, never a provider credit ID.
   * consumeReset must check allowed immediately before its native side effect.
   */
  usage?: {
    read(input: UsageBinding): Promise<CodexAllowance>;
    resetCandidate(input: UsageBinding & { now: number }): Promise<{
      claimRef: string;
      weeklyResetsAt: number;
    } | null>;
    consumeReset(
      input: UsageBinding & { claimRef: string; requestId: string },
      allowed: () => boolean,
    ): Promise<boolean>;
  };
}

export async function negotiateAccountHost(
  host: AccountHostConnection,
  runtime = false,
): Promise<string> {
  if (typeof host.hello !== 'function') throw new Error('MANAGED_UNSUPPORTED');
  const requiredCapabilities: Array<'binding-v1' | 'codex-runtime-v1'> = runtime
    ? ['binding-v1', 'codex-runtime-v1']
    : ['binding-v1'];
  const hello = await host.hello({
    api: 'account-host',
    versions: [1],
    requiredCapabilities,
    optionalCapabilities: [],
  });
  if (!hello || typeof hello !== 'object' || Array.isArray(hello))
    throw new Error('MANAGED_UNSUPPORTED');
  const record = hello as Record<string, unknown>;
  if (
    Object.keys(record).length !== 4 ||
    Object.keys(record).some(
      (key) => !['version', 'capabilities', 'installationRef', 'runtimeRef'].includes(key),
    ) ||
    record.version !== 1 ||
    !['installationRef', 'runtimeRef'].every(
      (key) =>
        typeof record[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(record[key] as string),
    ) ||
    !Array.isArray(record.capabilities) ||
    record.capabilities.length > 64 ||
    new Set(record.capabilities).size !== record.capabilities.length ||
    record.capabilities.some(
      (value) => typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value),
    ) ||
    requiredCapabilities.some((value) => !(record.capabilities as unknown[]).includes(value))
  )
    throw new Error('MANAGED_UNSUPPORTED');
  return JSON.stringify([record.installationRef, record.runtimeRef]);
}

export function accountHostSelection(
  host: AccountHostConnection,
  admission?: { managed(): void; legacy(): Promise<void> },
): NonNullable<Parameters<typeof startSession>[1]['accounts']> {
  return {
    async create(input) {
      try {
        const state = await host.inspect();
        if (state === 'unconfigured') {
          if (input.selection !== undefined) throw new Error('ACCOUNT_UNAVAILABLE');
          await admission?.legacy();
          return { mode: 'legacy' };
        }
        if (state !== 'managed' && state !== 'unconfigured') throw new Error('ACCOUNT_UNAVAILABLE');
        if (input.provider !== 'codex') throw new Error('ACCOUNT_UNAVAILABLE');
        admission?.managed();
        await negotiateAccountHost(host);
        const binding = await host.createBinding({
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          workspacePath: input.workspacePath,
          ...(input.selection === undefined ? {} : { selection: input.selection }),
        });
        return parseSessionAccount({ mode: 'managed', binding });
      } catch (error) {
        // The private adapter may fail with provider bodies or native paths.
        // Only fixed codes may reach HTTP failure recording and public guidance.
        const code = error instanceof Error ? error.message : '';
        throw new Error(
          [
            'REQUEST_INVALID',
            'ACCOUNT_UNAVAILABLE',
            'ACCOUNT_REQUIRED',
            'MANAGED_UNSUPPORTED',
            'BINDING_INVALID',
            'REVOKED',
            'PRINCIPAL_MISMATCH',
            'CAPABILITY_UNSUPPORTED',
            'VERSION_UNSUPPORTED',
            'DOWNGRADE_DENIED',
          ].includes(code)
            ? code
            : 'REQUEST_INVALID',
        );
      }
    },
  };
}
