/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { inflateSync } from 'node:zlib';

type Png = { width: number; height: number; pixels: Buffer };
const crc = (bytes: Buffer) => {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
};

/** Bounded noninterlaced RGB/RGBA PNGs only; embedded text/private metadata is rejected. */
export function readEvidencePng(bytes: Buffer): Png {
  if (
    bytes.length > 8 * 1024 * 1024 ||
    !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  )
    throw new Error('Unsupported evidence image');
  let width = 0,
    height = 0,
    channels = 0,
    offset = 8,
    chunks = 0,
    ended = false;
  const compressed: Buffer[] = [];
  while (offset + 12 <= bytes.length && ++chunks <= 256) {
    const length = bytes.readUInt32BE(offset),
      end = offset + length + 12;
    if (end > bytes.length) throw new Error('Truncated evidence image');
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end - 4);
    if (crc(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      throw new Error('Evidence image CRC mismatch');
    if (kind === 'IHDR' && chunks === 1 && length === 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = data[9] === 2 ? 3 : data[9] === 6 ? 4 : 0;
      if (
        !width ||
        !height ||
        width > 4096 ||
        height > 4096 ||
        width * height * 4 > 32 * 1024 * 1024 ||
        data[8] !== 8 ||
        !channels ||
        data[10] ||
        data[11] ||
        data[12]
      )
        throw new Error('Unsupported evidence image encoding');
    } else if (kind === 'IDAT' && width) compressed.push(data);
    else if (kind === 'IEND' && !length && end === bytes.length) {
      ended = true;
      break;
    } else {
      const safe =
        kind === 'sRGB'
          ? length === 1 && data[0] <= 3
          : kind === 'gAMA'
            ? length === 4 && data.readUInt32BE(0) > 0
            : kind === 'cHRM'
              ? length === 32 &&
                Array.from({ length: 8 }, (_, index) => data.readUInt32BE(index * 4)).every(
                  (value) => value <= 100000,
                )
              : kind === 'pHYs'
                ? length === 9 &&
                  data.readUInt32BE(0) > 0 &&
                  data.readUInt32BE(4) > 0 &&
                  data[8] <= 1
                : false;
      if (!safe) throw new Error('Unsupported evidence image metadata');
    }
    offset = end;
  }
  if (!ended || !width || !compressed.length) throw new Error('Incomplete evidence image');
  const stride = width * channels,
    expected = (stride + 1) * height;
  const input = Buffer.concat(compressed);
  // Node's info mode exposes consumed input; plain inflateSync silently ignores a trailing IDAT payload.
  const inflated = inflateSync(input, { maxOutputLength: expected, info: true }) as unknown as {
    buffer: Buffer;
    engine: { bytesWritten: number };
  };
  if (inflated.engine.bytesWritten !== input.length)
    throw new Error('Trailing evidence image payload');
  const raw = inflated.buffer;
  if (raw.length !== expected) throw new Error('Evidence image dimensions mismatch');
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c,
      da = Math.abs(p - a),
      db = Math.abs(p - b),
      dc = Math.abs(p - c);
    return da <= db && da <= dc ? a : db <= dc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) throw new Error('Unsupported evidence image filter');
    const row = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0,
        b = previous[x],
        c = x >= channels ? previous[x - channels] : 0;
      row[x] =
        (raw[y * (stride + 1) + x + 1] +
          [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)][filter]) &
        255;
    }
    for (let x = 0; x < width; x++) {
      const target = (y * width + x) * 4;
      pixels[target] = row[x * channels];
      pixels[target + 1] = row[x * channels + 1];
      pixels[target + 2] = row[x * channels + 2];
      pixels[target + 3] = channels === 4 ? row[x * channels + 3] : 255;
    }
    previous = row;
  }
  return { width, height, pixels };
}

export function verifyEvidenceCrop(
  parent: Png,
  crop: Png,
  bounds: [number, number, number, number],
): void {
  const [x, y, width, height] = bounds;
  if (
    x + width > parent.width ||
    y + height > parent.height ||
    crop.width !== width ||
    crop.height !== height
  )
    throw new Error('Evidence crop bounds mismatch');
  for (let row = 0; row < height; row++) {
    if (
      !parent.pixels
        .subarray(((y + row) * parent.width + x) * 4, ((y + row) * parent.width + x + width) * 4)
        .equals(crop.pixels.subarray(row * width * 4, (row + 1) * width * 4))
    )
      throw new Error('Evidence crop pixels mismatch');
  }
}
