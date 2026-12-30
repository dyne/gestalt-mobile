<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<div class="app-signing" role="note">
  <strong>The Codex GitHub app cannot GPG-sign commits.</strong>
  <p>
    App-created commits are unsigned. Your saved fingerprint still applies to host commits. Choose
    GitHub CLI (gh auth) to publish commits signed on the host.
  </p>
</div>

<style>
  .app-signing {
    border-inline-start: 0.25rem solid var(--theme-accent);
    background: color-mix(in srgb, var(--theme-accent) 9%, var(--theme-surface));
    padding: 0.875rem;
    display: grid;
    gap: 0.375rem;
    overflow-wrap: anywhere;
  }
</style>
