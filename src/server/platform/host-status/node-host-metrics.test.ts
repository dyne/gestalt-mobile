/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeHostMetrics } from './node-host-metrics.js';

const os = vi.hoisted(() => ({
  cpus: vi.fn(),
  loadavg: vi.fn(),
  platform: vi.fn(),
}));
const fs = vi.hoisted(() => ({ stat: vi.fn(), statfs: vi.fn() }));
const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('node:fs/promises', () => fs);
vi.mock('node:os', () => os);

const volume = { bsize: 8192n, frsize: 4096n, blocks: 100n, bfree: 50n, bavail: 25n };

beforeEach(() => {
  vi.resetAllMocks();
  os.platform.mockReturnValue('linux');
  os.cpus.mockReturnValue([{}, {}, {}, {}]);
  os.loadavg.mockReturnValue([0, 0, 0]);
  fs.stat.mockResolvedValue({ dev: 14n });
  fs.statfs.mockResolvedValue(volume);
});

describe('host storage metrics', () => {
  it('uses allocation size and blocks available to the relay account', async () => {
    expect(await nodeHostMetrics.readStorage('/relay')).toEqual({
      device: 14n,
      availableBytes: 102400,
      totalBytes: 409600,
    });
    expect(fs.stat).toHaveBeenCalledWith('/relay', { bigint: true });
    expect(fs.statfs).toHaveBeenCalledWith('/relay', { bigint: true });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('preserves an exhausted volume even if reserved blocks remain', async () => {
    fs.statfs.mockResolvedValue({ ...volume, bavail: 0n });
    expect(await nodeHostMetrics.readStorage('/relay')).toMatchObject({
      availableBytes: 0,
      totalBytes: 409600,
    });
  });

  it.each([0n, -1n])(
    'makes invalid total blocks (%s) unavailable independently',
    async (blocks) => {
      fs.statfs.mockResolvedValue({ ...volume, blocks });
      expect(await nodeHostMetrics.readStorage('/workspace')).toEqual({
        device: 14n,
        availableBytes: 102400,
        totalBytes: null,
      });
    },
  );

  it('makes invalid available blocks unavailable independently', async () => {
    fs.statfs.mockResolvedValue({ ...volume, bavail: -1n });
    expect(await nodeHostMetrics.readStorage('/workspace')).toMatchObject({
      availableBytes: null,
      totalBytes: 409600,
    });
  });

  it('makes bytes unavailable when the allocation size is invalid', async () => {
    fs.statfs.mockResolvedValue({ ...volume, frsize: 0n });
    expect(await nodeHostMetrics.readStorage('/workspace')).toEqual({
      device: 14n,
      availableBytes: null,
      totalBytes: null,
    });
  });

  it('keeps bytes from a readable volume if path identity fails', async () => {
    fs.stat.mockRejectedValue(new Error('EACCES'));
    expect(await nodeHostMetrics.readStorage('/workspace')).toEqual({
      device: null,
      availableBytes: 102400,
      totalBytes: 409600,
    });
  });

  it('keeps identity when the capacity lookup fails', async () => {
    fs.statfs.mockRejectedValue(new Error('EIO'));
    expect(await nodeHostMetrics.readStorage('/workspace')).toEqual({
      device: 14n,
      availableBytes: null,
      totalBytes: null,
    });
  });

  it('uses a bounded argument-only allocation lookup on older Linux Node versions', async () => {
    fs.statfs.mockResolvedValue({ ...volume, frsize: undefined });
    execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(null, '1024 600 12\n'),
    );
    const path = '/workspace/path with spaces';
    expect(await nodeHostMetrics.readStorage(path)).toEqual({
      device: 14n,
      availableBytes: 12288,
      totalBytes: 614400,
    });
    expect(execFile).toHaveBeenCalledWith(
      'stat',
      ['-f', '-c', '%S %b %a', '--', path],
      { encoding: 'utf8', timeout: 1000, maxBuffer: 1024 },
      expect.any(Function),
    );
  });

  it.each([
    ['missing', new Error('ENOENT'), ''],
    ['invalid', null, 'unexpected output\n'],
  ])('makes bytes unavailable when the Linux fallback is %s', async (_case, error, stdout) => {
    fs.statfs.mockResolvedValue({ ...volume, frsize: undefined });
    execFile.mockImplementation((_file, _args, _options, callback) => callback(error, stdout));
    expect(await nodeHostMetrics.readStorage('/workspace')).toEqual({
      device: 14n,
      availableBytes: null,
      totalBytes: null,
    });
  });

  it('uses the block size on macOS with older Node versions', async () => {
    os.platform.mockReturnValue('darwin');
    fs.statfs.mockResolvedValue({ ...volume, frsize: undefined });
    expect(await nodeHostMetrics.readStorage('/workspace')).toMatchObject({
      availableBytes: 204800,
      totalBytes: 819200,
    });
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('host load metrics', () => {
  it('preserves zero load on a supported host', () => {
    expect(nodeHostMetrics.readLoadAverages()).toEqual({
      oneMinute: 0,
      fiveMinutes: 0,
      fifteenMinutes: 0,
    });
    expect(nodeHostMetrics.readLogicalCpuCount()).toBe(4);
  });

  it('distinguishes unsupported Windows load from zero and keeps CPU count', () => {
    os.platform.mockReturnValue('win32');
    expect(nodeHostMetrics.readLoadAverages()).toEqual({
      oneMinute: null,
      fiveMinutes: null,
      fifteenMinutes: null,
    });
    expect(os.loadavg).not.toHaveBeenCalled();
    expect(nodeHostMetrics.readLogicalCpuCount()).toBe(4);
  });

  it('keeps valid load windows if one window and the CPU count are unavailable', () => {
    os.loadavg.mockReturnValue([0, NaN, 1.5]);
    os.cpus.mockReturnValue([]);
    expect(nodeHostMetrics.readLoadAverages()).toEqual({
      oneMinute: 0,
      fiveMinutes: null,
      fifteenMinutes: 1.5,
    });
    expect(nodeHostMetrics.readLogicalCpuCount()).toBeNull();
  });

  it('keeps logical CPU count when reading load fails', () => {
    os.loadavg.mockImplementation(() => {
      throw new Error('unsupported');
    });
    expect(nodeHostMetrics.readLoadAverages()).toEqual({
      oneMinute: null,
      fiveMinutes: null,
      fifteenMinutes: null,
    });
    expect(nodeHostMetrics.readLogicalCpuCount()).toBe(4);
  });
});
