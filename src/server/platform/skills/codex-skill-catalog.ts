/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { join, relative, resolve, sep } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import type { SkillCatalog } from '../../features/skills/application/ports.js';
import {
  availableSkillSchema,
  type SkillCatalogResult,
  type AvailableSkill,
} from '../../features/skills/model/skill-profile.js';
import { SkillProfileError } from '../../features/skills/model/errors.js';
import { launchCodexAppServer, type CodexProcess } from '../codex/codex-process-launcher.js';
import type { CodexCapabilities } from '../codex/codex-capabilities.js';
import { capabilityDeadline } from '../codex/capability-deadline.js';
import { threadSkillConfig } from '../codex/session-runtime.js';

type AppServer = Pick<CodexProcess, 'close'> & {
  rpc: { request(method: string, params: unknown): Promise<unknown> };
};
type Launch = (input: { profile: string; cwd: string }) => AppServer | Promise<AppServer>;
const optionalString = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.string().optional(),
);
const optionalObject = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => (value === null ? undefined : value), schema.optional());
const toolSchema = z.object({
  type: z.string(),
  value: z.string(),
  description: optionalString,
  transport: optionalString,
  command: optionalString,
  url: optionalString,
});
const wireSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  shortDescription: optionalString,
  interface: optionalObject(
    z.object({
      displayName: optionalString,
      shortDescription: optionalString,
      iconSmall: optionalString,
      iconLarge: optionalString,
      brandColor: optionalString,
      defaultPrompt: optionalString,
    }),
  ),
  dependencies: optionalObject(z.object({ tools: optionalObject(z.array(toolSchema)) })),
  path: z.string(),
  scope: optionalString,
  enabled: z.boolean(),
});
const resultSchema = z.object({
  data: z.array(
    z.object({ cwd: z.string(), skills: z.array(wireSkillSchema), errors: z.array(z.unknown()) }),
  ),
});

const activationSchema = z
  .object({
    schemaVersion: z.literal(1),
    conditional: z
      .array(z.string().regex(/^gestalt:[a-z0-9]+(?:-[a-z0-9]+)*$/))
      .refine((names) => new Set(names).size === names.length),
  })
  .strict();

/** Read each installed plugin's own declaration once per discovery. Never trust workspace metadata. */
export async function applyInstalledActivation(home: string, skills: AvailableSkill[]) {
  const cache = join(home, 'plugins', 'cache');
  const policies = new Map<string, Set<string>>();
  for (const skill of skills) {
    if (!skill.name.startsWith('gestalt:')) continue;
    const parts = relative(cache, skill.path).split(sep);
    const [market, plugin, version, directory, name, file] = parts;
    if (
      parts.length !== 6 ||
      market === '..' ||
      plugin !== 'gestalt' ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      directory !== 'skills' ||
      skill.name !== 'gestalt:' + name ||
      file !== 'SKILL.md'
    )
      continue;
    const path = join(cache, market, plugin, version, 'skill-activation.json');
    if (!policies.has(path)) {
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (info && (!info.isFile() || info.size > 16384))
        throw new Error('Invalid Gestalt activation file');
      const policy = info
        ? activationSchema.parse(JSON.parse(await readFile(path, 'utf8')))
        : undefined;
      policies.set(path, new Set(policy?.conditional));
    }
    if (policies.get(path)?.has(skill.name)) {
      skill.conditional = true;
      // Only a supported host adapter can enable a conditional skill.
      skill.enabled = false;
    }
  }
}

/** Short-lived Codex app-server adapter: initialize, discover, and always terminate. */
export class CodexSkillCatalog implements SkillCatalog {
  public constructor(
    private readonly profile: string,
    private readonly launch: Launch = launchCodexAppServer,
    private readonly timeoutMs = 5_000,
    private readonly retrieval?: Pick<CodexCapabilities, 'prepare' | 'verify'>,
    private readonly codexHome?: string,
  ) {}

  async list(workspace: string): Promise<SkillCatalogResult> {
    const deadline = Math.min(capabilityDeadline(), Date.now() + this.timeoutMs);
    const canonicalWorkspace = resolve(workspace);
    const server = await this.launch({ profile: this.profile, cwd: canonicalWorkspace });
    try {
      await this.withTimeout(
        server.rpc.request('initialize', {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: null,
        }),
        deadline,
      );
      const result = await this.withTimeout(
        server.rpc.request('skills/list', { cwds: [canonicalWorkspace], forceReload: true }),
        deadline,
      );
      const parsed = resultSchema.safeParse(result);
      if (!parsed.success)
        throw new SkillProfileError(
          'INVALID_SKILL_DISCOVERY',
          'Invalid Codex skill catalog response.',
        );
      const entry = parsed.data.data.find((candidate) => candidate.cwd === canonicalWorkspace);
      if (!entry)
        throw new SkillProfileError(
          'INVALID_SKILL_DISCOVERY',
          'Codex did not return the requested workspace catalog.',
        );
      // Ignore the retired managed skill from independently updated older installations.
      const skills = entry.skills
        .filter((skill) => skill.name !== 'gestalt:xerj')
        .map((skill) => {
          const stable = availableSkillSchema.safeParse(skill);
          if (!stable.success)
            throw new SkillProfileError('INVALID_SKILL_DISCOVERY', 'Invalid Codex skill metadata.');
          return stable.data.name === 'gestalt:playwright'
            ? { ...stable.data, enabled: false }
            : stable.data;
        });
      if (this.codexHome) await applyInstalledActivation(this.codexHome, skills);
      if (this.retrieval && skills.some((skill) => skill.name === 'gestalt:serena')) {
        const state = await this.retrieval.prepare({
          cwd: canonicalWorkspace,
          deadline,
          rpc: server.rpc,
          skills,
          skillsConfig: skills.map(({ path, enabled }) => ({ path, enabled })),
          config: {},
          start: false,
        });
        const requestedSerena = skills.find((skill) => skill.name === 'gestalt:serena');
        if (requestedSerena) requestedSerena.enabled = false;
        if (state.ready) {
          try {
            const result = (await this.withTimeout(
              server.rpc.request('thread/start', {
                cwd: canonicalWorkspace,
                ...threadSkillConfig(state.skillsConfig, state.config),
                ephemeral: true,
              }),
              state.deadline,
            )) as { thread?: { id?: string } };
            const ready =
              result.thread?.id &&
              (await this.retrieval.verify(server.rpc, result.thread.id, state));
            for (const skill of skills)
              if (skill.name === 'gestalt:serena')
                skill.enabled = state.capabilities
                  ? Boolean(result.thread?.id) &&
                    Boolean(
                      state.capabilities.find((capability) => capability.skillName === skill.name)
                        ?.ready,
                    )
                  : Boolean(ready);
          } catch {
            /* Discovery remains usable without optional retrieval. */
          }
        }
      }
      return {
        skills,
        errors: entry.errors.map((error) => ({
          message:
            typeof error === 'object' &&
            error !== null &&
            'message' in error &&
            typeof error.message === 'string'
              ? error.message
              : 'Codex skill discovery error.',
        })),
      };
    } catch (error) {
      if (error instanceof SkillProfileError) throw error;
      throw new SkillProfileError('INVALID_SKILL_DISCOVERY', 'Codex skill discovery failed.');
    } finally {
      server.close();
    }
  }

  private async withTimeout<T>(promise: Promise<T>, deadline: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timeout')),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
