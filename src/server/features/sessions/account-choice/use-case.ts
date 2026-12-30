/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  accountListSchema,
  accountRefSchema,
} from '../../../../shared/contracts/codex-accounts.js';
import {
  independentSessionSchema,
  type IndependentSession,
  type SessionAccountChoice,
} from '../../../../shared/contracts/session-account-choice.js';
import {
  parseSessionAccount,
  sessionAccountKey,
  type AccountBinding,
} from '../model/account-binding.js';
import type { RelaySessionSnapshot } from '../model/relay-session.js';

/** Optional PRIVATE native authority. read is advisory; create must atomically
 * recheck the episode, source association, permitted purpose/accounts and current
 * provider/workspace policy while reserving the new binding. Deny quota evasion.
 * No history, prompts, plans, queued turns or account switching is accepted.
 * A callback returning true or a browser confirmation never grants authority.
 */
export interface IndependentSessionHost {
  read(input: { source: AccountBinding; episodeRef: string }): Promise<unknown>;
  create(input: {
    source: AccountBinding;
    episodeRef: string;
    sessionId: string;
    workspaceId: string;
    workspacePath: string;
    selection: { accountRef: string };
  }): Promise<unknown>;
}
const policySchema = z.strictObject({ accountRefs: z.array(accountRefSchema).max(1000) });
export function createSessionAccountChoices(deps: {
  list?: () => Promise<unknown>;
  local?: () => Promise<unknown>;
  legacy?(): Promise<void>;
  find(id: string): RelaySessionSnapshot | null;
  failure(id: string): { code: string; turnId: string } | null;
  host?: IndependentSessionHost;
}) {
  function source(id: string) {
    const session = deps.find(id);
    if (!session) throw new Error('ACCOUNT_UNAVAILABLE');
    const failure = deps.failure(id);
    const limited = failure?.code === 'usageLimitExceeded';
    const episodeRef =
      limited && session.account?.mode === 'managed'
        ? createHash('sha256')
            .update(JSON.stringify([sessionAccountKey(session), failure.turnId]))
            .digest('hex')
        : null;
    return { session, limited, episodeRef };
  }
  return {
    async read(id?: string): Promise<SessionAccountChoice> {
      const current = id ? source(id) : null;
      const base = {
        available: Boolean(deps.list),
        defaultAccountRef: null,
        accounts: [],
        pinned: current
          ? { managed: current.session.account?.mode === 'managed', label: null }
          : null,
        limited: current?.limited ?? false,
        episodeRef: current?.episodeRef ?? null,
      } satisfies SessionAccountChoice;
      if (deps.local && !deps.list) {
        const pin = current?.session.account;
        if (current)
          return {
            ...base,
            local: true,
            pinned: { managed: false, label: pin?.mode === 'local' ? pin.label : 'default' },
          };
        const list = accountListSchema.parse(await deps.local());
        return {
          ...base,
          local: true,
          available: true,
          defaultAccountRef: list.defaultAccountRef,
          accounts: list.accounts
            .filter((row) => row.status === 'active')
            .map(({ accountRef, label }) => ({ accountRef, label })),
        };
      }
      if (!deps.list) {
        if (!current) {
          if (!deps.legacy) throw new Error('ACCOUNT_UNAVAILABLE');
          await deps.legacy();
        }
        return base;
      }
      const list = accountListSchema.parse(await deps.list());
      const pinnedRef =
        current?.session.account?.mode === 'managed'
          ? current.session.account.binding.accountRef
          : null;
      const pinned = current
        ? {
            managed: current.session.account?.mode === 'managed',
            label: list.accounts.find((account) => account.accountRef === pinnedRef)?.label ?? null,
          }
        : null;
      let eligible = list.accounts.filter((account) => account.status === 'active');
      if (current) {
        eligible = [];
        if (current.episodeRef && current.session.account?.mode === 'managed' && deps.host) {
          try {
            const policy = policySchema.parse(
              await deps.host.read({
                source: current.session.account.binding,
                episodeRef: current.episodeRef,
              }),
            );
            eligible = list.accounts.filter(
              (account) =>
                account.status === 'active' && policy.accountRefs.includes(account.accountRef),
            );
          } catch {
            /* Missing/denied/unknown native policy never enables an alternative. */
          }
        }
        if (
          source(id!).episodeRef !== current.episodeRef ||
          sessionAccountKey(source(id!).session) !== sessionAccountKey(current.session)
        )
          throw new Error('ACCOUNT_UNAVAILABLE');
      }
      return {
        ...base,
        defaultAccountRef: list.defaultAccountRef,
        pinned,
        accounts: eligible.map(({ accountRef, label }) => ({ accountRef, label })),
      };
    },
    async create(input: {
      sessionId: string;
      workspaceId: string;
      workspacePath: string;
      provider: string;
      selection?: { accountRef: string };
      independent: IndependentSession;
    }) {
      const consent = independentSessionSchema.parse(input.independent);
      if (input.provider !== 'codex' || !input.selection || !deps.host)
        throw new Error('INDEPENDENT_SESSION_DENIED');
      const current = source(consent.sourceSessionId);
      const choices = await this.read(consent.sourceSessionId);
      if (
        !current.episodeRef ||
        current.episodeRef !== consent.episodeRef ||
        !choices.accounts.some((account) => account.accountRef === input.selection!.accountRef) ||
        current.session.account?.mode !== 'managed' ||
        source(consent.sourceSessionId).episodeRef !== consent.episodeRef
      )
        throw new Error('INDEPENDENT_SESSION_DENIED');
      const binding = await deps.host.create({
        source: current.session.account.binding,
        episodeRef: consent.episodeRef,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        workspacePath: input.workspacePath,
        selection: input.selection,
      });
      if (source(consent.sourceSessionId).episodeRef !== consent.episodeRef)
        throw new Error('INDEPENDENT_SESSION_DENIED');
      return parseSessionAccount({ mode: 'managed', binding });
    },
  };
}
export type SessionAccountChoices = ReturnType<typeof createSessionAccountChoices>;
