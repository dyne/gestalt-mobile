<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { tick } from 'svelte';
  import {
    codexAccountsSchema,
    accountOperationSchema,
    type CodexAccountsSnapshot,
    type AccountAction,
    type AccountOperation,
  } from '../../../shared/contracts/codex-accounts.js';
  import { relayFeedback } from '../feedback/relay-messages.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';

  let { active, toastQueue }: { active: boolean; toastQueue?: ToastQueue } = $props();
  let snapshot = $state.raw<CodexAccountsSnapshot | null>(null);
  let stale = $state(false);
  let loading = $state(false);
  let submitting = $state(false);
  let operation = $state.raw<AccountOperation | null>(null);
  let label = $state('');
  let editing = $state<{ accountRef: string; label: string; action: 'rename' | 'remove' } | null>(
    null,
  );
  let readController: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshButton: HTMLButtonElement;
  let generation = 0;
  let revision = 0;
  type Attempt = { generation: number; revision: number };
  function isCurrent(attempt: Attempt): boolean {
    return active && attempt.generation === generation && attempt.revision === revision;
  }
  const pending = $derived(
    submitting || operation?.state === 'pending' || operation?.state === 'cancelling',
  );
  const endpoint = '/api/configuration/codex-accounts';

  function failure(code = 'ACCOUNT_OPERATION_FAILED') {
    toastQueue?.enqueue({ kind: 'error', ...relayFeedback({ code }, 'ACCOUNT_OPERATION_FAILED') });
  }
  async function json(path: string, init?: RequestInit): Promise<unknown> {
    const response = await fetch(path, { cache: 'no-store', ...init });
    if (!response.ok) throw new Error('ACCOUNT_UNAVAILABLE');
    return response.json();
  }
  async function refresh() {
    readController?.abort();
    const controller = new AbortController();
    readController = controller;
    stale = true;
    loading = true;
    try {
      const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store' });
      const value =
        response.status === 404
          ? { available: false, defaultAccountRef: null, accounts: [] }
          : response.ok
            ? codexAccountsSchema.parse(await response.json())
            : null;
      if (!value) throw new Error();
      if (readController === controller) {
        snapshot = value;
        stale = false;
      }
    } catch {
      if (readController === controller) {
        stale = true;
        failure('ACCOUNT_UNAVAILABLE');
      }
    } finally {
      if (readController === controller) {
        loading = false;
        readController = undefined;
      }
    }
  }
  async function observe(
    value: AccountOperation,
    attempt: Attempt,
    expectedRef?: string,
  ): Promise<void> {
    if (!isCurrent(attempt)) return;
    if (expectedRef !== undefined && value.operationRef !== expectedRef)
      throw new Error('ACCOUNT_OUTCOME_UNKNOWN');
    operation = value;
    if (value.state === 'pending' || value.state === 'cancelling') {
      timer = setTimeout(() => {
        void json(`${endpoint}/operations/${value.operationRef}`)
          .then((result) =>
            observe(accountOperationSchema.parse(result), attempt, value.operationRef),
          )
          .catch(() => {
            if (!isCurrent(attempt)) return;
            operation = null;
            stale = true;
            failure('ACCOUNT_OUTCOME_UNKNOWN');
          });
      }, 500);
      return;
    }
    if (value.state === 'failed') failure(value.code ?? 'ACCOUNT_OPERATION_FAILED');
    else {
      label = '';
      toastQueue?.enqueue({
        kind: 'success',
        code: 'ACCOUNT_UPDATED',
        message: 'Account action completed. Existing sessions keep their account binding.',
      });
    }
    await refresh();
    await tick();
    if (isCurrent(attempt)) refreshButton?.focus();
  }
  async function change(input: AccountAction) {
    if (!active || pending || stale || loading) return;
    const attempt = { generation, revision: ++revision };
    clearTimeout(timer);
    submitting = true;
    stale = true;
    operation = null;
    try {
      const value = accountOperationSchema.parse(
        await json(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      // Closing while the initial POST is in flight must still cancel its host attempt.
      if (!isCurrent(attempt)) {
        void json(`${endpoint}/operations/${value.operationRef}`, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => {});
        return;
      }
      editing = null;
      submitting = false;
      await observe(value, attempt);
    } catch {
      if (isCurrent(attempt)) {
        operation = null;
        stale = true;
        failure('ACCOUNT_OUTCOME_UNKNOWN');
      }
    } finally {
      if (isCurrent(attempt)) submitting = false;
    }
  }
  async function cancel() {
    if (!operation || operation.state !== 'pending') return;
    const attempt = { generation, revision: ++revision };
    const operationRef = operation.operationRef;
    operation = { ...operation, state: 'cancelling' };
    clearTimeout(timer);
    try {
      await observe(
        accountOperationSchema.parse(
          await json(`${endpoint}/operations/${operationRef}`, { method: 'DELETE' }),
        ),
        attempt,
        operationRef,
      );
    } catch {
      if (isCurrent(attempt)) {
        operation = null;
        stale = true;
        failure('ACCOUNT_OUTCOME_UNKNOWN');
      }
    }
  }
  $effect(() => {
    if (!active) return;
    void refresh();
    return () => {
      generation++;
      revision++;
      readController?.abort();
      readController = undefined;
      clearTimeout(timer);
      if (operation?.state === 'pending' || operation?.state === 'cancelling')
        void json(`${endpoint}/operations/${operation.operationRef}`, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => {});
      operation = null;
      submitting = false;
      editing = null;
      label = '';
      stale = true;
    };
  });
  function resetTime(seconds: number | null): string {
    return seconds === null
      ? 'Unavailable'
      : new Intl.DateTimeFormat(undefined, {
          dateStyle: 'medium',
          timeStyle: 'long',
        }).format(new Date(seconds * 1000));
  }
</script>

<section class="settings-section accounts" aria-label="Manage Codex accounts">
  {#if !snapshot?.local}
    <p>
      ChatGPT accounts are separate from relay passkeys, GitHub and Git signing. Changing the
      default affects new sessions only.
    </p>
  {/if}
  <div class="settings-actions">
    <button
      bind:this={refreshButton}
      type="button"
      disabled={loading || pending}
      onclick={() => void refresh()}>Refresh accounts</button
    >
  </div>
  {#if loading}<p role="status">Refreshing accounts…</p>{/if}
  {#if stale}<p role="status">
      Account information is stale or unavailable. Refresh before making changes.
    </p>{/if}
  {#if snapshot?.local}
    {#each snapshot.accounts as account (account.accountRef)}
      <p>
        <strong>{account.label}</strong> — {account.status === 'active'
          ? 'Signed in'
          : 'Signed out'}
      </p>
    {/each}
    <h4>Add a ChatGPT account</h4>
    <p>
      Run this on the host as the user who starts Mobile. Replace <code>work</code> with a new name for
      each login.
    </p>
    <code>npx gestalt cli --account work login --device-auth</code>
    <p>
      Follow the terminal link and enter the code. Then refresh account choices in New session. Your
      original login is called <strong>default</strong>.
    </p>
    <p>Local logins share one OS user. Only use accounts and workspaces you trust together.</p>
  {:else if snapshot?.available}
    <p>
      Default for new sessions: <strong
        >{snapshot.accounts.find((account) => account.accountRef === snapshot?.defaultAccountRef)
          ?.label ?? 'None selected'}</strong
      >{stale ? ' (last known)' : ''}.
    </p>
    {#if snapshot.accounts.length === 0}<p>No managed ChatGPT accounts have been added.</p>{/if}
    {#each snapshot.accounts as account (account.accountRef)}
      <article aria-label={account.label}>
        <h4>
          {account.label}{account.accountRef === snapshot.defaultAccountRef ? ' — Default' : ''}
        </h4>
        <p>
          Status: {account.status === 'reauthentication-required'
            ? 'Sign in again'
            : account.status === 'signed-out'
              ? 'Signed out'
              : 'Active'}. {account.activeSessions} active {account.activeSessions === 1
            ? 'session'
            : 'sessions'}.
        </p>
        <p>Subscription: {account.reading?.plan ?? 'Unavailable'}.</p>
        <p>
          Usage: {stale || !account.reading || account.reading.freshness === 'unknown'
            ? 'Unavailable or stale'
            : account.reading.freshness === 'partial'
              ? 'Partial reading'
              : 'Current reading'}. Missing readings do not mean unlimited access.
        </p>
        {#each [['Primary window', account.reading?.primary], ['Secondary window', account.reading?.secondary]] as [title, window]}
          {#if typeof window === 'object' && window}
            <p>
              {title}: {window.usedPercent === null
                ? 'usage unavailable'
                : `${window.usedPercent}% used`}{window.windowDurationMins === null
                ? ''
                : ` over ${window.windowDurationMins} minutes`}. Resets: {resetTime(
                window.resetsAt,
              )}.
            </p>
          {/if}
        {/each}
        {#if account.reading?.observedAt !== null && account.reading?.observedAt !== undefined}<p>
            Observed: {new Intl.DateTimeFormat(undefined, {
              dateStyle: 'medium',
              timeStyle: 'long',
            }).format(new Date(account.reading.observedAt))}.
          </p>{/if}
        <div class="settings-actions">
          <button
            type="button"
            disabled={pending || stale}
            onclick={() => void change({ action: 'authenticate', accountRef: account.accountRef })}
            >Sign in</button
          >
          <button
            type="button"
            disabled={pending || stale || account.status !== 'active'}
            onclick={() => void change({ action: 'refresh', accountRef: account.accountRef })}
            >Refresh sign-in</button
          >
          <button
            type="button"
            disabled={pending || stale}
            onclick={() => {
              editing = { action: 'rename', accountRef: account.accountRef, label: account.label };
            }}>Rename</button
          >
          <button
            type="button"
            disabled={pending ||
              stale ||
              account.accountRef === snapshot?.defaultAccountRef ||
              account.status !== 'active'}
            onclick={() => void change({ action: 'default', accountRef: account.accountRef })}
            >Make default</button
          >
          <button
            type="button"
            disabled={pending || stale}
            onclick={() => {
              editing = { action: 'remove', accountRef: account.accountRef, label: account.label };
            }}>Remove</button
          >
        </div>
        {#if editing?.accountRef === account.accountRef}
          {#if editing.action === 'rename'}
            <form
              onsubmit={(event) => {
                event.preventDefault();
                if (editing)
                  void change({
                    action: 'rename',
                    accountRef: account.accountRef,
                    label: editing.label,
                  });
              }}
            >
              <label
                >New account name <input
                  required
                  maxlength="128"
                  bind:value={editing.label}
                  disabled={pending || stale}
                /></label
              >
              <div class="settings-actions">
                <button
                  type="button"
                  onclick={() => {
                    editing = null;
                  }}>Cancel rename</button
                ><button type="submit" disabled={pending || stale}>Save name</button>
              </div>
            </form>
          {:else}
            <p>
              Remove {account.label}? This revokes its managed access and can stop {account.activeSessions}
              active sessions. Saved history stays pinned; no replacement account is selected automatically.
            </p>
            <div class="settings-actions">
              <button
                type="button"
                onclick={() => {
                  editing = null;
                }}>Keep account</button
              ><button
                type="button"
                disabled={pending || stale}
                onclick={() =>
                  void change({
                    action: 'remove',
                    accountRef: account.accountRef,
                    confirmed: true,
                  })}>Confirm removal</button
              >
            </div>
          {/if}
        {/if}
      </article>
    {/each}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        void change({ action: 'add', label });
      }}
    >
      <label
        >Account name <input
          required
          maxlength="128"
          bind:value={label}
          disabled={pending || stale}
          autocomplete="off"
        /></label
      >
      <button type="submit" disabled={pending || stale || !label.trim()}>Add ChatGPT account</button
      >
    </form>
    <p>
      Sign-in opens on the trusted host. Complete it there; credentials and sign-in codes never
      enter this panel. API-key and existing single-login setups remain host-managed in legacy mode.
    </p>
  {:else if snapshot}
    <p>
      Account management is not available in this relay. Existing Codex sign-in continues to be
      managed on the host.
    </p>
    <p>
      A compatible private host manager with verified native isolation is required for managed
      accounts.
    </p>
  {/if}
  {#if pending}
    <div role="status">
      <p>
        {operation?.state === 'cancelling'
          ? 'Cancelling sign-in…'
          : 'Account action pending. Complete any sign-in on the trusted host.'}
      </p>
      <p>
        Cancellation cannot undo an action already committed on the host. Refresh accounts to verify
        the outcome.
      </p>
    </div>
    <button type="button" disabled={operation?.state !== 'pending'} onclick={() => void cancel()}
      >Cancel pending action</button
    >
  {/if}
</section>

<style>
  .accounts article {
    display: grid;
    gap: 0.75rem;
    min-inline-size: 0;
    border: 1px solid var(--theme-border);
    padding: 0.75rem;
    border-radius: var(--theme-radius);
  }
  .accounts label {
    display: grid;
    gap: 0.5rem;
    min-inline-size: 0;
  }
  .accounts input {
    inline-size: 100%;
    box-sizing: border-box;
  }
  .accounts strong {
    overflow-wrap: anywhere;
  }
</style>
