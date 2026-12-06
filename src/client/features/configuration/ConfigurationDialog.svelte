<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { themes, type ThemeId } from '../theme/theme-registry.js';

  let {
    theme,
    onthemechange,
    onclose,
  }: { theme: ThemeId; onthemechange: (theme: ThemeId) => void; onclose: () => void } = $props();

  let dialog: HTMLDialogElement;

  export function open(): void {
    dialog.showModal();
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
  {onclose}
>
  <header class="configuration-heading">
    <h2 id="configuration-title">Configuration</h2>
    <button type="button" onclick={() => dialog.close()}>Close</button>
  </header>
  <div class="configuration-content">
    <div class="configuration-sections">
      <section class="settings" aria-labelledby="configuration-settings-title">
        <h3 id="configuration-settings-title">Settings</h3>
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
      </section>
    </div>
  </div>
</dialog>

<style>
  .configuration-dialog {
    --configuration-padding: 1.25rem;
    box-sizing: border-box;
    inline-size: min(38rem, calc(100% - 2rem));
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

  .configuration-heading,
  .configuration-sections {
    padding-block: var(--configuration-padding);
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

  .configuration-content {
    min-block-size: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .settings h3 {
    margin: 0 0 0.75rem;
    font: 600 1.125rem / 1.3 var(--theme-font-display);
  }

  .appearance-control {
    display: grid;
    gap: 0.375rem;
  }

  .appearance-control span {
    font-weight: 600;
  }

  .appearance-control select {
    min-inline-size: 0;
    padding-inline: 0.625rem;
  }

  :global(html:has(.configuration-dialog[open])) {
    overflow: hidden;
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
      padding-block-start: max(var(--configuration-padding), env(safe-area-inset-top));
    }

    .configuration-sections {
      padding-block-end: max(var(--configuration-padding), env(safe-area-inset-bottom));
    }
  }
</style>
