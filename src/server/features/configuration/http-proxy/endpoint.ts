/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { problem } from '../../../platform/http/problem.js';
import { maxHttpProxyLength, type HttpProxySettings } from './use-case.js';

const endpoint = '/api/configuration/http-proxy';
const request = z.strictObject({ url: z.string().max(maxHttpProxyLength).nullable() });
const invalidProxy = problem(
  'INVALID_HTTP_PROXY',
  400,
  'Enter an absolute HTTP or HTTPS proxy URL with a host and optional port and credentials.',
);

export function registerHttpProxySettings(app: FastifyInstance, settings: HttpProxySettings): void {
  app.get(endpoint, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await settings.read();
    } catch {
      return reply
        .code(500)
        .type('application/problem+json')
        .send(problem('HTTP_PROXY_UNAVAILABLE', 500, 'Could not read the HTTP proxy setting.'));
    }
  });

  app.put(endpoint, { bodyLimit: 16 * 1024 }, async (incoming, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = request.safeParse(incoming.body);
    if (!input.success) return reply.code(400).type('application/problem+json').send(invalidProxy);
    try {
      const snapshot = await settings.save(input.data.url);
      if (snapshot === null)
        return reply.code(400).type('application/problem+json').send(invalidProxy);
      return snapshot;
    } catch {
      return reply
        .code(500)
        .type('application/problem+json')
        .send(problem('HTTP_PROXY_SAVE_FAILED', 500, 'Could not save the HTTP proxy setting.'));
    }
  });
}
