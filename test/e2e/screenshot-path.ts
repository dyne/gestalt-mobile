/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { join } from 'node:path';
import { test } from '@playwright/test';

export function screenshotPath(filename: string): string {
  const directory = process.env.PLAYWRIGHT_EVIDENCE_DIR;
  return directory ? join(directory, filename) : test.info().outputPath(filename);
}
