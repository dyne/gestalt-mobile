/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export const tokenPermissions = [
  { key: 'contents', label: 'Repository contents', read: true },
  { key: 'issues', label: 'Issues', read: true },
  { key: 'pull_requests', label: 'Pull requests', read: true },
  { key: 'actions', label: 'Actions', read: true },
  { key: 'workflows', label: 'Workflow file editing', read: false },
  { key: 'pages', label: 'Pages builds and deployments', read: true },
  { key: 'deployments', label: 'Deployments', read: true },
] as const;
export type TokenPermission = (typeof tokenPermissions)[number]['key'];
export type PermissionLevel = 'none' | 'read' | 'write';
export type TokenPermissions = Record<TokenPermission, PermissionLevel>;
export const tokenPresets = [
  { id: 'inspection', label: 'Inspection' },
  { id: 'contribution', label: 'Contribution' },
  { id: 'ci', label: 'CI operations' },
  { id: 'full', label: 'Full development' },
  { id: 'custom', label: 'Custom' },
] as const;
export type TokenPreset = (typeof tokenPresets)[number]['id'];

export function permissionsForPreset(preset: TokenPreset): TokenPermissions {
  const permissions: TokenPermissions = {
    contents: 'none',
    issues: 'none',
    pull_requests: 'none',
    actions: 'none',
    workflows: 'none',
    pages: 'none',
    deployments: 'none',
  };
  if (preset === 'contribution') {
    permissions.contents = 'write';
    permissions.issues = 'write';
    permissions.pull_requests = 'write';
  } else if (preset === 'ci') {
    permissions.actions = 'write';
    // The managed dispatch broker resolves and pins a Git ref before dispatch.
    permissions.contents = 'read';
  } else if (preset === 'full') {
    for (const { key } of tokenPermissions) permissions[key] = 'write';
  }
  return permissions;
}

export interface TokenTemplate {
  name: string;
  description: string;
  owner: string;
  days: number;
  permissions: TokenPermissions;
  pagesConfiguration: boolean;
  elevatedConsent: boolean;
  elevatedRepository: string;
}

// Only public labels belong in a GitHub URL. This is not a credential entry form.
function unsafeLabel(value: string): boolean {
  const credentials =
    /github_pat_|gh[pousr]_|\b(?:Bearer|Basic)[\s:=]|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:authorization|access[_ -]?token|password|secret|api[_ -]?key)\s*[:=]\s*\S/i;
  const localPath = /(?:^|[^a-z\d/])\/(?!\/)|\\\\|~[\\/]|\.{1,2}[\\/]|[a-z]:[\\/]|file:/i;
  return credentials.test(value) || localPath.test(value) || /[\u0000-\u001f\u007f]/.test(value);
}

export function tokenTemplate(template: TokenTemplate): {
  url: string | null;
  error: string | null;
} {
  const fail = (error: string) => ({ url: null, error });
  if (!template.name.trim() || Array.from(template.name).length > 40)
    return fail('Enter a public token name of 1–40 characters.');
  if (Array.from(template.description).length > 1024)
    return fail('Keep the description within 1024 characters.');
  if (
    [template.name, template.description, template.owner, template.elevatedRepository].some(
      unsafeLabel,
    )
  )
    return fail('Use public labels only; remove credentials, local paths and control characters.');
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(template.owner))
    return fail('Enter one GitHub user or organization slug as the resource owner.');
  if (!Number.isInteger(template.days) || template.days < 1 || template.days > 366)
    return fail('Choose an expiry of 1–366 whole days, subject to organization policy.');
  const requested: Record<string, string> = { metadata: 'read' };
  for (const { key, read } of tokenPermissions) {
    const level = template.permissions[key];
    if (!['none', 'read', 'write'].includes(level) || (!read && level === 'read'))
      return fail('Choose a supported permission level.');
    if (level !== 'none') requested[key] = level;
  }
  // Unknown permissions (including Checks and Administration) cannot enter the URL.
  if (Object.keys(template.permissions).some((key) => !tokenPermissions.some((p) => p.key === key)))
    return fail('Only the listed repository permissions are supported. Checks is unavailable.');
  if (template.permissions.workflows === 'write' && template.permissions.contents !== 'write')
    return fail('Editing workflow files requires both Contents write and Workflows write.');
  if (template.pagesConfiguration) {
    if (!template.elevatedConsent)
      return fail(
        'Confirm the separate Pages configuration risk before requesting Administration.',
      );
    const prefix = `${template.owner}/`;
    if (
      !template.elevatedRepository.toLowerCase().startsWith(prefix.toLowerCase()) ||
      !/^[a-z\d-]+\/[a-z\d._-]+$/i.test(template.elevatedRepository) ||
      ['.', '..'].includes(template.elevatedRepository.split('/')[1]!)
    )
      return fail('Name one repository under the selected owner for Pages configuration.');
    requested.pages = 'write';
    requested.administration = 'write';
  }
  const url = new URL('https://github.com/settings/personal-access-tokens/new');
  url.searchParams.set('name', template.name);
  if (template.description) url.searchParams.set('description', template.description);
  url.searchParams.set('target_name', template.owner);
  url.searchParams.set('expires_in', String(template.days));
  for (const [permission, level] of Object.entries(requested))
    url.searchParams.set(permission, level);
  return { url: url.href, error: null };
}
