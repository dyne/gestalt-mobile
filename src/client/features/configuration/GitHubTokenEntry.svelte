<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  let {
    ticket,
    expiresAt,
    ondone,
    onerror,
    oncancel,
  }: {
    ticket: string;
    expiresAt: number;
    ondone: () => void;
    onerror: () => void;
    oncancel: () => void;
  } = $props();
  let input: HTMLInputElement;
  let sending = $state(false);
  const abort = new AbortController();
  let pendingBytes: Uint8Array | null = null;
  function clear(): void {
    if (input) input.value = '';
    pendingBytes?.fill(0);
    abort.abort();
  }
  onMount(() => {
    const expiry = setTimeout(
      () => {
        clear();
        oncancel();
      },
      Math.max(0, expiresAt - Date.now()),
    );
    const changed = () => {
      clear();
      oncancel();
    };
    navigator.serviceWorker?.addEventListener('controllerchange', changed);
    return () => {
      clearTimeout(expiry);
      navigator.serviceWorker?.removeEventListener('controllerchange', changed);
    };
  });
  onDestroy(clear);
  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (sending) return;
    sending = true;
    // The secret never enters Svelte state, FormData, notifications or a URL.
    const bytes = new TextEncoder().encode(input.value);
    pendingBytes = bytes;
    input.value = '';
    try {
      if (
        location.protocol !== 'https:' ||
        !window.isSecureContext ||
        navigator.serviceWorker?.controller ||
        (await navigator.serviceWorker?.getRegistrations())?.length ||
        navigator.serviceWorker?.controller ||
        Date.now() >= expiresAt ||
        document.visibilityState !== 'visible'
      )
        throw new Error('BROWSER_ENTRY_UNAVAILABLE');
      const response = await fetch('/api/configuration/github-accounts/secret', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Gestalt-GitHub-Entry': ticket },
        body: bytes,
        signal: abort.signal,
      });
      if (!response.ok) throw new Error('ACCOUNT_OPERATION_FAILED');
      if (!abort.signal.aborted) ondone();
    } catch {
      if (!abort.signal.aborted) onerror();
    } finally {
      bytes.fill(0);
      pendingBytes = null;
    }
  }
</script>

<svelte:window onpagehide={clear} />
<svelte:document
  onvisibilitychange={() => {
    if (document.visibilityState !== 'visible') {
      clear();
      oncancel();
    }
  }}
/>

<form autocomplete="off" onsubmit={submit} data-private data-recording="off" data-sentry-mask>
  <p class="hint">
    Write-only entry. Never share this screen or record it. Submission clears the field immediately;
    leaving this tab or closing Configuration also clears it.
  </p>
  <label for="github-transient-token">GitHub token (hidden)</label>
  <input
    id="github-transient-token"
    type="password"
    bind:this={input}
    autocomplete="off"
    maxlength="512"
    required
    spellcheck="false"
    autocapitalize="off"
    data-1p-ignore
    data-lpignore="true"
    disabled={sending}
  />
  <div class="settings-actions">
    <button type="button" onclick={oncancel}>Cancel token entry</button>
    <button type="submit" disabled={sending}>{sending ? 'Submitting…' : 'Submit token once'}</button
    >
  </div>
</form>
