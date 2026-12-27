/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { RelaySessionSnapshot } from '../model/relay-session.js';

/** Host grants belong only to trusted adapters and session persistence. */
export function publicSession<T extends Pick<RelaySessionSnapshot, 'account'>>(
  session: T,
): Omit<T, 'account'> {
  const response = { ...session };
  delete response.account;
  return response;
}
