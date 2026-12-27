/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Compose readSecret into M createHostGitHubProvider, then supply withSecret
 * through the private GitHubManagementHost browserInput port. No process-global
 * token, exported environment, queue, disk storage or runtime tool is involved. */
export function createGitHubSecretInput(hostPrompt: (signal: AbortSignal) => Promise<Uint8Array>) {
  const context = new AsyncLocalStorage<{ secret: Uint8Array; consumed: boolean }>();
  return {
    async readSecret(signal: AbortSignal): Promise<Uint8Array> {
      if (signal.aborted) throw new Error('AUTH_CANCELLED');
      const active = context.getStore();
      if (!active) return hostPrompt(signal);
      if (active.consumed) throw new Error('REQUEST_CONFLICT');
      active.consumed = true;
      return active.secret;
    },
    async withSecret<T>(secret: Uint8Array, operation: () => Promise<T>): Promise<T> {
      if (context.getStore()) {
        secret.fill(0);
        throw new Error('REQUEST_CONFLICT');
      }
      try {
        return await context.run({ secret, consumed: false }, operation);
      } finally {
        secret.fill(0);
      }
    },
  };
}
