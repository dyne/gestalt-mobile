/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  HttpProxyDisplay,
  HttpProxySnapshot,
} from '../../../../shared/contracts/http-proxy.js';

export const maxHttpProxyLength = 4096;

export function normalizeHttpProxy(candidate: string): string | null {
  const value = candidate.trim();
  if (
    value.length > maxHttpProxyLength ||
    !/^https?:\/\/[^/\\?#\s\u0000-\u001f\u007f]+\/?$/i.test(value) ||
    /%(?![\da-f]{2})/i.test(value)
  )
    return null;
  const url = URL.parse(value);
  return url?.hostname && url.port !== '0' && url.href.length <= maxHttpProxyLength
    ? url.href
    : null;
}

function display(address: string): HttpProxyDisplay {
  const url = new URL(address);
  return { address: url.origin, authenticated: Boolean(url.username || url.password) };
}

export function createHttpProxySettings(
  active: string | null,
  inheritsProxy: boolean,
  store: { read(): Promise<string | null>; save(address: string | null): Promise<void> },
) {
  function snapshot(saved: string | null): HttpProxySnapshot {
    return {
      active: active
        ? { source: 'saved', proxy: display(active) }
        : { source: inheritsProxy ? 'environment' : 'none' },
      saved: saved ? display(saved) : null,
      pending: active !== saved,
      inheritsProxy,
    };
  }
  return {
    async read() {
      return snapshot(await store.read());
    },
    async save(candidate: string | null) {
      const address = candidate === null ? null : normalizeHttpProxy(candidate);
      if (candidate !== null && address === null) return null;
      await store.save(address);
      return snapshot(address);
    },
  };
}

export type HttpProxySettings = ReturnType<typeof createHttpProxySettings>;
