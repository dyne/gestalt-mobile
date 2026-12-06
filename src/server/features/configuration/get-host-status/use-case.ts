/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  HostLoadAverages,
  HostStatusSnapshot,
  HostStorage,
} from '../../../../shared/contracts/host-status.js';

type StorageReading = Pick<HostStorage, 'availableBytes' | 'totalBytes'> & {
  device: bigint | null;
};

export type HostMetrics = {
  readStorage(path: string): Promise<StorageReading>;
  readLoadAverages(): HostLoadAverages;
  readLogicalCpuCount(): number | null;
};

export type HostStatusReader = { read(): Promise<HostStatusSnapshot> };

export function createHostStatusReader(
  paths: { data: string; workspace: string },
  metrics: HostMetrics,
  now: () => Date = () => new Date(),
): HostStatusReader {
  return {
    async read() {
      const [data, workspace] = await Promise.all([
        metrics.readStorage(paths.data),
        metrics.readStorage(paths.workspace),
      ]);
      const sameDevice = data.device !== null && data.device === workspace.device;
      const workspaceAddsReading =
        (data.availableBytes === null && workspace.availableBytes !== null) ||
        (data.totalBytes === null && workspace.totalBytes !== null);
      return {
        observedAt: now().toISOString(),
        storage: {
          data: storageFor(paths.data, data),
          workspace:
            sameDevice && !workspaceAddsReading ? null : storageFor(paths.workspace, workspace),
        },
        load: metrics.readLoadAverages(),
        logicalCpuCount: metrics.readLogicalCpuCount(),
      };
    },
  };
}

function storageFor(path: string, { availableBytes, totalBytes }: StorageReading): HostStorage {
  return {
    path,
    availableBytes,
    totalBytes,
    percentFree:
      availableBytes !== null &&
      totalBytes !== null &&
      totalBytes > 0 &&
      availableBytes <= totalBytes
        ? (availableBytes / totalBytes) * 100
        : null,
  };
}
