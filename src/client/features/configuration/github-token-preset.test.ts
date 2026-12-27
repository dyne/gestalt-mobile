/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  permissionsForPreset,
  tokenPresets,
  tokenTemplate,
  type TokenTemplate,
} from './github-token-preset.js';

const sample = (): TokenTemplate => ({
  name: 'Public & dev + café',
  description: 'Review #42? a=b',
  owner: 'dyne',
  days: 30,
  permissions: permissionsForPreset('inspection'),
  pagesConfiguration: false,
  elevatedConsent: false,
  elevatedRepository: '',
});
const decoded = (input: TokenTemplate) =>
  Object.fromEntries(new URL(tokenTemplate(input).url!).searchParams);

describe('GitHub documented token template', () => {
  it('encodes public labels without changing the fixed official origin or introducing parameters', () => {
    const url = new URL(tokenTemplate(sample()).url!);
    expect(url.origin + url.pathname).toBe(
      'https://github.com/settings/personal-access-tokens/new',
    );
    expect(url.hash).toBe('');
    expect(decoded(sample())).toEqual({
      name: 'Public & dev + café',
      description: 'Review #42? a=b',
      target_name: 'dyne',
      expires_in: '30',
      metadata: 'read',
    });
  });
  it('snapshots decoded permissions for every preset, with no silent Administration', () => {
    expect(
      Object.fromEntries(
        tokenPresets.map(({ id }) => [
          id,
          decoded({ ...sample(), permissions: permissionsForPreset(id) }),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      {
        "ci": {
          "actions": "write",
          "contents": "read",
          "description": "Review #42? a=b",
          "expires_in": "30",
          "metadata": "read",
          "name": "Public & dev + café",
          "target_name": "dyne",
        },
        "contribution": {
          "contents": "write",
          "description": "Review #42? a=b",
          "expires_in": "30",
          "issues": "write",
          "metadata": "read",
          "name": "Public & dev + café",
          "pull_requests": "write",
          "target_name": "dyne",
        },
        "custom": {
          "description": "Review #42? a=b",
          "expires_in": "30",
          "metadata": "read",
          "name": "Public & dev + café",
          "target_name": "dyne",
        },
        "full": {
          "actions": "write",
          "contents": "write",
          "deployments": "write",
          "description": "Review #42? a=b",
          "expires_in": "30",
          "issues": "write",
          "metadata": "read",
          "name": "Public & dev + café",
          "pages": "write",
          "pull_requests": "write",
          "target_name": "dyne",
          "workflows": "write",
        },
        "inspection": {
          "description": "Review #42? a=b",
          "expires_in": "30",
          "metadata": "read",
          "name": "Public & dev + café",
          "target_name": "dyne",
        },
      }
    `);
  });
  it('includes only selected reads and treats workflow editing as a compound requirement', () => {
    const input = sample();
    input.permissions.actions = 'read';
    input.permissions.issues = 'read';
    expect(decoded(input)).toMatchObject({ metadata: 'read', actions: 'read', issues: 'read' });
    expect(decoded(input)).not.toHaveProperty('contents');
    input.permissions.workflows = 'write';
    expect(tokenTemplate(input).error).toMatch(/Contents write/);
    input.permissions.contents = 'write';
    expect(decoded(input).workflows).toBe('write');
  });
  it.each([1, 7, 30, 90, 366])('supports an expiry of %i days', (days) => {
    expect(decoded({ ...sample(), days }).expires_in).toBe(String(days));
  });
  it.each([0, 367, 1.5, NaN, Infinity])('refuses invalid expiry %s', (days) => {
    expect(tokenTemplate({ ...sample(), days }).url).toBeNull();
  });
  it.each([
    { name: '' },
    { name: 'x'.repeat(41) },
    { description: 'x'.repeat(1025) },
    { owner: 'dyne/other' },
    { owner: 'https://github.com/dyne' },
    { owner: '-dyne' },
    { description: '/home/synthetic/private' },
    { name: 'ghp_SYNTHETIC_ONLY' },
    { description: 'file:///synthetic/path' },
    { description: 'C:\\synthetic\\path' },
    { description: 'label\ncontents=write' },
  ])('refuses invalid metadata %j without generating a link', (change) => {
    expect(tokenTemplate({ ...sample(), ...change }).url).toBeNull();
  });
  it('allows boundary lengths and omits an empty optional description', () => {
    expect(
      tokenTemplate({ ...sample(), name: 'x'.repeat(40), description: 'x'.repeat(1024) }).url,
    ).not.toBeNull();
    expect(decoded({ ...sample(), description: '' })).not.toHaveProperty('description');
  });
  it.each(['name', 'description', 'owner', 'elevatedRepository'] as const)(
    'rejects obvious path and credential markers in %s',
    (field) => {
      for (const value of [
        'path=/home/example',
        'path=/var/private',
        'path=\\\\server\\share',
        'path=C:\\synthetic\\file',
        'path=../private',
        'Bearer SYNTHETIC_ONLY',
        '-----BEGIN PRIVATE KEY-----',
        '-----BEGIN RSA PRIVATE KEY-----',
        'password=SYNTHETIC_ONLY',
        'github_pat_SYNTHETIC_ONLY',
      ]) {
        expect(tokenTemplate({ ...sample(), [field]: value }).url, value).toBeNull();
      }
    },
  );
  it.each(['checks', 'administration', 'repositories', 'redirect_uri'])(
    'refuses unsupported permission %s',
    (key) => {
      const input = sample();
      Object.assign(input.permissions, { [key]: 'write' });
      expect(tokenTemplate(input).url).toBeNull();
    },
  );
  it('refuses read-only Workflows and arbitrary access levels', () => {
    const input = sample();
    input.permissions.workflows = 'read';
    expect(tokenTemplate(input).url).toBeNull();
    Object.assign(input.permissions, { workflows: 'none', actions: 'admin' });
    expect(tokenTemplate(input).url).toBeNull();
  });
  it('requires elevated consent and one matching repository, without putting repository restrictions in the URL', () => {
    const input = { ...sample(), pagesConfiguration: true };
    expect(tokenTemplate(input).url).toBeNull();
    input.elevatedConsent = true;
    for (const repository of ['', 'other/repo', 'dyne/one,dyne/two', 'dyne/..', 'dyne/path/repo']) {
      expect(tokenTemplate({ ...input, elevatedRepository: repository }).url).toBeNull();
    }
    const result = decoded({ ...input, elevatedRepository: 'dyne/one' });
    expect(result).toMatchObject({ administration: 'write', pages: 'write', metadata: 'read' });
    expect(Object.keys(result)).toEqual([
      'name',
      'description',
      'target_name',
      'expires_in',
      'metadata',
      'pages',
      'administration',
    ]);
    expect(Object.values(result)).not.toContain('dyne/one');
    expect(decoded({ ...input, pagesConfiguration: false })).not.toHaveProperty('administration');
  });
});
