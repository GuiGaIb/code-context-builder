import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import type { DiffBaseResult } from '@ccb/node-core/headlessBundler';
import { isGitInternalPath, toWorkspaceRelative } from '@ccb/core/paths';
import {
  allocateWorkspaceRootAliases,
  scanCompositeTree as scanMountedRoots,
  splitCompositeRelPath,
} from '@ccb/core/multiRootPaths';
import type {
  FsEntry,
  GitignoreEngine,
  ScanOptions,
  WorkspaceNode,
} from '@ccb/core/workspaceScanner';
import { readCompositeBlobAtRef } from './gitIntegration';
import {
  createVscodeWorkspaceFs,
  workspaceFolderKey,
  workspacePathFromUri,
  type VscodeWorkspaceAccess,
} from './vscodeWorkspaceFs';

/** One open workspace folder mounted under a single super-tree alias. */
export interface MountedWorkspaceRoot {
  alias: string;
  folderKey: string;
  folder: vscode.WorkspaceFolder;
  access: VscodeWorkspaceAccess;
}

export interface CompositeScan {
  tree: WorkspaceNode;
  engines: readonly { alias: string; gitignore: GitignoreEngine }[];
}

export interface ResolvedCompositePath {
  root: MountedWorkspaceRoot;
  innerRelPath: string;
  uri: vscode.Uri;
}

/**
 * Virtual super-tree over the open workspace folders.
 * Paths are `<alias>/<innerRelPath>`. Each folder keeps its own `.gitignore`.
 */
export class CompositeWorkspaceAccess implements VscodeWorkspaceAccess {
  readonly roots: readonly MountedWorkspaceRoot[];
  readonly byAlias: Map<string, MountedWorkspaceRoot>;
  readonly byFolderKey: Map<string, MountedWorkspaceRoot>;
  private readonly aliasSet: ReadonlySet<string>;

  constructor(roots: readonly MountedWorkspaceRoot[]) {
    this.roots = roots;
    this.byAlias = new Map(roots.map((root) => [root.alias, root]));
    this.byFolderKey = new Map(roots.map((root) => [root.folderKey, root]));
    this.aliasSet = new Set(roots.map((root) => root.alias));
  }

  knownAliases(): ReadonlySet<string> {
    return this.aliasSet;
  }

  innerRelPath(compositeRelPath: string): string | undefined {
    const split = splitCompositeRelPath(compositeRelPath, this.aliasSet);
    if (split === undefined || split.innerRelPath === '') {
      return undefined;
    }
    const relative = toWorkspaceRelative(split.innerRelPath);
    return relative === undefined || relative === '' ? undefined : relative;
  }

  resolveCompositePath(
    compositeRelPath: string,
  ): ResolvedCompositePath | undefined {
    const split = splitCompositeRelPath(compositeRelPath, this.aliasSet);
    if (split === undefined) {
      return undefined;
    }
    const root = this.byAlias.get(split.alias);
    if (root === undefined) {
      return undefined;
    }
    const relative = toWorkspaceRelative(split.innerRelPath);
    if (relative === undefined || isGitInternalPath(relative)) {
      return undefined;
    }
    return { root, innerRelPath: relative, uri: root.access.toUri(relative) };
  }

  /** `<alias>/<inner>` for a URI inside a mounted folder. `undefined` when the URI is outside. */
  toCompositeRelPath(uri: vscode.Uri): string | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder === undefined) {
      return undefined;
    }
    const root = this.byFolderKey.get(workspaceFolderKey(folder.uri));
    if (root === undefined) {
      return undefined;
    }
    const inner = workspacePathFromUri(root.folder, uri);
    if (inner === undefined || isGitInternalPath(inner)) {
      return undefined;
    }
    return inner === '' ? root.alias : `${root.alias}/${inner}`;
  }

  /** Scan each mounted folder on its own, then stitch the trees together. */
  scanCompositeTree(options?: ScanOptions): Promise<CompositeScan> {
    return scanMountedRoots(
      this.roots.map((root) => ({ alias: root.alias, access: root.access })),
      options,
    );
  }

  async readDirectory(workspaceRelDir: string): Promise<readonly FsEntry[]> {
    const relative = normalizeComposite(workspaceRelDir);
    if (relative === '') {
      return this.roots.map((root) => ({
        name: root.alias,
        kind: 'directory' as const,
      }));
    }
    const resolved = this.requirePath(relative);
    return resolved.root.access.readDirectory(resolved.innerRelPath);
  }

  async readText(workspaceRelPath: string): Promise<string> {
    const bytes = await this.readFileBytes(workspaceRelPath);
    return Buffer.from(bytes).toString('utf8');
  }

  async readFileBytes(workspaceRelPath: string): Promise<Uint8Array> {
    const resolved = this.requireFile(workspaceRelPath);
    return resolved.root.access.readFileBytes(resolved.innerRelPath);
  }

  async readFileSample(
    workspaceRelPath: string,
    maxBytes: number,
  ): Promise<Uint8Array> {
    const resolved = this.requireFile(workspaceRelPath);
    return resolved.root.access.readFileSample(resolved.innerRelPath, maxBytes);
  }

  async fileSize(workspaceRelPath: string): Promise<number> {
    const resolved = this.requireFile(workspaceRelPath);
    return resolved.root.access.fileSize(resolved.innerRelPath);
  }

  async showAtRef(
    ref: string,
    workspaceRelPath: string,
  ): Promise<DiffBaseResult> {
    const blob = await readCompositeBlobAtRef(
      this.byAlias,
      workspaceRelPath,
      ref,
    );
    return {
      available: blob.available,
      text: blob.text,
      ...(blob.notice !== undefined ? { notice: blob.notice } : {}),
    };
  }

  async readOutline(
    workspaceRelPath: string,
    rawText?: string,
  ): Promise<string | undefined> {
    const resolved = this.requireFile(workspaceRelPath);
    return resolved.root.access.readOutline(resolved.innerRelPath, rawText);
  }

  toUri(workspaceRelPath: string): vscode.Uri {
    const resolved = this.resolveCompositePath(workspaceRelPath);
    if (resolved === undefined) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    return resolved.uri;
  }

  private requireFile(workspaceRelPath: string): ResolvedCompositePath {
    const resolved = this.requirePath(workspaceRelPath);
    if (resolved.innerRelPath === '') {
      throw new Error(`File not found: ${workspaceRelPath}`);
    }
    return resolved;
  }

  private requirePath(workspaceRelPath: string): ResolvedCompositePath {
    const resolved = this.resolveCompositePath(workspaceRelPath);
    if (resolved === undefined) {
      throw new Error(`File not found: ${workspaceRelPath}`);
    }
    return resolved;
  }
}

/** Mount `vscode.workspace.workspaceFolders` in a stable alias order. */
export function mountWorkspaceFolders(
  folders: readonly vscode.WorkspaceFolder[],
): MountedWorkspaceRoot[] {
  const allocated = allocateWorkspaceRootAliases(
    folders.map((folder) => ({
      folderKey: workspaceFolderKey(folder.uri),
      rawName: folder.name,
    })),
  );
  return allocated.map((root, index) => {
    const folder = folders[index];
    if (folder === undefined) {
      throw new Error(`Missing workspace folder for alias "${root.alias}".`);
    }
    return {
      alias: root.alias,
      folderKey: root.folderKey,
      folder,
      access: createVscodeWorkspaceFs(folder),
    };
  });
}

function normalizeComposite(workspaceRelPath: string): string {
  return workspaceRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}
