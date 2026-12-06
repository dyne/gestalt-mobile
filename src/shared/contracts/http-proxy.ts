/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type HttpProxyDisplay = Readonly<{
  address: string;
  authenticated: boolean;
}>;

export type HttpProxySnapshot = Readonly<{
  active: { source: 'saved'; proxy: HttpProxyDisplay } | { source: 'environment' | 'none' };
  saved: HttpProxyDisplay | null;
  pending: boolean;
  inheritsProxy: boolean;
}>;
