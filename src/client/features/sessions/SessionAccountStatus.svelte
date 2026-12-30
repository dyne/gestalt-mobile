<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import type { SessionAccountChoice } from '../../../shared/contracts/session-account-choice.js';
  import type { SessionAccountStatusReader } from './session-account-status-reader.js';
  let {
    sessionId,
    revision,
    reader,
    onindependent,
    onerror,
  }: {
    sessionId: string;
    revision?: string;
    reader: SessionAccountStatusReader;
    onindependent: (id: string) => void;
    onerror: () => void;
  } = $props();
  let snapshot = $state.raw<SessionAccountChoice | null>(null);
  let failed = $state(false);
  let waiting = $state(false);
  let retry = $state(0);
  $effect(() => {
    const id = sessionId;
    const version = JSON.stringify([revision, retry]);
    let current = true;
    snapshot = null;
    failed = false;
    waiting = false;
    void reader(id, version)
      .then((value) => {
        if (current) snapshot = value;
      })
      .catch(() => {
        if (current) {
          failed = true;
          onerror();
        }
      });
    return () => {
      current = false;
    };
  });
</script>

<section class="account-status" aria-label="Pinned session account">
  {#if failed}<p>Pinned account identity is unavailable. The existing binding is unchanged.</p>
  {:else if snapshot?.pinned}
    <p>
      Pinned account: <strong
        >{snapshot.pinned.managed || snapshot.local
          ? (snapshot.pinned.label ?? 'Unavailable — binding unchanged')
          : 'Legacy host-managed sign-in'}</strong
      >.
    </p>
    {#if snapshot.limited}
      <section class="limit-notice" aria-label="Codex usage limit">
        <h4>Usage limit reached</h4>
        <p>
          Wait for this account’s usage to reset, or use its existing permitted reset controls. This
          action does not switch accounts or replay work.
        </p>
        <button type="button" onclick={() => (waiting = true)}>Wait for usage reset</button>
        {#if waiting}<p role="status">
            The original session and its automation settings are unchanged. Use its normal resume or
            reset controls when usage is available.
          </p>{/if}
        {#if snapshot.accounts.length && snapshot.episodeRef}
          <p>
            The trusted host permits a separate session for eligible work. No transcript, Org Plan,
            queued turn or automatic continuation is transferred.
          </p>
          <button type="button" onclick={() => onindependent(sessionId)}
            >Choose an independent session</button
          >
        {:else}<p>
            An independent session is not permitted by current host/provider policy. Account changes
            cannot bypass usage limits.
          </p>{/if}
      </section>
    {/if}
  {/if}
  {#if failed || snapshot?.pinned}
    <button type="button" onclick={() => retry++}>Refresh pinned account</button>
  {/if}
</section>

<style>
  .account-status,
  .limit-notice {
    display: grid;
    gap: 0.5rem;
    min-inline-size: 0;
  }
  p,
  h4 {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .limit-notice {
    border: 1px solid var(--theme-border);
    padding: 0.75rem;
    border-radius: var(--theme-radius);
  }
  button {
    scroll-margin-block: var(--sticky-header-clearance) var(--bottom-navigation-clearance);
    max-inline-size: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
    font: inherit;
  }
</style>
