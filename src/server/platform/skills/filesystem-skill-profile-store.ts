/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile, lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { SkillProfileStore } from '../../features/skills/application/ports.js';
import {
  normalizeSkillProfileName,
  parseSkillProfileYaml,
  serializeSkillProfileYaml,
  type SkillProfile,
} from '../../features/skills/model/skill-profile.js';
import { SkillProfileError } from '../../features/skills/model/errors.js';

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

const maxProfileBytes = 64 * 1024;
function checkSize(bytes: number) {
  if (bytes > maxProfileBytes)
    throw new SkillProfileError('INVALID_SKILL_PROFILE', 'The skill profile exceeds 64 KiB.');
}

/** An injected home is isolated from ambient configuration unless an environment is supplied. */
export function profileHome(home?: string, environment?: NodeJS.ProcessEnv): string | undefined {
  const source = environment ?? (home === undefined ? process.env : undefined);
  return source?.GESTALT_HOME || undefined;
}
export class FilesystemSkillProfileStore implements SkillProfileStore {
  private readonly root: string;

  constructor(homeDirectory: string, gestaltHome = join(homeDirectory, '.gestalt')) {
    const home = resolve(gestaltHome);
    if (!isAbsolute(gestaltHome) || home === parse(home).root || home === resolve(homeDirectory))
      throw new SkillProfileError(
        'INVALID_SKILL_PROFILE',
        'Expected a separate absolute Gestalt home.',
      );
    this.root = join(home, 'skill-profiles');
  }

  globalProfilePath(name: string): string {
    return join(this.root, `${normalizeSkillProfileName(name)}.yml`);
  }

  async listGlobalProfileNames(): Promise<string[]> {
    const root = await this.globalRoot();
    try {
      const entries = await readdir(root, { withFileTypes: true, encoding: 'utf8' });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.yml'))
        .map((entry) => entry.name.slice(0, -4))
        .filter((name) => {
          try {
            return normalizeSkillProfileName(name) === name;
          } catch {
            return false;
          }
        })
        .sort((left, right) => left.localeCompare(right));
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }

  async readGlobalProfile(name: string): Promise<SkillProfile | undefined> {
    const path = this.globalProfilePath(name);
    await this.globalRoot();
    const profile = await this.readProfile(path);
    if (profile && profile.name !== normalizeSkillProfileName(name))
      throw new SkillProfileError(
        'INVALID_SKILL_PROFILE',
        'Profile name differs from its filename.',
      );
    return profile;
  }

  async replaceGlobalProfile(profile: SkillProfile): Promise<void> {
    const name = normalizeSkillProfileName(profile.name);
    const root = await this.globalRoot();
    const yaml = serializeSkillProfileYaml(profile);
    checkSize(Buffer.byteLength(yaml));
    await mkdir(root, { recursive: true, mode: 0o700 });
    const destination = join(root, `${name}.yml`);
    const temporary = join(root, `.${name}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, yaml, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async deleteGlobalProfile(name: string): Promise<boolean> {
    const normalizedName = normalizeSkillProfileName(name);
    const root = await this.globalRoot();
    const path = join(root, `${normalizedName}.yml`);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new SkillProfileError('INVALID_SKILL_PROFILE', 'Profile must be a regular file.');
      }
      await rm(path);
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  async readWorkspaceDefault(workspace: string): Promise<SkillProfile | undefined> {
    const root = await realpath(workspace);
    const path = resolve(root, 'gestalt-skills.yml');
    if (dirname(path) !== root) {
      throw new SkillProfileError('INVALID_SKILL_PROFILE', 'Workspace profile escaped its root.');
    }
    return this.readProfile(path);
  }

  private async globalRoot(): Promise<string> {
    const root = this.root;
    try {
      const stat = await lstat(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new SkillProfileError(
          'INVALID_SKILL_PROFILE',
          'Global profile root must be a directory.',
        );
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return root;
  }

  private async readProfile(path: string): Promise<SkillProfile | undefined> {
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new SkillProfileError('INVALID_SKILL_PROFILE', 'Profile must be a regular file.');
      }
      checkSize(stat.size);
      const bytes = await readFile(path);
      checkSize(bytes.length);
      return parseSkillProfileYaml(bytes.toString('utf8'));
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }
}
