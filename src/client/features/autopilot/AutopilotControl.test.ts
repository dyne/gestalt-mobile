/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkpointHandoffRecoveryMessage } from '../../../shared/contracts/autopilot-recovery.js';
import AutopilotControl from './AutopilotControl.svelte';

afterEach(cleanup);
const snapshot = (
  state: 'disabled' | 'monitoring' | 'backoff' | 'attentionRequired' | 'completed',
) => ({
  state,
  enabled: state === 'monitoring' || state === 'backoff',
  retry: { position: 1, limit: 3 },
  updatedAt: '2026-08-20T00:00:00.000Z',
});

describe('AutopilotControl', () => {
  it('requires confirmation to link the active goal after a conflict', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, {
      autopilot: { ...snapshot('monitoring'), goalStatus: 'conflict', goalPlan: 'a'.repeat(64) },
      compact: true,
      ontoggle,
    });
    const button = screen.getByRole('button', { name: 'Link existing goal' });
    const dialog = document.querySelector('dialog')!;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');
    await fireEvent.click(button);
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(ontoggle).not.toHaveBeenCalled();
    await fireEvent.click(button);
    await fireEvent.click(screen.getByRole('button', { name: 'Link goal' }));
    expect(ontoggle).toHaveBeenCalledWith('link');
  });
  it('uses a named, 44px pressable control and reports state in text', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, { autopilot: snapshot('monitoring'), ontoggle });
    const button = screen.getByRole('button', { name: 'Pause' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(button);
    expect(ontoggle).toHaveBeenCalledWith(false);
    expect(screen.getByText('Autopilot: Monitoring')).toBeTruthy();
  });
  it('lets a stale unavailable snapshot re-check eligibility and explains why', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, {
      autopilot: { ...snapshot('disabled'), reason: 'planRequired' },
      ontoggle,
    });
    const button = screen.getByRole('button', { name: 'Enable' });
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(
      screen.getByText('An incomplete supervised plan is required before Autopilot can start.'),
    ).toBeTruthy();
    await fireEvent.click(button);
    expect(ontoggle).toHaveBeenCalledWith(true);
  });
  it('allows a manually paused session to enable again', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, {
      autopilot: { ...snapshot('disabled'), reason: 'manualDisabled' },
      ontoggle,
    });
    const button = screen.getByRole('button', { name: 'Enable' });
    expect(button.getAttribute('aria-disabled')).toBe('false');
    await fireEvent.click(button);
    expect(ontoggle).toHaveBeenCalledWith(true);
  });
  it('shows and pauses the native goal while the Autopilot scheduler is off', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, {
      autopilot: { ...snapshot('disabled'), goalStatus: 'active', goalPlan: 'a'.repeat(64) },
      compact: true,
      ontoggle,
    });
    const button = screen.getByRole('button', { name: 'Plan goal: active' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(button);
    expect(ontoggle).toHaveBeenCalledWith(false);
  });
  it('uses the compact status itself as the toggle', async () => {
    const ontoggle = vi.fn();
    render(AutopilotControl, {
      autopilot: snapshot('monitoring'),
      compact: true,
      ontoggle,
    });
    const button = screen.getByRole('button', { name: 'Autopilot: Monitoring' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.classList.contains('app-control')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    await fireEvent.click(button);
    expect(ontoggle).toHaveBeenCalledWith(false);
  });
  it.each(['disabled', 'monitoring', 'backoff', 'attentionRequired', 'completed'] as const)(
    'renders %s without color-only status',
    (state) => {
      render(AutopilotControl, { autopilot: snapshot(state) });
      expect(screen.getByText(/Autopilot:/).textContent).toBeTruthy();
    },
  );
  it('does not mislabel a known attention-required state as loading', () => {
    render(AutopilotControl, { autopilot: snapshot('attentionRequired') });
    expect(
      screen.getByText('Autopilot is paused because human attention is required.'),
    ).toBeTruthy();
  });
  it('explains runtime unavailability without inventing a pending attention request', () => {
    render(AutopilotControl, {
      autopilot: { ...snapshot('attentionRequired'), reason: 'startUnavailable' },
    });
    expect(
      screen.getByText(
        'Automatic continuation could not start because the session runtime is unavailable. Restore or reopen the session, then retry Autopilot.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/until the attention request is resolved/i)).toBeNull();
  });
  it('truthfully presents bounded checkpoint handoff recovery without sensitive details', () => {
    render(AutopilotControl, {
      autopilot: {
        ...snapshot('monitoring'),
        health: {
          healthy: false,
          phase: 'checkpointRecovery',
          supervision: 'active',
          wait: { present: false, wakeCategories: [] },
          observedAt: '2026-08-20T00:00:00.000Z',
          lastTransitionAt: '2026-08-20T00:00:00.000Z',
          nextExpectedAction: checkpointHandoffRecoveryMessage,
        },
      },
    });
    expect(screen.getByText('Autopilot: Recovering checkpoint handoff')).toBeTruthy();
    expect(screen.getByText(checkpointHandoffRecoveryMessage)).toBeTruthy();
    expect(screen.queryByText(/\.org|prompt|summary/i)).toBeNull();
  });
  it('explains the automatic-action safety window', () => {
    render(AutopilotControl, {
      autopilot: { ...snapshot('attentionRequired'), reason: 'actionRateExceeded' },
    });
    expect(screen.getAllByText(/too many automatic actions in ten minutes/i)).toHaveLength(2);
  });
  it('does not invent retry progress while monitoring and exposes a dedicated polite status', () => {
    render(AutopilotControl, {
      autopilot: { ...snapshot('monitoring'), retry: { position: 0, limit: 3 } },
    });
    expect(screen.queryByText(/Retry 0/)).toBeNull();
    const liveStatus = screen.getByTestId('autopilot-live-status');
    expect(liveStatus.getAttribute('aria-live')).toBe('polite');
    expect(liveStatus.getAttribute('aria-atomic')).toBe('true');
    expect(liveStatus.textContent).toContain('Autopilot status: Monitoring.');
    expect(liveStatus.textContent).toContain('Autopilot is monitoring this supervised plan.');
  });
  it('reports retry progress only for a real nonzero backoff', () => {
    render(AutopilotControl, {
      autopilot: { ...snapshot('backoff'), retry: { position: 2, limit: 3 } },
    });
    expect(screen.getByText('Retry 2 of 3.')).toBeTruthy();
    expect(screen.getByTestId('autopilot-live-status').textContent).toContain('Retry 2 of 3.');
  });
});
