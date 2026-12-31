/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { isForgetCleanupFolder } from '../../../shared/contracts/session-forget.js';
import { cleanupFolderPreview } from './cleanup-folder-feedback.js';
import type { NotificationDetails } from './toast-queue.js';

const relayMessages = {
  INVALID_SIGNING_COMMAND:
    'Use /sign on, /sign off, /sign inherit or /sign followed by a full public fingerprint.',
  SIGNING_KEY_REQUIRED:
    'Set a default fingerprint in Git and GPG or use /sign with a full public fingerprint.',
  GIT_IDENTITY_REQUIRED: 'Set your Git name and email in Git and GPG first.',
  GIT_SETTINGS_UNAVAILABLE:
    'Could not load or update Git settings. Check the session and try again.',
  INDEPENDENT_SESSION_DENIED:
    'An independent session is not permitted by current host or provider policy. Wait for usage to reset; the original session remains pinned.',
  ACCOUNT_UNAVAILABLE:
    'Accounts could not be refreshed. Check the connection and the trusted host, then retry.',
  ACCOUNT_OPERATION_FAILED:
    'The account action could not be completed. Refresh accounts and check the trusted host before retrying.',
  ACCOUNT_OUTCOME_UNKNOWN:
    'The account action outcome is unknown. Refresh accounts and check the trusted host before retrying.',
  AUTH_CANCELLED: 'Sign-in was cancelled. Refresh accounts to verify the current state.',
  AUTH_FAILED: 'Sign-in failed. Check the trusted host and try again.',
  ISOLATION_UNPROVEN:
    'Managed accounts require verified native isolation. Ask the host operator to check admission.',
  GOAL_SETTING_UNAVAILABLE:
    'Could not load or save goal supervision. Reopen Configuration to retry.',
  PREVIEW_BUSY: 'Stop the preview in the other session first.',
  PREVIEW_LIMIT: 'Too many preview authorizations. Try again later.',
  PREVIEW_SESSION_INACTIVE: 'Open an active chat session first.',
  PREVIEW_OPEN_FAILED: 'Could not open the preview. Try again.',
  PREVIEW_POPUP_BLOCKED: 'Allow pop-ups for Gestalt and open the preview again.',
  PREVIEW_STOP_FAILED: 'Could not stop the preview. Try again.',
  PREVIEW_UNAVAILABLE: 'Ask the Mobile host operator to check web preview configuration.',
  IMPECCABLE_UNAVAILABLE: 'Impeccable is unavailable in this chat.',
  IMPECCABLE_ACTION_UNKNOWN: 'Type /impeccable to choose a design action.',
  SESSION_WORKSPACE_BUSY:
    'A session is already running in this workspace. Open it or stop it first.',
  SESSION_WORKSPACE_CLEANING: 'This workspace is being forgotten. Retry when cleanup finishes.',
  SESSION_NESTED_WORKSPACE: 'Forget the session inside this temporary directory first, then retry.',
  FILE_PREVIEW_NOT_FOUND: 'This file or folder no longer exists. Check the path and try again.',
  FILE_PREVIEW_UNREADABLE:
    'This path could not be read. It must be inside the workspace and accessible without symbolic links.',
  FILE_PREVIEW_UNSUPPORTED: 'This item cannot be previewed or downloaded.',
  FILE_PLAYBACK_FAILED: 'This media could not be played. Try downloading the original file.',
  FILE_DOWNLOAD_FAILED:
    'The file could not be downloaded. Check that it is still available and try again.',
  FILE_PREVIEW_IMAGE_INVALID:
    'This image could not be decoded. Check that the file is complete and try again.',
  FILE_PREVIEW_TOO_LARGE:
    'This file is too large to preview. The limit is 10 MiB for PNG and JPEG images and 1 MiB for text.',
  INVALID_FILE_PREVIEW: 'This file reference is invalid. Check its path and try again.',

  RELAY_UNAVAILABLE: 'The relay is unavailable. Check the connection and try again.',
  HOST_STATUS_READ_FAILED:
    'Host readings could not be refreshed. Retrying while Configuration is open.',
  STARTUP_SETTINGS_UNAVAILABLE: 'Startup settings could not be loaded. Try reloading them.',
  INVALID_WORKSPACE_ROOT:
    'Enter an absolute directory path the relay can read, then try saving again.',
  STARTUP_SETTINGS_SAVE_FAILED: 'The workspace default could not be saved. Try again.',
  HTTP_PROXY_UNAVAILABLE: 'HTTP proxy settings could not be loaded. Try reloading them.',
  INVALID_HTTP_PROXY: 'Enter an absolute HTTP or HTTPS proxy URL, then try saving again.',
  HTTP_PROXY_SAVE_FAILED: 'The HTTP proxy change could not be saved. Try again.',
  DATA_DIRECTORY_COPY_FAILED:
    'The data directory could not be copied. Check clipboard access or select the path to copy it.',
  SESSION_HISTORY_UNAVAILABLE:
    'Session history is unavailable. Check the relay connection and try opening the session again.',
  SESSION_HISTORY_READ_FAILED:
    'Session history could not be loaded from its provider. Try again shortly; reopen the session if this persists.',
  SESSION_WRITER_BUSY:
    'This thread is active in another Codex client. Release it there, then retry sending here.',
  SESSION_WORKSPACE_LOCKED:
    'An Org-plan supervisor reserves this workspace. Open its session to continue, or close it to release the reservation.',
  SESSION_WORKSPACE_UNAVAILABLE:
    'This session workspace is unavailable. Your message remains in the conversation for copying; restore workspace access before sending again.',
  SESSION_RUNTIME_DEPENDENCY_FAILED:
    'A required Codex runtime dependency is unavailable. Check Codex, then retry.',
  CODEX_PROTOCOL_INCOMPATIBLE:
    'The installed Codex runtime is incompatible with this relay. Update Codex before retrying.',
  SESSION_ROLLOUT_MISSING: 'This stored thread is no longer available.',
  SESSION_RUNTIME_UNAVAILABLE: 'The Codex runtime is unavailable. Retry shortly.',
  SESSION_START_FAILED: 'The session could not be started. Try again.',
  SESSION_REPLACEMENT_CHANGED: 'The running session changed. Review the workspace and try again.',
  SESSION_REPLACEMENT_BUSY:
    'The running session is busy or needs attention. Let the work finish or resolve requests, then try again.',
  SESSION_REPLACEMENT_UNAVAILABLE: 'The provider runtime is unavailable for session replacement.',
  SESSION_HANDOFF_FAILED:
    'The handoff could not be prepared. The previous session and its history are still available.',
  CODEX_MODEL_UNAVAILABLE:
    'The selected Codex model is unavailable. Choose an available model in New session settings and retry.',
  CODEX_EXECUTOR_MODEL_UNAVAILABLE:
    'The executor model is unavailable. Choose an available executor model in New session settings and retry.',
  WORKSPACE_NOT_FOUND:
    'The selected workspace is no longer available. Select an existing workspace and retry.',
  PROFILE_NOT_FOUND:
    'The selected launcher profile is unavailable. Refresh New session settings and retry.',
  LLM_RUNTIME_UNAVAILABLE:
    'The selected provider runtime is unavailable. Check the provider installation and authentication, then retry.',
  ORG_EXECUTOR_PROFILE_UNAVAILABLE:
    'The Org-plan executor profile could not be read. Restore the installed Gestalt agent profile and try again.',
  ORG_EXECUTOR_PROFILE_INVALID:
    'The Org-plan executor profile has invalid model settings. Repair the installed profile and try again.',
  SESSION_CLOSE_FAILED: 'The session could not be closed. Try again.',
  SESSION_FORGET_FAILED:
    'The session could not be forgotten. It remains in Sessions; try Forget again.',
  SESSION_FORGET_RECOVERY_UNAVAILABLE:
    'The cleanup operation changed. Refresh Sessions to see the available actions.',
  SESSION_RELEASE_UNCONFIRMED:
    'Session work could not be stopped. The session is retained; try Forget again.',
  SESSION_CLEANUP_FAILED:
    'Temporary files could not be removed. The session is retained; try Forget again.',
  SESSION_COPY_FAILED:
    'The CLI resume command could not be copied. Check clipboard access and try again.',
  SESSION_DEFAULTS_READ_FAILED:
    'Saved session defaults could not be loaded. Using built-in defaults; check the configuration file and reload.',
  SESSION_DEFAULTS_SAVE_FAILED: 'Session defaults could not be saved. Try again.',
  SESSION_MODELS_READ_FAILED:
    'Models could not be loaded for this provider. Use Refresh models to try again.',
  SESSION_REFRESH_FAILED: 'Sessions could not be refreshed. Try again.',
  MESSAGE_SEND_FAILED: 'The message was not sent. Your draft is preserved.',
  GIT_SUMMARY_FAILED: 'Repository status could not be loaded. Select it again to retry.',
  GIT_PULL_FAILED: 'The branch could not be refreshed. Resolve any Git conflicts and try again.',
  GIT_CHECKOUT_FAILED: 'The branch could not be selected. Refresh Git status and try again.',
  GIT_PUSH_FAILED: 'The push failed. Refresh Git status and resolve remote divergence first.',
  GIT_CLONE_FAILED: 'Clone failed.',
  WORKSPACE_FILES_READ_FAILED: 'Files could not be read. Try again.',
  WORKSPACE_FILES_UPLOAD_FAILED: 'The file could not be uploaded. Try dropping it again.',
  WORKSPACE_FOLDER_CREATE_FAILED: 'The folder could not be created. Check the name and try again.',
  WORKSPACE_FOLDER_EXISTS: 'An item with that name already exists. Choose a different folder name.',
  QUIT_FAILED: 'Gestalt Mobile could not quit cleanly. Try again or stop it from the terminal.',
  TMP_CLEANUP_UNAVAILABLE: 'Temporary files could not be checked. Try Clean TMP again.',
  UPGRADE_FAILED:
    'Gestalt could not complete the upgrade and reconnect. Check update-restart.log and reload when Mobile is ready.',
  UPGRADE_UNAVAILABLE: 'Start Mobile with gestalt mobile to enable upgrades.',
  DEBUG_CONTEXT_FAILED: 'Session diagnostics could not be read. Reopen DEBUG to try again.',
  DEBUG_ATTENTION_CHANGED: 'This blocker is no longer active. Refresh the session and try again.',
  DEBUG_CONTEXT_INVALID: 'Select a valid blocker to debug.',
  DEBUG_START_FAILED:
    'Self DEBUG could not start. Check Sessions for a saved debug session before trying again.',
  DEBUG_TRACE_FAILED:
    'The diagnostic trace could not be opened. Check that the saved JSON file is still available.',
  DEBUG_CONFIRMATION_EXPIRED:
    'The debug confirmation expired. Reopen DEBUG to confirm current session details.',
  DEBUG_SOURCE_CHANGED:
    'The source session changed. Reopen DEBUG to confirm current session details.',
} as const;

export type RelayFeedbackCode = keyof typeof relayMessages;

export function relayFeedback(
  error: unknown,
  fallbackCode: RelayFeedbackCode,
): { code: RelayFeedbackCode; message: string; retryable: boolean; history?: NotificationDetails } {
  const candidate = error instanceof Error ? error.message : '';
  const problemCode =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '';
  const code = Object.hasOwn(relayMessages, problemCode)
    ? (problemCode as RelayFeedbackCode)
    : Object.hasOwn(relayMessages, candidate)
      ? (candidate as RelayFeedbackCode)
      : fallbackCode;
  const retryable =
    typeof error === 'object' && error !== null && 'retryable' in error
      ? error.retryable === true
      : true;
  let message =
    fallbackCode === 'SESSION_START_FAILED' && code === 'SESSION_WORKSPACE_UNAVAILABLE'
      ? 'The selected workspace is busy or its temporary ownership could not be confirmed. Retry shortly; if this persists, use Self DEBUG to inspect workspace ownership.'
      : relayMessages[code];
  if (code === 'SESSION_CLEANUP_FAILED' && typeof error === 'object' && error !== null) {
    const workspace =
      'workspaceName' in error &&
      typeof error.workspaceName === 'string' &&
      error.workspaceName.length > 0 &&
      error.workspaceName.length <= 255 &&
      !/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(error.workspaceName)
        ? ` in “${error.workspaceName}”`
        : '';
    const folders =
      'cleanupFolders' in error && Array.isArray(error.cleanupFolders)
        ? error.cleanupFolders.filter(isForgetCleanupFolder)
        : [];
    message = `Temporary files could not be removed${workspace}. The session is retained. Try Forget again.`;
    if (folders.length) {
      const details = folders.map((folder) => `“${folder}”${workspace}`);
      return {
        code,
        message: `Could not finish cleaning ${cleanupFolderPreview(details)}. The session is retained. Try Forget again.`,
        retryable,
        history: { message, details },
      };
    }
  }
  return { code, message, retryable };
}
