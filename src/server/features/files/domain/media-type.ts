/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const types = new Map(
  [
    ['audio/mpeg', 'mp3 mp2 mpga'],
    ['audio/mp4', 'm4a m4b m4p'],
    ['audio/aac', 'aac'],
    ['audio/wav', 'wav wave'],
    ['audio/flac', 'flac'],
    ['audio/ogg', 'ogg oga opus spx'],
    ['audio/aiff', 'aif aiff aifc'],
    ['audio/basic', 'au snd'],
    ['audio/x-ms-wma', 'wma'],
    ['audio/x-matroska', 'mka'],
    ['audio/x-caf', 'caf'],
    ['audio/x-ape', 'ape'],
    ['audio/x-wavpack', 'wv'],
    ['audio/amr', 'amr awb'],
    ['audio/ac3', 'ac3 eac3'],
    ['audio/midi', 'mid midi'],
    ['video/mp4', 'mp4 m4v'],
    ['video/webm', 'webm'],
    ['video/ogg', 'ogv'],
    ['video/quicktime', 'mov qt'],
    ['video/x-matroska', 'mkv mk3d'],
    ['video/x-msvideo', 'avi divx'],
    ['video/x-ms-asf', 'asf wmv'],
    ['video/x-flv', 'flv f4v'],
    ['video/mpeg', 'mpg mpeg m1v m2v vob'],
    ['video/mp2t', 'm2ts mts m2t'],
    ['video/3gpp', '3gp 3gpp'],
    ['video/3gpp2', '3g2 3gpp2'],
    ['video/x-ms-wtv', 'wtv'],
    ['video/x-pn-realvideo', 'rm rmvb'],
    ['video/dv', 'dv'],
    ['video/mxf', 'mxf'],
  ].flatMap(([type, extensions]) =>
    extensions!.split(' ').map((extension) => [extension, type!] as const),
  ),
);

export function fileMediaType(path: string): string | undefined {
  return types.get(/\.([^.\/]+)$/.exec(path.toLowerCase())?.[1] ?? '');
}

export function downloadOnlyExtension(path: string): boolean {
  return /\.(?:zip|tar|tgz|tbz|tbz2|txz|gz|bz2|xz|zst|rar|7z|pdf|iso|dmg|exe|docx|xlsx|pptx)$/i.test(
    path,
  );
}
