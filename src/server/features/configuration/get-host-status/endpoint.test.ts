/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import fastify from 'fastify';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { registerAuthorizationBoundary } from '../../../platform/http/authorization-boundary.js';
import { registerConfigurationRoutes } from '../register-routes.js';
import { createHostStatusReader, type HostMetrics } from './use-case.js';

const endpoint = '/api/configuration/host-status';
const validCookie = { cookie: 'gestalt_mobile_session=live' };
const paths = { data: '/relay-data', workspace: '/workspace' };
const observedAt = '2026-12-06T12:00:00.000Z';
const data = { device: 31n, availableBytes: 200, totalBytes: 800 };
const workspace = { device: 32n, availableBytes: 0, totalBytes: 1600 };
const dataRow = { path: paths.data, availableBytes: 200, totalBytes: 800, percentFree: 25 };
const workspaceRow = { path: paths.workspace, availableBytes: 0, totalBytes: 1600, percentFree: 0 };
const load = { oneMinute: 0, fiveMinutes: 0.1, fifteenMinutes: 0.2 };

async function setup(
  dataReading: Awaited<ReturnType<HostMetrics['readStorage']>> = data,
  workspaceReading: Awaited<ReturnType<HostMetrics['readStorage']>> = workspace,
  loadReading = load as ReturnType<HostMetrics['readLoadAverages']>,
) {
  const app = fastify();
  onTestFinished(() => app.close());
  registerAuthorizationBoundary(app, {
    repository: {
      sessionDevice: (token: string) => (token === 'live' ? ('device' as never) : null),
    } as never,
    clock: { now: () => new Date(observedAt) },
    publicOrigin: 'https://gestalt.example',
  });
  const readStorage = vi.fn(async (path: string) =>
    path === paths.data ? dataReading : workspaceReading,
  );
  registerConfigurationRoutes(
    app,
    createHostStatusReader(
      paths,
      { readStorage, readLoadAverages: () => loadReading, readLogicalCpuCount: () => 4 },
      () => new Date(observedAt),
    ),
  );
  return { app, readStorage };
}

describe('GET /api/configuration/host-status', () => {
  it('requires an authenticated browser session before sampling', async () => {
    const { app, readStorage } = await setup();
    for (const headers of [{}, { cookie: 'gestalt_mobile_session=revoked' }]) {
      const response = await app.inject({ url: endpoint, headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
      expect(response.body).not.toContain(paths.data);
    }
    expect(readStorage).not.toHaveBeenCalled();
  });

  it('returns both effective paths and a measured zero percent on split filesystems', async () => {
    const { app, readStorage } = await setup();
    const response = await app.inject({
      url: `${endpoint}?path=/request-controlled`,
      headers: validCookie,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      observedAt,
      storage: { data: dataRow, workspace: workspaceRow },
      load,
      logicalCpuCount: 4,
    });
    expect(readStorage.mock.calls).toEqual([[paths.data], [paths.workspace]]);
  });

  it('coalesces a known shared filesystem into the data row', async () => {
    const { app } = await setup(data, { ...data });
    const response = await app.inject({ url: endpoint, headers: validCookie });
    expect(response.statusCode).toBe(200);
    expect(response.json().storage).toEqual({ data: dataRow, workspace: null });
  });

  it('keeps distinct rows when neither filesystem identity is known', async () => {
    const { app } = await setup({ ...data, device: null }, { ...data, device: null });
    const response = await app.inject({ url: endpoint, headers: validCookie });
    expect(response.statusCode).toBe(200);
    expect(response.json().storage).toEqual({
      data: dataRow,
      workspace: { ...dataRow, path: paths.workspace },
    });
  });

  it('delivers independently usable metrics when a path and load fail', async () => {
    const unknownLoad = { oneMinute: null, fiveMinutes: null, fifteenMinutes: null };
    const { app } = await setup(
      { ...data, totalBytes: null },
      { device: null, availableBytes: null, totalBytes: null },
      unknownLoad,
    );
    const response = await app.inject({ url: endpoint, headers: validCookie });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      observedAt,
      storage: {
        data: { ...dataRow, totalBytes: null, percentFree: null },
        workspace: {
          path: paths.workspace,
          availableBytes: null,
          totalBytes: null,
          percentFree: null,
        },
      },
      load: unknownLoad,
      logicalCpuCount: 4,
    });
  });

  it('retains the workspace reading when shared storage could only be measured there', async () => {
    const { app } = await setup(
      { device: data.device, availableBytes: null, totalBytes: null },
      { ...workspace, device: data.device },
    );
    const response = await app.inject({ url: endpoint, headers: validCookie });
    expect(response.statusCode).toBe(200);
    expect(response.json().storage).toEqual({
      data: { path: paths.data, availableBytes: null, totalBytes: null, percentFree: null },
      workspace: workspaceRow,
    });
  });
});
