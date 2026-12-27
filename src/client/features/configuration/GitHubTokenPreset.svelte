<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import {
    permissionsForPreset,
    tokenPermissions,
    tokenPresets,
    tokenTemplate,
    type TokenPreset,
    type PermissionLevel,
  } from './github-token-preset.js';

  let name = $state('Gestalt');
  let description = $state('');
  let owner = $state('');
  let expiry = $state('30');
  let customDays = $state(30);
  let preset = $state<TokenPreset>('inspection');
  let permissions = $state(permissionsForPreset('inspection'));
  let pagesConfiguration = $state(false);
  let elevatedConsent = $state(false);
  let elevatedRepository = $state('');

  function resetElevation(): void {
    pagesConfiguration = false;
    elevatedConsent = false;
    elevatedRepository = '';
  }

  function revealControl(event: FocusEvent): void {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // A textarea's native caret scroll can leave its border clipped. Reveal the
    // complete control after that scroll, including space for its focus outline.
    requestAnimationFrame(() => {
      if (target.isConnected && document.activeElement === target)
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
  const template = $derived(
    tokenTemplate({
      name,
      description,
      owner,
      days: expiry === 'custom' ? customDays : Number(expiry),
      permissions,
      pagesConfiguration,
      elevatedConsent,
      elevatedRepository,
    }),
  );
  const preview = $derived(
    template.url
      ? Array.from(new URL(template.url).searchParams).filter(
          ([key]) => !['name', 'description', 'target_name', 'expires_in'].includes(key),
        )
      : [],
  );
</script>

<section
  class="settings-section token-preset"
  aria-labelledby="github-token-title"
  onfocusin={revealControl}
>
  <h4 id="github-token-title">Generate token</h4>
  <p class="hint">
    Prepare a fine-grained token on GitHub.com. Use public labels only: never enter a token or local
    path here.
  </p>
  <label for="github-token-name">Token name</label>
  <input id="github-token-name" bind:value={name} maxlength="40" autocomplete="off" />
  <label for="github-token-description">Description (optional)</label>
  <textarea
    id="github-token-description"
    bind:value={description}
    maxlength="1024"
    rows="2"
    autocomplete="off"></textarea>
  <label for="github-token-owner">Resource owner</label>
  <input
    id="github-token-owner"
    bind:value={owner}
    placeholder="GitHub user or organization"
    autocomplete="off"
    spellcheck="false"
    oninput={() => {
      elevatedConsent = false;
      elevatedRepository = '';
    }}
  />
  <label for="github-token-expiry">Expiry</label>
  <select id="github-token-expiry" bind:value={expiry}>
    <option value="7">7 days</option><option value="30">30 days</option>
    <option value="90">90 days</option><option value="custom">Custom</option>
  </select>
  {#if expiry === 'custom'}
    <label for="github-token-days">Custom expiry in days</label>
    <input
      id="github-token-days"
      type="number"
      min="1"
      max="366"
      step="1"
      bind:value={customDays}
    />
  {/if}
  <p class="hint">
    Default: 30 days. Choose a shorter expiry if your organization requires it; GitHub applies its
    lifetime policy.
  </p>
  <label for="github-token-preset">Permission preset</label>
  <select
    id="github-token-preset"
    bind:value={preset}
    onchange={(event) => {
      permissions = permissionsForPreset(event.currentTarget.value as TokenPreset);
      resetElevation();
    }}
  >
    {#each tokenPresets as choice (choice.id)}<option value={choice.id}>{choice.label}</option
      >{/each}
  </select>
  <fieldset>
    <legend>Requested repository permissions</legend>
    <p class="hint">
      Metadata: read is always included. Inspection starts with metadata only; select just the reads
      you need.
    </p>
    {#each tokenPermissions as permission (permission.key)}
      <label for={`github-permission-${permission.key}`}>{permission.label}</label>
      {#if permission.key === 'pages' && pagesConfiguration}
        <select id="github-permission-pages" value="write" disabled>
          <option value="write">Write · required by Pages configuration</option>
        </select>
      {:else}
        <select
          id={`github-permission-${permission.key}`}
          bind:value={permissions[permission.key]}
          onchange={(event) => {
            preset = 'custom';
            permissions[permission.key] = event.currentTarget.value as PermissionLevel;
            elevatedConsent = false;
          }}
        >
          <option value="none">No access</option>
          {#if permission.read}<option value="read">Read</option>{/if}
          <option value="write">Write (includes read)</option>
        </select>
      {/if}
    {/each}
  </fieldset>
  <p class="hint">
    Actions read inspects CI; write allows cancel, rerun, enable, disable and dispatch. The CI
    preset also requests Contents read so Gestalt can resolve the dispatch Git ref. Editing
    .github/workflows needs Contents write and Workflows write. Workflow runtime permissions are
    separate.
  </p>
  <p class="hint">
    Pages builds or deployments need Pages write, plus operation-specific artifacts and OIDC where
    required. Full development includes all listed writes, with metadata read.
  </p>
  <fieldset>
    <legend>Separate elevated Pages configuration</legend>
    <label class="choice"
      ><input
        type="checkbox"
        bind:checked={pagesConfiguration}
        onchange={() => {
          elevatedConsent = false;
          elevatedRepository = '';
        }}
      />Request Pages create or update configuration</label
    >
    {#if pagesConfiguration}
      <p class="hint">
        Risk: Administration write can change repository settings. This adds Pages write and
        Administration write. Select only the single repository below on GitHub.
      </p>
      <label for="github-pages-repository">Pages configuration repository (owner/name)</label>
      <input
        id="github-pages-repository"
        bind:value={elevatedRepository}
        autocomplete="off"
        spellcheck="false"
        oninput={() => {
          elevatedConsent = false;
        }}
      />
      <label class="choice"
        ><input type="checkbox" bind:checked={elevatedConsent} />I accept Administration write for
        this one repository</label
      >
    {/if}
  </fieldset>
  <div class="preview" aria-label="Requested permission preview">
    <h4>Requested permissions · not verified</h4>
    {#if template.url}<ul>
        {#each preview as [key, level] (key)}<li>{key}: {level}</li>{/each}
      </ul>{/if}
    <p class="hint">
      This template grants nothing. GitHub determines the actual grant; connection diagnostics must
      verify access after entry on the host.
    </p>
  </div>
  <p class="hint">
    On GitHub choose “Only select repositories” and select the smallest set. Repository selection
    cannot be prefilled by this link. When connecting on the host, enforce a local subset of that
    grant{pagesConfiguration && elevatedRepository ? ` restricted to ${elevatedRepository}` : ''}.
  </p>
  <p class="hint">
    One resource owner per token. Organization approval may be pending; until approved only public
    resources are readable. Outside collaborators and multiple owners have fine-grained token
    limitations. Branch rules, organization policy and actor rights still apply.
  </p>
  <p class="hint">
    Checks API: unavailable for fine-grained tokens. Use Actions status or a separately authorized
    matching GitHub App.
  </p>
  {#if template.error}<p class="hint" role="status">{template.error}</p>{/if}
  {#if template.url}
    <a
      class="generate"
      href={template.url}
      target="_blank"
      rel="noopener noreferrer"
      referrerpolicy="no-referrer">Generate token on GitHub ↗</a
    >
  {:else}
    <button type="button" disabled>Generate token on GitHub ↗</button>
  {/if}
  <p class="hint">
    <a
      href="https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
      target="_blank"
      rel="noopener noreferrer"
      referrerpolicy="no-referrer">GitHub token documentation ↗</a
    >
  </p>
</section>

<style>
  .token-preset,
  fieldset {
    min-inline-size: 0;
  }
  fieldset {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.5rem;
    border: 1px solid var(--theme-divider);
    padding: 0.75rem;
    margin: 0;
  }
  legend,
  label {
    overflow-wrap: anywhere;
  }
  input,
  select,
  textarea {
    max-inline-size: 100%;
    inline-size: 100%;
    box-sizing: border-box;
  }
  :is(input, select, textarea, a) {
    scroll-margin-block: 0.5rem;
  }
  select {
    min-inline-size: 0;
    font: inherit;
    padding: 0.5rem;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    line-height: 1.4;
  }
  .choice input {
    inline-size: 1.25rem;
    block-size: 1.25rem;
    min-block-size: 1.25rem;
    flex: 0 0 auto;
    margin: 0.125rem 0 0;
  }
  .preview {
    overflow-wrap: anywhere;
  }
  ul {
    padding-inline-start: 1.25rem;
  }
  .generate {
    display: block;
    padding: 0.75rem;
    border-radius: 0.5rem;
    background: var(--theme-accent);
    color: var(--theme-accent-contrast);
    text-align: center;
    overflow-wrap: anywhere;
  }
  :is(input, select, textarea, a):focus-visible {
    outline: 2px solid var(--theme-accent);
    outline-offset: 2px;
  }
</style>
