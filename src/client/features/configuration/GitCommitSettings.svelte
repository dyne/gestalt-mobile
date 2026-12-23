<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onMount } from 'svelte';
  import {
    defaultGitCommitSettings,
    gitCommitSettings,
  } from '../../../shared/contracts/git-commit.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';

  let { toastQueue }: { toastQueue?: ToastQueue } = $props();
  const path = '/api/configuration/git-commit';
  let draft = $state({ ...defaultGitCommitSettings });
  let ready = $state(false);
  let busy = $state(false);
  let signing = $derived(Boolean(draft.fingerprint.trim()));
  let result = $state('');

  async function request(action: 'load' | 'save' | 'test') {
    if (busy) return;
    result = '';
    const parsed = gitCommitSettings.safeParse(draft);
    if (action !== 'load' && (!parsed.success || (action === 'test' && !signing))) {
      toastQueue?.enqueue({
        kind: 'error',
        message:
          'Enter a name and email with an optional full GPG fingerprint, or clear all fields to use Git defaults.',
      });
      return;
    }
    busy = true;
    try {
      const response = await fetch(
        path + (action === 'test' ? '/test' : ''),
        action === 'load'
          ? undefined
          : {
              method: action === 'test' ? 'POST' : 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(parsed.data),
            },
      );
      if (!response.ok) throw new Error();
      const saved = await response.json();
      if (action === 'test') {
        if (saved.verified !== true) throw new Error();
        result = 'Test signature verified. Settings have not been changed.';
      } else {
        draft = gitCommitSettings.parse(saved);
        ready = true;
        if (action === 'save') result = 'Git settings saved.';
      }
    } catch {
      toastQueue?.enqueue({
        kind: 'error',
        message:
          action === 'test'
            ? 'Could not sign and verify. Check the fingerprint and unlock the signing key on the host.'
            : 'Could not ' + action + ' Git settings.',
      });
    } finally {
      busy = false;
    }
  }
  onMount(() => {
    void request('load');
  });
</script>

<div class="settings-section">
  <p>
    Use this identity for both author and committer across workspaces. Clear all fields to restore
    Git defaults.
  </p>
  <form
    onsubmit={(event) => {
      event.preventDefault();
      void request('save');
    }}
    oninput={() => (result = '')}
  >
    <label for="git-name">Committer name</label>
    <input
      id="git-name"
      disabled={!ready || busy}
      maxlength="128"
      bind:value={draft.name}
      autocomplete="off"
    />
    <label for="git-email">Committer email</label>
    <input
      id="git-email"
      type="email"
      disabled={!ready || busy}
      maxlength="254"
      bind:value={draft.email}
      autocomplete="off"
    />
    <label for="git-fingerprint">GPG fingerprint (optional)</label>
    <input
      id="git-fingerprint"
      disabled={!ready || busy}
      maxlength="128"
      bind:value={draft.fingerprint}
      autocomplete="off"
      spellcheck="false"
      aria-describedby="git-signing"
    />
    <p class="hint" id="git-signing">
      {signing
        ? 'Signing required. The host must be able to unlock this key.'
        : draft.name.trim()
          ? 'Signing off. Enter a full fingerprint to require signed commits.'
          : 'Use the full fingerprint to enable signing.'} Never enter a private key or passphrase.
    </p>
    <p class="hint">
      The host commit tool uses saved settings immediately. Start a new agent session to refresh
      shell commands.
    </p>
    <div class="settings-actions">
      {#if !ready && !busy}<button type="button" onclick={() => void request('load')}>Retry</button
        >{/if}
      <button
        type="button"
        disabled={!ready || busy || !signing}
        onclick={() => void request('test')}>Test signing</button
      >
      <button class="save" type="submit" disabled={!ready || busy}>Save Git settings</button>
    </div>
    <p role="status">{busy ? 'Working…' : result}</p>
  </form>
</div>
