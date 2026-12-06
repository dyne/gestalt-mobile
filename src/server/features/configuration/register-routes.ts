/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { registerGetHostStatus } from './get-host-status/endpoint.js';
import type { HostStatusReader } from './get-host-status/use-case.js';

export function registerConfigurationRoutes(
  app: FastifyInstance,
  hostStatus?: HostStatusReader,
): void {
  if (hostStatus) registerGetHostStatus(app, hostStatus);
}
