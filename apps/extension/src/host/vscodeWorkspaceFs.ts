import { Buffer } from 'node:buffer';
import { open } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { DiffBaseResult } from '@ccb/node-core/headlessBundler';
import {
  areSameWorkspaceUriParts,
  normalizeWorkspaceUriPath,
  toWorkspaceRelative,
  workspaceUriKey,
} from '@ccb/core/paths';
import { readBlobAtRef } from './gitIntegration';
import { extractFileOutline } from './symbolOutline';
import type { FsEntry, WorkspaceFs } from '@ccb/core/workspaceScanner';

/** `vscode.workspace.fs` adapter. Paths that contain `..` are rejected. */
export interface VscodeWorkspaceAccess extends WorkspaceFs {
  readFileBytes(workspaceRelPath: string): Promise<Uint8Array>;
  /** Read at most `maxBytes` from the start of the file. */
  readFileSample(
    workspaceRelPath: string,
    maxBytes: number,
  ): Promise<Uint8Array>;
  fileSize(workspaceRelPath: string): Promise<number>;
  /** Blob at `ref`. `available` is false when the folder is not a Git repository. Never spawns `git`. */
  showAtRef(ref: string, workspaceRelPath: string): Promise<DiffBaseResult>;
  /** Structural symbol outline for `mode: 'outline'`. */
  readOutline(
    workspaceRelPath: string,
    rawText?: string,
  ): Promise<string | undefined>;
  toUri(workspaceRelPath: string): vscode.Uri;
  /**
   * Folder-relative path when `workspaceRelPath` is a multi-root `<alias>/<inner>` path.
   * Single-folder access leaves this unset.
   */
  innerRelPath?(workspaceRelPath: string): string | undefined;
}

/** Join a workspace-relative path. `..` is rejected rather than resolved by `Uri.joinPath`. */
export function joinWorkspaceRelPath(
  base: vscode.Uri,
  relPath: string,
): vscode.Uri {
  const relative = toWorkspaceRelative(relPath);
  if (relative === undefined) {
    throw new Error(`Path escapes the workspace: ${relPath}`);
  }
  return relative === ''
    ? base
    : vscode.Uri.joinPath(base, ...relative.split('/'));
}

export function workspaceUriForRelPath(
  folder: vscode.WorkspaceFolder,
  workspaceRelPath: string,
): vscode.Uri {
  const relative = toWorkspaceRelative(workspaceRelPath);
  if (relative === undefined) {
    throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
  }
  const uri = joinWorkspaceRelPath(folder.uri, relative);
  if (workspacePathFromUri(folder, uri) !== relative) {
    throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
  }
  return uri;
}

export function createVscodeWorkspaceFs(
  folder: vscode.WorkspaceFolder,
): VscodeWorkspaceAccess {
  const toUri = (workspaceRelPath: string): vscode.Uri =>
    workspaceUriForRelPath(folder, workspaceRelPath);

  return {
    async readDirectory(workspaceRelDir: string): Promise<readonly FsEntry[]> {
      const entries = await vscode.workspace.fs.readDirectory(
        toUri(workspaceRelDir),
      );
      return entries.map(([name, fileType]) => ({
        name,
        kind: fileKind(fileType),
      }));
    },
    async readText(workspaceRelPath: string): Promise<string> {
      const bytes = await vscode.workspace.fs.readFile(toUri(workspaceRelPath));
      return Buffer.from(bytes).toString('utf8');
    },
    async readFileBytes(workspaceRelPath: string): Promise<Uint8Array> {
      return vscode.workspace.fs.readFile(toUri(workspaceRelPath));
    },
    async readFileSample(
      workspaceRelPath: string,
      maxBytes: number,
    ): Promise<Uint8Array> {
      const uri = toUri(workspaceRelPath);
      const count =
        Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
      if (count === 0) {
        return new Uint8Array();
      }
      if (folder.uri.scheme === 'file') {
        const handle = await open(uri.fsPath, 'r');
        try {
          const buffer = Buffer.alloc(count);
          const { bytesRead } = await handle.read(buffer, 0, count, 0);
          return buffer.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
      }
      const bytes = await vscode.workspace.fs.readFile(uri);
      return bytes.subarray(0, count);
    },
    async fileSize(workspaceRelPath: string): Promise<number> {
      const stat = await vscode.workspace.fs.stat(toUri(workspaceRelPath));
      return stat.size;
    },
    async showAtRef(
      ref: string,
      workspaceRelPath: string,
    ): Promise<DiffBaseResult> {
      return readBlobAtRef(folder, ref, workspaceRelPath);
    },
    async readOutline(
      workspaceRelPath: string,
      rawText?: string,
    ): Promise<string | undefined> {
      const uri = toUri(workspaceRelPath);
      const text =
        rawText ??
        Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      return extractFileOutline(uri, text);
    },
    toUri,
  };
}

export function workspaceFolderKey(uri: vscode.Uri): string {
  return workspaceUriKey(uri);
}

export function areSameWorkspaceFolders(
  left: vscode.Uri,
  right: vscode.Uri,
): boolean {
  return areSameWorkspaceUriParts(left, right);
}

/**
 * POSIX path of `uri` relative to `folder`.
 * `""` is the folder itself. `undefined` means `uri` is outside that folder.
 */
export function workspacePathFromUri(
  folder: vscode.WorkspaceFolder,
  uri: vscode.Uri,
): string | undefined {
  if (
    uri.scheme.toLowerCase() !== folder.uri.scheme.toLowerCase() ||
    uri.authority.toLowerCase() !== folder.uri.authority.toLowerCase()
  ) {
    return undefined;
  }
  const rootPath = stripTrailingSlash(folder.uri.path);
  const targetPath = stripTrailingSlash(uri.path);
  const rootKey = driveKey(rootPath);
  const targetKey = driveKey(targetPath);
  if (targetKey === rootKey) {
    return '';
  }
  if (!targetKey.startsWith(`${rootKey}/`)) {
    return undefined;
  }
  return toWorkspaceRelative(targetPath.slice(rootPath.length + 1));
}

/**
 * True when the two URIs are the same resource, or one is nested inside the other.
 * Drive letters are compared case-insensitively. Used to match a workspace folder
 * to a Git repository root without spawning Git.
 */
export function urisOverlap(left: vscode.Uri, right: vscode.Uri): boolean {
  return uriIsInside(left, right) || uriIsInside(right, left);
}

function uriIsInside(parent: vscode.Uri, child: vscode.Uri): boolean {
  if (
    parent.scheme.toLowerCase() !== child.scheme.toLowerCase() ||
    parent.authority.toLowerCase() !== child.authority.toLowerCase()
  ) {
    return false;
  }
  const parentKey = driveKey(stripTrailingSlash(parent.path));
  const childKey = driveKey(stripTrailingSlash(child.path));
  return childKey === parentKey || childKey.startsWith(`${parentKey}/`);
}

function fileKind(fileType: vscode.FileType): FsEntry['kind'] {
  if ((fileType & vscode.FileType.SymbolicLink) !== 0) {
    return 'symlink';
  }
  if ((fileType & vscode.FileType.Directory) !== 0) {
    return 'directory';
  }
  return 'file';
}

function stripTrailingSlash(uriPath: string): string {
  return uriPath.length > 1 ? uriPath.replace(/\/+$/g, '') : uriPath;
}

/** Compare Windows drive letters without changing the rest of the path. */
function driveKey(uriPath: string): string {
  return normalizeWorkspaceUriPath(uriPath);
}
