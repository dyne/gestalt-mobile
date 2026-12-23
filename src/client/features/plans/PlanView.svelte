<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import type { Snippet } from 'svelte';
  import OrgNotes from './OrgNotes.svelte';
  import { tick } from 'svelte';

  import { orgPlanPosition } from '../../../shared/org-plan-position.js';
  import type { PlanStep, SupervisedPlan } from './contracts.js';
  import type { PlanState } from './plan-controller.js';
  import PlanProgress from './PlanProgress.svelte';
  import FullPlanHeader from './FullPlanHeader.svelte';
  import { presentPlan } from './plan-presentation.js';
  const titleId = $props.id();

  type Props = {
    state: PlanState;
    onclose?: () => void;
    closeLabel?: string;
    compact?: boolean;
    onopenfull?: () => void;
    verifiedReferences?: ReadonlySet<string>;
    onreference?: (path: string) => void;
    sourcePath?: string;
    oncopyresult?: (copied: boolean) => void;
    executeAction?: Snippet;
  };
  type DescriptionKey = keyof PlanStep['description'];

  const descriptionLabels: Readonly<Record<DescriptionKey, string>> = {
    effort: 'Effort',
    goal: 'Goal',
    notes: 'Notes',
    why: 'Why',
    change: 'Change',
    tests: 'Tests',
    doneWhen: 'Done when',
  };

  let {
    state: viewState,
    onclose = () => {},
    closeLabel = 'Close plan and return to list',
    compact = false,
    onopenfull,
    onreference,
    verifiedReferences = new Set<string>(),
    sourcePath,
    oncopyresult,
    executeAction,
  }: Props = $props();
  let detailsById = $state<Partial<Record<string, HTMLDetailsElement>>>({});
  let lastCurrentStepId: string | null = null;
  let scrollGeneration = 0;
  let plan = $derived(
    viewState.kind === 'ready' || viewState.kind === 'closing'
      ? viewState.plan
      : viewState.kind === 'error'
        ? viewState.plan
        : undefined,
  );
  let currentStep = $derived(plan ? findStep(plan.steps, plan.currentStepId) : undefined);
  let currentPosition = $derived(plan ? findPosition(plan.steps, plan.currentStepId) : undefined);
  let presentation = $derived(plan ? presentPlan(plan) : undefined);
  let automaticOpenIds = $derived(
    plan ? currentPath(plan.steps, plan.currentStepId) : new Set<string>(),
  );
  let announcement = $derived.by(() => {
    if (viewState.kind === 'loading') return 'Loading plan.';
    if (viewState.kind === 'unavailable') return 'No retained plan for this session.';
    if (viewState.kind === 'error' && !plan) return viewState.error;
    if (viewState.kind === 'closing') return 'Closing completed plan.';
    if (!plan) return '';
    if (!currentStep)
      return `${presentation?.label ?? 'Plan progress'}. ${plan.doneSteps} of ${plan.totalSteps} work items done.${viewState.kind === 'error' ? ` ${viewState.error}` : ''}`;
    return `${presentation?.label ?? `Current step: ${currentPosition} ${currentStep.title}`}. ${plan.doneSteps} of ${plan.totalSteps} work items done.${viewState.kind === 'error' ? ` ${viewState.error}` : ''}`;
  });

  $effect(() => {
    const currentStepId = plan?.currentStepId || null;
    if (!currentStepId) return;
    if (lastCurrentStepId === currentStepId) return;
    const initialStep = lastCurrentStepId === null;
    lastCurrentStepId = currentStepId;
    const generation = ++scrollGeneration;
    if (initialStep) return;
    void tick().then(() => {
      if (generation !== scrollGeneration || plan?.currentStepId !== currentStepId) return;
      for (const id of automaticOpenIds) {
        const details = detailsById[id];
        if (details) details.open = true;
      }
      if (!compact)
        detailsById[currentStepId]?.scrollIntoView({
          behavior: 'auto',
          block: 'nearest',
          inline: 'nearest',
        });
    });
  });

  function findStep(steps: readonly PlanStep[], id: string): PlanStep | undefined {
    for (const step of steps) {
      if (step.id === id) return step;
      const child = findStep(step.children, id);
      if (child) return child;
    }
    return undefined;
  }

  function findPosition(steps: readonly PlanStep[], id: string): string | undefined {
    for (const [l1Index, step] of steps.entries()) {
      if (step.id === id) return orgPlanPosition(l1Index + 1);
      const l2Index = step.children.findIndex((child) => child.id === id);
      if (l2Index >= 0) return orgPlanPosition(l1Index + 1, l2Index + 1);
    }
    return undefined;
  }

  function currentPath(
    steps: readonly PlanStep[],
    id: string,
    ancestors: readonly string[] = [],
  ): Set<string> {
    for (const step of steps) {
      if (step.id === id) return new Set([...ancestors, step.id]);
      const path = currentPath(step.children, id, [...ancestors, step.id]);
      if (path.size) return path;
    }
    return new Set();
  }

  function isOpen(id: string): boolean {
    // Native disclosure state owns existing nodes. A refreshed plan contains
    // new step objects; applying its initial default again would undo a close.
    return detailsById[id]?.open ?? automaticOpenIds.has(id);
  }

  function summary(step: PlanStep): string {
    return excerpt(step.description.goal ?? step.description.why ?? step.title);
  }

  function excerpt(value: string): string {
    if (!compact) return value;
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > 120 ? `${text.slice(0, 117)}…` : text;
  }

  function executionTime(step: PlanStep): string | undefined {
    const { agentCreatedAt, completedAt, startedAt } = step.measurement ?? {};
    const start = agentCreatedAt ?? startedAt;
    if (step.state !== 'DONE' || !start || !completedAt) return;
    const seconds = Math.floor((Date.parse(completedAt) - Date.parse(start)) / 1000);
    if (!Number.isFinite(seconds) || seconds < 0) return;
    return (
      [
        Math.floor(seconds / 86400) + 'd',
        (Math.floor(seconds / 3600) % 24) + 'h',
        (Math.floor(seconds / 60) % 60) + 'm',
        (seconds % 60) + 's',
      ]
        .filter((part) => !part.startsWith('0'))
        .join(' ') || '0s'
    );
  }

  function measurementSummary(step: PlanStep): string {
    const measurement = step.measurement;
    if (!measurement) return 'Measurements unavailable';
    const values: string[] = [];
    if (measurement.elapsedSeconds !== undefined && !executionTime(step))
      values.push(
        `${Math.floor(measurement.elapsedSeconds / 60)}m ${measurement.elapsedSeconds % 60}s elapsed`,
      );
    if (measurement.weeklyPercentUsed !== undefined)
      values.push(`${measurement.weeklyPercentUsed}% observed account-wide usage`);
    if (measurement.tokensUsed !== undefined)
      values.push(`${measurement.tokensUsed.toLocaleString()} tokens used`);
    return values.join(' · ') || (executionTime(step) ? '' : 'Measurements unavailable');
  }

  function descriptionEntries(step: PlanStep): Array<readonly [string, string]> {
    return (Object.keys(descriptionLabels) as DescriptionKey[]).flatMap((key) => {
      const value = step.description[key];
      return value ? [[descriptionLabels[key], value] as const] : [];
    });
  }
</script>

<p class="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>

{#if viewState.kind === 'loading'}
  <section aria-labelledby={titleId}>
    <h2 id={titleId}>Plan</h2>
    <p>Loading plan…</p>
  </section>
{:else if viewState.kind === 'unavailable'}
  <section aria-labelledby={titleId}>
    <h2 id={titleId}>Plan</h2>
    <p>No retained plan for this session.</p>
  </section>
{:else if viewState.kind === 'error' && !plan}
  <section aria-labelledby={titleId}>
    <h2 id={titleId}>Plan</h2>
    <p>{viewState.error}</p>
  </section>
{:else if plan}
  <section class="plan" class:compact aria-labelledby={titleId}>
    {#if compact}
      <header>
        <h2 id={titleId}>{plan.title}</h2>
        {#if onopenfull}<button type="button" onclick={onopenfull}>Full plan</button>{/if}
      </header>
    {:else}
      <FullPlanHeader
        title={plan.title}
        {titleId}
        sourcePath={plan.sourcePath || sourcePath}
        {oncopyresult}
        {executeAction}
        {closeLabel}
        {onclose}
      />
    {/if}
    <PlanProgress {plan} {compact} />
    {#if !compact}<p>
        {presentation?.label}. Current: {currentStep
          ? `${currentPosition} ${currentStep.title} (${currentStep.state})`
          : 'No current step'}
      </p>{/if}
    {#if viewState.kind === 'error'}
      <p>{viewState.error}</p>
    {/if}
    {#if !compact && (plan.subtitle || plan.date || plan.keywords)}
      <dl class="metadata">
        {#if plan.subtitle}<div>
            <dt>Subtitle</dt>
            <dd>{plan.subtitle}</dd>
          </div>{/if}
        {#if plan.date}<div>
            <dt>Date</dt>
            <dd>{plan.date}</dd>
          </div>{/if}
        {#if plan.keywords}<div>
            <dt>Keywords</dt>
            <dd>{plan.keywords}</dd>
          </div>{/if}
      </dl>
    {/if}
    {#if plan.steps.length === 0}
      <p>No plan steps have been retained yet.</p>
    {:else}
      <ol class="plan-steps">
        {#each plan.steps as step, l1Index (step.id)}
          {@const duration = executionTime(step)}
          <li>
            <details bind:this={detailsById[step.id]} data-step-id={step.id} open={isOpen(step.id)}>
              <summary>
                <strong
                  ><span class="position">{orgPlanPosition(l1Index + 1)}</span>
                  {step.title}{#if duration}
                    <small class="measurement">· {duration}</small>{/if}</strong
                >
                <span
                  >{step.state} · Priority {step.priority}{step.reviewStatus
                    ? ` · ${step.reviewStatus}`
                    : ''}</span
                >
                {#if !compact}<span>{summary(step)}</span>{/if}
                {#if !compact}<span class="measurement">{measurementSummary(step)}</span>{/if}
              </summary>
              {#if step.measurement?.agentCreatedAt}
                <p>
                  Agent created <time datetime={step.measurement.agentCreatedAt}
                    >{new Date(step.measurement.agentCreatedAt).toLocaleString()}</time
                  >
                  {#if step.state === 'DONE' && step.measurement.completedAt}
                    · Completed <time datetime={step.measurement.completedAt}
                      >{new Date(step.measurement.completedAt).toLocaleString()}</time
                    >
                  {/if}
                </p>
              {/if}
              {#each descriptionEntries(step) as [label, value] (label)}
                <p>
                  <strong>{label}:</strong>
                  <OrgNotes text={excerpt(value)} {onreference} {verifiedReferences} />
                </p>
              {/each}
              {#if step.skills?.length}<p><strong>Skills:</strong> {step.skills.join(', ')}</p>{/if}
              {#if step.children.length}
                <ol>
                  {#each step.children as child, l2Index (child.id)}
                    <li>
                      <details
                        bind:this={detailsById[child.id]}
                        data-step-id={child.id}
                        open={isOpen(child.id)}
                      >
                        <summary>
                          <strong
                            ><span class="position"
                              >{orgPlanPosition(l1Index + 1, l2Index + 1)}</span
                            >
                            {child.title}</strong
                          >
                          <span
                            >{child.state} · Priority {child.priority}{child.reviewStatus
                              ? ` · ${child.reviewStatus}`
                              : ''}</span
                          >
                          {#if !compact}<span>{summary(child)}</span>{/if}
                        </summary>
                        {#each descriptionEntries(child) as [label, value] (label)}
                          <p>
                            <strong>{label}:</strong>
                            <OrgNotes text={excerpt(value)} {onreference} {verifiedReferences} />
                          </p>
                        {/each}
                        {#if child.skills?.length}<p>
                            <strong>Skills:</strong>
                            {child.skills.join(', ')}
                          </p>{/if}
                      </details>
                    </li>
                  {/each}
                </ol>
              {/if}
            </details>
          </li>
        {/each}
      </ol>
    {/if}
  </section>
{/if}

<style>
  .compact {
    font-size: 0.875rem;
  }
  .compact header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: start;
    gap: 0.5rem;
    margin-block-end: 0.75rem;
  }
  .compact h2 {
    flex: 1 1 15rem;
    min-inline-size: 0;
    font-size: 1.125rem;
  }
  .compact .plan-steps {
    padding-inline-start: 1rem;
  }
  .plan {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  h2,
  p {
    margin-block: 0.4rem;
  }
  ol {
    padding-inline-start: 1.25rem;
  }
  details {
    margin-block: 0.5rem;
  }
  summary {
    cursor: pointer;
    display: grid;
    gap: 0.2rem;
  }
  .measurement {
    color: var(--muted, currentColor);
    font-variant-numeric: tabular-nums;
  }
  .position {
    color: var(--theme-text-muted, currentColor);
    font-variant-numeric: tabular-nums;
  }
  .metadata {
    display: grid;
    gap: 0.25rem;
  }
  .metadata div {
    display: flex;
    gap: 0.5rem;
  }
  .metadata dd {
    margin: 0;
  }
  button:focus-visible,
  summary:focus-visible {
    outline: 3px solid currentColor;
    outline-offset: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    * {
      scroll-behavior: auto;
    }
  }
</style>
