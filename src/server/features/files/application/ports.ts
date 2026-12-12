/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { FilePreview } from '../../../../shared/contracts/file-preview.js';
import type { Readable } from 'node:stream';
import type {
  ListWorkspaceDirectory,
  WorkspaceDirectoryResult,
} from '../domain/workspace-directory.js';

export type FileConflict = 'reject' | 'replace' | 'keep-both';
export type FileMutationResult =
  | {
      kind: 'available';
      path: string;
      source: string;
      entryKind: 'file' | 'directory';
      conflict: FileConflict;
    }
  | { kind: 'conflict'; replaceAllowed: boolean }
  | {
      kind:
        | 'missing'
        | 'protected'
        | 'symlink'
        | 'invalid-destination'
        | 'source-inside-destination'
        | 'same-parent'
        | 'replace-unsupported'
        | 'unreadable';
    };
export type CopyMoveInput = Readonly<{
  newName?: string;
  source: string;
  destinationDirectory: string;
  conflict: FileConflict;
}>;
export type UploadInput = Readonly<{
  directory: string;
  filename: string;
  conflict: FileConflict;
  content: Buffer;
}>;
export type DeleteInput = Readonly<{ path: string; recursive: true }>;
export type CreateDirectoryInput = Readonly<{ directory: string; name: string }>;

export type FilePreviewResult =
  | { kind: 'available'; preview: FilePreview }
  | { kind: 'missing' | 'unreadable' | 'unsupported' | 'too-large' };

export type FileContent = Readonly<{
  path: string;
  size: number;
  read(range?: { start: number; end: number }): Readable;
  close(): Promise<void>;
}>;
export type FileContentResult =
  { kind: 'available'; file: FileContent } | { kind: 'missing' | 'unreadable' | 'unsupported' };

/** Boundary for listing one already-authorized workspace directory. */
export interface WorkspaceFileSource {
  list(workspaceRoot: string, input: ListWorkspaceDirectory): Promise<WorkspaceDirectoryResult>;
  exists?(workspaceRoot: string, path: string): Promise<boolean>;
  read?(workspaceRoot: string, path: string): Promise<FilePreviewResult>;
  openContent?(workspaceRoot: string, path: string): Promise<FileContentResult>;
  copy?(workspaceRoot: string, input: CopyMoveInput): Promise<FileMutationResult>;
  move?(workspaceRoot: string, input: CopyMoveInput): Promise<FileMutationResult>;
  upload?(workspaceRoot: string, input: UploadInput): Promise<FileMutationResult>;
  createDirectory?(workspaceRoot: string, input: CreateDirectoryInput): Promise<FileMutationResult>;
  delete?(workspaceRoot: string, input: DeleteInput): Promise<FileMutationResult>;
}
