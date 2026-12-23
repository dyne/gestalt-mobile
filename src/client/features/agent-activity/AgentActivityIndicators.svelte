<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import AppControl from '../../components/AppControl.svelte';
  import type { SupervisedPlan } from '../plans/contracts.js';
  import type { AgentActivitySnapshot, AgentActivityState } from './contracts.js';
  import { activityAnnouncement } from './announcement-policy.js';
  import { compactElapsedTime } from './relative-activity-time.js';
  let {
    activity,
    compact = false,
    popupAlign = 'end',
    popupPlacement = 'auto',
    rootModel,
    plan,
    onopen = () => {},
  }: {
    activity: AgentActivitySnapshot | null;
    compact?: boolean;
    popupAlign?: 'start' | 'end';
    popupPlacement?: 'auto' | 'below';
    rootModel?: string;
    plan?: SupervisedPlan;
    onopen?: () => void;
  } = $props();
  const labels: Record<AgentActivityState, string> = {
    working: 'working',
    idle: 'idle',
    awaitingAgent: 'waiting for child',
    awaitingHuman: 'needs you',
    blocked: 'blocked',
    disconnected: 'disconnected',
  };
  type MonitorAgent = Readonly<{
    key: string;
    name: string;
    planOrder: number;
    generation: number;
    contextUsedPercent?: number;
    role?: string;
    model?: string;
    state: AgentActivityState;
    createdAt?: string;
    lastActivityAt: string;
    latestProgress?: Readonly<{ text: string; occurredAt: string }>;
  }>;
  const stateOrder: Record<AgentActivityState, number> = {
    working: 0,
    awaitingAgent: 1,
    awaitingHuman: 1,
    blocked: 1,
    idle: 2,
    disconnected: 3,
  };
  let announcement = $state('');
  let critical = $state('');
  let previousActivity: AgentActivitySnapshot | null = null;
  let now = $state(Date.now());
  let category = $derived(
    activity ? `${activity.sessionId}:${activity.root.state}:${activity.aggregateSubagents}` : '',
  );
  let compactState = $derived(
    !activity
      ? 'unavailable'
      : ['blocked', 'awaitingHuman', 'disconnected'].includes(activity.root.state)
        ? activity.root.state
        : activity.aggregateSubagents,
  );
  function childName(child: AgentActivitySnapshot['subagents'][number]): string {
    return (
      child.canonicalTaskName ??
      child.canonicalPosition?.toLowerCase() ??
      child.nickname ??
      child.role ??
      child.id
    );
  }
  function rootName(): string {
    return 'l0';
  }
  function contextLabel(value?: number): string {
    return value === undefined ? '(ctx: —)' : `(ctx: ${value}%)`;
  }
  function positionOrder(position?: string): number {
    const match = /^L([1-9]\d*)(?:\.([1-9]\d*))?$/.exec(position ?? '');
    return match ? Number(match[1]) * 1_000 + Number(match[2] ?? 0) : Number.MAX_SAFE_INTEGER;
  }
  function childOrder(
    left: AgentActivitySnapshot['subagents'][number],
    right: AgentActivitySnapshot['subagents'][number],
  ): number {
    return (
      positionOrder(left.canonicalPosition) - positionOrder(right.canonicalPosition) ||
      (left.continuationGeneration ?? 1) - (right.continuationGeneration ?? 1) ||
      stateOrder[left.state] - stateOrder[right.state] ||
      childName(left).localeCompare(childName(right))
    );
  }
  let orderedAgents = $derived.by<readonly MonitorAgent[]>(() => {
    if (!activity) return [];
    return [
      {
        key: 'root',
        name: rootName(),
        planOrder: -1,
        generation: 0,
        contextUsedPercent: activity.root.contextUsedPercent,
        role: 'supervisor',
        ...(rootModel ? { model: rootModel } : {}),
        state: activity.root.state,
        lastActivityAt: activity.root.lastActivityAt,
      },
      ...activity.subagents.map((child) => ({
        key: `child:${child.id}`,
        name: childName(child),
        planOrder: positionOrder(child.canonicalPosition),
        generation: child.continuationGeneration ?? 1,
        contextUsedPercent: child.contextUsedPercent,
        ...(child.role ? { role: child.role } : {}),
        ...(child.model ? { model: child.model } : {}),
        state: child.state,
        createdAt: child.createdAt,
        lastActivityAt: child.lastActivityAt,
        ...(child.latestProgress ? { latestProgress: child.latestProgress } : {}),
      })),
    ].sort(
      (left, right) =>
        left.planOrder - right.planOrder ||
        left.generation - right.generation ||
        stateOrder[left.state] - stateOrder[right.state] ||
        left.name.localeCompare(right.name),
    );
  });
  let orderedSubagents = $derived(activity ? [...activity.subagents].sort(childOrder) : []);
  function positionPopup(list: HTMLUListElement) {
    const details = list.parentElement as HTMLDetailsElement;
    const summary = details.querySelector('summary')!;
    const placement = popupPlacement;
    const viewport = window.visualViewport;
    const navigation = details.closest('main')?.querySelector('.bottom-navigation');
    function update() {
      if (!details.open) return;
      const rect = summary.getBoundingClientRect();
      let viewportTop = viewport?.offsetTop ?? 0;
      let viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      if (navigation?.getClientRects().length) {
        viewportBottom = Math.min(viewportBottom, navigation.getBoundingClientRect().top);
      }
      // A desktop sidebar can scroll independently of the page. Fit inside
      // its clipping bounds as well as the visual viewport.
      for (let parent = details.parentElement; parent; parent = parent.parentElement) {
        if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(parent).overflowY)) {
          const bounds = parent.getBoundingClientRect();
          viewportTop = Math.max(viewportTop, bounds.top);
          viewportBottom = Math.min(viewportBottom, bounds.bottom);
        }
      }
      const gap = parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.35;
      const above = Math.max(0, rect.top - viewportTop - gap - 8);
      const below = Math.max(0, viewportBottom - rect.bottom - gap - 8);
      const openAbove = placement === 'auto' && list.scrollHeight > below && above > below;
      details.dataset.placement = openAbove ? 'above' : 'below';
      list.style.setProperty('--agents-popup-space', `${openAbove ? above : below}px`);
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(summary);
    observer?.observe(list);
    if (navigation) observer?.observe(navigation);
    details.addEventListener('toggle', update);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    update();
    return () => {
      observer?.disconnect();
      details.removeEventListener('toggle', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
    };
  }
  onMount(() => {
    const timer = window.setInterval(() => (now = Date.now()), 60_000);
    return () => window.clearInterval(timer);
  });

  function compactStatus(state: AgentActivityState, lastActivityAt: string): string {
    const elapsed = compactElapsedTime(lastActivityAt, now);
    return state === 'idle' || state === 'disconnected'
      ? `${labels[state]} since ${elapsed}`
      : `${labels[state]} · active ${elapsed} ago`;
  }
  $effect(() => {
    if (!category) return;
    const next = untrack(() => activity);
    const previous = untrack(() => previousActivity);
    if (!next) return;
    const transition = activityAnnouncement(
      previous?.sessionId === next.sessionId ? previous : null,
      next,
    );
    if (transition.polite) announcement = transition.polite;
    if (transition.critical) critical = transition.critical;
    else if (next.root.state !== 'blocked' && next.root.state !== 'awaitingHuman') critical = '';
    previousActivity = next;
  });
</script>

<section
  class="agent-activity"
  class:compact
  class:align-start={popupAlign === 'start'}
  aria-label="Agent activity"
>
  {#if compact}
    <details class="agents" ontoggle={(event) => event.currentTarget.open && onopen()}>
      <AppControl element="summary" compact full state={compactState}
        >Agents ({(activity?.subagents.length ?? 0) + 1})</AppControl
      >
      <ul {@attach positionPopup}>
        {#if activity}
          {#each orderedAgents as agent (agent.key)}
            <li>
              <strong>{agent.name}</strong>
              <span class="agent-metadata"
                >{[
                  contextLabel(agent.contextUsedPercent),
                  agent.role,
                  agent.model ? `Model: ${agent.model}` : 'Model unavailable',
                ]
                  .filter(Boolean)
                  .join(' · ')}</span
              >
              {#if agent.latestProgress}
                <p class="agent-progress">{agent.latestProgress.text}</p>
              {/if}
              <time
                datetime={agent.lastActivityAt}
                title={new Date(agent.lastActivityAt).toLocaleString()}
                >{compactStatus(agent.state, agent.lastActivityAt)}</time
              >
              {#if agent.createdAt}
                <time datetime={agent.createdAt}
                  >Created {new Date(agent.createdAt).toLocaleString()}</time
                >
              {/if}
            </li>
          {/each}
        {:else}
          <li>
            <strong>l0</strong>
            <span class="agent-metadata"
              >{['(ctx: —)', 'supervisor', rootModel ? `Model: ${rootModel}` : 'Model unavailable']
                .filter(Boolean)
                .join(' · ')}</span
            >
            <span class="unavailable" role="status">activity unavailable</span>
          </li>
        {/if}
      </ul>
    </details>
  {:else if activity}
    <div class="chips">
      <span class="chip" data-state={activity.root.state}
        ><span aria-hidden="true">●</span> l0: {labels[activity.root.state]}
        {contextLabel(activity.root.contextUsedPercent)}</span
      >
      <details class="children">
        <summary class="chip" data-state={activity.aggregateSubagents}
          ><span aria-hidden="true">◆</span> Subagents: {labels[activity.aggregateSubagents]} ({activity
            .subagents.length})</summary
        >
        <ul>
          {#each orderedSubagents as child (child.id)}
            <li>
              <strong>{childName(child)}</strong> · {contextLabel(
                child.contextUsedPercent,
              )}{child.role ? ` · ${child.role}` : ''}{child.model
                ? ` · Model: ${child.model}`
                : ''} —
              {labels[child.state]}
              {#if child.latestProgress}
                <p class="agent-progress">{child.latestProgress.text}</p>
              {/if}
              <time
                datetime={child.lastActivityAt}
                title={new Date(child.lastActivityAt).toLocaleString()}
              >
                Last active {compactElapsedTime(child.lastActivityAt, now)} ago
              </time>
              {#if child.createdAt}
                <time datetime={child.createdAt}
                  >Created {new Date(child.createdAt).toLocaleString()}</time
                >
              {/if}
            </li>
          {/each}
        </ul>
      </details>
      <span class="freshness"
        >{activity.confidence === 'fresh'
          ? 'Current'
          : activity.confidence === 'reconciling'
            ? 'Checking updates'
            : 'May be stale'}</span
      >
    </div>
  {/if}
  {#if activity}
    <p class="visually-hidden" aria-live="polite" aria-atomic="true">{announcement}</p>
    {#if critical}<p class="visually-hidden" role="alert">{critical}</p>{/if}
  {/if}
</section>

<style>
  .agent-activity {
    max-inline-size: 100%;
    overflow-wrap: anywhere;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: center;
    min-inline-size: 0;
  }
  .chip,
  .freshness {
    border: 1px solid var(--theme-border);
    border-radius: 999px;
    padding: 0.35rem 0.55rem;
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }
  .children > summary {
    cursor: pointer;
    min-block-size: 2.75rem;
    display: inline-flex;
    align-items: center;
  }
  .children ul {
    margin: 0.45rem 0 0;
    padding-inline-start: 1.25rem;
    max-inline-size: min(38rem, 100%);
  }
  .children time {
    color: var(--theme-text-muted);
    font-size: 0.78rem;
  }
  .agent-progress {
    margin: 0.2rem 0;
    font-size: 0.85rem;
    white-space: pre-wrap;
  }
  .compact .agents {
    position: relative;
    inline-size: 100%;
  }
  .compact .agents ul {
    position: absolute;
    z-index: 10;
    inset-block-start: calc(100% + 0.35rem);
    inset-inline-end: 0;
    box-sizing: border-box;
    display: grid;
    gap: 0.35rem;
    inline-size: var(--agents-popup-width, min(22rem, calc(100vw - max(2.5rem, 48px))));
    max-block-size: min(20rem, 50vh, var(--agents-popup-space, 50vh));
    margin: 0;
    padding: 0.45rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    list-style: none;
    background: var(--theme-surface);
    border: 1px solid var(--theme-border);
    border-radius: 0.5rem;
    box-shadow: 0 0.35rem 1rem color-mix(in srgb, var(--theme-text) 18%, transparent);
  }
  .compact .agents:global([data-placement='above']) ul {
    inset-block-start: auto;
    inset-block-end: calc(100% + 0.35rem);
  }
  .compact.align-start .agents ul {
    inset-inline-start: 0;
    inset-inline-end: auto;
  }
  .compact .agents li {
    display: grid;
    gap: 0.1rem;
    min-inline-size: 0;
    padding: 0.3rem;
    border-block-end: 1px solid var(--theme-border);
  }
  .compact .agents time {
    color: var(--theme-text-muted);
    font-size: 0.78rem;
  }
  .compact .agents .agent-metadata {
    color: var(--theme-text-muted);
    font-size: 0.78rem;
  }
  .compact .agents .unavailable {
    color: var(--theme-text-muted);
    font-size: 0.78rem;
  }
  [data-state='blocked'],
  [data-state='awaitingHuman'],
  [data-state='disconnected'] {
    font-weight: 700;
    text-decoration: underline;
  }
  .visually-hidden {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: reduce) {
    * {
      transition: none !important;
      animation: none !important;
    }
  }
</style>
