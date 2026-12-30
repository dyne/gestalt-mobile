/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { z } from 'zod';
import {
  githubActionSchema,
  githubDiagnosticSchema,
  githubListSchema,
  githubRepositorySchema,
  githubStatusSchema,
  githubRemindersSchema,
  type GitHubAccountsSnapshot,
  type GitHubAction,
} from '../../../../shared/contracts/github-accounts.js';

/** Private operator port. Manager/resolver signatures match M's existing account
 * manager and repository resolver; their authorization and isolation gates remain
 * mandatory. Never attach this capability to the model-facing runtime. */
export interface GitHubManagementHost {
  manager: {
    list(): Promise<unknown>;
    status(input: { accountRef: string }): Promise<unknown>;
    add(
      input: { label: string; ownerId: string; repositoryIds: string[] },
      signal?: AbortSignal,
    ): Promise<unknown>;
    replace(
      input: { accountRef: string; ownerId: string; repositoryIds: string[] },
      signal?: AbortSignal,
    ): Promise<unknown>;
    rename(input: { accountRef: string; label: string }): Promise<unknown>;
    setDefault(input: { accountRef: string | null }): Promise<unknown>;
    remove(input: { accountRef: string }): Promise<unknown>;
    pollReminders(): Promise<unknown>;
  };
  resolver: {
    bind(input: {
      workspaceRef: string;
      repositoryRef: string;
      accountRef: string;
    }): Promise<unknown>;
    diagnose(input: { workspaceRef: string; repositoryRef: string }): Promise<unknown>;
  };
  /** Current host-owned inventory, never paths or model-provided selectors. */
  repositories(): Promise<unknown>;
  /** Operator attestation about the TLS terminator and every request-body recorder.
   * Absence refuses browser input. withSecret must use the same private readSecret
   * channel supplied to M createHostGitHubProvider, with no logging/instrumentation. */
  browserInput?: {
    bodyCaptureDisabled: true;
    withSecret<T>(secret: Uint8Array, operation: () => Promise<T>): Promise<T>;
  };
}

export function createGitHubAccounts(
  host?: GitHubManagementHost,
  cli?: {
    selected(): Promise<boolean>;
    login(token: Uint8Array, signal: AbortSignal): Promise<void>;
  },
) {
  let busy = false;
  let closed = false;
  const pending = new Set<AbortController>();
  const reminders = new Map<string, GitHubAccountsSnapshot['reminders']['due'][number]>();
  async function repositories() {
    if (!host || closed) throw new Error('ACCOUNT_UNAVAILABLE');
    return z
      .array(githubRepositorySchema)
      .max(256)
      .parse(await host.repositories());
  }
  return {
    browserInputAvailable: () => host?.browserInput?.bodyCaptureDisabled === true && !closed,
    cliInputAvailable: () => !!cli && !host && !closed,
    async cliLogin(secret: Uint8Array) {
      if (!cli || host || closed || busy) throw new Error('ACCOUNT_OPERATION_FAILED');
      busy = true;
      const abort = new AbortController();
      pending.add(abort);
      try {
        if (!(await cli.selected()) || abort.signal.aborted)
          throw new Error('ACCOUNT_OPERATION_FAILED');
        await cli.login(secret, abort.signal);
      } finally {
        secret.fill(0);
        pending.delete(abort);
        busy = false;
      }
    },
    async read(): Promise<GitHubAccountsSnapshot> {
      if (!host)
        return {
          available: false,
          browserEntryAvailable: false,
          defaultAccountRef: null,
          accounts: [],
          repositories: [],
          reminders: { due: [], nextAt: null },
        };
      if (closed) throw new Error('ACCOUNT_UNAVAILABLE');
      const list = githubListSchema.parse(await host.manager.list());
      const accounts: GitHubAccountsSnapshot['accounts'] = [];
      for (const account of list.accounts) {
        let reading = null;
        try {
          const value = githubStatusSchema.parse(
            await host.manager.status({ accountRef: account.accountRef }),
          );
          if (value.accountRef === account.accountRef && value.status === account.status)
            reading = value;
        } catch {
          /* Unknown status stays unknown; no native errors leave this port. */
        }
        accounts.push({ ...account, reading });
      }
      const due = githubRemindersSchema.parse(await host.manager.pollReminders());
      for (const item of due.due)
        reminders.set(
          JSON.stringify([item.accountRef, item.credentialGeneration, item.days]),
          item,
        );
      for (const [key, item] of reminders) {
        const account = accounts.find((value) => value.accountRef === item.accountRef);
        if (!account || account.reading?.credentialGeneration !== item.credentialGeneration)
          reminders.delete(key);
      }
      const inventory = await repositories();
      if (
        JSON.stringify(githubListSchema.parse(await host.manager.list())) !== JSON.stringify(list)
      )
        throw new Error('ACCOUNT_UNAVAILABLE');
      return {
        available: true,
        browserEntryAvailable: this.browserInputAvailable(),
        ...list,
        accounts,
        repositories: inventory,
        reminders: { due: [...reminders.values()].slice(-512), nextAt: due.nextAt },
      };
    },
    async change(candidate: GitHubAction, secret?: Uint8Array) {
      const input = githubActionSchema.parse(candidate);
      if (!host || closed || busy) throw new Error('ACCOUNT_OPERATION_FAILED');
      busy = true;
      const abort = new AbortController();
      pending.add(abort);
      const timer = setTimeout(() => abort.abort(), 60000);
      timer.unref();
      try {
        if (input.action === 'bind' || input.action === 'diagnose') {
          const { workspaceRef, repositoryRef } = input;
          if (
            !(await repositories()).some(
              (item) => item.workspaceRef === workspaceRef && item.repositoryRef === repositoryRef,
            )
          )
            throw new Error('ACCOUNT_OPERATION_FAILED');
          if (input.action === 'bind') {
            await host.resolver.bind({ workspaceRef, repositoryRef, accountRef: input.accountRef });
          } else
            return {
              diagnostic: githubDiagnosticSchema.parse(
                await host.resolver.diagnose({ workspaceRef, repositoryRef }),
              ),
            };
        } else if (input.action === 'add' || input.action === 'replace') {
          const { action, ...request } = input;
          const operation = () =>
            action === 'add'
              ? host.manager.add(request as Extract<GitHubAction, { action: 'add' }>, abort.signal)
              : host.manager.replace(
                  request as Extract<GitHubAction, { action: 'replace' }>,
                  abort.signal,
                );
          if (secret) {
            if (host.browserInput?.bodyCaptureDisabled !== true)
              throw new Error('ACCOUNT_OPERATION_FAILED');
            await host.browserInput.withSecret(secret, operation);
          } else await operation();
        } else if (input.action === 'rename')
          await host.manager.rename({ accountRef: input.accountRef, label: input.label });
        else if (input.action === 'default')
          await host.manager.setDefault({ accountRef: input.accountRef });
        else await host.manager.remove({ accountRef: input.accountRef });
        // Native mutation results are deliberately discarded, including any accidental secret fields.
        return { completed: true };
      } finally {
        secret?.fill(0);
        clearTimeout(timer);
        pending.delete(abort);
        busy = false;
      }
    },
    close() {
      closed = true;
      for (const abort of pending) abort.abort();
      reminders.clear();
    },
  };
}
export type GitHubAccounts = ReturnType<typeof createGitHubAccounts>;
