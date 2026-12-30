<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { HostStatusSnapshot } from '../../../shared/contracts/host-status.js';
  import ToastViewport from '../feedback/ToastViewport.svelte';
  import { relayFeedback } from '../feedback/relay-messages.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';
  import { themes, type ThemeId } from '../theme/theme-registry.js';
  import GitCommitSettings from './GitCommitSettings.svelte';
  import OrgPlanModels from './OrgPlanModels.svelte';
  import HostStatus from './HostStatus.svelte';
  import HttpProxySettings from './HttpProxySettings.svelte';
  import StartupSettings from './StartupSettings.svelte';
  import CodexAccounts from './CodexAccounts.svelte';
  import type { GitCommitState } from '../../../shared/contracts/git-commit.js';
  import GitHubAccounts from './GitHubAccounts.svelte';
  import { startHostStatusPolling } from './host-status-polling.js';
  import './settings.css';

  let {
    theme,
    onthemechange,
    onclose,
    toastQueue,
  }: {
    theme: ThemeId;
    onthemechange: (theme: ThemeId) => void;
    onclose: () => void;
    toastQueue?: ToastQueue;
  } = $props();

  let goalEnabled = $state<boolean | null>(null);
  let savingGoal = $state(false);
  async function goalSetting(enabled?: boolean): Promise<void> {
    savingGoal = true;
    try {
      const response = await fetch(
        '/api/configuration/goal-supervision',
        enabled === undefined
          ? undefined
          : {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled }),
            },
      );
      if (!response.ok) throw new Error();
      const saved = await response.json();
      if (typeof saved.enabled !== 'boolean') throw new Error();
      goalEnabled = saved.enabled;
    } catch {
      if (enabled !== undefined) goalEnabled = !enabled;
      toastQueue?.enqueue({
        kind: 'error',
        ...relayFeedback(undefined, 'GOAL_SETTING_UNAVAILABLE'),
      });
    } finally {
      savingGoal = false;
    }
  }
  let dialog: HTMLDialogElement;
  let polling: (() => void) | undefined;
  let opened = $state(false);
  const tabs = [
    { id: 'general', label: 'General' },
    { id: 'codex', label: 'Codex accounts' },
    { id: 'github', label: 'GitHub accounts' },
    { id: 'git', label: 'Git and GPG' },
    { id: 'agents', label: 'Agents and models' },
    { id: 'advanced', label: 'Advanced' },
  ] as const;
  let selected = $state<(typeof tabs)[number]['id']>('general');
  let editingGit = $state(false);
  let githubMethod = $state<GitCommitState['githubMethod']>();
  let editingOrgModels = $state(false);
  let snapshot = $state.raw<HostStatusSnapshot | null>(null);
  let stale = $state(false);
  let failed = $state(false);

  export function open(): void {
    if (dialog.open) return;
    dialog.showModal();
    selectTab('general');
    dialog.querySelector('.configuration-content')?.scrollTo?.({ top: 0 });
    opened = true;
    if (!savingGoal) void goalSetting();
    polling = startHostStatusPolling({
      document,
      onsnapshot(reading) {
        snapshot = reading;
        stale = false;
        failed = false;
      },
      onerror(error) {
        if (!failed)
          toastQueue?.enqueue({
            kind: 'error',
            ...relayFeedback(error, 'HOST_STATUS_READ_FAILED'),
          });
        failed = true;
        stale = true;
      },
      onpause() {
        stale = true;
      },
    });
  }

  function stopReading(): void {
    polling?.();
    polling = undefined;
  }

  function closed(): void {
    if (dialog.open) return;
    stopReading();
    opened = false;
    selected = 'general';
    editingOrgModels = false;
    editingGit = false;
    githubMethod = undefined;
    onclose();
  }

  onDestroy(stopReading);

  onMount(() => {
    if (typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    function revealFocus(): void {
      if (!dialog.open) return;
      const focused = document.activeElement;
      const target =
        focused instanceof HTMLElement && dialog.contains(focused)
          ? focused
          : dialog.querySelector('[role="tab"][aria-selected="true"]');
      target?.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
      });
    }
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(revealFocus);
    });
    observer.observe(dialog);
    for (const element of dialog.querySelectorAll(
      '[role="tablist"], [role="tab"], .configuration-sections',
    )) {
      observer.observe(element);
    }
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  });

  function selectTab(id: (typeof tabs)[number]['id'], focus = false): void {
    if (selected !== id) dialog.querySelector('.configuration-content')?.scrollTo?.({ top: 0 });
    selected = id;
    const tab = dialog.querySelector<HTMLButtonElement>(`#configuration-tab-${id}`);
    if (focus) tab?.focus({ preventScroll: true });
    tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function moveTab(event: KeyboardEvent, index: number): void {
    let next: number;
    const direction = getComputedStyle(dialog).direction === 'rtl' ? -1 : 1;
    if (event.key === 'ArrowRight') next = (index + direction + tabs.length) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - direction + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    selectTab(tabs[next]!.id, true);
  }

  function containTab(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button, input, select, textarea, a[href], summary, [tabindex]',
      ),
    ).filter(
      (control) =>
        control.tabIndex >= 0 &&
        !control.matches(':disabled') &&
        !control.closest('[inert]') &&
        control.getClientRects().length > 0 &&
        getComputedStyle(control).visibility === 'visible',
    );
    const edge = event.shiftKey ? controls.at(0) : controls.at(-1);
    if (document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls.at(0))?.focus();
  }
</script>

<dialog
  bind:this={dialog}
  class="configuration-dialog"
  aria-labelledby="configuration-title"
  onkeydown={containTab}
  oncancel={stopReading}
  onclose={closed}
>
  <header class="configuration-heading">
    <h2 id="configuration-title">Configuration</h2>
    <button
      type="button"
      onclick={() => {
        stopReading();
        dialog.close();
      }}>Close</button
    >
  </header>
  <div class="configuration-body">
    {#if opened && toastQueue}
      <div class="configuration-notifications"><ToastViewport queue={toastQueue} inline /></div>
    {/if}
    <div class="configuration-tabs" role="tablist" aria-label="Configuration sections">
      {#each tabs as tab, index (tab.id)}
        <button
          id={`configuration-tab-${tab.id}`}
          type="button"
          role="tab"
          aria-selected={selected === tab.id}
          tabindex={selected === tab.id ? 0 : -1}
          aria-controls={`configuration-panel-${tab.id}`}
          onkeydown={(event) => moveTab(event, index)}
          onclick={() => selectTab(tab.id)}>{tab.label}</button
        >
      {/each}
    </div>
    <div class="configuration-content">
      <div class="configuration-sections settings">
        <div
          id="configuration-panel-general"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'general'}
          aria-labelledby="configuration-tab-general"
        >
          <h3 id="configuration-general-title">General</h3>
          <label class="appearance-control">
            <span>Appearance</span>
            <select
              value={theme}
              onchange={(event) => onthemechange(event.currentTarget.value as ThemeId)}
            >
              {#each themes as option (option.id)}
                <option value={option.id}>{option.label}</option>
              {/each}
            </select>
          </label>
          <StartupSettings active={opened} {toastQueue} />
        </div>
        <div
          id="configuration-panel-codex"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'codex'}
          aria-labelledby="configuration-tab-codex"
        >
          <h3 id="configuration-codex-title">Codex accounts</h3>
          <CodexAccounts active={opened && selected === 'codex'} {toastQueue} />
        </div>
        <div
          id="configuration-panel-github"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'github'}
          aria-labelledby="configuration-tab-github"
        >
          <h3 id="configuration-github-title">GitHub accounts</h3>
          {#if opened && selected === 'github'}
            <GitHubAccounts {toastQueue} bind:githubMethod />
          {/if}
        </div>
        <div
          id="configuration-panel-git"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'git'}
          aria-labelledby="configuration-tab-git"
        >
          <h3 id="configuration-git-title">Git and GPG</h3>
          <details bind:open={editingGit}>
            <summary>Git commits</summary>
            {#if opened && editingGit}<GitCommitSettings {toastQueue} bind:githubMethod />{/if}
          </details>
        </div>
        <div
          id="configuration-panel-agents"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'agents'}
          aria-labelledby="configuration-tab-agents"
        >
          <h3 id="configuration-agents-title">Agents and models</h3>
          <label class="goal-control"
            ><input
              type="checkbox"
              checked={goalEnabled === true}
              disabled={savingGoal || goalEnabled === null}
              onchange={(event) => {
                const enabled = event.currentTarget.checked;
                event.currentTarget.checked = goalEnabled === true;
                void goalSetting(enabled);
              }}
            />
            <span>Use Codex goals for new Org Plan supervision <small>(experimental)</small></span>
          </label>
          <details bind:open={editingOrgModels}>
            <summary>Org Plan agents</summary>
            {#if opened && editingOrgModels}<OrgPlanModels {toastQueue} />{/if}
          </details>
        </div>
        <div
          id="configuration-panel-advanced"
          role="tabpanel"
          tabindex="0"
          hidden={selected !== 'advanced'}
          aria-labelledby="configuration-tab-advanced"
        >
          <h3 id="configuration-advanced-title">Advanced</h3>
          <HttpProxySettings
            active={opened}
            visible={opened && selected === 'advanced'}
            {toastQueue}
          />
          <HostStatus {snapshot} {stale} {failed} />
        </div>
      </div>
    </div>
  </div>
</dialog>

<style>
  .configuration-dialog {
    --configuration-padding: min(1.25rem, 5vw);
    box-sizing: border-box;
    inline-size: min(42rem, calc(100% - 2rem));
    max-block-size: calc(100dvh - 2rem);
    padding: 0;
    overflow: clip;
    color: var(--theme-text);
    background: var(--theme-surface);
    border: 1px solid var(--theme-border);
    border-radius: var(--theme-radius);
  }

  .configuration-dialog[open] {
    display: flex;
    flex-direction: column;
  }

  .configuration-dialog::backdrop {
    background: color-mix(in srgb, var(--theme-page) 58%, transparent);
  }

  .configuration-sections {
    padding-block: var(--configuration-padding);
    overflow-wrap: anywhere;
  }

  .configuration-tabs {
    display: flex;
    flex: none;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    gap: 0.375rem;
    padding: 0.75rem var(--configuration-padding);
    border-block-end: 1px solid var(--theme-divider);
    scroll-padding-inline: var(--configuration-padding);
  }

  .configuration-tabs button {
    box-sizing: border-box;
    flex: 0 0 auto;
    min-inline-size: 0;
    max-inline-size: 100%;
    padding: 0.5rem;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .configuration-tabs button[aria-selected='true'] {
    background: var(--theme-accent);
    color: var(--theme-accent-contrast);
    border-color: var(--theme-accent);
  }

  [role='tabpanel'] {
    scroll-margin-block: 0.5rem;
  }

  .configuration-heading,
  .configuration-sections,
  .configuration-notifications {
    padding-inline: max(var(--configuration-padding), env(safe-area-inset-left))
      max(var(--configuration-padding), env(safe-area-inset-right));
  }

  .configuration-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    flex: none;
    gap: 0.75rem;
    padding-block: 0.75rem;
    border-block-end: 1px solid var(--theme-divider);
  }

  .configuration-heading h2 {
    min-inline-size: 0;
    margin: 0;
    font: 600 1.375rem / 1.2 var(--theme-font-display);
    overflow-wrap: anywhere;
  }

  .configuration-heading button {
    flex: none;
    margin-inline-start: auto;
    padding-inline: 0.875rem;
  }

  .configuration-notifications {
    flex: none;
    max-block-size: min(12rem, 28dvh);
    overflow-y: auto;
  }

  .configuration-body {
    display: contents;
  }

  .configuration-content {
    min-block-size: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scroll-padding-block: 0.5rem;
  }

  .settings h3 {
    margin: 0 0 0.75rem;
    font: 600 1.125rem / 1.3 var(--theme-font-display);
  }

  .settings {
    min-inline-size: 0;
    container-type: inline-size;
  }

  .appearance-control {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    margin-block-end: 0.75rem;
  }

  .appearance-control span {
    font-weight: 600;
    margin-inline-end: auto;
  }

  .appearance-control select {
    flex: 0 1 13rem;
    min-inline-size: 0;
    max-inline-size: 100%;
    padding-inline: 0.625rem;
  }

  @container (max-width: 21rem) {
    .appearance-control select {
      flex-basis: 100%;
    }
  }

  .goal-control {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-block-size: 44px;
    line-height: 1.4;
    cursor: pointer;
  }

  .goal-control input {
    flex: none;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    min-block-size: 0;
    margin: 0;
    cursor: inherit;
  }

  .goal-control small {
    font-size: 0.875rem;
    color: var(--theme-text-muted);
  }

  summary {
    min-block-size: 44px;
    box-sizing: border-box;
    padding-block: 0.75rem;
    font-weight: 600;
    cursor: pointer;
  }

  summary:hover {
    text-decoration: underline;
  }

  @media (min-width: 60rem) {
    .configuration-dialog {
      inline-size: min(64rem, calc(100% - 4rem));
    }
  }

  :global(html:has(.configuration-dialog[open])) {
    overflow: hidden;
  }

  @media (max-height: 30rem) {
    .configuration-body {
      display: flex;
      flex-direction: column;
      min-block-size: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      scroll-padding-block: 0.5rem;
    }

    .configuration-content {
      flex: none;
      overflow: visible;
    }
    .configuration-heading {
      flex-wrap: nowrap;
      gap: 0.25rem;
      padding-block: 0.25rem;
    }

    .configuration-heading h2 {
      font-size: 0.875rem;
    }

    .configuration-tabs {
      padding-block: 0.375rem;
    }

    .configuration-tabs button {
      padding-block: 0.25rem;
    }
  }

  @media (max-width: 34rem) {
    .configuration-dialog {
      inset: 0;
      margin: 0;
      inline-size: 100%;
      max-inline-size: none;
      block-size: 100dvh;
      max-block-size: none;
      border: 0;
      border-radius: 0;
    }

    .configuration-heading {
      padding-block-start: max(0.75rem, env(safe-area-inset-top));
    }

    .configuration-sections {
      padding-block-end: max(var(--configuration-padding), env(safe-area-inset-bottom));
    }
  }
</style>
