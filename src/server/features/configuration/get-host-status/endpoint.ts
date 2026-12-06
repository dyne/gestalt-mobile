/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import type { HostStatusSnapshot } from '../../../../shared/contracts/host-status.js';
import type { HostStatusReader } from './use-case.js';

export function registerGetHostStatus(app: FastifyInstance, hostStatus: HostStatusReader): void {
  app.get<{ Reply: HostStatusSnapshot }>(
    '/api/configuration/host-status',
    async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return hostStatus.read();
    },
  );
}
