/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type CleanTmpOptions = Readonly<{ includeClosedSessions?: boolean }>;

export type CleanTmpFailedFolder = Readonly<{
  workspaceName: string;
  relativePath: string;
}>;

export const relayCompactionStatuses = [
  'preview',
  'compacted',
  'unchanged',
  'missing',
  'busy',
  'lowSpace',
  'unavailable',
] as const;

export type RelayCompactionResult = Readonly<{
  status: (typeof relayCompactionStatuses)[number];
  bytes: number;
}>;

export type CleanTmpResult = Readonly<{
  status: 'complete' | 'partial';
  compaction?: RelayCompactionResult;
  folders: Readonly<{ removed: number; skipped: number; failed: number }>;
  workspaces: Readonly<{
    /** Complete workspace scans without skipped/failed candidates. */
    cleaned: number;
    /** Workspaces with at least one removal; can overlap skipped/failed counts. */
    removed: number;
    skipped: number;
    failed: number;
    unavailable: number;
  }>;
  /** Includes workspace-discovery failures; these are not fabricated folder counts. */
  reasons: Readonly<
    Record<
      'protected' | 'busy' | 'lease' | 'unrecognized' | 'unsafe' | 'unavailable' | 'io',
      number
    >
  >;
  /** Workspace-relative locations identified during the full scan. */
  failedFolders?: readonly CleanTmpFailedFolder[];
  skippedFolders?: readonly (CleanTmpFailedFolder & { reason: keyof CleanTmpResult['reasons'] })[];
}>;
