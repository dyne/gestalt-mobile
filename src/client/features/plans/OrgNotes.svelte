<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import { parsePlanInline } from './plan-inline.js';

  let {
    text,
    onreference,
    verifiedReferences = new Set<string>(),
  }: {
    text: string;
    verifiedReferences?: ReadonlySet<string>;
    onreference?: (path: string) => void;
  } = $props();
  let parts = $derived(parsePlanInline(text));
</script>

{#snippet content(value: string, code: boolean | undefined)}
  {#if code}<code>{value}</code>{:else}{value}{/if}
{/snippet}

<span class="notes"
  >{#each parts as part, index (index)}{#if part.kind === 'web'}<a
        href={part.href}
        target="_blank"
        rel="noopener noreferrer">{part.text}</a
      >{:else if part.kind === 'file'}{#if onreference && verifiedReferences.has(part.path)}<a
          href={`#file-preview=${encodeURIComponent(part.path)}`}
          onclick={(event) => {
            event.preventDefault();
            onreference?.(part.path);
          }}>{@render content(part.text, part.code)}</a
        >{:else}{@render content(part.text, part.code)}{/if}{:else}{@render content(
        part.text,
        part.kind === 'code',
      )}{/if}{/each}</span
>

<style>
  .notes {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  a {
    color: var(--theme-accent);
    text-underline-offset: 0.2em;
  }
  code {
    font-size: 0.93em;
  }
  a:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 3px;
  }
</style>
