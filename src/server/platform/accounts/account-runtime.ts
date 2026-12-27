/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { lstatSync } from 'node:fs';
import {
  parseSessionAccount,
  sessionAccountKey,
} from '../../features/sessions/model/account-binding.js';
import type { RelaySessionSnapshot } from '../../features/sessions/model/relay-session.js';
import type { SqliteSessionRepository } from '../persistence/sqlite-session-repository.js';
import type { AppServer, AppServerLaunchInput } from '../codex/session-runtime.js';
import {
  accountHostSelection,
  negotiateAccountHost,
  type AccountHostConnection,
} from './account-host.js';
import { managedCodexRequest, managedCodexResult } from './managed-codex-translation.js';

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
      if (input.selection !== undefined) throw new Error('MANAGED_UNSUPPORTED');
      await this.assertLegacy();
      return { mode: 'legacy' as const };
    }
    return accountHostSelection(this.host, {
      managed: () => this.sessions.markAccountManaged(),
      legacy: () => this.assertLegacy(),
    }).create(input);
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
        return this.sessions.find(session.id)!;
      }
      this.current(session, purpose === 'catalog'); // Recheck local ownership after delayed host verification.
      this.identities.set(session.id, verified.identity);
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
    return verified.identity;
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
        request: async (method, params) => {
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
          const result = await process.rpc.request(
            method,
            session?.account?.mode === 'managed' ? managedCodexRequest(method, params) : params,
          );
          await guard();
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
