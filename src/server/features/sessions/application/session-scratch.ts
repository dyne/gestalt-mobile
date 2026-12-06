/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { LlmProvider } from '../../../../shared/contracts/llm-provider.js';

export type SessionScratchContext = Readonly<{
  workspacePath: string;
  ownerId: string;
  /** Durable workspace metadata. Disposable payload uses environment.TMPDIR. */
  directory: string;
  environment: Readonly<Record<string, string>>;
}>;

export type ServiceScratchLease = SessionScratchContext & {
  release(): Promise<void>;
};

/** The selected workspace and durable relay identity, never a command's cwd. */
export interface SessionScratch {
  reserveRuntime?(session: Readonly<{ id: string; workspacePath: string }>): void;
  assertAvailable?(sessionId: string): void;
  borrow?(session: Readonly<{ id: string; workspacePath: string }>): Promise<ServiceScratchLease>;
  allocate(
    session: Readonly<{ id: string; workspacePath: string }>,
  ): Promise<SessionScratchContext>;
  associateProviderThread(
    session: Readonly<{ id: string; workspacePath: string }>,
    provider: LlmProvider,
    threadId: string,
  ): Promise<void>;
}
