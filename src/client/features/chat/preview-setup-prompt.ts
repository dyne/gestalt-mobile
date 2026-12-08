/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { PreviewTarget } from '../../../shared/contracts/preview.js';

export function previewSetupPrompt({ origin, targetPort }: PreviewTarget): string {
  const { host, hostname, port } = new URL(origin);
  return [
    `Start or reuse this workspace's website for the Gestalt preview at ${origin}. The gateway forwards HTTP and WebSockets to http://127.0.0.1:${targetPort} with Host ${host}.`,
    `Identify the site, framework, package manager, and existing scripts. Run the appropriate dev server on 127.0.0.1 port ${targetPort} and keep it running. Reuse an existing listener only if it serves this site. If another app owns the port, report the conflict and leave it running.`,
    `Allow the exact hostname ${hostname} in the dev server. Mobile handles the public hostname, TLS and proxy. Adapt the matching example to the installed version.`,
    `• For Vite, set __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS to ${hostname} for the dev process, or add that hostname to server.allowedHosts in vite.config.*. Run the project's Vite dev script with --host 127.0.0.1 --port ${targetPort} --strictPort.`,
    `• For VitePress, keep the site's existing dev script and docs root. Put Vite overrides under vite.server in that root's .vitepress/config.*.`,
    `• For Hugo, use hugo server --bind 127.0.0.1 --port ${targetPort} --baseURL ${origin}/ --appendPort=false --liveReloadPort ${port || '443'}`,
    `• For Astro, run the project's astro dev script with --host 127.0.0.1 --port ${targetPort}. If required, add ${hostname} to server.allowedHosts in astro.config.*. Verify the actual listening port.`,
    `Before reporting ready, request the site's route on http://127.0.0.1:${targetPort} with the Host header set to ${host}. Verify the expected page loads and report the preview path or the specific blocker.`,
  ].join('\n');
}
