/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  RelaySession,
  type RelaySessionSnapshot,
  type EffectiveSkillSelection,
} from '../model/relay-session.js';
import type { ProfileCatalog, WorkspaceCatalog } from '../../catalog/application/ports.js';
import type { ModelCatalog } from '../../catalog/application/ports.js';
import { DEFAULT_SESSION_MODEL, type StartSessionSettings } from '../application/start-settings.js';
import type { SkillCatalog, SkillProfileStore } from '../../skills/application/ports.js';
import type { SkillProfile } from '../../skills/model/skill-profile.js';
import type { LlmProvider } from '../../../../shared/contracts/llm-provider.js';
import { defaultProviderModel } from '../../../../shared/contracts/session-defaults.js';
import { resolveSessionSkillSelection } from '../application/resolve-session-skills.js';
import { parseSessionAccount, type SessionAccount } from '../model/account-binding.js';
import type { IndependentSession } from '../../../../shared/contracts/session-account-choice.js';

export async function startSession(
  input: {
    workspaceId: string;
    profile: string;
    skillProfile?: string;
    mandatorySkillsOnly?: true;
    replaceSessionId?: string;
    selection?: { accountRef: string };
    independent?: IndependentSession;
  } & StartSessionSettings,
  deps: {
    createId(): string;
    /** Private host adapter: atomically resolves and reserves against default changes. */
    accounts?: {
      create(input: {
        sessionId: string;
        workspaceId: string;
        workspacePath: string;
        provider: LlmProvider;
        selection?: { accountRef: string };
      }): Promise<SessionAccount>;
      /** Separate capability: older ordinary adapters must never silently ignore consent metadata. */
      createIndependent?(input: {
        sessionId: string;
        workspaceId: string;
        workspacePath: string;
        provider: LlmProvider;
        selection: { accountRef: string };
        independent: IndependentSession;
      }): Promise<SessionAccount>;
    };
    now(): string;
    reserveAccount?(id: string, account: SessionAccount): void;
    save(session: RelaySessionSnapshot): void;
    publish?(session: RelaySessionSnapshot): Promise<void>;
    workspaces: Pick<WorkspaceCatalog, 'resolve'>;
    profiles: Pick<ProfileCatalog, 'require'>;
    models?: Pick<ModelCatalog, 'list'>;
    /** Explicit session setup may resolve a provider catalog that passive bootstrap cannot start. */
    sessionModels?: Pick<ModelCatalog, 'list'>;
    catalogsForSession?(session: RelaySessionSnapshot): {
      models: Pick<ModelCatalog, 'list'>;
      skillCatalog(provider: LlmProvider, profile: string): Pick<SkillCatalog, 'list'>;
    };
    gitBranch?(workspacePath: string): Promise<string | null>;
    skillProfiles: Pick<SkillProfileStore, 'readGlobalProfile' | 'readWorkspaceDefault'>;
    skillCatalog(provider: LlmProvider, profile: string): Pick<SkillCatalog, 'list'>;
    defaultSkillProfile?: SkillProfile;
    /** Internal independent sessions may inherit an existing immutable selection. */
    inheritedSkillSelection?: EffectiveSkillSelection;
    replace?(sourceId: string, successor: RelaySessionSnapshot): Promise<SessionHandoff>;
    deliverHandoff?(session: RelaySessionSnapshot, handoff: SessionHandoff): Promise<boolean>;
    activate?(
      session: RelaySessionSnapshot,
      settings: StartSessionSettings,
    ): Promise<RelaySessionSnapshot>;
  },
): Promise<RelaySessionSnapshot & { pendingHandoffFile?: string }> {
  if (
    input.independent &&
    (!input.selection || input.replaceSessionId || !deps.accounts?.createIndependent)
  )
    throw new Error('INDEPENDENT_SESSION_DENIED');
  const [workspace] = await Promise.all([
    deps.workspaces.resolve(input.workspaceId),
    ...(input.provider === 'codex' ? [deps.profiles.require(input.profile)] : []),
  ]);
  const id = deps.createId();
  // Resolve once, before catalogs or any runtime preparation can launch a process.
  if (input.selection && input.provider !== 'codex') throw new Error('ACCOUNT_UNAVAILABLE');
  if (input.selection && !deps.accounts) throw new Error('MANAGED_UNSUPPORTED');
  const account = parseSessionAccount(
    input.independent
      ? await deps.accounts!.createIndependent!({
          sessionId: id,
          workspaceId: workspace.id,
          workspacePath: workspace.realPath,
          provider: input.provider,
          selection: input.selection!,
          independent: input.independent,
        })
      : deps.accounts
        ? await deps.accounts.create({
            sessionId: id,
            workspaceId: workspace.id,
            workspacePath: workspace.realPath,
            provider: input.provider,
            ...(input.selection === undefined ? {} : { selection: input.selection }),
          })
        : { mode: 'legacy' },
  );
  if (
    input.selection &&
    (account.mode === 'legacy' ||
      (account.mode === 'local' ? account.accountRef : account.binding.accountRef) !==
        input.selection.accountRef)
  )
    throw new Error('BINDING_INVALID');
  if (account.mode === 'managed' && account.binding.sessionRef !== id)
    throw new Error('BINDING_INVALID');
  // This durable reservation also covers catalog adapters which allocate an app-server.
  // Failed publication cannot erase a managed marker or retarget this session ID.
  if (account.mode !== 'legacy' && !deps.reserveAccount)
    throw new Error('BINDING_PERSISTENCE_UNAVAILABLE');
  deps.reserveAccount?.(id, account);
  const sandbox = account.mode === 'managed' ? (input.sandbox ?? 'workspace-write') : input.sandbox;
  const catalogSession = RelaySession.create({
    id,
    account,
    workspaceId: workspace.id,
    workspacePath: workspace.realPath,
    provider: input.provider,
    profile: input.profile,
    sandbox,
    approvalPolicy: input.approvalPolicy,
    effectiveSkillSelection: { skills: [] },
    now: deps.now(),
  }).snapshot;
  if (account.mode !== 'legacy' && !deps.catalogsForSession) throw new Error('MANAGED_UNSUPPORTED');
  const catalogs = account.mode !== 'legacy' ? deps.catalogsForSession!(catalogSession) : undefined;
  let model = input.model;
  const modelCatalog = catalogs?.models ?? deps.sessionModels ?? deps.models;
  if (modelCatalog) {
    const models = await modelCatalog.list(input.provider);
    model ??= defaultProviderModel(input.provider, models);
    if (!models.includes(model)) throw new Error('CODEX_MODEL_UNAVAILABLE');
    if (input.provider === 'codex' && input.executorModel && !models.includes(input.executorModel))
      throw new Error('CODEX_EXECUTOR_MODEL_UNAVAILABLE');
  } else {
    model ??= DEFAULT_SESSION_MODEL;
  }
  const effectiveSkillSelection =
    deps.inheritedSkillSelection ??
    (await resolveSessionSkillSelection(
      { ...input, workspacePath: workspace.realPath },
      catalogs ? { ...deps, skillCatalog: catalogs.skillCatalog } : deps,
    ));
  const branch = await deps.gitBranch?.(workspace.realPath);
  const session = RelaySession.create({
    id,
    account,
    workspaceId: workspace.id,
    workspacePath: workspace.realPath,
    provider: input.provider,
    profile: input.profile,
    model,
    ...(input.provider === 'codex' &&
    (input.reasoningEffort || input.executorModel || input.executorReasoningEffort)
      ? {
          modelSettings: {
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            ...(input.executorModel ? { executorModel: input.executorModel } : {}),
            ...(input.executorReasoningEffort
              ? { executorReasoningEffort: input.executorReasoningEffort }
              : {}),
          },
        }
      : {}),
    ...(branch ? { branch } : {}),
    sandbox,
    approvalPolicy: input.approvalPolicy,
    effectiveSkillSelection,
    now: deps.now(),
  }).snapshot;
  let handoff: SessionHandoff | undefined;
  if (input.replaceSessionId) {
    if (!deps.replace || !deps.activate || !deps.deliverHandoff)
      throw new Error('SESSION_REPLACEMENT_UNAVAILABLE');
    handoff = await deps.replace(input.replaceSessionId, session);
  } else if (deps.publish) await deps.publish(session);
  else deps.save(session);
  const active = deps.activate
    ? await deps.activate(session, { provider: session.provider })
    : session;
  if (deps.activate) deps.save(active);
  if (!handoff || (await deps.deliverHandoff!(active, handoff))) return active;
  return { ...active, pendingHandoffFile: handoff.file };
}

export type SessionHandoff = { summary: string; file: string };
