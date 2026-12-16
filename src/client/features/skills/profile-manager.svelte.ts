/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { tick } from 'svelte';
import type { PlaywrightDiagnostic } from '../../../shared/contracts/managed-playwright.js';
import type { ToastQueue } from '../feedback/toast-queue.js';
import type { RelaySkillProfile } from '../sessions/relay-client.js';
import { SkillsState, type SkillsClient } from './skills-state.js';

type Client = SkillsClient & { testPlaywright(workspaceId: string): Promise<PlaywrightDiagnostic> };

/** A single shell's editor and session picker. Discard replies from superseded requests. */
export class ProfileManager {
  editor = $state.raw<SkillsState | null>(null);
  profiles = $state.raw<RelaySkillProfile[]>([]);
  selected = $state('');
  error = $state('');
  private loading: SkillsState | null = null;
  private refreshRequest?: AbortController;

  constructor(
    private readonly client: Client,
    private readonly toast: Pick<ToastQueue, 'enqueue'>,
  ) {}

  async open(workspaceId: string, profile: string) {
    this.loading?.dispose();
    const next = new SkillsState(this.client, (message) =>
      this.toast.enqueue({ kind: 'error', code: 'SKILL_PROFILE_OPERATION_FAILED', message }),
    );
    this.loading = next;
    await next.load(workspaceId, profile);
    if (this.loading !== next) return;
    this.loading = null;
    this.editor?.dispose();
    this.editor = next;
  }

  private clearEditor() {
    this.loading?.dispose();
    this.loading = null;
    this.editor?.dispose();
    this.editor = null;
  }

  dispose() {
    this.clearEditor();
    this.refreshRequest?.abort();
  }

  async close(returnFocus = true) {
    this.clearEditor();
    if (!returnFocus) return;
    await tick();
    const trigger = document.getElementById('manage-skill-profiles');
    const advanced = trigger?.closest<HTMLDetailsElement>('.advanced-settings');
    if (advanced) advanced.open = true;
    trigger?.focus();
  }

  testPlaywright = async (workspaceId: string) => {
    try {
      const result = await this.client.testPlaywright(workspaceId);
      if (
        result.installation !== 'installed' ||
        !result.readiness.ready ||
        result.readiness.browserTest !== 'passed'
      )
        this.toast.enqueue({
          kind: 'error',
          code: 'PLAYWRIGHT_TEST_FAILED',
          message: 'The host browser did not pass the Playwright test. See the result below.',
        });
      return result;
    } catch (error) {
      this.toast.enqueue({
        kind: 'error',
        code: 'PLAYWRIGHT_TEST_FAILED',
        message: error instanceof Error ? error.message : 'The Playwright test could not complete.',
      });
      return null;
    }
  };

  async refresh() {
    this.refreshRequest?.abort();
    const request = new AbortController();
    this.refreshRequest = request;
    try {
      const { profiles } = await this.client.listSkillProfiles(request.signal);
      if (request.signal.aborted) return;
      this.profiles = profiles.filter(
        (profile): profile is RelaySkillProfile => !('error' in profile),
      );
      const invalid = profiles.find((profile) => 'error' in profile);
      this.error = invalid && 'error' in invalid ? invalid.error.message : '';
      if (!this.profiles.some((profile) => profile.name === this.selected)) this.selected = '';
    } catch (error) {
      if (request.signal.aborted) return;
      this.profiles = [];
      this.error = error instanceof Error ? error.message : 'Unable to load saved skill profiles.';
      this.toast.enqueue({
        kind: 'error',
        code: 'SKILL_PROFILE_OPERATION_FAILED',
        message: this.error,
      });
    }
  }
}
