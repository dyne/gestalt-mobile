/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export async function validateWorkspaceRoot(candidate: string): Promise<string | null> {
  if (!isAbsolute(candidate) || candidate.includes('\0')) return null;
  const root = resolve(candidate);
  try {
    if (!(await stat(root)).isDirectory()) return null;
    await access(root, constants.R_OK | constants.X_OK);
    return root;
  } catch {
    return null;
  }
}
