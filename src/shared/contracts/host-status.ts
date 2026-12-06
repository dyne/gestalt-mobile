/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type HostStorage = {
  path: string;
  availableBytes: number | null;
  totalBytes: number | null;
  percentFree: number | null;
};

export type HostLoadAverages = {
  oneMinute: number | null;
  fiveMinutes: number | null;
  fifteenMinutes: number | null;
};

export type HostStatusSnapshot = {
  observedAt: string;
  storage: {
    data: HostStorage;
    /** A separate workspace row is unnecessary when the data row covers its filesystem. */
    workspace: HostStorage | null;
  };
  load: HostLoadAverages;
  logicalCpuCount: number | null;
};
