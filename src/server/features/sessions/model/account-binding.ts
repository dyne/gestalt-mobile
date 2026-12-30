/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Public account-host v1 projection. These identifiers never grant authority. */
export type AccountBinding = Readonly<{
  bindingRef: string;
  accountRef: string;
  principalRef: string;
  workspaceRef: string;
  sessionRef: string;
  sessionEpoch: number;
  credentialGeneration: number;
  scopeRevision: number;
}>;

export type LocalLogin = { mode: 'local'; accountRef: string; label: string };
export type SessionAccount =
  { mode: 'legacy' } | LocalLogin | { mode: 'managed'; binding: AccountBinding };

/** Private read-only preparation association; no session grant or credential. */
export type PreparedAccount = Readonly<{
  accountRef: string;
  principalRef: string;
  sessionEpoch: number;
  credentialGeneration: number;
  scopeRevision: number;
  hostIdentity: string;
  workspaceId: string;
  workspacePath: string;
  profile: string;
  sandbox: 'workspace-write';
  approvalPolicy: 'never';
}>;

/** Includes grant epoch/generation and account; never use labels or the installation default. */
export function sessionAccountKey(session: {
  id: string;
  account?: SessionAccount;
  provider?: string;
  workspacePath?: string;
}): string {
  return JSON.stringify([
    session.id,
    session.provider,
    session.workspacePath,
    parseSessionAccount(session.account ?? { mode: 'legacy' }),
  ]);
}

export function parseSessionAccount(value: unknown): SessionAccount {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('BINDING_INVALID');
  const account = value as Record<string, unknown>;
  if (account.mode === 'legacy' && Object.keys(account).length === 1) return { mode: 'legacy' };
  if (
    account.mode === 'local' &&
    Object.keys(account).length === 3 &&
    typeof account.accountRef === 'string' &&
    /^local_[a-f0-9-]{36}$/.test(account.accountRef) &&
    typeof account.label === 'string' &&
    /^[a-z][a-z0-9_-]{0,47}$/.test(account.label) &&
    !['default', 'list'].includes(account.label)
  )
    return { mode: 'local', accountRef: account.accountRef, label: account.label };
  if (account.mode !== 'managed' || Object.keys(account).length !== 2)
    throw new Error('BINDING_INVALID');
  const binding = account.binding as Record<string, unknown> | null;
  const refs = ['bindingRef', 'accountRef', 'principalRef', 'workspaceRef', 'sessionRef'] as const;
  const counters = ['sessionEpoch', 'credentialGeneration', 'scopeRevision'] as const;
  if (
    !binding ||
    typeof binding !== 'object' ||
    Array.isArray(binding) ||
    Object.keys(binding).length !== refs.length + counters.length ||
    refs.some(
      (key) =>
        typeof binding[key] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(binding[key] as string),
    ) ||
    counters.some((key) => !Number.isSafeInteger(binding[key]) || (binding[key] as number) < 1)
  )
    throw new Error('BINDING_INVALID');
  return {
    mode: 'managed',
    binding: {
      bindingRef: binding.bindingRef as string,
      accountRef: binding.accountRef as string,
      principalRef: binding.principalRef as string,
      workspaceRef: binding.workspaceRef as string,
      sessionRef: binding.sessionRef as string,
      sessionEpoch: binding.sessionEpoch as number,
      credentialGeneration: binding.credentialGeneration as number,
      scopeRevision: binding.scopeRevision as number,
    },
  };
}
