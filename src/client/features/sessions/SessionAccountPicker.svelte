<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import { tick } from 'svelte';
  import {
    sessionAccountChoiceSchema,
    type SessionAccountChoice,
    type SessionAccountSelection,
  } from '../../../shared/contracts/session-account-choice.js';
  let {
    fetcher,
    sourceSessionId = null,
    onchange,
    onerror,
  }: {
    fetcher: typeof fetch;
    sourceSessionId?: string | null;
    onchange: (value: SessionAccountSelection | null) => void;
    onerror: () => void;
  } = $props();
  let snapshot = $state.raw<SessionAccountChoice | null>(null);
  let selected = $state('');
  let confirmed = $state(false);
  let loading = $state(false);
  let failed = $state(false);
  let controller: AbortController | undefined;
  let select = $state<HTMLSelectElement>();
  function notify() {
    if (loading || failed || !snapshot) return onchange(null);
    if (!snapshot.available && !sourceSessionId) return onchange({});
    if (!snapshot.accounts.some((account) => account.accountRef === selected))
      return onchange(null);
    if (snapshot.local && !sourceSessionId && selected === 'local_default') return onchange({});
    if (sourceSessionId && (!confirmed || !snapshot.limited || !snapshot.episodeRef))
      return onchange(null);
    onchange({
      selection: { accountRef: selected },
      ...(sourceSessionId
        ? { independent: { sourceSessionId, episodeRef: snapshot.episodeRef!, confirmed: true } }
        : {}),
    });
  }
  async function read(id: string | null) {
    controller?.abort();
    const reading = new AbortController();
    controller = reading;
    loading = true;
    failed = false;
    confirmed = false;
    onchange(null);
    try {
      const response = await fetcher(
        id ? `/api/sessions/${encodeURIComponent(id)}/account-choice` : '/api/session-accounts',
        { signal: reading.signal, cache: 'no-store' },
      );
      const value = response.ok ? sessionAccountChoiceSchema.parse(await response.json()) : null;
      if (!value) throw new Error();
      if (controller !== reading) return;
      snapshot = value;
      if (value.local && !selected && value.accounts.length === 1)
        selected = value.accounts[0]!.accountRef;
      if (!value.accounts.some((account) => account.accountRef === selected)) selected = '';
      loading = false;
      notify();
      if (id) {
        await tick();
        if (controller === reading) select?.focus();
      }
    } catch {
      if (controller === reading) {
        failed = true;
        loading = false;
        onchange(null);
        onerror();
      }
    }
  }
  $effect(() => {
    void read(sourceSessionId);
    return () => {
      controller?.abort();
      controller = undefined;
    };
  });
</script>

<section class="account-picker" aria-label="Session account choice">
  <h4>{sourceSessionId ? 'Independent session' : 'Codex account'}</h4>
  {#if loading}<p role="status">Checking account choices…</p>{/if}
  {#if failed}<p role="status">
      Account identity or policy is unavailable. Refresh before creating a session.
    </p>{/if}
  {#if snapshot?.available}
    {#if !snapshot.local}
      <p>
        Default for new sessions: {snapshot.accounts.find(
          (account) => account.accountRef === snapshot?.defaultAccountRef,
        )?.label ?? 'Not available among these choices'}{loading || failed ? ' (last known)' : ''}.
        Choose explicitly; a later default change will not change your selection.
      </p>
    {/if}
    <label for="session-account">Account for this new session</label>
    <select
      id="session-account"
      bind:this={select}
      value={selected}
      disabled={loading || failed}
      onchange={(event) => {
        selected = event.currentTarget.value;
        confirmed = false;
        notify();
      }}
    >
      <option value="">Select</option>
      {#each snapshot.accounts as account (account.accountRef)}<option value={account.accountRef}
          >{account.label}</option
        >{/each}
    </select>
    {#if selected && !snapshot.local}
      <p class="selected-account" aria-live="polite">
        Selected account: <strong
          >{snapshot.accounts.find((account) => account.accountRef === selected)?.label}</strong
        >{loading || failed ? ' (last known)' : ''}
      </p>
    {/if}
    {#if snapshot.local}
      {#if !snapshot.accounts.length}<p>
          Sign in on the host. See Configuration → Codex accounts.
        </p>{/if}
    {:else}
      {#if snapshot.accounts.length === 0}<p>
          No verified account is permitted for this action. Wait or check the trusted host.
        </p>{/if}
      <p>
        Model access and workspace policy are checked again at creation. Existing sessions keep
        their pinned account.
      </p>
    {/if}
  {:else if snapshot}
    <p>
      {sourceSessionId
        ? 'Independent session creation is unavailable. Wait for usage to reset.'
        : 'Legacy host-managed Codex sign-in. Account selection requires a compatible private host manager.'}
    </p>
  {/if}
  {#if sourceSessionId}
    <p>
      The original session stays pinned. Nothing is copied: no transcript, Org Plan, queued turn or
      automatic continuation. Shared workspace files remain visible to any new session you authorize
      there.
    </p>
    <label class="consent"
      ><input
        type="checkbox"
        checked={confirmed}
        disabled={loading || failed || !selected || !snapshot?.episodeRef}
        onchange={(event) => {
          confirmed = event.currentTarget.checked;
          notify();
        }}
      /><span
        >I confirm a separate, empty session for permitted work. This does not bypass provider
        limits.</span
      ></label
    >
  {/if}
  <button type="button" disabled={loading} onclick={() => void read(sourceSessionId)}
    >Refresh account choices</button
  >
</section>

<style>
  .account-picker {
    display: grid;
    gap: 0.65rem;
    min-inline-size: 0;
    margin-block: 1rem;
  }
  h4,
  p {
    margin: 0;
  }
  p,
  label {
    overflow-wrap: anywhere;
  }
  select,
  button {
    min-inline-size: 0;
    max-inline-size: 100%;
    inline-size: 100%;
    font: inherit;
  }
  button {
    white-space: normal;
  }
  .consent {
    display: flex;
    align-items: start;
    gap: 0.5rem;
  }
  .consent input {
    flex: 0 0 auto;
    inline-size: 1.5rem;
    min-block-size: 1.5rem;
    margin-block-start: 0.25rem;
  }
  .consent span {
    flex: 1;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  select,
  button,
  input,
  .selected-account {
    scroll-margin-block: var(--sticky-header-clearance) var(--bottom-navigation-clearance);
  }
</style>
