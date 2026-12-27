/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { expect, it, vi } from 'vitest';
import { createGitHubSecretInput } from './github-secret-input.js';
it('isolates overlapping transient operations and unrelated native prompts, consuming bytes only once', async () => {
  const prompt = vi.fn(async () => Uint8Array.of(9));
  const channel = createGitHubSecretInput(prompt);
  const signal = new AbortController().signal;
  const a = Uint8Array.of(1),
    b = Uint8Array.of(2);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = channel.withSecret(a, async () => {
    await held;
    expect((await channel.readSecret(signal))[0] === 1).toBe(true);
    await expect(channel.readSecret(signal)).rejects.toThrow('REQUEST_CONFLICT');
  });
  try {
    expect((await channel.readSecret(signal))[0] === 9).toBe(true);
    await channel.withSecret(b, async () => {
      expect((await channel.readSecret(signal))[0] === 2).toBe(true);
    });
  } finally {
    release();
    await first;
  }
  expect(a.every((byte) => byte === 0) && b.every((byte) => byte === 0)).toBe(true);
  expect(prompt).toHaveBeenCalledTimes(1);
});
it('clears bytes on failure and refuses cancelled reads', async () => {
  const channel = createGitHubSecretInput(async () => Uint8Array.of(9));
  const bytes = Uint8Array.of(1);
  const abort = new AbortController();
  abort.abort();
  await expect(
    channel.withSecret(bytes, async () => {
      await channel.readSecret(abort.signal);
    }),
  ).rejects.toThrow('AUTH_CANCELLED');
  expect(bytes.every((byte) => byte === 0)).toBe(true);
});
