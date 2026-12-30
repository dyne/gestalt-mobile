/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { lstatSync } from 'node:fs';
import { z } from 'zod';
import {
  parseSessionAccount,
  sessionAccountKey,
  type PreparedAccount,
} from '../../features/sessions/model/account-binding.js';
import type { RelaySessionSnapshot } from '../../features/sessions/model/relay-session.js';
import type { SqliteSessionRepository } from '../persistence/sqlite-session-repository.js';
import type { AppServer, AppServerLaunchInput } from '../codex/session-runtime.js';
import {
  accountHostSelection,
  negotiateAccountHost,
  type AccountHostConnection,
  type CatalogIdentity,
} from './account-host.js';
import { managedCodexRequest, managedCodexResult } from './managed-codex-translation.js';
import type { AllowanceScope } from '../codex/codex-allowance.js';
import type { WeeklyResetAccount } from '../../features/catalog/application/codex-auto-reset.js';
import type { localLogins } from './local-logins.js';
import { CodexAllowanceReader } from '../codex/codex-allowance.js';

const catalogIdentitySchema = z.strictObject({
  accountRef: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  principalRef: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  sessionEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  credentialGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scopeRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

/** Private composition boundary. Stock never-managed compatibility is deny-only;
 * it grants no native managed admission or rollback protection.
 */
export class AccountRuntime {
  private readonly identities = new Map<string, string>();
  key(session: RelaySessionSnapshot): string {
    return JSON.stringify([
      sessionAccountKey(session),
      this.identities.get(session.id) ?? 'unknown',
    ]);
  }
  constructor(
    private readonly sessions: SqliteSessionRepository,
    private readonly legacyLaunch: (input: AppServerLaunchInput) => AppServer,
    private readonly markerPath: string,
    private readonly host?: AccountHostConnection,
    private readonly verifiedSession?: (session: RelaySessionSnapshot) => void,
    private readonly logins?: ReturnType<typeof localLogins>,
  ) {}

  async assertLegacy(): Promise<void> {
    if (this.sessions.accountInstallationManaged()) throw new Error('DOWNGRADE_DENIED');
    if (this.host) {
      let state: unknown;
      try {
        state = await this.host.inspect();
      } catch {
        throw new Error('MANAGED_UNSUPPORTED');
      }
      if (state === 'managed') {
        this.sessions.markAccountManaged();
        throw new Error('ACCOUNT_REQUIRED');
      }
      if (state !== 'unconfigured') throw new Error('MANAGED_UNSUPPORTED');
    }
    this.assertLegacySnapshot();
  }
  private assertLegacySnapshot(): void {
    if (this.sessions.accountInstallationManaged()) throw new Error('DOWNGRADE_DENIED');
    try {
      lstatSync(this.markerPath);
      this.sessions.markAccountManaged();
      throw new Error('DOWNGRADE_DENIED');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('DOWNGRADE_DENIED');
    }
    if (this.sessions.accountInstallationManaged()) throw new Error('DOWNGRADE_DENIED');
  }

  async select(input: Parameters<ReturnType<typeof accountHostSelection>['create']>[0]) {
    if (!this.host) {
      await this.assertLegacy();
      if (input.selection !== undefined) {
        if (!this.logins || input.provider !== 'codex') throw new Error('MANAGED_UNSUPPORTED');
        const { accounts } = await this.logins.list();
        const selected = accounts.find((row) => row.accountRef === input.selection?.accountRef);
        if (!selected || selected.status !== 'active') throw new Error('ACCOUNT_UNAVAILABLE');
        return parseSessionAccount({
          mode: 'local',
          accountRef: selected.accountRef,
          label: selected.label,
        });
      }
      return { mode: 'legacy' as const };
    }
    return accountHostSelection(this.host, {
      managed: () => this.sessions.markAccountManaged(),
      legacy: () => this.assertLegacy(),
    }).create(input);
  }

  async prepareCatalog(
    input: {
      workspaceId: string;
      workspacePath: string;
      profile: string;
      sandbox: string;
      approvalPolicy: string;
    },
    expected?: PreparedAccount,
  ) {
    const state = this.host ? await this.host.inspect() : 'unconfigured';
    if (state === 'unconfigured') {
      await this.assertLegacy();
      if (expected) throw new Error('DOWNGRADE_DENIED');
      return null;
    }
    if (state !== 'managed' || !this.host?.catalog) throw new Error('MANAGED_CATALOG_UNSUPPORTED');
    if (input.sandbox !== 'workspace-write' || input.approvalPolicy !== 'never')
      throw new Error('ISOLATION_UNPROVEN');
    const parameters = {
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      profile: input.profile,
      sandbox: 'workspace-write' as const,
      approvalPolicy: 'never' as const,
    };
    const identity = await negotiateAccountHost(this.host, true);
    const read = async (accountRef?: string) => {
      const value = await this.host!.catalog!.read({
        ...parameters,
        ...(accountRef ? { selection: { accountRef } } : {}),
      });
      return catalogIdentitySchema.parse(value);
    };
    const account = await read(expected?.accountRef);
    const scope: PreparedAccount = { ...account, hostIdentity: identity, ...parameters };
    if (expected && JSON.stringify(scope) !== JSON.stringify(expected))
      throw new Error('CREDENTIAL_STALE');
    const assertCurrent = async () => {
      if (
        (await this.host!.inspect()) !== 'managed' ||
        (await negotiateAccountHost(this.host!, true)) !== identity ||
        JSON.stringify(await read(account.accountRef)) !== JSON.stringify(account)
      )
        throw new Error('CREDENTIAL_STALE');
    };
    await assertCurrent();
    return {
      scope,
      assertCurrent,
      launch: async (): Promise<AppServer> => {
        await assertCurrent();
        const process = await this.host!.catalog!.launch({
          ...parameters,
          selection: { accountRef: account.accountRef },
          expected: account as CatalogIdentity,
        });
        if (!process.closeAndWait) {
          process.close();
          throw new Error('MANAGED_CATALOG_UNSUPPORTED');
        }
        let closed = false;
        const close = () => {
          closed = true;
          process.close();
        };
        return {
          close,
          closeAndWait: async () => {
            close();
            await process.closeAndWait!();
          },
          rpc: {
            request: async (method, params) => {
              if (
                closed ||
                ![
                  'initialize',
                  'initialized',
                  'ping',
                  'config/read',
                  'model/list',
                  'skills/list',
                ].includes(method)
              )
                throw new Error('OPERATION_DENIED');
              await assertCurrent();
              const result = await process.rpc.request(method, managedCodexRequest(method, params));
              await assertCurrent();
              if (closed) throw new Error('CREDENTIAL_STALE');
              return managedCodexResult(method, result);
            },
            onNotification: () => () => {},
            onServerRequest: () => () => {},
          },
        };
      },
    };
  }

  async selectPrepared(
    input: Parameters<ReturnType<typeof accountHostSelection>['create']>[0],
    scope: PreparedAccount,
  ) {
    const catalog = await this.prepareCatalog(scope, scope);
    if (
      !catalog ||
      input.workspaceId !== scope.workspaceId ||
      input.workspacePath !== scope.workspacePath ||
      input.provider !== 'codex'
    )
      throw new Error('BINDING_INVALID');
    const account = await this.select({ ...input, selection: { accountRef: scope.accountRef } });
    if (
      account.mode !== 'managed' ||
      ['accountRef', 'principalRef', 'sessionEpoch', 'credentialGeneration', 'scopeRevision'].some(
        (key) =>
          account.binding[key as keyof CatalogIdentity] !== scope[key as keyof CatalogIdentity],
      )
    )
      throw new Error('CREDENTIAL_STALE');
    await catalog.assertCurrent();
    return account;
  }

  private current(session: RelaySessionSnapshot, catalog = false): RelaySessionSnapshot {
    if (this.sessions.accountInvalidated(session.id)) throw new Error('BINDING_INVALID');
    const stored = this.sessions.find(session.id);
    if (!stored && (!catalog || session.threadId !== null)) throw new Error('BINDING_INVALID');
    const account = stored?.account ?? this.sessions.reservedAccount(session.id);
    if (
      !account ||
      sessionAccountKey({ ...session, account }) !== sessionAccountKey(session) ||
      (stored &&
        (stored.workspaceId !== session.workspaceId ||
          stored.provider !== session.provider ||
          stored.workspacePath !== session.workspacePath))
    )
      throw new Error('BINDING_INVALID');
    return stored ?? session;
  }

  private async verified(session: RelaySessionSnapshot, catalog = false) {
    const current = this.current(session, catalog);
    if (current.account?.mode !== 'managed') {
      await this.assertLegacy();
      if (current.account?.mode === 'local') {
        if (!this.logins || this.host) throw new Error('ACCOUNT_UNAVAILABLE');
        return { session: current, identity: current.account.accountRef };
      }
      return { session: current, identity: 'legacy' };
    }
    this.sessions.markAccountManaged();
    if (
      !current.executionPolicy ||
      current.executionPolicy.approvalPolicy !== 'never' ||
      current.executionPolicy.sandbox !== 'workspace-write'
    )
      throw new Error('ISOLATION_UNPROVEN');
    if (!this.host || !this.host.validateBinding || !this.host.launch)
      throw new Error('MANAGED_UNSUPPORTED');
    try {
      if ((await this.host.inspect()) !== 'managed') throw new Error('DOWNGRADE_DENIED');
      const identity = await negotiateAccountHost(this.host, true);
      const binding = await this.host.validateBinding({
        binding: current.account.binding,
        workspaceId: current.workspaceId,
        workspacePath: current.workspacePath,
      });
      const account = parseSessionAccount({ mode: 'managed', binding });
      return { session: { ...current, account }, identity };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      throw new Error(
        [
          'MANAGED_UNSUPPORTED',
          'DOWNGRADE_DENIED',
          'BINDING_INVALID',
          'REVOKED',
          'PRINCIPAL_MISMATCH',
          'ACCOUNT_UNAVAILABLE',
          'CREDENTIAL_STALE',
          'SESSION_STALE',
          'WORKSPACE_CHANGED',
          'ISOLATION_UNPROVEN',
        ].includes(code)
          ? code
          : 'BINDING_INVALID',
      );
    }
  }

  async revalidate(
    session: RelaySessionSnapshot,
    purpose?: 'catalog',
  ): Promise<RelaySessionSnapshot> {
    try {
      const verified = await this.verified(session, purpose === 'catalog');
      if (sessionAccountKey(verified.session) !== sessionAccountKey(session)) {
        this.sessions.renewAccount(session.id, session.account!, verified.session.account!);
        this.identities.set(session.id, verified.identity);
        const current = this.sessions.find(session.id)!;
        this.verifiedSession?.(current);
        return current;
      }
      this.current(session, purpose === 'catalog'); // Recheck local ownership after delayed host verification.
      this.identities.set(session.id, verified.identity);
      this.verifiedSession?.(verified.session);
      return verified.session;
    } catch (error) {
      this.pause(session);
      throw error;
    }
  }

  private pause(session: RelaySessionSnapshot): void {
    try {
      const current = this.sessions.find(session.id);
      if (current && sessionAccountKey(current) === sessionAccountKey(session))
        this.sessions.save({
          ...current,
          state: 'attentionRequired',
          desiredState: 'stopped',
          activeTurnId: null,
          updatedAt: new Date().toISOString(),
        });
    } catch {
      /* Corrupt/uncertain rows remain quarantined; never replace their binding. */
    }
  }

  private async pinned(
    session: RelaySessionSnapshot,
    identity?: string,
    catalog = false,
  ): Promise<string> {
    const verified = await this.verified(session, catalog);
    if (
      sessionAccountKey(verified.session) !== sessionAccountKey(session) ||
      (identity !== undefined && identity !== verified.identity)
    )
      throw new Error('CREDENTIAL_STALE');
    this.current(session, catalog);
    this.verifiedSession?.(session);
    return verified.identity;
  }

  private usageKeys(session: RelaySessionSnapshot) {
    if (session.account?.mode !== 'managed') throw new Error('MANAGED_UNSUPPORTED');
    const identity = this.identities.get(session.id);
    if (!identity) throw new Error('BINDING_INVALID');
    const principal = JSON.stringify([
      JSON.parse(identity)[0],
      session.account.binding.principalRef,
    ]);
    return {
      principal,
      generation: JSON.stringify([
        identity,
        principal,
        session.account.binding.credentialGeneration,
        session.account.binding.scopeRevision,
      ]),
    };
  }

  async allowanceScope(session: RelaySessionSnapshot): Promise<AllowanceScope> {
    session = await this.revalidate(session);
    if (session.account?.mode === 'local' || session.account?.mode === 'legacy') {
      const key = session.account.mode === 'local' ? session.account.accountRef : 'legacy';
      return {
        key,
        assertCurrent: async () => {
          await this.pinned(session, key);
        },
        read: () =>
          new CodexAllowanceReader(session.workspacePath, (input) =>
            this.launch({ ...input, session }),
          ).read(),
      };
    }
    if (session.account?.mode !== 'managed' || !this.host?.usage)
      throw new Error('MANAGED_UNSUPPORTED');
    const identity = this.identities.get(session.id)!;
    const { generation } = this.usageKeys(session);
    const input = {
      binding: session.account.binding,
      workspaceId: session.workspaceId,
      workspacePath: session.workspacePath,
    };
    const assertCurrent = async () => {
      await this.pinned(session, identity);
    };
    return {
      key: generation,
      assertCurrent,
      read: async () => {
        await assertCurrent();
        const value = await this.host!.usage!.read(input);
        await assertCurrent();
        // Project only bounded public counters from the private authority.
        const percent = value.weeklyRemainingPercent;
        const reset = value.weeklyResetsAt;
        const count = value.resetsAvailable;
        return {
          weeklyRemainingPercent:
            typeof percent === 'number' &&
            Number.isFinite(percent) &&
            percent >= 0 &&
            percent <= 100
              ? percent
              : null,
          weeklyResetsAt:
            Number.isSafeInteger(reset) && reset! >= 0 && reset! <= 8_640_000_000_000
              ? reset
              : null,
          resetsAvailable: Number.isSafeInteger(count) && count! >= 0 ? count : null,
        };
      },
    };
  }

  async resetPrincipal(session: RelaySessionSnapshot): Promise<string> {
    session = await this.revalidate(session);
    if (session.account?.mode === 'local') return session.account.accountRef;
    return session.account?.mode === 'managed' ? this.usageKeys(session).principal : 'legacy';
  }

  // Comparing live writers must not renew or pause another session.
  sharesResetScope(session: RelaySessionSnapshot, source: WeeklyResetAccount): boolean {
    const identity = this.identities.get(session.id);
    if (!identity) return false;
    if (session.account?.mode === 'local')
      return identity === source.principal && identity === source.generation;
    if (session.account?.mode !== 'managed')
      return (
        identity === 'legacy' && source.principal === undefined && source.generation === undefined
      );
    if (identity === 'legacy') return false;
    const keys = this.usageKeys(session);
    return keys.principal === source.principal && keys.generation === source.generation;
  }

  weeklyResetAccount(
    session: RelaySessionSnapshot,
    allowed: () => boolean,
  ): WeeklyResetAccount | null {
    if (session.account?.mode !== 'managed' || !this.host?.usage) return null;
    const identity = this.identities.get(session.id);
    if (!identity) return null;
    const keys = this.usageKeys(session);
    const input = {
      binding: session.account.binding,
      workspaceId: session.workspaceId,
      workspacePath: session.workspacePath,
    };
    const guard = async (current = () => true) => {
      await this.pinned(session, identity);
      if (!allowed() || !current()) throw new Error('CODEX_RESET_SESSION_CHANGED');
    };
    return {
      ...keys,
      current: allowed,
      readCandidate: async (now) => {
        await guard();
        const candidate = await this.host!.usage!.resetCandidate({ ...input, now });
        await guard();
        if (
          !candidate ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.claimRef) ||
          !Number.isSafeInteger(candidate.weeklyResetsAt) ||
          candidate.weeklyResetsAt <= 0 ||
          candidate.weeklyResetsAt > 8_640_000_000_000
        )
          return null;
        return { creditId: candidate.claimRef, weeklyResetsAt: candidate.weeklyResetsAt };
      },
      redeem: async (claimRef, requestId, current = () => true) => {
        await guard(current);
        const confirmed = await this.host!.usage!.consumeReset(
          { ...input, claimRef, requestId },
          () => allowed() && current(),
        );
        // Record a confirmed debit after cancellation too. Never retry an
        // already-dispatched native debit; controller fences govern resumption.
        return confirmed === true;
      },
    };
  }

  async launch(input: AppServerLaunchInput): Promise<AppServer> {
    const session = input.session;
    if (!session) await this.assertLegacy();
    const catalog = input.purpose === 'catalog';
    const identity = session ? await this.pinned(session, undefined, catalog) : 'legacy';
    if (session) this.identities.set(session.id, identity);
    let process: AppServer;
    if (session?.account?.mode === 'managed') {
      try {
        process = await this.host!.launch!({
          profile: input.profile,
          cwd: input.cwd,
          environment: input.environment,
          binding: session.account.binding,
          workspaceId: session.workspaceId,
        });
      } catch {
        throw new Error('MANAGED_UNSUPPORTED');
      }
    } else if (session?.account?.mode === 'local') {
      const home = await this.logins!.resolve(session.account);
      await this.pinned(session, identity, catalog);
      process = this.legacyLaunch({
        profile: input.profile,
        cwd: input.cwd,
        environment: { ...input.environment, CODEX_HOME: home },
      });
    } else
      process = this.legacyLaunch({
        profile: input.profile,
        cwd: input.cwd,
        ...(input.environment ? { environment: input.environment } : {}),
      });
    if (session?.account?.mode === 'managed' && !process.closeAndWait) {
      process.close();
      throw new Error('MANAGED_UNSUPPORTED');
    }
    let closed = false;
    const close = () => {
      closed = true;
      process.close();
    };
    const guard = async () => {
      try {
        if (closed) throw new Error('BINDING_INVALID');
        if (session) await this.pinned(session, identity, catalog);
        else await this.assertLegacy();
        if (closed) throw new Error('BINDING_INVALID');
      } catch (error) {
        const alreadyClosed = closed;
        close();
        if (session && !alreadyClosed) this.pause(session);
        throw error;
      }
    };
    try {
      await guard();
    } catch (error) {
      await process.closeAndWait?.();
      throw error;
    }
    let ingress = Promise.resolve();
    return {
      close,
      ...(process.closeAndWait
        ? {
            closeAndWait: async () => {
              close();
              await process.closeAndWait!();
            },
          }
        : {}),
      onExit: process.onExit?.bind(process),
      rpc: {
        request: async (method, params, current) => {
          if (
            catalog &&
            ![
              'initialize',
              'initialized',
              'ping',
              'config/read',
              'model/list',
              'skills/list',
            ].includes(method)
          ) {
            close();
            throw new Error('OPERATION_DENIED');
          }
          await guard();
          if (current && !current()) throw new Error('CODEX_RESET_SESSION_CHANGED');
          const translated =
            session?.account?.mode === 'managed' ? managedCodexRequest(method, params) : params;
          const result = await (current
            ? process.rpc.request(method, translated, current)
            : process.rpc.request(method, translated));
          // A native confirmed debit must survive cancellation after dispatch.
          // This bounded allowance-only call never returns provider prose.
          if (method !== 'account/rateLimitResetCredit/consume') await guard();
          return session?.account?.mode === 'managed' ? managedCodexResult(method, result) : result;
        },
        onNotification: (listener) => {
          return process.rpc.onNotification((notification) => {
            // Preserve stock synchronous ordering; the existing installation
            // deny fence still applies before each legacy notification.
            if (!this.host && session?.account?.mode !== 'managed') {
              try {
                if (closed) return;
                this.assertLegacySnapshot();
                listener(notification);
              } catch {
                close();
              }
            } else
              ingress = ingress
                .then(() => guard())
                .then(() => listener(notification))
                .catch(() => undefined);
          });
        },
        onServerRequest: (listener) =>
          process.rpc.onServerRequest((request) => {
            if (!this.host && session?.account?.mode !== 'managed')
              try {
                if (closed) throw new Error('BINDING_INVALID');
                this.assertLegacySnapshot();
                return listener(request).then((result) => {
                  if (closed) throw new Error('BINDING_INVALID');
                  this.assertLegacySnapshot();
                  return result;
                });
              } catch (error) {
                return Promise.reject(error);
              }
            // Admission preserves wire order, but a pending user response must not
            // hold up later notifications which can settle that very request.
            return new Promise((resolve, reject) => {
              const admitted = ingress.then(async () => {
                await guard();
                void listener(request)
                  .then(async (result) => {
                    await guard();
                    resolve(result);
                  })
                  .catch(reject);
              });
              ingress = admitted.catch(() => undefined);
              void admitted.catch(reject);
            });
          }),
        ...(process.rpc.onServerResponseSettled
          ? { onServerResponseSettled: process.rpc.onServerResponseSettled.bind(process.rpc) }
          : {}),
      },
    };
  }
}
