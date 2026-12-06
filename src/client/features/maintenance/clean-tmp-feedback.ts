/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { CleanTmpResult } from '../../../shared/contracts/tmp-cleanup.js';
import type { ToastInput } from '../feedback/toast-queue.js';
import { cleanupFolderPreview } from '../feedback/cleanup-folder-feedback.js';

const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? '' : 's'}`;

/** Workspace categories overlap; protected folders are already part of skipped. */
export function cleanTmpFeedback(result: CleanTmpResult): ToastInput {
  const { folders, workspaces, reasons, failedFolders, compaction } = result;
  const partial = result.status === 'partial';
  const parts: string[] = [];
  if (partial) parts.push('Cleanup incomplete.');
  if (folders.removed) {
    parts.push(
      `Removed ${count(folders.removed, 'temporary folder')} in ${count(workspaces.removed, 'workspace')}.`,
    );
  } else {
    parts.push(
      !partial && !folders.skipped
        ? 'No temporary folders to remove.'
        : 'No temporary folders removed.',
    );
  }
  if (reasons.protected) parts.push(`Kept ${count(reasons.protected, 'protected folder')}.`);
  const otherSkipped = Math.max(0, folders.skipped - reasons.protected);
  if (otherSkipped) parts.push(`Skipped ${count(otherSkipped, 'other folder')}.`);
  const failureIndex = parts.length;
  if (folders.failed) parts.push(`Could not remove ${count(folders.failed, 'folder')}.`);
  if (workspaces.unavailable) {
    parts.push(`Could not check ${count(workspaces.unavailable, 'workspace')}.`);
  }
  if (reasons.unavailable > workspaces.unavailable) {
    // Discovery failures do not establish a workspace or folder count.
    parts.push('Some locations could not be checked.');
  }
  if (compaction?.status === 'compacted') {
    const size =
      compaction.bytes >= 1048576
        ? `${(compaction.bytes / 1048576).toFixed(1)} MiB`
        : `${Math.ceil(compaction.bytes / 1024)} KiB`;
    parts.push(`Reclaimed ${size} from the session database.`);
  } else if (compaction?.status === 'busy') {
    parts.push('The session database is busy. Try Clean TMP again when sessions are idle.');
  } else if (compaction?.status === 'lowSpace') {
    parts.push('Free more disk space before compacting the session database.');
  } else if (compaction?.status === 'unavailable') {
    parts.push('Could not compact the session database.');
  }
  if (partial) parts.push('Try Clean TMP again.');
  // Do not deduplicate by a fixed code: a later run can have different counts.
  const reclaimed =
    folders.removed > 0 || (compaction?.status === 'compacted' && compaction.bytes > 0);
  const kind = !partial && reclaimed ? 'success' : 'error';
  const message = parts.join(' ');
  const details = (failedFolders ?? []).map(
    ({ workspaceName, relativePath }) => `“${relativePath}” in “${workspaceName}”`,
  );
  if (folders.failed && details.length)
    parts[failureIndex] = `Could not remove ${cleanupFolderPreview(details, folders.failed)}.`;
  const labels = {
    protected: 'Saved session or contained workspace',
    busy: 'Cleanup or publication lock busy, or folder changed',
    lease: 'Unreleased or invalid lease',
    unrecognized: 'Unrecognized ownership or nested scratch',
    unsafe: 'Filesystem safety check failed',
    unavailable: 'Unavailable',
    io: 'Filesystem error',
  };
  for (const folder of result.skippedFolders ?? [])
    details.push(
      `${labels[folder.reason]} — “${folder.relativePath}” in “${folder.workspaceName}”`,
    );
  if (!details.length) return { kind, message };
  return { kind, message: parts.join(' '), history: { message, details } };
}
