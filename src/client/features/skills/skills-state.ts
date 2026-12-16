/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  RelayAvailableSkill,
  RelaySkillList,
  RelaySkillProfile,
  RelaySkillProfileList,
} from '../sessions/relay-client.js';

import { rebindPluginSkills } from '../../../shared/plugin-skill-paths.js';

export type SkillsClient = {
  listAvailableSkills(
    workspaceId: string,
    profile: string,
    refresh?: boolean,
    signal?: AbortSignal,
  ): Promise<RelaySkillList>;
  listSkillProfiles(signal?: AbortSignal): Promise<RelaySkillProfileList>;
  replaceSkillProfile(
    name: string,
    profile: Pick<RelaySkillProfile, 'version' | 'name' | 'skills' | 'capabilities'>,
  ): Promise<RelaySkillProfile>;
  deleteSkillProfile(name: string): Promise<void>;
};

export type SkillsStatus =
  | { kind: 'idle' | 'loading' | 'empty' | 'ready' | 'saving' | 'saved' | 'deleting' | 'deleted' }
  | { kind: 'warning'; message: string }
  | { kind: 'invalid-profile'; message: string }
  | { kind: 'save-failed'; message: string }
  | { kind: 'delete-failed'; message: string }
  | { kind: 'error'; message: string };

type EditableSkill = RelayAvailableSkill & { enabled: boolean };
type MissingProfileSkill = { name: string; path: string; enabled: false };

/** Feature-local orchestration for a complete, path-keyed profile snapshot. */
export class SkillsState {
  workspaceId = '';
  codexProfile = '';
  selectedProfileName = '';
  saveAsName = '';
  source: RelaySkillList['source'] = 'native';
  skills: EditableSkill[] = [];
  missingSkills: MissingProfileSkill[] = [];
  profiles: RelaySkillProfileList['profiles'] = [];
  status: SkillsStatus = { kind: 'idle' };
  playwrightEnabled = false;
  private explicitCapabilities = false;
  private browserBaseline = false;
  private capabilitiesBaseline = false;
  private defaultPlaywrightEnabled = false;
  private defaultExplicitCapabilities = false;
  private emptyDraft = false;
  private baseline = new Map<string, boolean>();
  private missingBaseline = new Map<string, { name: string; path: string; enabled: boolean }>();
  private removedMissingPaths = new Set<string>();
  private saving = false;
  private deleting = false;
  private request: AbortController | null = null;
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly client: SkillsClient,
    private readonly onerror: (message: string) => void = () => undefined,
  ) {}

  get enabledCount(): number {
    return this.skills.filter((skill) => skill.enabled).length;
  }

  get dirty(): boolean {
    return (
      this.playwrightEnabled !== this.browserBaseline ||
      this.explicitCapabilities !== this.capabilitiesBaseline ||
      this.skills.some((skill) => this.baseline.get(skill.path) !== skill.enabled) ||
      this.missingSkills.some(
        (skill) => this.missingBaseline.get(skill.path)?.enabled !== skill.enabled,
      ) ||
      [...this.missingBaseline].some(
        ([path]) =>
          !this.missingSkills.some((skill) => skill.path === path) &&
          !this.skills.some((skill) => skill.path === path),
      )
    );
  }

  get saveIntent(): 'create' | 'replace' {
    return this.profiles.some(
      (profile) => !('error' in profile) && profile.name === this.saveAsName.trim(),
    )
      ? 'replace'
      : 'create';
  }

  async load(workspaceId: string, codexProfile: string): Promise<void> {
    const request = this.beginRequest();
    const generation = this.generation;
    this.workspaceId = workspaceId;
    this.codexProfile = codexProfile;
    this.status = { kind: 'loading' };
    try {
      const [available, profiles] = await Promise.all([
        // The profile manager is an editing surface, so entering it must establish a
        // workspace/profile catalog instead of relying on an unrelated startup cache.
        this.client.listAvailableSkills(workspaceId, codexProfile, true, request.signal),
        this.client.listSkillProfiles(request.signal),
      ]);
      if (!this.current(generation, request)) return;
      this.applyAvailable(available);
      this.profiles = profiles.profiles.map((profile) =>
        'error' in profile
          ? profile
          : {
              ...profile,
              skills: profile.skills.filter((skill) => !isFixedGestaltSkill(skill.name)),
            },
      );
      const invalid = profiles.profiles.find((profile) => 'error' in profile);
      if (invalid && 'error' in invalid)
        this.status = { kind: 'invalid-profile', message: invalid.error.message };
      else if (available.errors.length)
        this.status = {
          kind: 'warning',
          message: available.errors.map((error) => error.message).join(' '),
        };
      else this.status = this.skills.length ? { kind: 'ready' } : { kind: 'empty' };
    } catch (error) {
      if (!this.current(generation, request) || request.signal.aborted) return;
      this.status = { kind: 'error', message: errorMessage(error) };
      this.onerror(this.status.message);
    }
  }

  async refresh(): Promise<void> {
    const request = this.beginRequest();
    const generation = this.generation;
    this.status = { kind: 'loading' };
    try {
      const available = await this.client.listAvailableSkills(
        this.workspaceId,
        this.codexProfile,
        true,
        request.signal,
      );
      if (!this.current(generation, request)) return;
      this.applyAvailable(available);
      this.status = this.missingSkills.length
        ? this.missingSkillsStatus()
        : available.errors.length
          ? { kind: 'warning', message: available.errors.map((error) => error.message).join(' ') }
          : this.skills.length
            ? { kind: 'ready' }
            : { kind: 'empty' };
    } catch (error) {
      if (!this.current(generation, request) || request.signal.aborted) return;
      this.status = { kind: 'error', message: errorMessage(error) };
      this.onerror(this.status.message);
    }
  }

  selectProfile(name: string): void {
    const selected = this.profiles.find(
      (profile) => !('error' in profile) && profile.name === name,
    );
    if (!selected || 'error' in selected) {
      this.status = { kind: 'invalid-profile', message: 'Select a valid saved profile.' };
      return;
    }
    this.selectedProfileName = selected.name;
    this.emptyDraft = false;
    this.removedMissingPaths.clear();
    this.saveAsName = selected.name;
    this.playwrightEnabled = selected.capabilities?.playwright.enabled ?? false;
    this.explicitCapabilities = selected.capabilities !== undefined;
    this.browserBaseline = this.playwrightEnabled;
    this.capabilitiesBaseline = this.explicitCapabilities;
    const rebound = rebindPluginSkills(this.skills, selected.skills);
    const enabled = new Map(rebound.map((skill) => [skill.path, skill.enabled]));
    const availablePaths = new Set(this.skills.map((skill) => skill.path));
    const missing = rebound.filter((skill) => !availablePaths.has(skill.path));
    this.skills = this.skills.map((skill) => ({
      ...skill,
      enabled: enabled.get(skill.path) ?? false,
    }));
    this.missingSkills = missing.map((skill) => ({ ...skill, enabled: false }));
    this.baseline = new Map(this.skills.map((skill) => [skill.path, skill.enabled]));
    this.missingBaseline = new Map(missing.map((skill) => [skill.path, { ...skill }]));
    this.status = this.missingSkills.length
      ? this.missingSkillsStatus()
      : this.skills.length
        ? { kind: 'ready' }
        : { kind: 'empty' };
  }

  selectDefaultProfile(empty = false): void {
    this.removedMissingPaths.clear();
    this.emptyDraft = empty;
    this.selectedProfileName = '';
    this.saveAsName = '';
    this.playwrightEnabled = !empty && this.defaultPlaywrightEnabled;
    this.explicitCapabilities = !empty && this.defaultExplicitCapabilities;
    this.missingSkills = [];
    this.skills = this.skills.map((skill) => ({
      ...skill,
      enabled: !empty && skill.effectiveEnabled,
    }));
    this.captureBaseline();
    this.status = this.skills.length ? { kind: 'ready' } : { kind: 'empty' };
  }

  toggle(path: string, enabled: boolean): void {
    this.skills = this.skills.map((skill) =>
      skill.path === path && !skill.alwaysAdvertised ? { ...skill, enabled } : skill,
    );
  }

  setPlaywrightEnabled(enabled: boolean): void {
    this.playwrightEnabled = enabled;
    this.explicitCapabilities = true;
  }

  removeMissingSkill(path: string): void {
    if (this.missingSkills.some((skill) => skill.path === path)) this.removedMissingPaths.add(path);
    this.missingSkills = this.missingSkills.filter((skill) => skill.path !== path);
    this.status = this.missingSkills.length
      ? this.missingSkillsStatus()
      : this.skills.length
        ? { kind: 'ready' }
        : { kind: 'empty' };
  }

  reset(): void {
    this.removedMissingPaths.clear();
    this.playwrightEnabled = this.browserBaseline;
    this.explicitCapabilities = this.capabilitiesBaseline;
    this.skills = this.skills.map((skill) => ({
      ...skill,
      enabled: this.baseline.get(skill.path) ?? false,
    }));
    const availablePaths = new Set(this.skills.map((skill) => skill.path));
    this.missingSkills = [...this.missingBaseline.values()]
      .filter((skill) => !availablePaths.has(skill.path))
      .map((skill) => ({ ...skill, enabled: false }));
    if (this.missingSkills.length) this.status = this.missingSkillsStatus();
  }

  async save(): Promise<void> {
    const name = this.saveAsName.trim();
    if (this.saving || this.deleting) return;
    if (!name) {
      this.status = { kind: 'save-failed', message: 'Enter a profile name before saving.' };
      this.onerror(this.status.message);
      return;
    }
    this.saving = true;
    this.status = { kind: 'saving' };
    const payload = this.savePayload(name);
    try {
      const saved = await this.client.replaceSkillProfile(name, payload);
      this.profiles = [
        ...this.profiles.filter((profile) => 'error' in profile || profile.name !== saved.name),
        saved,
      ].sort((left, right) => left.name.localeCompare(right.name));
      this.selectedProfileName = saved.name;
      this.emptyDraft = false;
      this.saveAsName = saved.name;
      this.captureBaseline();
      this.status = { kind: 'saved' };
    } catch (error) {
      this.status = { kind: 'save-failed', message: errorMessage(error) };
      this.onerror(this.status.message);
    } finally {
      this.saving = false;
    }
  }

  async deleteSelectedProfile(): Promise<void> {
    const name = this.selectedProfileName;
    if (this.saving || this.deleting) return;
    if (!name) {
      this.status = { kind: 'delete-failed', message: 'Select a saved profile before deleting.' };
      this.onerror(this.status.message);
      return;
    }
    this.deleting = true;
    this.status = { kind: 'deleting' };
    try {
      await this.client.deleteSkillProfile(name);
      this.profiles = this.profiles.filter(
        (profile) => 'error' in profile || profile.name !== name,
      );
      this.selectedProfileName = '';
      this.emptyDraft = false;
      this.saveAsName = '';
      this.playwrightEnabled = this.defaultPlaywrightEnabled;
      this.explicitCapabilities = this.defaultExplicitCapabilities;
      this.missingSkills = [];
      this.captureBaseline();
      this.status = { kind: 'deleted' };
    } catch (error) {
      this.status = { kind: 'delete-failed', message: errorMessage(error) };
      this.onerror(this.status.message);
    } finally {
      this.deleting = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    ++this.generation;
    this.request?.abort();
    this.request = null;
  }

  private beginRequest(): AbortController {
    this.request?.abort();
    this.request = new AbortController();
    ++this.generation;
    return this.request;
  }

  private current(generation: number, request: AbortController): boolean {
    return !this.disposed && generation === this.generation && this.request === request;
  }

  savePayload(
    name = this.saveAsName.trim(),
  ): Pick<RelaySkillProfile, 'version' | 'name' | 'skills' | 'capabilities'> {
    return {
      version: this.explicitCapabilities ? 2 : 1,
      ...(this.explicitCapabilities
        ? { capabilities: { playwright: { enabled: this.playwrightEnabled } } }
        : {}),
      name,
      skills: this.skills
        .map(({ name: skillName, path, enabled }) => ({ name: skillName, path, enabled }))
        .concat(this.missingSkills)
        .sort((left, right) => left.path.localeCompare(right.path)),
    };
  }

  private applyAvailable(available: RelaySkillList): void {
    const missingByPath = new Map(this.missingSkills.map((skill) => [skill.path, skill.enabled]));
    const selected = this.profiles.find(
      (profile) => !('error' in profile) && profile.name === this.selectedProfileName,
    );

    this.source = available.source;
    this.defaultPlaywrightEnabled = available.capabilities?.playwright.enabled ?? false;
    this.defaultExplicitCapabilities = available.capabilities !== undefined;
    if (
      !this.selectedProfileName &&
      !this.emptyDraft &&
      this.playwrightEnabled === this.browserBaseline &&
      this.explicitCapabilities === this.capabilitiesBaseline
    ) {
      this.playwrightEnabled = this.defaultPlaywrightEnabled;
      this.explicitCapabilities = this.defaultExplicitCapabilities;
      this.browserBaseline = this.playwrightEnabled;
      this.capabilitiesBaseline = this.explicitCapabilities;
    }
    const optionalSkills = available.skills
      .filter((skill) => !skill.alwaysAdvertised && !isFixedGestaltSkill(skill.name))
      .sort(
        (left, right) =>
          Number(right.provenance?.kind === 'gestalt-verified') -
          Number(left.provenance?.kind === 'gestalt-verified'),
      );
    // Reserve all exact paths before carrying edits and their reset values to new versions.
    const previous = rebindPluginSkills(
      optionalSkills,
      this.skills.map(({ path, enabled }) => ({
        path,
        enabled,
        baseline: this.baseline.get(path),
      })),
    );
    const previousByPath = new Map(previous.map((skill) => [skill.path, skill]));
    const selectedSkills =
      selected && !('error' in selected)
        ? rebindPluginSkills(optionalSkills, selected.skills)
        : undefined;
    const selectedByPath = selectedSkills
      ? new Map(selectedSkills.map((skill) => [skill.path, skill.enabled]))
      : undefined;
    this.skills = optionalSkills.map((skill) => {
      const prior = previousByPath.get(skill.path);
      const enabled =
        prior && prior.enabled !== prior.baseline
          ? prior.enabled
          : (missingByPath.get(skill.path) ??
            (this.removedMissingPaths.has(skill.path)
              ? false
              : selectedByPath
                ? (selectedByPath.get(skill.path) ?? false)
                : !this.emptyDraft && skill.effectiveEnabled));
      return { ...skill, enabled };
    });
    const availablePaths = new Set(optionalSkills.map((skill) => skill.path));
    this.missingSkills = selectedSkills
      ? selectedSkills
          .filter(
            (skill) => !availablePaths.has(skill.path) && !this.removedMissingPaths.has(skill.path),
          )
          .map((skill) => ({ ...skill, enabled: false }))
      : this.missingSkills.filter((skill) => !availablePaths.has(skill.path));
    for (const skill of selectedSkills ?? []) {
      if (!availablePaths.has(skill.path) && !this.missingBaseline.has(skill.path))
        this.missingBaseline.set(skill.path, { ...skill });
    }
    this.baseline = new Map(
      optionalSkills.map((skill) => [
        skill.path,
        previousByPath.get(skill.path)?.baseline ??
          (selectedByPath
            ? (selectedByPath.get(skill.path) ?? false)
            : !this.emptyDraft && skill.effectiveEnabled),
      ]),
    );
  }

  private captureBaseline(): void {
    this.removedMissingPaths.clear();
    this.browserBaseline = this.playwrightEnabled;
    this.capabilitiesBaseline = this.explicitCapabilities;
    this.baseline = new Map(this.skills.map((skill) => [skill.path, skill.enabled]));
    this.missingBaseline = new Map(this.missingSkills.map((skill) => [skill.path, { ...skill }]));
  }

  private missingSkillsStatus(): SkillsStatus {
    const count = this.missingSkills.length;
    return {
      kind: 'warning',
      message: `${count} saved ${count === 1 ? 'skill is' : 'skills are'} missing and disabled. Remove ${count === 1 ? 'it' : 'them'} from this profile, or restore the skill installation.`,
    };
  }
}

function isFixedGestaltSkill(name: string): boolean {
  return name.startsWith('gestalt:');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown relay error.';
}
