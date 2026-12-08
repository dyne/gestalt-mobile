/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type PreviewTarget = { origin: string; targetPort: number };
export type OpenPreview = { url: string; target: PreviewTarget };
export const previewHandoffPath = '/.gestalt-preview';
