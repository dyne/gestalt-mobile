/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import {
  sessionAccountChoiceSchema,
  type SessionAccountChoice,
} from '../../../shared/contracts/session-account-choice.js';
import type { AutopilotSnapshot } from '../autopilot/contracts.js';
import type { RelaySession } from './relay-client.js';

export function sessionAccountStatusRevision(
  session: RelaySession,
  current?: AutopilotSnapshot,
): string {
  const snapshot = current ?? session.autopilot;
  return JSON.stringify([
    session.state,
    session.desiredState,
    session.threadId,
    session.activeTurnId,
    snapshot?.state,
    snapshot?.enabled,
    snapshot?.reason,
    snapshot?.providerFailure?.code,
    snapshot?.providerFailure?.httpStatusCode,
    snapshot?.providerRetry?.turnId,
    snapshot?.providerRetry?.pending,
  ]);
}

export type SessionAccountStatusReader = (
  id: string,
  revision: string,
) => Promise<SessionAccountChoice | null>;

/** App-owned in-flight reads only: no retained policy/identity cache. */
export function createSessionAccountStatusReader(
  fetcher: typeof fetch,
): SessionAccountStatusReader {
  type Job = {
    id: string;
    revision: string;
    started: boolean;
    promise: Promise<SessionAccountChoice | null>;
    resolve: (value: SessionAccountChoice | null) => void;
    reject: (error: unknown) => void;
  };
  const entries = new Map<string, { current: Job; next?: Job }>();
  const queue: Job[] = [];
  let running = 0;
  function job(id: string, revision: string): Job {
    let resolve!: Job['resolve'];
    let reject!: Job['reject'];
    const promise = new Promise<SessionAccountChoice | null>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    return { id, revision, started: false, promise, resolve, reject };
  }
  function pump() {
    while (running < 4 && queue.length) {
      const current = queue.shift()!;
      current.started = true;
      running++;
      // Row retirement fences consumers; only the transport deadline cancels HTTP.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      void Promise.resolve()
        .then(() =>
          fetcher(`/api/sessions/${encodeURIComponent(current.id)}/account-choice`, {
            cache: 'no-store',
            signal: controller.signal,
          }),
        )
        .then(async (response) => {
          if (response.status === 404) return null;
          if (!response.ok) throw new Error('ACCOUNT_UNAVAILABLE');
          return sessionAccountChoiceSchema.parse(await response.json());
        })
        .then(current.resolve, current.reject)
        .finally(() => {
          clearTimeout(timeout);
          running--;
          const entry = entries.get(current.id)!;
          if (entry.next) {
            entry.current = entry.next;
            delete entry.next;
            queue.push(entry.current);
          } else entries.delete(current.id);
          pump();
        });
    }
  }
  return (id, revision) => {
    const existing = entries.get(id);
    if (existing?.next) {
      existing.next.revision = revision;
      return existing.next.promise;
    }
    if (existing && (!existing.current.started || existing.current.revision === revision)) {
      existing.current.revision = revision;
      return existing.current.promise;
    }
    const pending = job(id, revision);
    if (existing) existing.next = pending;
    else {
      entries.set(id, { current: pending });
      queue.push(pending);
      pump();
    }
    return pending.promise;
  };
}
