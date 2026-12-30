/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomUUID } from 'node:crypto';
import {
  accountActionSchema,
  accountListSchema,
  accountStatusSchema,
  type AccountAction,
  type AccountOperation,
  type CodexAccountsSnapshot,
} from '../../../../shared/contracts/codex-accounts.js';

/** Host-only M manager API. Never attach it to the model-facing AppServer.
 * The host authorizes each operation and retains all native admission gates.
 * Login URLs, codes, provider IDs, tokens and errors never cross this port.
 */
export interface CodexAccountManager {
  list(): Promise<unknown>;
  status(input: { accountRef: string }): Promise<unknown>;
  add(input: { label: string }, signal?: AbortSignal): Promise<unknown>;
  authenticate(input: { accountRef: string }, signal?: AbortSignal): Promise<unknown>;
  refresh(input: { accountRef: string }, signal?: AbortSignal): Promise<unknown>;
  rename(input: { accountRef: string; label: string }): Promise<unknown>;
  setDefault(input: { accountRef: string | null }): Promise<unknown>;
  remove(input: { accountRef: string }): Promise<unknown>;
}

function safeCode(error: unknown): NonNullable<AccountOperation['code']> {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  return code === 'AUTH_CANCELLED' ||
    code === 'AUTH_FAILED' ||
    code === 'ISOLATION_UNPROVEN' ||
    code === 'ACCOUNT_UNAVAILABLE'
    ? code
    : 'ACCOUNT_OPERATION_FAILED';
}

export function createCodexAccounts(
  manager: CodexAccountManager | undefined,
  activeSessions: (accountRef: string) => number,
  admit: () => Promise<unknown> = async () => {},
  local?: () => Promise<unknown>,
) {
  const operations = new Map<
    string,
    { snapshot: AccountOperation; abort: AbortController; expires: number }
  >();
  let closed = false;
  function prune() {
    for (const [id, operation] of operations) {
      if (
        operation.expires < Date.now() &&
        !['pending', 'cancelling'].includes(operation.snapshot.state)
      )
        operations.delete(id);
    }
  }
  async function available() {
    if (!manager || closed) throw new Error('MANAGED_UNSUPPORTED');
    await admit();
    return manager;
  }
  return {
    async read(): Promise<CodexAccountsSnapshot> {
      if (!manager && local) {
        const list = accountListSchema.parse(await local());
        return {
          ...list,
          available: true,
          local: true,
          accounts: list.accounts.map((account) => ({
            ...account,
            activeSessions: activeSessions(account.accountRef),
            reading: null,
          })),
        };
      }
      if (!manager) return { available: false, defaultAccountRef: null, accounts: [] };
      const host = await available();
      const list = accountListSchema.parse(await host.list());
      const accounts: CodexAccountsSnapshot['accounts'] = [];
      for (const account of list.accounts) {
        let reading: CodexAccountsSnapshot['accounts'][number]['reading'] = null;
        try {
          const value = accountStatusSchema.parse(
            await host.status({ accountRef: account.accountRef }),
          );
          if (value.accountRef === account.accountRef && value.status === account.status)
            reading = value;
        } catch {
          /* Per-account readings may be offline or unsupported; never substitute quota. */
        }
        accounts.push({ ...account, reading, activeSessions: activeSessions(account.accountRef) });
      }
      // Refresh registry/default after delayed provider reads. Never publish a stale default as current.
      const current = accountListSchema.parse(await host.list());
      if (JSON.stringify(current) !== JSON.stringify(list)) throw new Error('ACCOUNT_UNAVAILABLE');
      return { available: true, defaultAccountRef: current.defaultAccountRef, accounts };
    },
    async change(candidate: AccountAction): Promise<AccountOperation> {
      const input = accountActionSchema.parse(candidate);
      const host = await available();
      prune();
      if (
        operations.size >= 16 ||
        [...operations.values()].some((operation) =>
          ['pending', 'cancelling'].includes(operation.snapshot.state),
        )
      )
        throw new Error('ACCOUNT_OPERATION_BUSY');
      const operationRef = randomUUID();
      const abort = new AbortController();
      const entry = {
        snapshot: { operationRef, state: 'pending', code: null } as AccountOperation,
        abort,
        expires: Date.now() + 600000,
      };
      operations.set(operationRef, entry);
      const timer = setTimeout(() => abort.abort(), 300000);
      timer.unref();
      // Do not retain, return or record the native result/error body.
      void (async () => {
        try {
          await admit();
          if (closed || abort.signal.aborted) throw { code: 'AUTH_CANCELLED' };
          if (input.action === 'add') await host.add({ label: input.label }, abort.signal);
          else if (input.action === 'authenticate' || input.action === 'refresh')
            await host[input.action]({ accountRef: input.accountRef }, abort.signal);
          else if (input.action === 'rename')
            await host.rename({ accountRef: input.accountRef, label: input.label });
          else if (input.action === 'default')
            await host.setDefault({ accountRef: input.accountRef });
          else await host.remove({ accountRef: input.accountRef });
          entry.snapshot = { operationRef, state: 'completed', code: null };
        } catch (error) {
          entry.snapshot = { operationRef, state: 'failed', code: safeCode(error) };
        } finally {
          clearTimeout(timer);
        }
      })();
      return { ...entry.snapshot };
    },
    async operation(operationRef: string, cancel = false): Promise<AccountOperation | null> {
      await available();
      prune();
      const entry = operations.get(operationRef);
      if (!entry) return null;
      if (cancel && entry.snapshot.state === 'pending') {
        entry.snapshot = { ...entry.snapshot, state: 'cancelling' };
        entry.abort.abort();
      }
      return { ...entry.snapshot };
    },
    close() {
      closed = true;
      for (const entry of operations.values()) entry.abort.abort();
    },
  };
}
export type CodexAccounts = ReturnType<typeof createCodexAccounts>;
