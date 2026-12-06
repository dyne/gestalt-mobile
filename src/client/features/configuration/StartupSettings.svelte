<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import type { StartupSettingsSnapshot } from '../../../shared/contracts/startup-settings.js';
  import { relayFeedback } from '../feedback/relay-messages.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';
  import { copyText } from '../sessions/clipboard.js';

  let { active, toastQueue }: { active: boolean; toastQueue?: ToastQueue } = $props();

  let snapshot = $state.raw<StartupSettingsSnapshot | null>(null);
  let draft = $state<string | null>(null);
  let reading: AbortController | undefined;
  let loadFailed = $state(false);
  let saving = $state(false);
  const defaultValue = $derived(snapshot?.savedRoot ?? snapshot?.effectiveRoot ?? '');
  const candidate = $derived(draft ?? defaultValue);
  const canSave = $derived(
    snapshot !== null && candidate.length > 0 && candidate !== snapshot.savedRoot,
  );

  async function request(init?: RequestInit): Promise<StartupSettingsSnapshot> {
    const response = await fetch('/api/configuration/startup-settings', init);
    if (!response.ok) throw await response.json().catch(() => undefined);
    return (await response.json()) as StartupSettingsSnapshot;
  }

  function cancelRead(): void {
    reading?.abort();
    reading = undefined;
  }

  async function refresh(): Promise<void> {
    cancelRead();
    const controller = new AbortController();
    reading = controller;
    loadFailed = false;
    try {
      const current = await request({ signal: controller.signal });
      if (reading === controller) snapshot = current;
    } catch (error) {
      if (reading !== controller) return;
      loadFailed = true;
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(error, 'STARTUP_SETTINGS_UNAVAILABLE'),
      });
    } finally {
      if (reading === controller) reading = undefined;
    }
  }

  $effect(() => {
    if (!active) return;
    void refresh();
    return cancelRead;
  });

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!canSave || saving) return;
    const submitted = candidate;
    saving = true;
    try {
      const saved = await request({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: submitted }),
      });
      cancelRead();
      loadFailed = false;
      snapshot = saved;
      if (draft === submitted) draft = null;
      toastQueue?.enqueue({
        kind: 'success',
        code: 'STARTUP_SETTINGS_SAVED',
        message: 'Workspace default saved for next start.',
      });
    } catch (error) {
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(error, 'STARTUP_SETTINGS_SAVE_FAILED'),
      });
    } finally {
      saving = false;
    }
  }

  async function copyDataDir(): Promise<void> {
    if (!snapshot) return;
    if (await copyText(snapshot.effectiveDataDir)) {
      toastQueue?.enqueue({
        kind: 'success',
        code: 'DATA_DIRECTORY_COPIED',
        message: 'Data directory copied.',
      });
    } else {
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(undefined, 'DATA_DIRECTORY_COPY_FAILED'),
      });
    }
  }
</script>

{#snippet pathText(path: string)}
  <code
    >{#each path.split(/(?<=\/)/) as segment}{segment}<wbr />{/each}</code
  >
{/snippet}

{#if snapshot}
  <section class="workspace-root" aria-labelledby="configuration-workspace-root">
    <h4 id="configuration-workspace-root">Workspace root</h4>
    <dl>
      <div>
        <dt>Current</dt>
        <dd>{@render pathText(snapshot.effectiveRoot)}</dd>
      </div>
      {#if snapshot.savedRoot !== null && snapshot.savedRoot !== snapshot.effectiveRoot}
        <div>
          <dt>Saved for next start</dt>
          <dd>{@render pathText(snapshot.savedRoot)}</dd>
        </div>
      {/if}
    </dl>
    {#if snapshot.cwdOverride !== null}
      <p class="hint">
        This launch uses <code>--cwd</code>. Start without it to use the saved default.
      </p>
    {/if}
    <form onsubmit={save}>
      <label for="configuration-startup-default">Startup default</label>
      <textarea
        id="configuration-startup-default"
        rows="2"
        spellcheck="false"
        autocapitalize="off"
        value={candidate}
        oninput={(event) => (draft = event.currentTarget.value)}
        aria-describedby="configuration-startup-default-help"></textarea>
      <div class="save-row">
        <p id="configuration-startup-default-help" class="hint">
          Enter an absolute path on the relay host.
        </p>
        <button type="submit" class="save" disabled={!canSave || saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  </section>
  <section class="data-directory" aria-labelledby="configuration-data-directory">
    <h4 id="configuration-data-directory">Data directory</h4>
    <button type="button" aria-label="Copy data directory" onclick={copyDataDir}>Copy</button>
    <p>{@render pathText(snapshot.effectiveDataDir)}</p>
  </section>
{:else if !loadFailed}
  <p class="startup-status" role="status">Loading startup settings…</p>
{/if}
{#if loadFailed}
  <button type="button" class="retry" onclick={refresh}>Reload startup settings</button>
{/if}

<style>
  .workspace-root,
  .data-directory {
    display: grid;
    gap: 0.625rem;
    min-inline-size: 0;
    margin-block-start: 1rem;
    padding-block-start: 1rem;
    border-block-start: 1px solid var(--theme-divider);
  }

  .data-directory {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    row-gap: 0.125rem;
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
  }

  dt,
  form label {
    font-weight: 600;
  }

  dt,
  dd,
  .data-directory p,
  .hint,
  .startup-status {
    font-size: 0.875rem;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  dd {
    margin-block-start: 0.125rem;
  }

  .data-directory p {
    grid-column: 1 / -1;
  }

  textarea {
    min-inline-size: 0;
    min-block-size: 2lh;
    max-block-size: 7lh;
    field-sizing: content;
    padding: 0.5rem 0.625rem;
    font: 1rem / 1.4 var(--theme-font-code);
    overflow-wrap: anywhere;
    resize: vertical;
  }

  .save-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.75rem;
  }

  button {
    padding-inline: 0.75rem;
  }

  .save {
    margin-inline-start: auto;
  }

  .save:not(:disabled) {
    border-color: var(--theme-accent);
    background-color: var(--theme-accent);
    color: var(--theme-accent-contrast);
  }

  .save:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--theme-accent), var(--theme-text) 12%);
  }

  .retry,
  .startup-status {
    margin-block-start: 0.75rem;
  }
</style>
