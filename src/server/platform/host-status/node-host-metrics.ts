/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { execFile } from 'node:child_process';
import { stat, statfs } from 'node:fs/promises';
import { cpus, loadavg, platform } from 'node:os';
import type { HostMetrics } from '../../features/configuration/get-host-status/use-case.js';

type Blocks = { size: bigint; total: bigint; available: bigint };

export const nodeHostMetrics: HostMetrics = {
  async readStorage(path) {
    const [identity, blocks] = await Promise.all([
      stat(path, { bigint: true }).catch(() => null),
      readBlocks(path).catch(() => null),
    ]);

    return {
      device: identity && identity.dev > 0n ? identity.dev : null,
      availableBytes:
        blocks && blocks.size > 0n && blocks.available >= 0n
          ? Number(blocks.size * blocks.available)
          : null,
      totalBytes:
        blocks && blocks.size > 0n && blocks.total > 0n ? Number(blocks.size * blocks.total) : null,
    };
  },
  readLoadAverages() {
    let values: number[] = [];
    try {
      // Node returns three placeholder zeros on Windows.
      if (platform() !== 'win32') values = loadavg();
    } catch {
      // Keep storage and the CPU count usable if the load reading fails.
    }
    return {
      oneMinute: measuredLoad(values[0]),
      fiveMinutes: measuredLoad(values[1]),
      fifteenMinutes: measuredLoad(values[2]),
    };
  },
  readLogicalCpuCount() {
    try {
      return cpus().length || null;
    } catch {
      return null;
    }
  },
};

async function readBlocks(path: string): Promise<Blocks> {
  const stats = await statfs(path, { bigint: true });
  if ('frsize' in stats && typeof stats.frsize === 'bigint') {
    return { size: stats.frsize, total: stats.blocks, available: stats.bavail };
  }
  // On Linux the older Node API only exposes the transfer size, which may
  // differ from the allocation size used by the reported block counts.
  if (platform() === 'linux') return linuxAllocationBlocks(path);
  return { size: stats.bsize, total: stats.blocks, available: stats.bavail };
}

function linuxAllocationBlocks(path: string): Promise<Blocks> {
  return new Promise((resolve, reject) => {
    execFile(
      'stat',
      ['-f', '-c', '%S %b %a', '--', path],
      { encoding: 'utf8', timeout: 1000, maxBuffer: 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        const fields = /^(\d+) (\d+) (-?\d+)\s*$/.exec(stdout);
        if (!fields) {
          reject(new Error('Invalid filesystem block statistics'));
          return;
        }
        resolve({
          size: BigInt(fields[1]),
          total: BigInt(fields[2]),
          available: BigInt(fields[3]),
        });
      },
    );
  });
}

function measuredLoad(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}
