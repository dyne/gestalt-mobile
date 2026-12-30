<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    startAuthentication,
    WebAuthnAbortService,
    type PublicKeyCredentialRequestOptionsJSON,
  } from '@simplewebauthn/browser';
  import { createAuthClient } from '../auth/auth-client.js';
  import {
    githubAccountsSchema,
    githubActionSchema,
    githubDiagnosticSchema,
    type GitHubAction,
    type GitHubAccountsSnapshot,
    type GitHubDiagnostic,
    type GitHubEnrollment,
  } from '../../../shared/contracts/github-accounts.js';
  import { relayFeedback } from '../feedback/relay-messages.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';
  import GitHubTokenEntry from './GitHubTokenEntry.svelte';
  import GitHubMethod from './GitHubMethod.svelte';
  import GitHubTokenPreset from './GitHubTokenPreset.svelte';
  import type { GitCommitState } from '../../../shared/contracts/git-commit.js';

  let {
    toastQueue,
    githubMethod = $bindable(),
  }: { toastQueue?: ToastQueue; githubMethod?: GitCommitState['githubMethod'] } = $props();
  let snapshot = $state<GitHubAccountsSnapshot | null>(null);
  let loading = $state(false);
  let readingFailed = $state(false);
  let busy = $state(false);
  let safeBrowser = $state(false);
  let trust = $state(false);
  let label = $state('');
  let ownerId = $state('');
  let repositoryIds = $state('');
  let selected = $state('');
  let repository = $state('');
  let ticket = $state<string | null>(null);
  let ticketExpires = $state(0);
  let diagnostic = $state<GitHubDiagnostic | null>(null);
  let message = $state('');
  let alive = true;
  let pageActive = true;
  let readRevision = 0;
  let preparationRevision = 0;
  let preparationAbort: AbortController | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const path = '/api/configuration/github-accounts';
  const chosen = $derived(snapshot?.accounts.find((account) => account.accountRef === selected));
  function repositoryKey(item: { workspaceRef: string; repositoryRef: string }): string {
    return JSON.stringify([item.workspaceRef, item.repositoryRef]);
  }
  const selectedRepository = $derived(
    snapshot?.repositories.find((item) => repositoryKey(item) === repository),
  );
  function cancelEntry(): void {
    preparationRevision++;
    preparationAbort?.abort();
    preparationAbort = null;
    WebAuthnAbortService.cancelCeremony();
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    ticket = null;
    ticketExpires = 0;
  }
  async function workerFree(): Promise<boolean> {
    if (
      location.protocol !== 'https:' ||
      !window.isSecureContext ||
      navigator.serviceWorker?.controller
    )
      return false;
    const registrations = await navigator.serviceWorker?.getRegistrations();
    return !navigator.serviceWorker?.controller && !registrations?.length;
  }
  const enrollment = $derived.by(() => {
    const scope = {
      ownerId,
      repositoryIds: repositoryIds
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    };
    return githubActionSchema.safeParse(
      selected
        ? { action: 'replace', accountRef: selected, ...scope }
        : { action: 'add', label, ...scope },
    );
  });

  function failure(): void {
    if (!alive) return;
    cancelEntry();
    toastQueue?.enqueue({ kind: 'error', ...relayFeedback(undefined, 'ACCOUNT_OPERATION_FAILED') });
    message = 'Refresh accounts to verify the outcome before retrying.';
  }
  async function read(): Promise<void> {
    const revision = ++readRevision;
    loading = true;
    readingFailed = false;
    try {
      const response = await fetch(path, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: abort.signal,
      });
      if (response.status === 404) {
        if (alive && revision === readRevision)
          snapshot = {
            available: false,
            browserEntryAvailable: false,
            accounts: [],
            defaultAccountRef: null,
            repositories: [],
            reminders: { due: [], nextAt: null },
          };
        return;
      }
      if (!response.ok) throw new Error();
      const value = githubAccountsSchema.parse(await response.json());
      if (!alive || revision !== readRevision) return;
      if (
        JSON.stringify(value.repositories) !== JSON.stringify(snapshot?.repositories) ||
        JSON.stringify(value.accounts) !== JSON.stringify(snapshot?.accounts)
      )
        diagnostic = null;
      const firstReading = snapshot === null;
      snapshot = value;
      if (!value.accounts.some((account) => account.accountRef === selected)) selected = '';
      if (!value.repositories.some((item) => repositoryKey(item) === repository)) {
        repository =
          firstReading && value.repositories.length === 1
            ? repositoryKey(value.repositories[0]!)
            : '';
        diagnostic = null;
      }
    } catch {
      if (alive && revision === readRevision) {
        readingFailed = true;
        diagnostic = null;
        failure();
      }
    } finally {
      if (alive && revision === readRevision) loading = false;
    }
  }
  async function verify(signal: AbortSignal = abort.signal): Promise<void> {
    const client = createAuthClient((input, init) => fetch(input, { ...init, signal }));
    const { options } = await client.loginOptions();
    const response = await startAuthentication({
      optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
    });
    await client.verifyLogin(response);
  }
  async function change(input: GitHubAction): Promise<void> {
    if (busy || loading || readingFailed || !snapshot?.available) return;
    readRevision++;
    busy = true;
    ticket = null;
    diagnostic = null;
    message = '';
    const inventory = JSON.stringify(snapshot?.repositories);
    const targetKey =
      input.action === 'bind' || input.action === 'diagnose' ? repositoryKey(input) : null;
    try {
      await verify();
      if (!alive) return;
      if (loading || readingFailed) throw new Error();
      if (
        targetKey &&
        (targetKey !== repository || inventory !== JSON.stringify(snapshot?.repositories))
      )
        throw new Error();
      const response = await fetch(path, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: abort.signal,
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!alive) return;
      if (
        input.action === 'diagnose' &&
        targetKey === repository &&
        inventory === JSON.stringify(snapshot?.repositories)
      )
        diagnostic = githubDiagnosticSchema.parse(result.diagnostic);
      message =
        input.action === 'remove'
          ? 'Removed locally. Revoke the token separately on GitHub.'
          : 'Action completed. Refreshing verified account state.';
      await read();
    } catch {
      failure();
    } finally {
      if (alive) busy = false;
    }
  }
  async function prepareEntry(cli = false): Promise<void> {
    if (
      busy ||
      (cli
        ? !snapshot?.ghEntryAvailable || githubMethod !== 'gh' || snapshot.available
        : !enrollment.success || !snapshot?.available) ||
      !trust ||
      !safeBrowser ||
      loading ||
      readingFailed ||
      document.visibilityState !== 'visible'
    )
      return;
    busy = true;
    cancelEntry();
    const revision = preparationRevision;
    const controller = new AbortController();
    preparationAbort = controller;
    const input = cli ? { action: 'gh-login' } : enrollment.data;
    message = '';
    try {
      if (!(await workerFree())) {
        safeBrowser = false;
        trust = false;
        throw new Error();
      }
      await verify(controller.signal);
      if (
        !alive ||
        !pageActive ||
        document.visibilityState !== 'visible' ||
        revision !== preparationRevision ||
        controller.signal.aborted
      )
        return;
      if (loading || readingFailed) throw new Error();
      if (!(await workerFree())) {
        safeBrowser = false;
        trust = false;
        throw new Error();
      }
      const requestedAt = Date.now();
      const response = await fetch(`${path}/entry`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input, trustedBrowser: true }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (
        typeof result.ticket !== 'string' ||
        !/^[a-f\d-]{36}$/.test(result.ticket) ||
        result.expiresIn !== 60
      )
        throw new Error();
      // The verification and ticket fetch both await external work. Recheck
      // immediately before mounting an empty password input, not just at click.
      if (!(await workerFree())) {
        safeBrowser = false;
        trust = false;
        throw new Error();
      }
      if (
        alive &&
        pageActive &&
        document.visibilityState === 'visible' &&
        revision === preparationRevision &&
        !controller.signal.aborted
      ) {
        // Start the local deadline before the request, so network delay cannot
        // extend the server's one-minute ticket lifetime.
        ticketExpires = requestedAt + result.expiresIn * 1000;
        if (Date.now() >= ticketExpires) throw new Error();
        ticket = result.ticket;
        expiryTimer = setTimeout(cancelEntry, ticketExpires - Date.now());
      }
    } catch {
      if (revision === preparationRevision && !controller.signal.aborted) failure();
    } finally {
      if (alive) busy = false;
    }
  }
  function selectAccount(): void {
    cancelEntry();
    trust = false;
    diagnostic = null;
    ownerId = '';
    repositoryIds = '';
    const profile = snapshot?.accounts.find((account) => account.accountRef === selected)?.reading
      ?.profile;
    if (profile) {
      ownerId = profile.ownerId;
      repositoryIds = profile.repositoryIds.join(', ');
    }
  }
  onMount(() => {
    const workerChanged = () => {
      cancelEntry();
      safeBrowser = false;
      trust = false;
    };
    const hide = () => {
      pageActive = false;
      cancelEntry();
      trust = false;
    };
    const show = () => {
      pageActive = true;
      cancelEntry();
      trust = false;
    };
    const visibilityChanged = () => {
      if (document.visibilityState !== 'visible') {
        cancelEntry();
        trust = false;
      }
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    navigator.serviceWorker?.addEventListener('controllerchange', workerChanged);
    void read();
    void (async () => {
      try {
        const revision = preparationRevision;
        const safe = await workerFree();
        if (alive && revision === preparationRevision) safeBrowser = safe;
      } catch {
        /* Fail closed; host entry remains available. */
      }
    })();
    return () => {
      navigator.serviceWorker?.removeEventListener('controllerchange', workerChanged);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  });
  onDestroy(() => {
    alive = false;
    cancelEntry();
    abort.abort();
  });
</script>

<section class="settings-section github-accounts" aria-labelledby="github-connections-title">
  <h4 id="github-connections-title">
    {snapshot?.available ? 'Connections and reminders' : 'Publishing from Codex sessions'}
  </h4>
  {#if readingFailed}<p class="hint" role="status">
      GitHub connections could not be refreshed. Retry before changing connections.
    </p>
  {:else if loading || !snapshot}<p class="hint">Reading GitHub connections…</p>
  {:else if !snapshot.available}
    <GitHubMethod
      bind:method={githubMethod}
      {toastQueue}
      disabled={busy || !!ticket}
      onselect={() => {
        cancelEntry();
        trust = false;
        message = '';
      }}
    >
      <h4>Use an existing token</h4>
      <p>
        Sign in to github.com as the host user. This can switch the active account for other gh
        commands. Without a keyring, gh may store the token in a plain text file.
      </p>
      {#if snapshot.ghEntryAvailable && safeBrowser}
        <label class="choice"
          ><input type="checkbox" bind:checked={trust} disabled={busy || !!ticket} />I trust this
          browser, confirm that request bodies are not recorded and authorize changing the host’s gh
          login.</label
        >
        {#if ticket}
          <GitHubTokenEntry
            {ticket}
            expiresAt={ticketExpires}
            oncancel={cancelEntry}
            onerror={failure}
            ondone={() => {
              cancelEntry();
              trust = false;
              message = 'GitHub CLI signed in on the host.';
            }}
          />
        {:else}
          <button type="button" disabled={busy || !trust} onclick={() => void prepareEntry(true)}
            >Verify passkey to enter token</button
          >
        {/if}
      {:else}
        {#if !snapshot.ghEntryAvailable}
          <p>
            Browser entry requires HTTPS, passkeys and request body recording disabled. After
            checking your proxy, start Mobile with <code>GESTALT_GH_TOKEN_ENTRY=1</code> before your usual
            command.
          </p>
        {/if}
        <p>
          Open the <a
            href="/?private-token-entry=1"
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer">worker-free setup link ↗</a
          >
          in a fresh browser profile with no service workers. Or run
          <code>gh auth login --hostname github.com</code> on the host and choose to paste a token.
        </p>
      {/if}
      {#if message}<p role="status">{message}</p>{/if}
      <p class="hint">
        For Git pushes over HTTPS, run <code>gh auth setup-git --hostname github.com</code> on the host
        if you want Git to use this login. SSH remotes use their own keys.
      </p>
      <p class="hint">
        Fine-grained tokens can limit which gh commands work. Confirm access to the intended
        repositories on GitHub.
      </p>
      <GitHubTokenPreset />
    </GitHubMethod>
  {:else}
    <label for="github-connection">Connection</label>
    <select
      id="github-connection"
      bind:value={selected}
      disabled={busy || !!ticket}
      onchange={() => {
        queueMicrotask(selectAccount);
      }}
    >
      <option value="">Add a connection</option>
      {#each snapshot.accounts as account (account.accountRef)}<option value={account.accountRef}
          >{account.label}{snapshot.defaultAccountRef === account.accountRef
            ? ' · default'
            : ''}</option
        >{/each}
    </select>
    {#if chosen}
      <dl>
        <dt>Status</dt>
        <dd>{chosen.status}</dd>
        <dt>Verified actor and scope</dt>
        <dd>
          {#if chosen.reading?.profile}Actor ID {chosen.reading.profile.actorId}; owner ID {chosen
              .reading.profile.ownerId}; repository IDs {chosen.reading.profile.repositoryIds.join(
              ', ',
            )}{:else}Unknown. Check the trusted host.{/if}
        </dd>
        <dt>Expiration</dt>
        <dd>
          {#if chosen.reading?.profile?.expiresAt != null}{new Date(
              chosen.reading.profile.expiresAt,
            ).toISOString()} · {chosen.reading.expired
              ? 'Expired; replace credential'
              : 'GitHub header'}{:else}Unknown; no expiration is inferred.{/if}
        </dd>
      </dl>
      <div class="settings-actions">
        <button
          type="button"
          disabled={busy || !!ticket}
          onclick={() => void change({ action: 'default', accountRef: selected })}
          >Use as default</button
        >
        <button
          type="button"
          disabled={busy || !!ticket}
          onclick={() => void change({ action: 'remove', accountRef: selected })}
          >Remove locally</button
        >
      </div>
      <p class="hint">
        Replace retains the verified actor and narrows the existing owner/repository scope. Removal
        stops local use; revoke separately in <a
          href="https://github.com/settings/personal-access-tokens"
          target="_blank"
          rel="noopener noreferrer"
          referrerpolicy="no-referrer">GitHub token settings ↗</a
        >.
      </p>
    {:else}
      <label for="github-connection-label">Public connection label</label>
      <input
        id="github-connection-label"
        bind:value={label}
        maxlength="128"
        autocomplete="off"
        disabled={busy || !!ticket}
      />
    {/if}
    <label for="github-owner-id">Resource owner ID</label>
    <input
      id="github-owner-id"
      bind:value={ownerId}
      inputmode="numeric"
      autocomplete="off"
      disabled={busy || !!ticket}
    />
    <label for="github-repository-ids">Allowed repository IDs (comma separated)</label>
    <input
      id="github-repository-ids"
      bind:value={repositoryIds}
      autocomplete="off"
      disabled={busy || !!ticket}
    />
    <p class="hint">
      Use the numeric IDs from your trusted host inventory. The manager verifies this exact owner
      and local repository subset; a label grants no access.
    </p>
    <button
      type="button"
      disabled={busy || !!ticket || !enrollment.success}
      onclick={() => {
        if (enrollment.success) void change(enrollment.data as GitHubEnrollment);
      }}>{selected ? 'Replace via host prompt' : 'Add via host prompt'}</button
    >
    <p class="hint">
      Host entry uses the non-echoing local prompt. Every change requires a fresh passkey
      verification.
    </p>
    {#if snapshot.browserEntryAvailable && safeBrowser}
      <label class="choice"
        ><input type="checkbox" bind:checked={trust} disabled={busy || !!ticket} />I trust this
        browser and confirm TLS request bodies are not captured</label
      >
      <p class="hint">
        Disable screen/session replay, analytics and body capture before entry. Extensions and
        clipboard managers can still read a token. Browser entry is refused with any service worker
        registration.
      </p>
      {#if ticket}
        <GitHubTokenEntry
          {ticket}
          expiresAt={ticketExpires}
          oncancel={cancelEntry}
          onerror={failure}
          ondone={() => {
            cancelEntry();
            message = 'Token submitted. Refreshing verified actor and repository scope.';
            void read();
          }}
        />
      {:else}
        <button
          type="button"
          disabled={busy || !trust || !enrollment.success}
          onclick={() => void prepareEntry()}>Verify passkey for write-only entry</button
        >
      {/if}
    {:else}<p class="hint">
        Browser token entry requires authenticated HTTPS, a host with body recording disabled and a
        trusted browser without service workers. Use the host prompt.
      </p>{/if}
    <p class="hint">
      For browser entry, open the <a
        href="/?private-token-entry=1"
        target="_blank"
        rel="noopener noreferrer"
        referrerpolicy="no-referrer">worker-free setup link ↗</a
      > in a new isolated browser profile without existing workers. This opt-in skips worker registration
      for that session; existing workers are never removed. Installed/PWA sessions can use the host prompt.
    </p>
    <h4>Workspace repository override</h4>
    <label for="github-workspace-repository">Host repository</label>
    <select
      id="github-workspace-repository"
      bind:value={repository}
      disabled={busy || !!ticket}
      onchange={() => {
        diagnostic = null;
        message = '';
      }}
    >
      <option value="">Select a trusted repository</option>
      {#each snapshot.repositories as item (repositoryKey(item))}<option value={repositoryKey(item)}
          >{item.label}</option
        >{/each}
    </select>
    <div class="settings-actions">
      <button
        type="button"
        disabled={busy || !!ticket || !selected || repository === ''}
        onclick={() => {
          const target = selectedRepository;
          if (target) {
            const { workspaceRef, repositoryRef } = target;
            void change({ action: 'bind', workspaceRef, repositoryRef, accountRef: selected });
          }
        }}>Bind selected connection</button
      >
      <button
        type="button"
        disabled={busy || !!ticket || repository === ''}
        onclick={() => {
          const target = selectedRepository;
          if (target) {
            const { workspaceRef, repositoryRef } = target;
            void change({ action: 'diagnose', workspaceRef, repositoryRef });
          }
        }}>Test selected repository</button
      >
    </div>
    <p class="hint">
      Explicit repository bindings override an eligible default. The host rechecks canonical
      mapping, actor rights and scope on every use.
    </p>
    {#if diagnostic}<p class="hint" role="status">
        Identity: {diagnostic.identity}; repository read: {diagnostic.repositoryRead}; writes: {diagnostic.writes}.
        {diagnostic.reason}; {diagnostic.remediation}. Required permissions describe the endpoint,
        not the token grant.
      </p>{/if}
    <h4>Expiry reminders</h4>
    <p class="hint">
      The host deduplicates reminders at 14, 7 and 1 day, and at expiry. Unknown expiry has no
      scheduled reminder.
    </p>
    {#each snapshot.reminders.due as reminder (`${reminder.accountRef}-${reminder.credentialGeneration}-${reminder.days}`)}
      <p class="hint">
        {snapshot.accounts.find((account) => account.accountRef === reminder.accountRef)?.label ??
          'Connection'}: {reminder.days === 0 ? 'Expired' : `${reminder.days}-day expiry reminder`}.
        Replace on the host or through verified write-only entry.
      </p>
    {/each}
    {#if snapshot.reminders.nextAt !== null}<p class="hint">
        Next reminder: {new Date(snapshot.reminders.nextAt).toISOString()}
      </p>{/if}
    {#if message}<p class="hint" role="status">{message}</p>{/if}
  {/if}
  {#if readingFailed || snapshot?.available}<button
      type="button"
      disabled={busy || !!ticket}
      onclick={() => void read()}>Refresh GitHub accounts</button
    >{/if}
</section>

<style>
  .github-accounts {
    min-inline-size: 0;
  }
  input,
  select {
    min-inline-size: 0;
    max-inline-size: 100%;
    inline-size: 100%;
    font: inherit;
    box-sizing: border-box;
  }
  select {
    padding: 0.5rem;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }
  .choice input {
    inline-size: 1.25rem;
    block-size: 1.25rem;
    min-block-size: 1.25rem;
    flex: 0 0 auto;
  }
  dl {
    overflow-wrap: anywhere;
  }
  :is(input, select, button, a) {
    scroll-margin-block: 0.5rem;
  }
</style>
