<!--
Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>
SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script lang="ts">
  import Icon from '../../components/Icon.svelte';
  import { tick } from 'svelte';

  import type { PlaywrightDiagnostic } from '../../../shared/contracts/managed-playwright.js';
  import type { SkillsState } from './skills-state.js';

  type Props = {
    skillsState: SkillsState;
    onrefresh: (state: SkillsState) => Promise<void>;
    onprofileschange: () => void;
    ontestplaywright?: (workspaceId: string) => Promise<PlaywrightDiagnostic | null>;
    heading?: string;
  };

  let {
    skillsState,
    onrefresh,
    onprofileschange,
    ontestplaywright,
    heading = 'Manage skill profiles',
  }: Props = $props();
  let revision = $state(0);
  let saveError = $state<HTMLElement | null>(null);
  let savedProfileSelect = $state<HTMLSelectElement | null>(null);
  let deleteTrigger = $state<HTMLButtonElement | null>(null);
  let deleteDialog = $state<HTMLDialogElement | null>(null);
  let profileChoice = $state('__new__');
  let browserTesting = $state(false);
  let browserResult = $state<PlaywrightDiagnostic | null>(null);
  let snapshot = $derived.by(() => {
    revision;
    return skillsState;
  });
  let validProfiles = $derived(snapshot.profiles.filter((profile) => !('error' in profile)));

  function changed(): void {
    skillsState = Object.assign(Object.create(Object.getPrototypeOf(skillsState)), skillsState);
    revision += 1;
  }

  async function refreshSkills(): Promise<void> {
    await onrefresh(snapshot);
    changed();
  }

  async function testBrowser(): Promise<void> {
    if (!ontestplaywright || browserTesting) return;
    browserResult = null;
    browserTesting = true;
    try {
      browserResult = await ontestplaywright(snapshot.workspaceId);
    } finally {
      browserTesting = false;
    }
  }

  function selectSavedProfile(event: Event): void {
    profileChoice = (event.currentTarget as HTMLSelectElement).value;
    if (profileChoice === '__new__' || profileChoice === '__none__')
      snapshot.selectDefaultProfile(profileChoice === '__none__');
    else snapshot.selectProfile(profileChoice);
    changed();
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    await snapshot.save();
    changed();
    if (snapshot.status.kind === 'saved') {
      profileChoice = snapshot.selectedProfileName;
      onprofileschange();
    }
    if (snapshot.status.kind === 'save-failed') {
      await tick();
      saveError?.focus();
    }
  }

  function requestDelete(): void {
    deleteDialog?.showModal();
  }

  async function deleteProfile(): Promise<void> {
    deleteDialog?.close();
    await snapshot.deleteSelectedProfile();
    changed();
    if (snapshot.status.kind === 'deleted') {
      profileChoice = '__new__';
      onprofileschange();
    }
    await tick();
    savedProfileSelect?.focus();
  }

  async function cancelDelete(): Promise<void> {
    deleteDialog?.close();
    await tick();
    deleteTrigger?.focus();
  }

  function safeBrandColor(color: string | undefined): string | undefined {
    return color && /^#[0-9a-f]{3,8}$/i.test(color) ? color : undefined;
  }

  function displaySkillPath(path: string): string {
    return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
  }

  function revealFocusedSkill(event: FocusEvent): void {
    const control = event.currentTarget as HTMLElement;
    const card = control.closest<HTMLElement>('.skill-card');
    requestAnimationFrame(() => {
      if (control.isConnected && document.activeElement === control)
        card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
</script>

<section class="skills-view" aria-labelledby="skills-title">
  <h2 id="skills-title">{heading}</h2>
  <p class="intro">Create or edit a complete skills selection.</p>

  <form onsubmit={save} aria-describedby="skills-status">
    <div class="field-grid">
      <label for="skills-existing-profile">Skill profile</label>
      <select
        id="skills-existing-profile"
        bind:this={savedProfileSelect}
        bind:value={profileChoice}
        onchange={selectSavedProfile}
      >
        <option value="__new__">New profile</option>
        {#each validProfiles as profile (profile.name)}
          <option value={profile.name}>{profile.name}</option>
        {/each}
        <option value="__none__">None</option>
      </select>

      <label for="skills-save-as">Save as</label>
      <input
        id="skills-save-as"
        name="save-as"
        value={snapshot.saveAsName}
        oninput={(event) => {
          snapshot.saveAsName = (event.currentTarget as HTMLInputElement).value;
          changed();
        }}
        autocomplete="off"
      />
    </div>

    <p class="save-intent" aria-live="polite">
      {snapshot.saveIntent === 'replace'
        ? 'Saved the selected profile.'
        : 'Creating a new saved profile.'}
    </p>
    <fieldset class="browser-access" aria-describedby="browser-help browser-status">
      <legend>Browser access</legend>
      <label class="browser-toggle" for="skills-playwright">
        <input
          id="skills-playwright"
          type="checkbox"
          checked={snapshot.playwrightEnabled}
          onchange={(event) => {
            snapshot.setPlaywrightEnabled(event.currentTarget.checked);
            changed();
          }}
        />
        <span>Browser access (Playwright)</span>
      </label>
      <p id="browser-status" role="status">
        {snapshot.playwrightEnabled
          ? 'Configured · runtime unavailable'
          : 'Off · browser access disabled'}
      </p>
      <p id="browser-help">
        Allow the Gestalt host to start Playwright when a Codex supervisor or active plan requests
        it. Enabling this option does not start a browser immediately. Login state is stored in a
        dedicated browser profile for this workspace, separate from your personal browser. Host
        browser access follows MCP permissions, beyond the agent shell sandbox.
      </p>
      {#if ontestplaywright}
        <button
          type="button"
          class="browser-test"
          disabled={browserTesting}
          onclick={() => void testBrowser()}
        >
          Test Playwright
        </button>
        <div role="status">
          {#if browserTesting}
            <p>Testing the host browser…</p>
          {:else if browserResult?.installation === 'absent'}
            <p>
              Managed Playwright is not installed. Run <code>gestalt playwright install</code> on the
              host.
            </p>
          {:else if browserResult?.installation === 'unavailable'}
            <p>The host could not read the managed Playwright installation.</p>
          {:else if browserResult?.installation === 'installed'}
            {@const result = browserResult.readiness}
            <p>
              {result.ready && result.browserTest === 'passed'
                ? 'Playwright launched the host browser successfully.'
                : result.browserTest === 'failed'
                  ? 'Playwright could not launch and test the host browser.'
                  : 'The browser launch test did not run.'}
            </p>
            <p>
              Playwright: {result.package} · Chrome: {result.chromeVersion ?? result.chrome} · Node:
              {result.node}
            </p>
          {/if}
        </div>
      {/if}
    </fieldset>
    <div class="profile-actions">
      <button
        type="button"
        bind:this={deleteTrigger}
        disabled={!snapshot.selectedProfileName || snapshot.status.kind === 'deleting'}
        onclick={requestDelete}>Delete profile</button
      >
      <button type="submit" disabled={snapshot.status.kind === 'saving'}>
        {snapshot.status.kind === 'saving' ? 'Saving profile…' : 'Save profile'}
      </button>
    </div>
  </form>

  <dialog bind:this={deleteDialog} aria-labelledby="delete-profile-title">
    <h3 id="delete-profile-title">Delete skill profile?</h3>
    <p>Delete {snapshot.selectedProfileName}? Existing sessions keep their saved skill set.</p>
    <div class="dialog-actions">
      <button type="button" onclick={() => void cancelDelete()}>Cancel</button>
      <button type="button" onclick={() => void deleteProfile()}>Delete profile</button>
    </div>
  </dialog>

  {#if snapshot.status.kind === 'loading'}
    <p id="skills-status" aria-live="polite">Loading skills…</p>
  {:else if snapshot.status.kind === 'empty'}
    <p id="skills-status">No skills were discovered for this workspace and Codex profile.</p>
  {:else if snapshot.status.kind === 'warning'}
    <p id="skills-status" class="notice" role="status">
      Discovery warning: {snapshot.status.message}
    </p>
  {:else if snapshot.status.kind === 'invalid-profile' || snapshot.status.kind === 'error'}
    <p id="skills-status" class="error" role="alert">{snapshot.status.message}</p>
  {:else if snapshot.status.kind === 'save-failed'}
    <p id="skills-status" role="status" tabindex="-1" bind:this={saveError}>
      {snapshot.status.message}
    </p>
  {:else if snapshot.status.kind === 'saved'}
    <p id="skills-status" role="status">Profile saved.</p>
  {:else if snapshot.status.kind === 'deleted'}
    <p id="skills-status" role="status">Profile deleted.</p>
  {:else if snapshot.status.kind === 'delete-failed'}
    <p id="skills-status" class="error" role="alert">{snapshot.status.message}</p>
  {/if}

  {#if snapshot.skills.length > 0 || snapshot.missingSkills.length > 0}
    <div class="skills-toolbar">
      <button
        type="button"
        class="refresh-skills"
        onclick={() => void refreshSkills()}
        aria-label="Refresh skills"
        title="Refresh skills"
      >
        <Icon name="refresh" />
      </button>
      <p class="summary">{snapshot.enabledCount} of {snapshot.skills.length} skills enabled.</p>
    </div>
    {#if snapshot.missingSkills.length > 0}
      <section class="missing-skills" aria-labelledby="missing-skills-title">
        <h3 id="missing-skills-title">Missing skills</h3>
        <p>
          These saved paths no longer exist. They are disabled for new sessions until restored or
          removed from the profile.
        </p>
        <ul>
          {#each snapshot.missingSkills as skill (skill.path)}
            <li>
              <div>
                <strong>{skill.name}</strong>
                <span class="missing-state">Missing · disabled</span>
                <span class="path">{displaySkillPath(skill.path)}</span>
              </div>
              <button
                type="button"
                class="remove-missing"
                aria-label={`Remove missing skill ${skill.name} from profile`}
                onclick={() => {
                  snapshot.removeMissingSkill(skill.path);
                  changed();
                }}>Remove</button
              >
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    <ul class="skill-list">
      {#each snapshot.skills as skill (skill.path)}
        <li class="skill-card" style:--brand-color={safeBrandColor(skill.brandColor)}>
          <label class="skill-toggle" for={`skill-${skill.path}`}>
            <input
              id={`skill-${skill.path}`}
              type="checkbox"
              checked={skill.enabled}
              disabled={skill.alwaysAdvertised}
              onfocus={revealFocusedSkill}
              onchange={(event) => {
                snapshot.toggle(skill.path, (event.currentTarget as HTMLInputElement).checked);
                changed();
              }}
            />
            <span class="skill-name">
              <span>{skill.displayName ?? skill.name}</span>
              {#if skill.provenance?.kind === 'gestalt-verified' && !skill.alwaysAdvertised}
                <span class="verified-badge">Gestalt verified</span>
              {/if}
            </span>
            <span class="state"
              >{skill.alwaysAdvertised
                ? 'Always advertised'
                : skill.enabled
                  ? 'Enabled'
                  : 'Disabled'}</span
            >
          </label>
          <div class="skill-details">
            {#if skill.description}<p>{skill.description}</p>{/if}
            {#if skill.shortDescription}<p>{skill.shortDescription}</p>{/if}
            <dl>
              <dt>Path</dt>
              <dd class="path">{displaySkillPath(skill.path)}</dd>
              {#if skill.dependencies?.tools?.length}
                <dt>Tool dependencies</dt>
                <dd>
                  <ul>
                    {#each skill.dependencies.tools as tool (`${tool.type}:${tool.value}`)}<li>
                        {tool.type}: {tool.value}{tool.description ? ` — ${tool.description}` : ''}
                      </li>{/each}
                  </ul>
                </dd>
              {/if}
            </dl>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .browser-access {
    min-inline-size: 0;
    margin: 0;
    border: 1px solid var(--theme-border);
    border-radius: 0.5rem;
    padding: 0.5rem;
    overflow-wrap: anywhere;
  }
  .browser-access p {
    max-inline-size: 70ch;
    margin-block: 0.65rem 0;
  }
  .browser-access legend {
    font-weight: 650;
  }
  .browser-test {
    margin-block-start: 0.65rem;
  }
  .browser-toggle {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.65rem;
    min-block-size: 3rem;
  }
  .browser-toggle input {
    flex: 0 0 auto;
    inline-size: 1.25rem;
    min-block-size: 1.25rem;
  }
  .browser-toggle span {
    flex: 1 1 100%;
    min-inline-size: 0;
    overflow-wrap: normal;
  }
  .skills-view {
    min-inline-size: 0;
    padding: 1rem max(1rem, env(safe-area-inset-right)) calc(5rem + env(safe-area-inset-bottom))
      max(1rem, env(safe-area-inset-left));
  }
  .intro,
  .save-intent,
  .summary {
    max-inline-size: 70ch;
  }
  .missing-skills {
    margin-block: 1rem;
    border: 1px solid var(--theme-warning);
    border-radius: 0.5rem;
    padding: 0.75rem;
  }
  .missing-skills h3,
  .missing-skills p {
    margin-block-start: 0;
  }
  .missing-skills ul {
    display: grid;
    gap: 0.65rem;
    margin-block-end: 0;
    padding: 0;
    list-style: none;
  }
  .missing-skills li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.75rem;
    border-block-start: 1px solid var(--theme-border);
    padding-block-start: 0.65rem;
  }
  .missing-skills li > div {
    display: grid;
    min-inline-size: 0;
    gap: 0.2rem;
  }
  .missing-state {
    color: var(--theme-warning);
    font-weight: 650;
  }
  .remove-missing {
    inline-size: auto;
    min-inline-size: 6rem;
  }
  form,
  .field-grid {
    display: grid;
    gap: 0.65rem;
  }
  .field-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  label {
    font-weight: 650;
  }
  select,
  input,
  button {
    box-sizing: border-box;
    min-block-size: 3rem;
    inline-size: 100%;
    font: inherit;
  }
  dialog {
    max-inline-size: min(100% - 2rem, 32rem);
  }
  .dialog-actions {
    display: grid;
    gap: 0.65rem;
  }
  input,
  select {
    padding-inline: 0.7rem;
    font-size: 1rem;
  }
  button {
    padding-inline: 1rem;
  }
  .profile-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.65rem;
  }
  .profile-actions button {
    scroll-margin-block: var(--sticky-header-clearance) var(--bottom-navigation-clearance);
  }
  .skills-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.65rem;
    margin-block: 1rem;
  }
  .refresh-skills {
    flex: 0 0 auto;
    inline-size: auto;
    min-block-size: 2.25rem;
    padding-inline: 0.65rem;
  }
  .summary {
    min-inline-size: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .notice {
    border-inline-start: 0.3rem solid var(--theme-warning);
    padding-inline-start: 0.7rem;
    color: var(--theme-warning);
  }
  .error {
    border-inline-start: 0.3rem solid var(--theme-error);
    padding-inline-start: 0.7rem;
    color: var(--theme-error);
  }
  .skill-list {
    display: grid;
    gap: 0.75rem;
    padding: 0;
    list-style: none;
  }
  .skill-card {
    min-inline-size: 0;
    scroll-margin-block: var(--sticky-header-clearance) var(--bottom-navigation-clearance);
    border: 1px solid var(--theme-border);
    border-radius: 0.5rem;
    padding: 0.75rem;
  }
  .skill-toggle {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.65rem;
    min-block-size: 3rem;
  }
  .skill-toggle > span {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  .skill-toggle input {
    flex: 0 0 auto;
    inline-size: 1.25rem;
    min-block-size: 1.25rem;
  }
  .skill-name {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem 0.5rem;
  }
  .skill-name > span {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  .verified-badge {
    border: 1px solid var(--theme-border);
    border-radius: 0.25rem;
    padding: 0.1em 0.4em;
    color: var(--theme-text);
    background: var(--theme-surface);
    font-size: 0.8em;
    font-weight: 500;
    line-height: 1.4;
  }
  .state {
    margin-inline-start: auto;
    font-weight: 500;
  }
  .skill-details {
    overflow-wrap: anywhere;
    padding-inline-start: 1.9rem;
  }
  .skill-details > :first-child {
    margin-block-start: 0.25rem;
  }
  .skill-details > :last-child {
    margin-block-end: 0;
  }
  dl {
    display: grid;
    grid-template-columns: minmax(7rem, auto) minmax(0, 1fr);
    gap: 0.45rem 0.75rem;
  }
  dt {
    font-weight: 650;
  }
  dd {
    min-inline-size: 0;
    margin: 0;
  }
  dd ul {
    margin: 0;
    padding-inline-start: 1.25rem;
  }
  .path {
    overflow-wrap: anywhere;
  }
  :where(button, input, select):focus-visible {
    outline: 3px solid var(--theme-focus);
    outline-offset: 2px;
  }
  @media (min-width: 42rem) {
    .field-grid {
      grid-template-columns: minmax(10rem, 1fr) minmax(0, 2fr);
      align-items: center;
    }
  }
  @media (max-width: 30rem) {
    .missing-skills li {
      grid-template-columns: 1fr;
    }
    .remove-missing {
      inline-size: 100%;
    }
    dl {
      grid-template-columns: 1fr;
      gap: 0.2rem;
    }
  }
</style>
