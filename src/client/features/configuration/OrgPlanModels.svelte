<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->
<script lang="ts">
  import { resolvePolicyModel } from '../../../shared/model-class.js';
  import { onMount } from 'svelte';
  import {
    roleDefaults,
    type RoleDefaults,
    type RoleModelOption,
    type PlanRole,
    type ModelPair,
  } from '../../../shared/contracts/org-plan-models.js';
  import type { ToastQueue } from '../feedback/toast-queue.js';

  let { toastQueue }: { toastQueue?: ToastQueue } = $props();
  const endpoint = '/api/configuration/org-plan-models';
  const roles = [
    { key: 'executor', label: 'L1 executor' },
    { key: 'terminalReview', label: 'Terminal reviewer' },
  ] as const;
  let models = $state<readonly RoleModelOption[]>([]);
  let saved = $state<RoleDefaults>({});
  let drafts = $state<RoleDefaults>({});
  let ready = $state(false);
  let saving = $state<PlanRole | null>(null);

  async function load(signal: AbortSignal) {
    try {
      const response = await fetch(endpoint, { signal });
      if (!response.ok) throw new Error();
      const data = await response.json();
      saved = roleDefaults.parse(data.defaults);
      drafts = { ...saved };
      models = data.models;
      ready = true;
    } catch {
      if (!signal.aborted)
        toastQueue?.enqueue({
          kind: 'error',
          message: 'Could not load the settings and Codex model catalog.',
        });
    }
  }
  onMount(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });
  function selectModel(role: PlanRole, id: string) {
    const model = models.find((m) => m.id === id);
    const previous = drafts[role]?.reasoningEffort ?? 'medium';
    drafts[role] = model
      ? {
          model: id,
          reasoningEffort: model.reasoningEfforts.includes(previous)
            ? previous
            : model.reasoningEfforts[0]!,
        }
      : undefined;
  }
  function same(a?: ModelPair, b?: ModelPair) {
    return a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort;
  }
  async function save(role: PlanRole) {
    if (saving || !ready) return;
    saving = role;
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, pair: drafts[role] ?? null }),
      });
      if (!response.ok) throw new Error();
      saved = roleDefaults.parse((await response.json()).defaults);
      toastQueue?.enqueue({
        kind: 'success',
        message:
          role === 'executor' ? 'L1 executor settings saved.' : 'Terminal reviewer settings saved.',
      });
    } catch {
      toastQueue?.enqueue({
        kind: 'error',
        message:
          'Org Plan setting was not saved. Check that the model and thinking depth are still available.',
      });
    } finally {
      saving = null;
    }
  }
</script>

<div>
  <p class="hint">Plans with explicit model settings take precedence.</p>
  {#each roles as { key, label } (key)}
    {@const selection = drafts[key]}
    {@const available = selection && resolvePolicyModel(selection.model, models)}
    <fieldset disabled={!ready || saving !== null}>
      <legend>{label}</legend>
      <label
        >Model
        <select
          aria-describedby={selection ? `configuration-model-${key}` : undefined}
          value={selection?.model ?? ''}
          onchange={(e) => selectModel(key, e.currentTarget.value)}
        >
          <option value="">Default (sol / medium)</option>
          {#if selection && selection.model !== available?.id}<option value={selection.model}
              >{selection.model} ({available?.id ?? 'unavailable'})</option
            >{/if}
          {#each models as model (model.id)}<option value={model.id}>{model.id}</option>{/each}
        </select>
      </label>
      <label
        >Thinking depth
        <select
          disabled={!available}
          value={selection?.reasoningEffort ?? 'medium'}
          onchange={(e) => {
            if (selection) drafts[key] = { ...selection, reasoningEffort: e.currentTarget.value };
          }}
        >
          {#if !selection}<option>medium</option>
          {:else if !available?.reasoningEfforts.includes(selection.reasoningEffort)}<option
              >{selection.reasoningEffort}</option
            >{/if}
          {#each available?.reasoningEfforts ?? [] as effort (effort)}<option>{effort}</option
            >{/each}
        </select>
      </label>
      {#if selection}
        <p class="hint selected-model" id={`configuration-model-${key}`}>
          Selected model: <code>{selection.model}</code>
          {#if selection.model !== available?.id}({available?.id ?? 'unavailable'}){/if}
        </p>
      {/if}
      <button
        class="save"
        type="button"
        disabled={same(selection, saved[key])}
        onclick={() => save(key)}
        >{saving === key
          ? 'Saving…'
          : key === 'executor'
            ? 'Save L1 executor'
            : 'Save terminal reviewer'}</button
      >
    </fieldset>
  {/each}
</div>

<style>
  fieldset {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75rem;
    margin: 1rem 0 0;
    padding: 0;
    min-inline-size: 0;
    border: 0;
  }
  legend {
    padding: 0 0 0.5rem;
    font-weight: 600;
  }
  label {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-content: end;
    gap: 0.375rem;
    font-size: 0.875rem;
  }
  select {
    min-inline-size: 0;
    padding-inline: 0.625rem;
  }
  button {
    grid-column: 1 / -1;
    justify-self: end;
  }
  p {
    margin: 0;
  }

  .selected-model {
    grid-column: 1 / -1;
    overflow-wrap: anywhere;
  }
  @container (min-width: 26rem) {
    fieldset {
      grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
    }
  }
</style>
