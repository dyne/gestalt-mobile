<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import type {
    HttpProxyDisplay,
    HttpProxySnapshot,
  } from '../../../shared/contracts/http-proxy.js';
  import { relayFeedback } from '../feedback/relay-messages.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';

  let { active, toastQueue }: { active: boolean; toastQueue?: ToastQueue } = $props();

  let snapshot = $state.raw<HttpProxySnapshot | null>(null);
  let draft = $state('');
  let reading: AbortController | undefined;
  let loading = $state(false);
  let loadFailed = $state(false);
  let action = $state<'save' | 'clear' | null>(null);
  const canEdit = $derived(snapshot !== null && !loading && !loadFailed && action === null);

  async function request(init?: RequestInit): Promise<HttpProxySnapshot> {
    const response = await fetch('/api/configuration/http-proxy', init);
    if (!response.ok) throw await response.json().catch(() => undefined);
    return (await response.json()) as HttpProxySnapshot;
  }

  function cancelRead(): void {
    reading?.abort();
    reading = undefined;
    loading = false;
  }

  async function refresh(): Promise<void> {
    cancelRead();
    const controller = new AbortController();
    reading = controller;
    loading = true;
    loadFailed = false;
    try {
      const current = await request({ signal: controller.signal });
      if (reading === controller) snapshot = current;
    } catch (error) {
      if (reading !== controller) return;
      loadFailed = true;
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(error, 'HTTP_PROXY_UNAVAILABLE'),
      });
    } finally {
      if (reading === controller) {
        reading = undefined;
        loading = false;
      }
    }
  }

  $effect(() => {
    if (!active) {
      draft = '';
      return;
    }
    void refresh();
    return cancelRead;
  });

  async function update(url: string | null): Promise<void> {
    if (!canEdit || (url === null ? snapshot?.saved == null : url === '')) return;
    action = url === null ? 'clear' : 'save';
    try {
      const saved = await request({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      cancelRead();
      loadFailed = false;
      snapshot = saved;
      draft = '';
    } catch (error) {
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(error, 'HTTP_PROXY_SAVE_FAILED'),
      });
    } finally {
      action = null;
    }
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    void update(draft.trim());
  }
</script>

{#snippet proxyText(proxy: HttpProxyDisplay)}
  <code>{proxy.address}</code>
  {#if proxy.authenticated}
    <span class="credentials">Credentials hidden</span>
  {/if}
{/snippet}

<section class="proxy-settings" aria-labelledby="configuration-http-proxy">
  <h4 id="configuration-http-proxy">HTTP proxy</h4>
  {#if snapshot && !loadFailed}
    <dl aria-live="polite">
      <div>
        <dt>Current</dt>
        <dd>
          {#if snapshot.active.source === 'saved'}
            {@render proxyText(snapshot.active.proxy)}
          {:else if snapshot.active.source === 'environment'}
            Inherited from the launch environment
          {:else}
            No proxy configured
          {/if}
        </dd>
      </div>
      <div>
        <dt>Saved for next start</dt>
        <dd>
          {#if snapshot.saved}
            {@render proxyText(snapshot.saved)}
          {:else if snapshot.inheritsProxy}
            Use the launch environment
          {:else}
            No proxy saved
          {/if}
        </dd>
      </div>
    </dl>
    <p class="hint" role="status">
      {snapshot.pending
        ? 'Restart the relay to apply the saved change.'
        : 'Proxy changes take effect after a relay restart.'}
    </p>
    <form novalidate onsubmit={save}>
      <label for="configuration-proxy-url">Proxy URL</label>
      <input
        id="configuration-proxy-url"
        type="url"
        autocomplete="off"
        spellcheck="false"
        autocapitalize="off"
        placeholder="https://proxy.example:8443"
        value={draft}
        oninput={(event) => (draft = event.currentTarget.value)}
        disabled={!canEdit}
      />
      <div class="actions">
        <button type="button" disabled={!canEdit || !snapshot.saved} onclick={() => update(null)}>
          {action === 'clear' ? 'Clearing…' : 'Clear saved proxy'}
        </button>
        <button type="submit" class="save" disabled={!canEdit || draft.trim() === ''}>
          {action === 'save' ? 'Saving…' : 'Save proxy'}
        </button>
      </div>
    </form>
  {:else if loadFailed}
    <button type="button" class="retry" onclick={refresh}>Reload proxy settings</button>
  {:else}
    <p class="hint" role="status">Loading proxy settings…</p>
  {/if}
</section>

<style>
  .proxy-settings {
    display: grid;
    gap: 0.625rem;
    min-inline-size: 0;
    margin-block-start: 1rem;
    padding-block-start: 1rem;
    border-block-start: 1px solid var(--theme-divider);
  }

  h4,
  p,
  dl,
  dd {
    margin: 0;
  }

  h4 {
    font-size: 1rem;
    line-height: 1.3;
  }

  dl,
  form {
    display: grid;
    gap: 0.5rem;
    min-inline-size: 0;
  }

  dt,
  form label {
    font-weight: 600;
  }

  dt,
  dd,
  .hint {
    font-size: 0.875rem;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  dd {
    margin-block-start: 0.125rem;
  }

  .credentials {
    display: block;
  }

  dd code {
    word-break: break-all;
  }

  input {
    min-inline-size: 0;
    padding: 0.5rem 0.625rem;
    font: 1rem / 1.4 var(--theme-font-code);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  button {
    max-inline-size: 100%;
    padding-inline: 0.75rem;
    white-space: normal;
  }

  .save:not(:disabled) {
    border-color: var(--theme-accent);
    background-color: var(--theme-accent);
    color: var(--theme-accent-contrast);
  }

  .save:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--theme-accent), var(--theme-text) 12%);
  }

  .retry {
    justify-self: start;
  }
</style>
