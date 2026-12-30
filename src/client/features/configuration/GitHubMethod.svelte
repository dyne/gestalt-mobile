<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onMount } from 'svelte';
  import { gitCommitState, type GitCommitState } from '../../../shared/contracts/git-commit.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';
  import AppSigningWarning from './AppSigningWarning.svelte';

  let {
    method = $bindable(),
    toastQueue,
    disabled,
    onselect,
    children,
  }: {
    children: import('svelte').Snippet;
    method: GitCommitState['githubMethod'];
    toastQueue?: ToastQueue;
    disabled: boolean;
    onselect: () => void;
  } = $props();
  const path = '/api/configuration/git-commit';
  let fingerprint = $state('');
  let busy = $state(true);
  let ready = $state(false);
  let choice = $state<GitCommitState['githubMethod']>();
  let confirmed = $state(false);
  let saved = $state(false);
  const switching = $derived(choice !== method);
  const requiresConsent = $derived(switching && choice === 'github-app' && !!fingerprint);
  const controller = new AbortController();
  async function request(save = false) {
    if (save && (!ready || busy || disabled || !switching || (requiresConsent && !confirmed)))
      return;
    busy = true;
    saved = false;
    try {
      const response = await fetch(path, {
        cache: 'no-store',
        signal: controller.signal,
        ...(save
          ? {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                githubMethod: choice ?? null,
                ...(requiresConsent ? { confirmUnsignedFor: fingerprint } : {}),
              }),
            }
          : {}),
      });
      if (!response.ok) throw new Error();
      const state = gitCommitState.parse(await response.json());
      if (controller.signal.aborted) return;
      if (save && state.githubMethod !== choice) throw new Error();
      fingerprint = state.fingerprint;
      method = state.githubMethod;
      choice = method;
      ready = true;
      saved = save;
    } catch {
      if (controller.signal.aborted) return;
      ready = false;
      toastQueue?.enqueue({
        kind: 'error',
        message:
          'Could not verify the GitHub method. Reload it and check the saved signing settings.',
      });
    } finally {
      busy = false;
      confirmed = false;
    }
  }
  onMount(() => {
    void request();
    return () => controller.abort();
  });
</script>

<label for="github-method">GitHub method</label>
<select
  id="github-method"
  disabled={busy || !ready || disabled}
  value={choice ?? ''}
  onchange={(event) => {
    choice =
      event.currentTarget.value === 'github-app'
        ? 'github-app'
        : event.currentTarget.value === 'gh'
          ? 'gh'
          : undefined;
    confirmed = false;
    saved = false;
    onselect();
  }}
>
  <option value="">Host defaults</option>
  <option value="github-app">Codex GitHub app</option>
  <option value="gh">GitHub CLI (gh auth)</option>
</select>
{#if choice === 'github-app' || method === 'github-app'}
  <AppSigningWarning />
{/if}
{#if choice === 'github-app'}
  <p>
    Uses the GitHub app connected to the session’s Codex account for authorized GitHub work. No
    token is needed here. Repository signing requirements still apply.
  </p>
{:else if choice === 'gh'}
  <p>
    Use the host’s GitHub CLI for GitHub access. Git creates commits locally using the settings in
    Git and GPG.
  </p>
{:else}
  <p>
    Keep host Git for commits. Select the app to create commits on GitHub, or choose GitHub CLI to
    use a token.
  </p>
{/if}
{#if requiresConsent}
  <label class="confirm"
    ><input type="checkbox" bind:checked={confirmed} disabled={busy} /> I confirm unsigned app commits
    for this host. Keep my GPG fingerprint for local commits.</label
  >
{/if}
{#if !ready && !busy}
  <button type="button" onclick={() => void request()}>Reload GitHub method</button>
{:else}
  <div class="settings-actions">
    <button
      class="save"
      type="button"
      disabled={!ready || disabled || busy || !switching || (requiresConsent && !confirmed)}
      onclick={() => void request(true)}>Save GitHub method</button
    >
  </div>
{/if}
{#if saved}<p role="status">
    GitHub method saved. Start a new session to refresh shell settings.
  </p>{/if}
{#if ready && choice === 'gh' && !switching}
  {@render children()}
{/if}

<style>
  select {
    min-inline-size: 0;
    max-inline-size: 100%;
    padding: 0.5rem;
    font: inherit;
  }
  .confirm {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    font-weight: 600;
  }
  .confirm input {
    flex: none;
    width: 1.25rem;
    height: 1.25rem;
  }
</style>
