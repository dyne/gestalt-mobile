/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type StartupSettingsSnapshot = Readonly<{
  effectiveRoot: string;
  savedRoot: string | null;
  cwdOverride: string | null;
  effectiveDataDir: string;
}>;
