/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSkillOverride } from '../../features/skills/model/skill-profile.js';
import { describe, expect, it } from 'vitest';
import { CodexSkillCatalog } from './codex-skill-catalog.js';
import { SkillProfileError } from '../../features/skills/model/errors.js';

function fake(result: unknown) {
  const calls: Array<{ method: string; params: unknown }> = [];
  let closed = 0;
  return {
    calls,
    closed: () => closed,
    launch: () => ({
      close: () => {
        closed += 1;
      },
      rpc: {
        request: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return method === 'skills/list' ? result : {};
        },
      },
    }),
  };
}

describe('CodexSkillCatalog', () => {
  it('uses the discovered plugin version and never grants readiness from its metadata', async () => {
    const home = await mkdtemp(join(tmpdir(), 'gestalt-activation-'));
    try {
      const root = join(home, 'plugins/cache/dyne-gestalt-agents/gestalt/3.0.0');
      await mkdir(root, { recursive: true });
      const entry = (base: string, name: string) => ({
        name: 'gestalt:' + name,
        path: join(base, 'skills', name, 'SKILL.md'),
        enabled: true,
        description: name,
      });
      const declared = entry(root, 'future');
      const outside = entry(home, 'coding');
      const server = fake({ data: [{ cwd: home, errors: [], skills: [declared, outside] }] });
      const catalog = new CodexSkillCatalog('default', server.launch, 5000, undefined, home);
      const effective = async () =>
        compileSkillOverride({
          discovered: (await catalog.list(home)).skills,
          mandatorySkillsOnly: true,
        }).skillsConfig;
      expect((await effective())[0].enabled).toBe(true);
      const file = join(root, 'skill-activation.json');
      await writeFile(
        file,
        JSON.stringify({ schemaVersion: 1, conditional: ['gestalt:future', 'gestalt:coding'] }),
      );
      expect(await effective()).toEqual([
        { path: declared.path, enabled: false },
        { path: outside.path, enabled: true },
      ]);
      expect((await catalog.list(home)).skills[0].enabled).toBe(false);
      await writeFile(file, JSON.stringify({ schemaVersion: 2, conditional: [] }));
      await expect(catalog.list(home)).rejects.toThrow(SkillProfileError);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('does not advertise a retired managed skill from an older installation', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [],
          skills: [
            {
              name: 'gestalt:xerj',
              path: '/legacy/SKILL.md',
              enabled: true,
              description: 'Legacy',
            },
            { name: 'reviewer', path: '/review/SKILL.md', enabled: true, description: 'Retained' },
          ],
        },
      ],
    });
    const result = await new CodexSkillCatalog('default', server.launch).list('/workspace');
    expect(result.skills.map(({ name }) => name)).toEqual(['reviewer']);
    expect(server.calls.map(({ method }) => method)).toEqual(['initialize', 'skills/list']);
    expect(server.closed()).toBe(1);
  });
  it('discards raw provider provenance and interface claims before creating stable metadata', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [],
          skills: [
            {
              name: 'nuklear-gui',
              path: '/user/nuklear-gui/SKILL.md',
              enabled: true,
              description: 'ordinary',
              provenance: {
                kind: 'gestalt-verified',
                repository: 'dyne/gestalt-skills',
                revision: 'a'.repeat(40),
              },
              interface: { provenance: 'gestalt-verified', displayName: 'Claimed verified' },
            },
          ],
        },
      ],
    });
    expect(
      (await new CodexSkillCatalog('default', server.launch).list('/workspace')).skills,
    ).toEqual([
      {
        name: 'nuklear-gui',
        path: '/user/nuklear-gui/SKILL.md',
        enabled: true,
        description: 'ordinary',
        interface: { displayName: 'Claimed verified' },
      },
    ]);
  });
  it('initializes, requests a fresh single-workspace catalog, maps metadata, and closes', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [],
          skills: [
            {
              name: 'Alpha',
              path: '/skills/a/SKILL.md',
              enabled: true,
              description: 'A',
              shortDescription: 'short',
              interface: {
                displayName: 'Alpha CLI',
                shortDescription: 'interface',
                iconSmall: '/small.svg',
                iconLarge: '/large.svg',
                brandColor: '#fff',
                defaultPrompt: 'go',
              },
              dependencies: {
                tools: [
                  {
                    type: 'stdio',
                    value: 'git',
                    description: 'Git',
                    transport: 'stdio',
                    command: 'git',
                    url: 'https://example.test/git',
                  },
                ],
              },
              scope: 'project',
            },
          ],
        },
      ],
    });
    const catalog = new CodexSkillCatalog('work', server.launch, 20);
    await expect(catalog.list('/workspace')).resolves.toEqual({
      skills: [
        {
          name: 'Alpha',
          path: '/skills/a/SKILL.md',
          enabled: true,
          description: 'A',
          shortDescription: 'short',
          interface: {
            displayName: 'Alpha CLI',
            shortDescription: 'interface',
            iconSmall: '/small.svg',
            iconLarge: '/large.svg',
            brandColor: '#fff',
            defaultPrompt: 'go',
          },
          dependencies: {
            tools: [
              {
                type: 'stdio',
                value: 'git',
                description: 'Git',
                transport: 'stdio',
                command: 'git',
                url: 'https://example.test/git',
              },
            ],
          },
          scope: 'project',
        },
      ],
      errors: [],
    });
    expect(server.calls).toEqual([
      {
        method: 'initialize',
        params: { clientInfo: { name: 'gestalt-mobile', version: '0.1.0' }, capabilities: null },
      },
      { method: 'skills/list', params: { cwds: ['/workspace'], forceReload: true } },
    ]);
    expect(server.closed()).toBe(1);
  });

  it.each([
    {
      label: 'malformed',
      result: {
        data: [
          {
            cwd: '/workspace',
            errors: [],
            skills: [
              { name: 'Alpha', path: '/skills/a/SKILL.md', enabled: 'yes', description: 'A' },
            ],
          },
        ],
      },
    },
    { label: 'wrong workspace', result: { data: [{ cwd: '/other', errors: [], skills: [] }] } },
    { label: 'missing workspace', result: { data: [] } },
  ])('rejects $label discovery responses and still closes', async ({ result }) => {
    const server = fake(result);
    await expect(
      new CodexSkillCatalog('work', server.launch, 20).list('/workspace'),
    ).rejects.toBeInstanceOf(SkillProfileError);
    expect(server.closed()).toBe(1);
  });

  it('returns valid skills with stable discovery errors', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [{ message: 'bad manifest' }],
          skills: [{ name: 'Alpha', path: '/skills/a/SKILL.md', enabled: true, description: 'A' }],
        },
      ],
    });
    await expect(
      new CodexSkillCatalog('work', server.launch, 20).list('/workspace'),
    ).resolves.toEqual({
      skills: [{ name: 'Alpha', path: '/skills/a/SKILL.md', enabled: true, description: 'A' }],
      errors: [{ message: 'bad manifest' }],
    });
  });

  it('normalizes null optional metadata returned by current Codex versions', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [],
          skills: [
            {
              name: 'Alpha',
              path: '/skills/a/SKILL.md',
              enabled: true,
              description: 'A',
              interface: {
                displayName: 'Alpha CLI',
                shortDescription: null,
                iconSmall: null,
                iconLarge: null,
                brandColor: null,
                defaultPrompt: null,
              },
            },
          ],
        },
      ],
    });
    await expect(
      new CodexSkillCatalog('work', server.launch, 20).list('/workspace'),
    ).resolves.toEqual({
      skills: [
        {
          name: 'Alpha',
          path: '/skills/a/SKILL.md',
          enabled: true,
          description: 'A',
          interface: { displayName: 'Alpha CLI' },
        },
      ],
      errors: [],
    });
  });

  it('rejects malformed tool dependencies', async () => {
    const server = fake({
      data: [
        {
          cwd: '/workspace',
          errors: [],
          skills: [
            {
              name: 'Alpha',
              path: '/skills/a/SKILL.md',
              enabled: true,
              description: 'A',
              dependencies: { tools: [{ type: 'stdio' }] },
            },
          ],
        },
      ],
    });
    await expect(
      new CodexSkillCatalog('work', server.launch, 20).list('/workspace'),
    ).rejects.toBeInstanceOf(SkillProfileError);
  });
});
