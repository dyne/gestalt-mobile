/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { z } from 'zod';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeExecutorConfiguration } from '../../features/plans/application/executor-model-evidence.js';

import {
  codexChildEnvironment,
  launchCodexAppServer,
  type CodexProcess,
} from './codex-process-launcher.js';

type AppServer = Pick<CodexProcess, 'close'> & {
  rpc: { request(method: string, params: unknown): Promise<unknown> };
};
type Launch = (input: { profile: string; cwd: string }) => AppServer | Promise<AppServer>;

const modelSchema = z.object({ id: z.string().min(1) });
const page = { nextCursor: z.string().nullish() };
const resultSchema = z.union([
  z.object({ data: z.array(modelSchema), ...page }),
  z.object({ models: z.array(modelSchema), ...page }),
  z.object({ data: z.object({ models: z.array(modelSchema) }), ...page }),
]);

async function readCliModels(
  cwd: string,
  launchEnvironment?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const { stdout } = await promisify(execFile)('codex', ['debug', 'models'], {
    cwd,
    env: codexChildEnvironment(undefined, launchEnvironment),
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const { models } = z
    .object({ models: z.array(z.object({ slug: z.string().min(1), visibility: z.string() })) })
    .parse(JSON.parse(stdout));
  return models.filter((model) => model.visibility === 'list').map((model) => model.slug);
}
function policyRows(record: Record<string, unknown>) {
  const nested =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : null;
  return Array.isArray(record.data) ? record.data : (record.models ?? nested?.models);
}

/** A policy decision needs the complete catalog, including later releases on subsequent pages. */
export async function readCodexPolicyCatalog(
  request: (method: string, params: unknown) => Promise<unknown>,
) {
  const rows: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const value = await request('model/list', cursor ? { cursor } : {});
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const pageRows = policyRows(record);
    if (!Array.isArray(pageRows) || rows.length + pageRows.length > 512) return null;
    rows.push(...pageRows);
    const next = record.nextCursor;
    if (next == null) break;
    if (typeof next !== 'string' || !next || seen.has(next) || seen.size >= 64) return null;
    seen.add(next);
    cursor = next;
  } while (cursor);
  return decodeCodexPolicyCatalog({ data: rows });
}

/** Bounded policy catalog from the same model/list source; missing effort support stays unknown. */
export function decodeCodexPolicyCatalog(value: unknown): RuntimeExecutorConfiguration['catalog'] {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (!record || (record.nextCursor !== undefined && record.nextCursor !== null)) return null;
  const rows = policyRows(record);
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 512) return null;
  const schema = z.object({
    id: z.string().min(1).max(128),
    supportedReasoningEfforts: z
      .array(z.object({ reasoningEffort: z.string().min(1).max(24) }))
      .min(1)
      .max(16),
  });
  const models: { id: string; reasoningEfforts: string[] }[] = [];
  for (const row of rows) {
    const parsed = schema.safeParse(row);
    if (!parsed.success) return null;
    const efforts = parsed.data.supportedReasoningEfforts.map((entry) => entry.reasoningEffort);
    if (new Set(efforts).size !== efforts.length) return null;
    models.push({ id: parsed.data.id, reasoningEfforts: efforts.sort() });
  }
  if (new Set(models.map((model) => model.id)).size !== models.length) return null;
  models.sort((a, b) => a.id.localeCompare(b.id));
  return {
    source: 'runtime',
    revision: createHash('sha256').update(JSON.stringify(models)).digest('hex'),
    models,
  };
}

/** Short-lived adapter for the Codex app-server model catalog. */
export class CodexModelCatalog {
  private readonly cliModels: (cwd: string) => Promise<string[]>;

  public constructor(
    private readonly cwd: string,
    private readonly launch: Launch = launchCodexAppServer,
    private readonly timeoutMs = 5_000,
    cliModels?: (cwd: string) => Promise<string[]>,
    launchEnvironment?: NodeJS.ProcessEnv,
    private readonly allowCliFallback?: () => Promise<void>,
  ) {
    this.cliModels = cliModels ?? ((path) => readCliModels(path, launchEnvironment));
  }

  async list(): Promise<string[]> {
    const models = await this.appServerModels().catch(async () => {
      await this.allowCliFallback?.();
      return this.cliModels(this.cwd).catch(() => []);
    });
    return [...new Set(models)].sort((left, right) => left.localeCompare(right));
  }

  async roleModels() {
    const server = await this.launch({ profile: '', cwd: this.cwd });
    try {
      await this.withTimeout(
        server.rpc.request('initialize', {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: null,
        }),
      );
      const catalog = await this.withTimeout(
        readCodexPolicyCatalog((method, params) => server.rpc.request(method, params)),
      );
      if (!catalog) throw new Error('Model reasoning efforts unavailable');
      return catalog.models;
    } finally {
      server.close();
    }
  }

  private async appServerModels(): Promise<string[]> {
    const server = await this.launch({ profile: '', cwd: this.cwd });
    try {
      await this.withTimeout(
        server.rpc.request('initialize', {
          clientInfo: { name: 'gestalt-mobile', version: '0.1.0' },
          capabilities: null,
        }),
      );
      const models: string[] = [];
      const seen = new Set<string>();
      let cursor: string | null | undefined;
      do {
        const result = resultSchema.parse(
          await this.withTimeout(server.rpc.request('model/list', cursor ? { cursor } : {})),
        );
        const rows =
          'models' in result
            ? result.models
            : Array.isArray(result.data)
              ? result.data
              : result.data.models;
        models.push(...rows.map((row) => row.id));
        cursor = result.nextCursor;
        if (cursor && (seen.has(cursor) || seen.size >= 64))
          throw new Error('Invalid model catalog pagination');
        if (cursor) seen.add(cursor);
      } while (cursor);
      return models;
    } finally {
      server.close();
    }
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Codex model discovery timed out.')),
            this.timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
