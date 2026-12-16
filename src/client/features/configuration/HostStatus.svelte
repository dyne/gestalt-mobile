<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import type { HostStatusSnapshot, HostStorage } from '../../../shared/contracts/host-status.js';

  let {
    snapshot,
    stale,
    failed,
  }: { snapshot: HostStatusSnapshot | null; stale: boolean; failed: boolean } = $props();

  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const capacity = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const percentage = new Intl.NumberFormat(undefined, {
    style: 'percent',
    maximumFractionDigits: 1,
  });
  const loadAverage = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const cpuCount = new Intl.NumberFormat();

  function formatCapacity(bytes: number | null): string {
    if (bytes === null) return 'Unavailable';
    const gibibytes = bytes / 1024 ** 3;
    return gibibytes > 0 && gibibytes < 0.1
      ? `<${capacity.format(0.1)} GiB`
      : `${capacity.format(gibibytes)} GiB`;
  }

  function formatFree(value: number): string {
    return value > 0 && value < 0.1
      ? `<${percentage.format(0.001)} free`
      : `${percentage.format(value / 100)} free`;
  }
</script>

{#snippet storage(label: string, reading: HostStorage)}
  <div class="storage-row">
    <h4>{label}</h4>
    <p class="storage-path"><code>{reading.path}</code></p>
    <dl class="storage-capacity">
      <div>
        <dt>Available</dt>
        <dd>{formatCapacity(reading.availableBytes)}</dd>
      </div>
      <div>
        <dt>Total</dt>
        <dd>{formatCapacity(reading.totalBytes)}</dd>
      </div>
    </dl>
    {#if reading.percentFree !== null}
      {@const free = formatFree(reading.percentFree)}
      <div class="storage-meter">
        <meter
          min="0"
          max="100"
          value={reading.percentFree}
          aria-label={`Free space on ${label}`}
          aria-valuetext={free}
        ></meter>
        <span>{free}</span>
      </div>
    {:else}
      <p class="unavailable-percent">Free space percentage unavailable</p>
    {/if}
  </div>
{/snippet}

<section class="host-status" aria-labelledby="configuration-host-status-title">
  <div class="host-heading">
    <h3 id="configuration-host-status-title">Host status</h3>
    {#if snapshot}
      <p class="observation">
        {stale ? 'Last reading' : 'Observed'}
        <time datetime={snapshot.observedAt}>{dateTime.format(new Date(snapshot.observedAt))}</time>
      </p>
    {/if}
  </div>
  {#if snapshot}
    {@render storage('Relay data', snapshot.storage.data)}
    {#if snapshot.storage.workspace}
      {@render storage('Workspace', snapshot.storage.workspace)}
    {/if}
    <div class="host-load">
      <h4>Load average</h4>
      <dl class="load-readings">
        <div>
          <dt>1 min</dt>
          <dd>
            {snapshot.load.oneMinute === null
              ? 'Unavailable'
              : loadAverage.format(snapshot.load.oneMinute)}
          </dd>
        </div>
        <div>
          <dt>5 min</dt>
          <dd>
            {snapshot.load.fiveMinutes === null
              ? 'Unavailable'
              : loadAverage.format(snapshot.load.fiveMinutes)}
          </dd>
        </div>
        <div>
          <dt>15 min</dt>
          <dd>
            {snapshot.load.fifteenMinutes === null
              ? 'Unavailable'
              : loadAverage.format(snapshot.load.fifteenMinutes)}
          </dd>
        </div>
        <div>
          <dt>Logical CPUs</dt>
          <dd>
            {snapshot.logicalCpuCount === null
              ? 'Unavailable'
              : cpuCount.format(snapshot.logicalCpuCount)}
          </dd>
        </div>
      </dl>
    </div>
  {:else}
    <p class="observation">{failed ? 'Host readings unavailable.' : 'Loading host readings…'}</p>
  {/if}
</section>

<style>
  .host-status {
    container-type: inline-size;
    display: grid;
    min-inline-size: 0;
    border-block-start: 1px solid var(--theme-divider);
    padding-block-start: 1.25rem;
    gap: 1rem;
    font-variant-numeric: tabular-nums;
  }

  @media (min-width: 60rem) {
    .host-status {
      border-block-start: 0;
      padding-block-start: 0;
      border-inline-start: 1px solid var(--theme-divider);
      padding-inline-start: 1.5rem;
    }
  }

  @media (min-width: 60rem) and (min-height: 40rem) {
    .host-status {
      position: sticky;
      inset-block-start: var(--configuration-padding);
    }
  }

  .observation,
  .storage-path,
  dt {
    color: var(--theme-text-muted);
  }

  .host-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.25rem 1rem;
  }

  h3,
  h4,
  p,
  dd,
  dl {
    margin: 0;
  }

  h3 {
    font: 600 1.125rem / 1.3 var(--theme-font-display);
  }

  h4 {
    font-size: 1rem;
    line-height: 1.3;
  }

  .observation,
  .storage-path,
  .unavailable-percent,
  dl,
  .storage-meter {
    font-size: 0.875rem;
    line-height: 1.4;
  }

  .storage-row,
  .host-load {
    display: grid;
    gap: 0.25rem;
    min-inline-size: 0;
  }

  .storage-path {
    overflow-wrap: anywhere;
  }

  .storage-capacity {
    display: flex;
    flex-wrap: wrap;
    gap: 0 1rem;
  }

  .storage-capacity > div {
    display: flex;
    flex-wrap: wrap;
    column-gap: 0.3rem;
  }

  dd,
  .storage-meter span {
    font-weight: 600;
  }

  .storage-meter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 0.625rem;
  }

  meter {
    flex: 1 1 4rem;
    min-inline-size: 0;
    block-size: 0.375rem;
    appearance: none;
    border-radius: 0.25rem;
    background: var(--theme-divider);
  }

  meter::-webkit-meter-bar {
    border: 0;
    border-radius: 0.25rem;
    background: var(--theme-divider);
  }

  meter::-webkit-meter-optimum-value {
    background: var(--theme-accent);
  }

  meter::-moz-meter-bar {
    background: var(--theme-accent);
  }

  .load-readings {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }

  @container (min-width: 24rem) {
    .load-readings {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }

  @container (max-width: 11rem) {
    .load-readings {
      grid-template-columns: minmax(0, 1fr);
      gap: 0.25rem;
    }

    .load-readings > div {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      column-gap: 0.5rem;
    }
  }

  @media (forced-colors: active) {
    meter {
      appearance: auto;
    }
  }
</style>
