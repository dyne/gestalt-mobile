<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import Icon from './Icon.svelte';
  import type { SessionRetrievalReadiness } from '../../shared/contracts/retrieval-readiness.js';
  import ToolReadiness from '../features/retrieval/ToolReadiness.svelte';
  import type { ComponentVersion } from '../../shared/contracts/component-version.js';
  import type { HeaderAction } from '../features/sessions/header-actions.js';
  import ConfigurationDialog from '../features/configuration/ConfigurationDialog.svelte';
  import type { ToastQueue } from '../features/feedback/toast-queue.js';
  import type { ThemeId } from '../features/theme/theme-registry.js';

  let {
    theme,
    sessionPath = null,
    sessionModel = null,
    weeklyQuotaRemaining = null,
    brandIconUrl = null,
    passkeyAuthEnabled = true,
    componentVersions = [],
    retrieval,
    readinessLoading = false,
    onreadinessrefresh = () => {},
    onmenuchange = () => {},
    onconfigurationchange = () => {},
    configurationToastQueue,
    contextualActions = [],
    onthemechange,
    onlock = () => {},
    ondevices = () => {},
    onnotifications = () => {},
    onscratchpad = () => {},
    oncleantmp = async () => {},
    cleanTmpPending = false,
    onquit = async () => {},
    onupgrade = async () => {},
    ondetach,
    oncopytocli,
    copyToCliAvailable = true,
  }: {
    theme: ThemeId;
    sessionPath?: string | null;
    sessionModel?: string | null;
    weeklyQuotaRemaining?: number | null;
    brandIconUrl?: string | null;
    passkeyAuthEnabled?: boolean;
    componentVersions?: readonly ComponentVersion[];
    retrieval?: SessionRetrievalReadiness | null;
    readinessLoading?: boolean;
    onreadinessrefresh?: () => void;
    onmenuchange?: (open: boolean) => void;
    onconfigurationchange?: (open: boolean) => void;
    configurationToastQueue?: ToastQueue;
    contextualActions?: readonly HeaderAction[];
    onthemechange: (theme: ThemeId) => void;
    onlock?: () => void;
    ondevices?: (trigger: HTMLButtonElement) => void;
    onnotifications?: () => void;
    onscratchpad?: () => void;
    oncleantmp?: (includeClosedSessions?: boolean) => Promise<void>;
    cleanTmpPending?: boolean;
    onquit?: () => Promise<void>;
    onupgrade?: () => Promise<void>;
    ondetach?: () => void;
    oncopytocli?: () => void;
    copyToCliAvailable?: boolean;
  } = $props();

  const menuVersions = $derived(
    componentVersions.filter(({ id }) => !['uv', 'serena-python', 'context-mode'].includes(id)),
  );

  let menuTrigger = $state<HTMLButtonElement | null>(null);
  let headerMenu = $state<HTMLElement | null>(null);
  let configurationDialog: ReturnType<typeof ConfigurationDialog>;
  let quitDialog = $state<HTMLDialogElement | null>(null);
  let quitCancel = $state<HTMLButtonElement | null>(null);
  let quitPending = $state(false);
  let upgradeDialog = $state<HTMLDialogElement | null>(null);
  let upgradeCancel = $state<HTMLButtonElement | null>(null);
  let upgradePending = $state(false);

  let closedTmpDialog = $state<HTMLDialogElement | null>(null);
  let closedTmpCancel = $state<HTMLButtonElement | null>(null);

  function openConfiguration(): void {
    headerMenu?.hidePopover?.();
    configurationDialog.open();
    onconfigurationchange(true);
  }

  function openClosedTmp(): void {
    closedTmpDialog?.showModal();
    queueMicrotask(() => closedTmpCancel?.focus());
  }

  async function cleanTmp(includeClosedSessions = false): Promise<void> {
    if (closedTmpDialog?.open) closedTmpDialog.close();
    await oncleantmp(includeClosedSessions);
    // A completed notification must be visible outside the native top layer.
    // Preserve the user's focus if they already left the menu while cleaning.
    if (headerMenu?.hidePopover && headerMenu.matches(':popover-open')) {
      headerMenu.hidePopover();
      menuTrigger?.focus();
    }
  }

  function openUpgrade(): void {
    upgradeDialog?.showModal();
    queueMicrotask(() => upgradeCancel?.focus());
  }

  async function confirmUpgrade(): Promise<void> {
    if (upgradePending) return;
    upgradePending = true;
    try {
      await onupgrade();
    } catch {
      // Failures are reported through the application's shared toast queue.
      upgradePending = false;
    }
  }

  function openQuit(): void {
    quitDialog?.showModal();
    queueMicrotask(() => quitCancel?.focus());
  }

  async function confirmQuit(): Promise<void> {
    quitPending = true;
    try {
      await onquit();
    } catch {
      // The application reports the actionable failure through the shared toast queue.
      quitPending = false;
    }
  }

  function closeQuit(): void {
    if (!quitPending) quitDialog?.close();
  }

  function restoreMenuFocus(): void {
    if (!quitPending && !upgradePending) queueMicrotask(() => menuTrigger?.focus());
  }
</script>

<header class="app-header">
  <a class="brand" href="/" aria-label="Gestalt Mobile">
    {#if brandIconUrl}
      <img class="brand-icon brand-icon-custom" src={brandIconUrl} alt="" />
    {:else}
      <img class="brand-icon light-asset" src="/branding/p_glogo_grey.svg" alt="" />
      <img class="brand-icon dark-asset" src="/branding/p_glogo_white.svg" alt="" />
    {/if}
    <img class="brand-logotype light-asset" src="/branding/t_glogo_grey.svg" alt="" />
    <img class="brand-logotype dark-asset" src="/branding/t_glogo_white.svg" alt="" />
  </a>
  {#if sessionPath}
    <p class="session-path" title={sessionPath}>
      {sessionPath}{#if sessionModel}<span class="session-model"
          ><small>· {sessionModel}</small></span
        >{/if}
    </p>
  {/if}
  <div class="header-actions">
    {#if weeklyQuotaRemaining !== null}
      <span class="weekly-quota" aria-label="Weekly quota remaining"
        >{weeklyQuotaRemaining}% left</span
      >
    {/if}
    {#if ondetach}
      <button
        class="detach-chat"
        type="button"
        aria-label="Open Chat in a separate window"
        title="Open Chat in a separate window"
        onclick={ondetach}
      >
        <Icon name="external" />
      </button>
    {/if}
    <button
      bind:this={menuTrigger}
      class="menu-trigger"
      type="button"
      popovertarget="header-menu"
      aria-label="Open menu"
      title="Open menu"
    >
      <Icon name="menu" />
    </button>
  </div>
</header>

<section
  bind:this={headerMenu}
  id="header-menu"
  class="header-menu"
  popover="auto"
  aria-labelledby="header-menu-title"
  ontoggle={(event) => onmenuchange(event.newState === 'open')}
>
  <div class="menu-brand">
    <h2 id="header-menu-title">Menu</h2>
    <img class="menu-logo light-asset" src="/branding/dyne-logotype-black.svg" alt="" />
    <img class="menu-logo dark-asset" src="/branding/dyne-logotype-white.svg" alt="" />
  </div>
  <button
    type="button"
    class="configuration-entry"
    aria-haspopup="dialog"
    onclick={openConfiguration}>Configuration</button
  >
  <section class="menu-group">
    <h3>Workspace</h3>
    {#each contextualActions as action (action.id)}
      <button
        type="button"
        popovertarget="header-menu"
        popovertargetaction="hide"
        onclick={action.run}
        >{#if action.icon}<Icon name={action.icon} />{/if}{action.label}</button
      >
    {/each}
    <button
      type="button"
      popovertarget="header-menu"
      popovertargetaction="hide"
      onclick={onnotifications}><Icon name="bell" />Notifications</button
    >
    <button
      type="button"
      popovertarget="header-menu"
      popovertargetaction="hide"
      onclick={onscratchpad}><Icon name="note" />Scratchpad</button
    >
    {#if oncopytocli}
      <button
        type="button"
        popovertarget="header-menu"
        popovertargetaction="hide"
        disabled={!copyToCliAvailable}
        onclick={oncopytocli}><Icon name="cli" />Copy session to CLI</button
      >
    {/if}
  </section>
  {#if passkeyAuthEnabled}
    <section class="menu-group">
      <h3>Access</h3>
      <button
        type="button"
        popovertarget="header-menu"
        popovertargetaction="hide"
        onclick={(event) => ondevices(event.currentTarget)}
        ><Icon name="devices" />Authorized devices</button
      >
      <button
        type="button"
        class="lock-relay"
        popovertarget="header-menu"
        popovertargetaction="hide"
        onclick={onlock}><Icon name="lock" />Lock Gestalt Mobile</button
      >
    </section>
  {/if}
  {#if retrieval !== undefined}<ToolReadiness
      status={retrieval}
      loading={readinessLoading}
      onrefresh={onreadinessrefresh}
    />{/if}
  {#if menuVersions.length}
    <section class="component-versions" aria-labelledby="component-versions-title">
      <h2 id="component-versions-title">Versions</h2>
      <dl>
        {#each menuVersions as component (component.id)}
          {@const version =
            (component.id === 'codex'
              ? component.version?.replace(/^codex-cli\s+/i, '')
              : component.version) ?? (component.id === 'playwright' ? 'Not found' : 'Unavailable')}
          <div>
            <dt>{component.label}</dt>
            <dd title={version}>{version}</dd>
          </div>
        {/each}
      </dl>
    </section>
  {/if}
  <div class="maintenance-actions">
    <h3>Maintenance</h3>
    <button
      type="button"
      disabled={cleanTmpPending || upgradePending || quitPending}
      aria-busy={cleanTmpPending}
      aria-describedby={cleanTmpPending ? 'clean-tmp-status' : undefined}
      onclick={() => void cleanTmp()}><Icon name="clean" />Clean TMP</button
    >
    <button
      type="button"
      popovertarget="header-menu"
      popovertargetaction="hide"
      disabled={cleanTmpPending || upgradePending || quitPending}
      onclick={openClosedTmp}><Icon name="clean" />Clear Closed Session Files</button
    >
    {#if cleanTmpPending}<p id="clean-tmp-status" role="status">Cleaning temporary files…</p>{/if}
    <button
      type="button"
      popovertarget="header-menu"
      popovertargetaction="hide"
      disabled={cleanTmpPending || upgradePending || quitPending}
      onclick={openUpgrade}><Icon name="upgrade" />Upgrade</button
    >
    <button
      type="button"
      popovertarget="header-menu"
      popovertargetaction="hide"
      class="quit-relay"
      disabled={cleanTmpPending || upgradePending}
      onclick={openQuit}><Icon name="power" />Quit</button
    >
  </div>
</section>

<ConfigurationDialog
  bind:this={configurationDialog}
  {theme}
  {onthemechange}
  toastQueue={configurationToastQueue}
  onclose={() => {
    onconfigurationchange(false);
    menuTrigger?.focus({ preventScroll: true });
  }}
/>

<dialog
  bind:this={closedTmpDialog}
  aria-labelledby="closed-tmp-title"
  aria-describedby="closed-tmp-description"
  onclose={restoreMenuFocus}
>
  <h2 id="closed-tmp-title">Clear temporary files from closed sessions?</h2>
  <p id="closed-tmp-description">
    This deletes temporary files from sessions whose runtimes have stopped, including temporary
    checkouts and uncommitted changes stored there. Saved chats and files outside those temporary
    folders are kept.
  </p>
  <div class="dialog-actions">
    <button bind:this={closedTmpCancel} type="button" onclick={() => closedTmpDialog?.close()}>
      Cancel
    </button>
    <button type="button" onclick={() => void cleanTmp(true)}>Delete Temporary Files</button>
  </div>
</dialog>

<dialog
  bind:this={quitDialog}
  aria-labelledby="quit-title"
  aria-describedby="quit-description"
  aria-busy={quitPending}
  oncancel={(event) => (quitPending ? event.preventDefault() : restoreMenuFocus())}
  onclose={restoreMenuFocus}
>
  <h2 id="quit-title">Quit Gestalt Mobile?</h2>
  <p id="quit-description">
    This stops Gestalt Mobile and every session process it started, including work that is currently
    running. Saved sessions remain available the next time Gestalt Mobile starts.
  </p>
  <div class="dialog-actions">
    <button bind:this={quitCancel} type="button" disabled={quitPending} onclick={closeQuit}
      >Cancel</button
    >
    <button
      class="confirm-quit"
      type="button"
      disabled={quitPending}
      onclick={() => void confirmQuit()}>{quitPending ? 'Quitting…' : 'Quit'}</button
    >
  </div>
</dialog>

<dialog
  bind:this={upgradeDialog}
  aria-labelledby="upgrade-title"
  aria-describedby="upgrade-description"
  aria-busy={upgradePending}
  oncancel={(event) => (upgradePending ? event.preventDefault() : restoreMenuFocus())}
  onclose={restoreMenuFocus}
>
  <h2 id="upgrade-title">Upgrade Gestalt Mobile?</h2>
  <p id="upgrade-description">
    Update Gestalt Mobile and restart it with its current settings. Restarting interrupts running
    work. Saved sessions are preserved, and this page reconnects automatically.
  </p>
  {#if upgradePending}<p role="status">Updating and waiting for Mobile to reconnect…</p>{/if}
  <div class="dialog-actions">
    <button
      bind:this={upgradeCancel}
      type="button"
      disabled={upgradePending}
      onclick={() => upgradeDialog?.close()}>Cancel</button
    >
    <button type="button" disabled={upgradePending} onclick={() => void confirmUpgrade()}>
      {upgradePending ? 'Upgrading…' : 'Upgrade and restart'}
    </button>
  </div>
</dialog>

<style>
  .menu-brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-block-end: 0.375rem;
  }
  .menu-brand h2 {
    margin: 0;
    font: 600 1.25rem / 1.15 var(--theme-font-display);
    letter-spacing: -0.025em;
    min-inline-size: 0;
  }
  .menu-group {
    margin-block-start: 0.375rem;
    padding-block-start: 0.375rem;
    border-block-start: 1px solid var(--theme-divider);
  }
  .menu-group h3,
  .maintenance-actions h3,
  .component-versions h2 {
    margin: 0 0 0.25rem;
    color: var(--theme-text-muted);
    font: 600 0.8125rem / 1.35 var(--theme-font-body);
    letter-spacing: 0;
  }
  .configuration-entry,
  .menu-group button {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    inline-size: 100%;
    padding: 0.375rem 0.625rem;
    text-align: start;
    background: transparent;
    border: 0;
  }
  .maintenance-actions button:hover,
  .configuration-entry:hover,
  .menu-group button:hover {
    background: var(--theme-control-hover);
  }
  .configuration-entry:active,
  .menu-group button:active {
    background: var(--theme-control-pressed);
  }
  .session-path {
    flex: 1 1 0;
    min-inline-size: 0;
    margin: 0;
    overflow: hidden;
    text-align: center;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-model {
    margin-inline-start: clamp(0.75rem, 3vw, 2rem);
    color: var(--theme-text-muted);
    font-family: var(--theme-font-code);
  }

  .detach-chat {
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    inline-size: 44px;
    min-block-size: 44px;
    padding: 0;
    color: inherit;
    background: transparent;
    border: 0;
  }

  .maintenance-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.125rem;
    margin-block-start: 0.375rem;
    padding-block-start: 0.375rem;
    border-block-start: 1px solid var(--theme-divider);
  }
  .maintenance-actions h3,
  .maintenance-actions p {
    grid-column: 1 / -1;
  }

  .component-versions {
    margin-block-start: 0.375rem;
    padding-block-start: 0.375rem;
    border-block-start: 1px solid var(--theme-divider);
  }

  .component-versions dl {
    display: grid;
    gap: 0.125rem;
    margin: 0;
  }

  .component-versions dl > div {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(5rem, auto);
    align-items: baseline;
    gap: 0.75rem;
  }

  .component-versions dt,
  .component-versions dd {
    min-inline-size: 0;
    margin: 0;
    font-size: 0.75rem;
  }

  .component-versions dt {
    color: var(--theme-text-muted);
  }

  .component-versions dd {
    overflow: hidden;
    font-family: var(--theme-font-code);
    font-variant-numeric: tabular-nums;
    text-align: end;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .maintenance-actions button {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    text-align: start;
    padding-inline: 0.625rem;
    border: 0;
    background: transparent;
    inline-size: 100%;
    font-size: 0.875rem;
  }

  @media (min-width: 48rem) and (pointer: fine) {
    .configuration-entry,
    .menu-group button,
    .maintenance-actions button {
      min-block-size: 1.875rem;
      padding-block: 0.125rem;
    }
  }

  .quit-relay,
  .confirm-quit {
    color: var(--theme-error);
  }

  dialog {
    box-sizing: border-box;
    inline-size: min(28rem, calc(100vw - 2rem));
    padding: 1.25rem;
    color: var(--theme-text);
    background: var(--theme-surface);
    border: 1px solid var(--theme-border);
    border-radius: var(--theme-radius);
    box-shadow: 0 1rem 2.5rem var(--theme-shadow);
  }

  dialog::backdrop {
    background: color-mix(in srgb, var(--theme-page) 58%, transparent);
  }

  dialog h2 {
    margin-block: 0 0.5rem;
  }

  dialog p {
    margin-block: 0 1.25rem;
    color: var(--theme-text-muted);
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
  }

  .dialog-actions button:last-child {
    font-weight: 700;
  }

  @media (max-width: 34rem) {
    .session-path {
      font-size: max(0.625rem, 12px);
    }
    .session-model {
      display: none;
    }
  }
</style>
