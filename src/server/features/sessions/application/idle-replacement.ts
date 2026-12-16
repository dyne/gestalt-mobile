/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { RelaySessionSnapshot } from '../model/relay-session.js';

type Pending = { sessionId: string; closing: boolean; successorId?: string };
type ReplacementPorts = {
  occupant(
    workspacePath: string,
  ): { sessionId: string; replaceAllowed: boolean; retryClose?: boolean } | null;
  refresh(id: string): Promise<unknown>;
  find(id: string): RelaySessionSnapshot | null;
  blocked(workspacePath: string, id: string): boolean;
  release(session: RelaySessionSnapshot): void;
  close(id: string): Promise<void>;
  publish(session: RelaySessionSnapshot): Promise<void>;
};

/** One registry covers ordinary handoffs and supervisor launches in this relay. */
export class IdleReplacements {
  private readonly pending = new Map<string, Pending>();

  get active() {
    return this.pending.size > 0;
  }

  allows(workspace: string, id: string) {
    const current = this.pending.get(workspace);
    return !current || current.successorId === id;
  }

  closing(
    workspace: string,
  ): { sessionId: string; replaceAllowed: boolean; retryClose?: true } | undefined {
    const current = this.pending.get(workspace);
    return (
      current && {
        sessionId: current.sessionId,
        replaceAllowed: !current.closing,
        retryClose: true as const,
      }
    );
  }

  closed(workspace: string, id: string) {
    const current = this.pending.get(workspace);
    if (current?.sessionId === id && !current.successorId) this.pending.delete(workspace);
  }

  bind(deps: ReplacementPorts) {
    return async (
      workspacePath: string,
      id: string,
      next?: { priorUpdatedAt: string; session: RelaySessionSnapshot },
    ): Promise<boolean> => {
      const initial = deps.occupant(workspacePath);
      if (initial?.sessionId !== id || !initial.replaceAllowed) return false;
      if (!initial.retryClose) await deps.refresh(id);
      const occupant = deps.occupant(workspacePath);
      const session = deps.find(id);
      if (
        !session ||
        (next && (occupant?.retryClose || session.updatedAt !== next.priorUpdatedAt)) ||
        deps.blocked(workspacePath, id) ||
        occupant?.sessionId !== id ||
        !occupant.replaceAllowed
      )
        return false;
      // Recheck and mark the saved session as released before yielding to provider teardown.
      const replacement = { sessionId: id, closing: true, successorId: next?.session.id };
      this.pending.set(workspacePath, replacement);
      try {
        if (!occupant.retryClose) deps.release(session);
        await deps.close(id);
        if (next) {
          try {
            await deps.publish(next.session);
            return true;
          } finally {
            this.pending.delete(workspacePath);
          }
        }
        return !this.pending.has(workspacePath);
      } catch {
        if (deps.find(id)?.desiredState === 'active') this.pending.delete(workspacePath);
        replacement.successorId = undefined;
        return false;
      } finally {
        replacement.closing = false;
      }
    };
  }
}
