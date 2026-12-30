/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  githubActionSchema,
  githubEnrollmentSchema,
} from '../../../../shared/contracts/github-accounts.js';
import { problem } from '../../../platform/http/problem.js';
import type { GitHubAccounts } from './use-case.js';
import type { GitHubEntryAuthority, GitHubEntryPermit } from './entry-authority.js';

export type GitHubBrowserSecurity = {
  publicOrigin: string | null;
  authority: GitHubEntryAuthority;
  session(request: FastifyRequest): string | null;
};
const path = '/api/configuration/github-accounts';
export function registerGitHubAccounts(
  app: FastifyInstance,
  accounts: GitHubAccounts,
  security: GitHubBrowserSecurity,
): void {
  const fail = (reply: FastifyReply, status = 403) =>
    reply
      .code(status)
      .send(
        problem(
          'GITHUB_ACCOUNT_UNAVAILABLE',
          status,
          'The GitHub action could not be completed. Refresh accounts and verify the host before retrying.',
        ),
      );
  const noStore = (reply: FastifyReply) =>
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
  const browserReady = (cli = false) =>
    security.publicOrigin?.startsWith('https://') === true &&
    (cli ? accounts.cliInputAvailable() : accounts.browserInputAvailable());
  function authorized(request: FastifyRequest, reply: FastifyReply): string | null {
    noStore(reply);
    const session = security.session(request);
    if (
      !session ||
      request.headers.origin !== security.publicOrigin ||
      (request.headers['sec-fetch-site'] !== undefined &&
        request.headers['sec-fetch-site'] !== 'same-origin') ||
      !security.authority.recent(session)
    ) {
      fail(reply);
      return null;
    }
    return session;
  }
  app.addHook('onClose', async () => {
    accounts.close();
    security.authority.close();
  });
  app.get(path, async (request, reply) => {
    noStore(reply);
    // An injected host port cannot substitute for the relay authentication
    // boundary. Development/disabled-auth servers expose no account metadata.
    if (!security.publicOrigin || !security.session(request))
      return {
        available: false,
        browserEntryAvailable: false,
        accounts: [],
        defaultAccountRef: null,
        repositories: [],
        reminders: { due: [], nextAt: null },
      };
    try {
      const result = await accounts.read();
      return {
        ...result,
        browserEntryAvailable: browserReady(),
        ...(browserReady(true) ? { ghEntryAvailable: true } : {}),
      };
    } catch {
      return fail(reply, 503);
    }
  });
  app.post(path, { bodyLimit: 8192 }, async (request, reply) => {
    if (!authorized(request, reply)) return;
    const input = githubActionSchema.safeParse(request.body);
    request.body = undefined;
    if (!input.success) return fail(reply, 400);
    try {
      return await accounts.change(input.data);
    } catch {
      return fail(reply, 409);
    }
  });
  app.post(`${path}/entry`, { bodyLimit: 8192 }, async (request, reply) => {
    const session = authorized(request, reply);
    if (!session) return;
    const input = z
      .strictObject({
        input: z.union([githubEnrollmentSchema, z.strictObject({ action: z.literal('gh-login') })]),
        trustedBrowser: z.literal(true),
      })
      .safeParse(request.body);
    request.body = undefined;
    if (!input.success || !browserReady(input.data.input.action === 'gh-login')) return fail(reply);
    try {
      return { ticket: security.authority.issue(session, input.data.input), expiresIn: 60 };
    } catch {
      return fail(reply);
    }
  });
  // Encapsulated raw parser: no JSON token, validation diagnostics, request-body
  // instrumentation or native exception may reach a response/logger/recorder.
  void app.register(async (scope) => {
    const admitted = new WeakMap<FastifyRequest, GitHubEntryPermit>();
    // File uploads may register a larger binary parser on the parent before
    // this plugin boots. Replace only this child's inherited parser; the root
    // upload parser and its route-specific limit must remain unchanged.
    if (scope.hasContentTypeParser('application/octet-stream'))
      scope.removeContentTypeParser('application/octet-stream');
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: 512 },
      (_request, body, done) => done(null, body),
    );
    scope.setErrorHandler((_error, request, reply) => {
      if (Buffer.isBuffer(request.body)) request.body.fill(0);
      request.body = undefined;
      noStore(reply);
      return fail(reply, 400);
    });
    scope.post(
      `${path}/secret`,
      {
        bodyLimit: 512,
        logLevel: 'silent',
        onRequest: async (request, reply) => {
          const session = authorized(request, reply);
          if (!session || !(browserReady() || browserReady(true))) {
            if (!reply.sent) fail(reply);
            return;
          }
          const ticket = request.headers['x-gestalt-github-entry'];
          const input =
            typeof ticket === 'string' ? security.authority.consume(session, ticket) : null;
          if (!input || !browserReady(input.input.action === 'gh-login')) {
            fail(reply);
            return;
          }
          if (request.headers['content-type'] !== 'application/octet-stream') {
            fail(reply, 400);
            return;
          }
          admitted.set(request, input);
        },
      },
      async (request, reply) => {
        noStore(reply);
        const secret = request.body;
        request.body = undefined;
        try {
          const permit = admitted.get(request);
          admitted.delete(request);
          // Slow uploads are not a lease on session, TLS/body-capture admission
          // or ticket lifetime. Recheck all of them after parsing, before use.
          const session = authorized(request, reply);
          if (!session) return;
          if (
            !permit ||
            session !== permit.session ||
            !security.authority.usable(permit) ||
            !browserReady(permit.input.action === 'gh-login')
          )
            return fail(reply);
          if (
            !Buffer.isBuffer(secret) ||
            secret.length < 1 ||
            secret.length > 512 ||
            secret.some((byte) => byte < 33 || byte > 126)
          )
            return fail(reply, 400);
          if (permit.input.action === 'gh-login') await accounts.cliLogin(secret);
          else await accounts.change(permit.input, secret);
          return { completed: true };
        } catch {
          return fail(reply, 409);
        } finally {
          if (Buffer.isBuffer(secret)) secret.fill(0);
        }
      },
    );
  });
}
