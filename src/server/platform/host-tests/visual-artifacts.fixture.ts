/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { HostTestArtifact } from '../../../shared/contracts/host-tests.js';
import { readEvidencePng } from './png.js';
import { sha256 } from './target.js';
import example from './fixtures/visual-v1.json' with { type: 'json' };

export const visualExample = structuredClone(example);
export const visualSourceManifestSha256 =
  '69285bebca444ecea6a54499012f50012eda55d3ae981473a2880ee2d8a8463a';

/** Test-only PNG encoder independent of the receiving decoder, for seeded corruptions and exact regions. */
export function fixturePng(
  width: number,
  height: number,
  pixels: Buffer,
  metadata?: { kind: string; bytes: Buffer },
  trailingIdat = Buffer.alloc(0),
): Buffer {
  const chunk = (kind: string, data: Buffer) => {
    const source = Buffer.concat([Buffer.from(kind), data]);
    let crc = 0xffffffff;
    for (const byte of source) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const prefix = Buffer.alloc(4),
      suffix = Buffer.alloc(4);
    prefix.writeUInt32BE(data.length);
    suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([prefix, source, suffix]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = [];
  for (let row = 0; row < height; row++)
    rows.push(Buffer.from([0]), pixels.subarray(row * width * 4, (row + 1) * width * 4));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    ...(metadata ? [chunk(metadata.kind, metadata.bytes)] : []),
    chunk('IDAT', Buffer.concat([deflateSync(Buffer.concat(rows)), trailingIdat])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function visualArtifacts() {
  const sample = structuredClone(example);
  const original = await readFile(new URL('./fixtures/visual-v1-original.png', import.meta.url));
  const preview = await readFile(new URL('./fixtures/visual-v1-preview.png', import.meta.url));
  const parent = readEvidencePng(original),
    bounds = sample.case.assertions['badge-correct'] as [number, number, number, number];
  const [x, y, width, height] = bounds,
    pixels = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++)
    parent.pixels.copy(
      pixels,
      row * width * 4,
      ((y + row) * parent.width + x) * 4,
      ((y + row) * parent.width + x + width) * 4,
    );
  const region = fixturePng(width, height, pixels);
  const assertions = Object.entries(sample.case.assertions).map(([id, region]) => ({
    id,
    region: region as [number, number, number, number],
  }));
  const common = {
    caseId: sample.case.id,
    viewport: sample.case.viewport as [number, number],
    scaleLabelPercent: sample.case.scaleLabelPercent,
    assertions,
  };
  const originalId = randomUUID(),
    previewId = randomUUID(),
    regionId = randomUUID(),
    findingsId = randomUUID();
  const findings = Buffer.from(
    JSON.stringify({
      version: 1,
      findings: [{ assertionId: 'badge-correct', result: 'unresolved', code: 'missingEvidence' }],
    }),
  );
  const artifacts: HostTestArtifact[] = [
    {
      id: originalId,
      name: 'original.png',
      kind: 'image',
      bytes: original.length,
      sha256: sha256(original),
      visual: {
        ...common,
        role: 'original',
        dimensions: sample.case.original.dimensions as [number, number],
        assertionIds: assertions.map(({ id }) => id),
      },
    },
    {
      id: previewId,
      name: 'preview.png',
      kind: 'image',
      bytes: preview.length,
      sha256: sha256(preview),
      visual: {
        ...common,
        role: 'preview',
        dimensions: sample.case.preview.dimensions as [number, number],
        assertionIds: sample.case.preview.assertionIds,
        bounds: sample.case.preview.bounds as [number, number, number, number],
        parentId: originalId,
        parentSha256: sha256(original),
      },
    },
    {
      id: regionId,
      name: 'parent-region.png',
      kind: 'image',
      bytes: region.length,
      sha256: sha256(region),
      visual: {
        ...common,
        role: 'region',
        dimensions: [width, height],
        assertionIds: ['badge-correct'],
        bounds,
        parentId: originalId,
        parentSha256: sha256(original),
      },
    },
    {
      id: findingsId,
      name: 'findings.json',
      kind: 'findings',
      bytes: findings.length,
      sha256: sha256(findings),
    },
  ];
  return {
    artifacts: artifacts.map((artifact) => structuredClone(artifact)),
    content: new Map<string, Buffer>([
      [originalId, original],
      [previewId, preview],
      [regionId, region],
      [findingsId, findings],
    ]),
    originalId,
    previewId,
    regionId,
    findingsId,
  };
}
