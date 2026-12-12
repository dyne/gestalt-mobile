/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export function downloadFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    clickDownload(url, filename);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export async function downloadFileContent(
  url: string,
  filename: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<void> {
  // Let the browser stream the attachment straight to disk. Check access
  // first so missing files report through the normal relay error channel.
  const response = await fetcher(url, { method: 'HEAD', signal: signal ?? null });
  if (!response.ok) throw new Error('FILE_DOWNLOAD_FAILED');
  if (!signal?.aborted) clickDownload(url, filename);
}

function clickDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
  }
}
