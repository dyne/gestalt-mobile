/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { expect, it, vi } from 'vitest';
import { CodexModelCatalog } from './codex-model-catalog.js';

it('lists every app-server page and deduplicates model IDs', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({
      data: [{ id: 'first' }],
      nextCursor: 'next',
    })
    .mockResolvedValueOnce({ data: [{ id: 'second' }, { id: 'first' }], nextCursor: null });
  const close = vi.fn();
  const fallback = vi.fn();
  const catalog = new CodexModelCatalog(
    '/project',
    () => ({ rpc: { request }, close }),
    1000,
    fallback,
  );
  await expect(catalog.list()).resolves.toEqual(['first', 'second']);
  expect(request).toHaveBeenLastCalledWith('model/list', { cursor: 'next' });
  expect(close).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
});

it('reads the CLI catalog when the app-server handshake fails', async () => {
  const close = vi.fn();
  const fallback = vi.fn(async () => ['second', 'first']);
  const catalog = new CodexModelCatalog(
    '/project',
    () => ({ rpc: { request: vi.fn().mockRejectedValue(new Error('closed')) }, close }),
    1000,
    fallback,
  );
  await expect(catalog.list()).resolves.toEqual(['first', 'second']);
  expect(fallback).toHaveBeenCalledWith('/project');
  expect(close).toHaveBeenCalledOnce();
});
