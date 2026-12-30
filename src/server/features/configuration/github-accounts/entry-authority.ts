/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { randomUUID } from 'node:crypto';
import type { GitHubEnrollment } from '../../../../shared/contracts/github-accounts.js';
type Entry = GitHubEnrollment | { action: 'gh-login' };
export type GitHubEntryPermit = {
  session: string;
  input: Entry;
  issuedAt: number;
  expires: number;
};

/** Process-local authorizations contain only opaque session IDs and public
 * metadata. Restart requires fresh passkey verification. Never store a token. */
export function createGitHubEntryAuthority(now: () => number = Date.now) {
  const verified = new Map<string, number>();
  const tickets = new Map<string, GitHubEntryPermit>();
  function prune() {
    for (const [session, at] of verified)
      if (now() < at || now() - at > 300000) verified.delete(session);
    for (const [key, ticket] of tickets)
      if (ticket.expires <= now() || !verified.has(ticket.session)) tickets.delete(key);
  }
  return {
    verified(session: string) {
      prune();
      if (verified.size >= 256) verified.delete(verified.keys().next().value!);
      verified.set(session, now());
    },
    recent(session: string) {
      prune();
      return verified.has(session);
    },
    issue(session: string, input: Entry): string {
      prune();
      if (!verified.has(session) || tickets.size >= 256) throw new Error('VERIFICATION_REQUIRED');
      for (const [key, ticket] of tickets) if (ticket.session === session) tickets.delete(key);
      const key = randomUUID();
      tickets.set(key, {
        session,
        input: structuredClone(input),
        issuedAt: now(),
        expires: now() + 60000,
      });
      return key;
    },
    consume(session: string, key: string): GitHubEntryPermit | null {
      prune();
      const ticket = tickets.get(key);
      // Burn even on a mismatch. A copied ticket cannot be retried under another session.
      tickets.delete(key);
      return ticket?.session === session && verified.has(session) ? ticket : null;
    },
    usable(permit: GitHubEntryPermit): boolean {
      prune();
      return verified.has(permit.session) && now() >= permit.issuedAt && now() < permit.expires;
    },
    close() {
      verified.clear();
      tickets.clear();
    },
  };
}
export type GitHubEntryAuthority = ReturnType<typeof createGitHubEntryAuthority>;
