/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  localFilePathFromHref,
  markdownLinkPattern,
} from '../../../shared/contracts/local-file-link.js';

type PlanInlinePart =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'file'; text: string; path: string; code?: boolean }
  | { kind: 'web'; text: string; href: string };

const orgLink =
  /\[\[(?<orgTarget>(?:\\[\\[\]]|[^\\[\]\r\n])+)\](?:\[(?<orgLabel>(?:\\[\\[\]]|[^\\[\]\r\n])+)\])?\]/;
const code = /(?<code>=[^=\n]+=|~[^~\n]+~)/;
const inline = new RegExp([code.source, orgLink.source, markdownLinkPattern.source].join('|'), 'g');

function webHref(target: string): string | null {
  if (!/^https?:\/\//i.test(target)) return null;
  try {
    const url = new URL(target);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

function localPath(target: string): string | null {
  if (!target.startsWith('file:') || target.startsWith('file://'))
    return localFilePathFromHref(target);
  const path = target.slice('file:'.length);
  const relative = path && !/^(?:[./]|[a-z][a-z\d+.-]*:)/i.test(path);
  return relative
    ? (localFilePathFromHref(`./${path}`)?.slice(2) ?? null)
    : localFilePathFromHref(path);
}

export function parsePlanInline(text: string): PlanInlinePart[] {
  const parts: PlanInlinePart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(inline)) {
    if (match.index > cursor) parts.push({ kind: 'text', text: text.slice(cursor, match.index) });
    cursor = match.index + match[0].length;
    const groups = match.groups!;
    if (groups.code) {
      const value = groups.code.slice(1, -1);
      const path = value.trim();
      parts.push(
        groups.code.startsWith('=') && path
          ? { kind: 'file', text: value, path, code: true }
          : { kind: 'code', text: value },
      );
      continue;
    }
    const unescapeBrackets = (value: string) => value.replace(/\\([\\[\]])/g, '$1');
    const [markdownLabel, angleTarget, bareTarget] = match.slice(-3);
    const target = groups.orgTarget
      ? unescapeBrackets(groups.orgTarget)
      : (angleTarget ?? bareTarget ?? '');
    const label = groups.orgTarget
      ? groups.orgLabel
        ? unescapeBrackets(groups.orgLabel)
        : target
      : (markdownLabel ?? target);
    const href = webHref(target);
    if (href) {
      parts.push({ kind: 'web', text: label, href });
      continue;
    }
    const path = localPath(target);
    parts.push(path ? { kind: 'file', text: label, path } : { kind: 'text', text: match[0] });
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) });
  return parts;
}
