/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import GitCommitSettings from './GitCommitSettings.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('tests a fingerprint without saving and clears it to switch off signing', async () => {
  const saved = { name: 'Dev', email: 'dev@example.invalid', fingerprint: '' };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(Response.json({ verified: true }))
    .mockResolvedValueOnce(Response.json(saved));
  vi.stubGlobal('fetch', fetch);
  render(GitCommitSettings);
  await screen.findByDisplayValue('Dev');
  const key = screen.getByLabelText(/GPG fingerprint/);
  expect(screen.queryByRole('checkbox')).toBeNull();
  await fireEvent.input(key, { target: { value: 'ab '.repeat(20) } });
  await fireEvent.click(screen.getByText('Test signing'));
  await screen.findByText(/Test signature verified/);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/configuration/git-commit/test',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ ...saved, fingerprint: 'AB'.repeat(20) }),
    }),
  );
  await fireEvent.input(key, { target: { value: '' } });
  await waitFor(() => expect(screen.getByText('Test signing').hasAttribute('disabled')).toBe(true));
  await fireEvent.click(screen.getByText('Save Git settings'));
  await screen.findByText('Git settings saved.');
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/configuration/git-commit',
    expect.objectContaining({ method: 'PUT', body: JSON.stringify(saved) }),
  );
});
