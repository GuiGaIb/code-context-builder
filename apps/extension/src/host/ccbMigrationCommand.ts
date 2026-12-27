import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import {
  detectLegacyCodeContextDirs,
  hasLegacyCodeContextArtifacts,
  migrateCodeContextToCcb,
  type CcbDirMigrationAccess,
  type CcbDirMigrationResult,
} from '@ccb/core/ccbDirectoryMigration';
import {
  LEGACY_PRESETS_DIRECTORY,
  LEGACY_SNAPSHOTS_DIRECTORY,
} from '@ccb/core/config';
import {
  fileDirname,
  isGitInternalPath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import { MULTI_ROOT_SESSION_KEY } from '@ccb/core/multiRootPaths';
import { getBuilderSession } from '@ccb/node-core/BuilderSession';
import { pickWorkspaceFolder } from './activeSession';
import { emitPresetsChanged } from './vscodePresetStore';
import { joinWorkspaceRelPath, workspaceFolderKey } from './vscodeWorkspaceFs';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';

export const LEGACY_CODE_CONTEXT_DIR_DISMISSED_KEY =
  'codeContextBuilder.legacyCodeContextDirDismissedFolders';

const sessionLaterFolders = new Set<string>();

export function createVscodeCcbDirMigrationAccess(
  folder: vscode.WorkspaceFolder,
): CcbDirMigrationAccess {
  return {
    async listFiles(relDir: string): Promise<readonly string[]> {
      return listFilesRecursive(folder, relDir);
    },
    async exists(workspaceRelPath: string): Promise<boolean> {
      const relative = toWorkspaceRelative(workspaceRelPath);
      if (relative === undefined || relative === '') {
        return false;
      }
      try {
        await vscode.workspace.fs.stat(
          joinWorkspaceRelPath(folder.uri, relative),
        );
        return true;
      } catch (error) {
        if (isFileMissing(error)) {
          return false;
        }
        throw error;
      }
    },
    async copyFile(fromRelPath: string, toRelPath: string): Promise<void> {
      const from = safeRelPath(fromRelPath);
      const to = safeRelPath(toRelPath);
      const parentRel = fileDirname(to);
      if (parentRel !== '') {
        await ensureDirectoryTree(folder, parentRel);
      }
      const bytes = await vscode.workspace.fs.readFile(
        joinWorkspaceRelPath(folder.uri, from),
      );
      await vscode.workspace.fs.writeFile(
        joinWorkspaceRelPath(folder.uri, to),
        bytes instanceof Uint8Array ? bytes : Buffer.from(bytes),
      );
    },
    async deleteFile(workspaceRelPath: string): Promise<void> {
      const relative = safeRelPath(workspaceRelPath);
      try {
        await vscode.workspace.fs.delete(
          joinWorkspaceRelPath(folder.uri, relative),
          { useTrash: false },
        );
      } catch (error) {
        if (!isFileMissing(error)) {
          throw error;
        }
      }
    },
    async removeEmptyDir(relDir: string): Promise<void> {
      const relative = toWorkspaceRelative(relDir);
      if (relative === undefined || relative === '') {
        return;
      }
      const uri = joinWorkspaceRelPath(folder.uri, relative);
      try {
        const entries = await vscode.workspace.fs.readDirectory(uri);
        if (entries.length > 0) {
          return;
        }
        await vscode.workspace.fs.delete(uri, {
          recursive: false,
          useTrash: false,
        });
      } catch {
        // Best-effort cleanup after files were already moved.
      }
    },
    async hasMatchingFile(
      relDir: string,
      predicate: (workspaceRelPath: string) => boolean,
    ): Promise<boolean> {
      return hasMatchingFileRecursive(folder, relDir, predicate);
    },
  };
}

export async function detectLegacyCodeContextDirsForFolder(
  folder: vscode.WorkspaceFolder,
): Promise<{
  hasLegacyPresets: boolean;
  hasLegacySnapshots: boolean;
  presetCount: number;
  snapshotCount: number;
}> {
  return detectLegacyCodeContextDirs(createVscodeCcbDirMigrationAccess(folder));
}

export async function hasLegacyCodeContextDirsForFolder(
  folder: vscode.WorkspaceFolder,
): Promise<boolean> {
  return hasLegacyCodeContextArtifacts(
    createVscodeCcbDirMigrationAccess(folder),
  );
}

export async function migrateCodeContextDirCommand(
  explicitFolder?: vscode.WorkspaceFolder,
): Promise<CcbDirMigrationResult | undefined> {
  const folder =
    explicitFolder ??
    (await pickWorkspaceFolder(
      'Open a workspace folder before moving legacy .code-context files.',
    ));
  if (folder === undefined) {
    return undefined;
  }

  const access = createVscodeCcbDirMigrationAccess(folder);
  const detected = await detectLegacyCodeContextDirs(access);
  if (!detected.hasLegacyPresets && !detected.hasLegacySnapshots) {
    void vscode.window.showInformationMessage(
      `No legacy .code-context presets or snapshots were found in "${folder.name}".`,
    );
    return { moved: [], skipped: [], removedEmptyDirs: [] };
  }

  const result = await migrateCodeContextToCcb(access);
  invalidatePresetStores(folder);
  emitPresetsChanged();

  const movedPresets = result.moved.filter(
    (entry) => entry.kind === 'preset',
  ).length;
  const movedSnapshots = result.moved.filter(
    (entry) => entry.kind === 'snapshot',
  ).length;
  const summary = `Moved ${movedPresets} preset(s) and ${movedSnapshots} snapshot(s) to .ccb/.`;
  if (result.skipped.length > 0) {
    void vscode.window.showWarningMessage(
      `${summary} Skipped ${result.skipped.length} file(s) that already exist in .ccb/.`,
    );
  } else {
    void vscode.window.showInformationMessage(summary);
  }
  return result;
}

export async function offerLegacyCodeContextDirMigration(
  context: vscode.ExtensionContext,
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return;
  }
  if (userPinnedLegacyCodeContextDirs()) {
    return;
  }

  const dismissed = new Set(
    context.workspaceState.get<string[]>(
      LEGACY_CODE_CONTEXT_DIR_DISMISSED_KEY,
      [],
    ),
  );

  for (const folder of folders) {
    const key = workspaceFolderKey(folder.uri);
    if (dismissed.has(key) || sessionLaterFolders.has(key)) {
      continue;
    }
    const detected = await detectLegacyCodeContextDirsForFolder(folder);
    if (!detected.hasLegacyPresets && !detected.hasLegacySnapshots) {
      continue;
    }
    const choice = await vscode.window.showInformationMessage(
      `Code Context Builder found legacy files in "${folder.name}" (.code-context/). Move them to .ccb/?`,
      'Move to .ccb/',
      'Later',
      "Don't Ask Again",
    );
    if (choice === 'Move to .ccb/') {
      await migrateCodeContextDirCommand(folder);
    } else if (choice === 'Later') {
      sessionLaterFolders.add(key);
    } else if (choice === "Don't Ask Again") {
      dismissed.add(key);
      await context.workspaceState.update(
        LEGACY_CODE_CONTEXT_DIR_DISMISSED_KEY,
        [...dismissed],
      );
    }
  }
}

function userPinnedLegacyCodeContextDirs(): boolean {
  const config = vscode.workspace.getConfiguration('codeContextBuilder');
  const presets = config.inspect<string[]>('presets.directories');
  const snapshots = config.inspect<string>('snapshots.directory');
  const customPresets =
    presets?.workspaceFolderValue ??
    presets?.workspaceValue ??
    presets?.globalValue;
  const customSnapshots =
    snapshots?.workspaceFolderValue ??
    snapshots?.workspaceValue ??
    snapshots?.globalValue;

  const presetsPinned =
    Array.isArray(customPresets) &&
    customPresets.some(
      (entry) => toWorkspaceRelative(entry) === LEGACY_PRESETS_DIRECTORY,
    );
  const snapshotsPinned =
    typeof customSnapshots === 'string' &&
    toWorkspaceRelative(customSnapshots) === LEGACY_SNAPSHOTS_DIRECTORY;
  return presetsPinned || snapshotsPinned;
}

function invalidatePresetStores(folder: vscode.WorkspaceFolder): void {
  const session = getBuilderSession(workspaceFolderKey(folder.uri));
  session?.presetStore.invalidate();
  getBuilderSession(MULTI_ROOT_SESSION_KEY)?.presetStore.invalidate();
  const loaded = session?.presetStore;
  if (loaded !== undefined) {
    void loaded.load().then((result) => {
      ContextBuilderPanel.presetsChanged(folder, result.presets);
    });
  }
}

async function listFilesRecursive(
  folder: vscode.WorkspaceFolder,
  relDir: string,
): Promise<readonly string[]> {
  const normalized = toWorkspaceRelative(relDir);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return [];
  }
  const found: string[] = [];

  const walk = async (dirRel: string): Promise<void> => {
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(
        joinWorkspaceRelPath(folder.uri, dirRel),
      );
    } catch {
      return;
    }
    for (const [name, kind] of entries) {
      if ((kind & vscode.FileType.SymbolicLink) !== 0) {
        continue;
      }
      const childRel = `${dirRel}/${name}`;
      if ((kind & vscode.FileType.Directory) !== 0) {
        await walk(childRel);
        continue;
      }
      if ((kind & vscode.FileType.File) !== 0) {
        found.push(childRel);
      }
    }
  };

  await walk(normalized);
  return found;
}

async function hasMatchingFileRecursive(
  folder: vscode.WorkspaceFolder,
  relDir: string,
  predicate: (workspaceRelPath: string) => boolean,
): Promise<boolean> {
  const normalized = toWorkspaceRelative(relDir);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return false;
  }

  const walk = async (dirRel: string): Promise<boolean> => {
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(
        joinWorkspaceRelPath(folder.uri, dirRel),
      );
    } catch (error) {
      if (isFileMissing(error)) {
        return false;
      }
      throw error;
    }
    for (const [name, kind] of entries) {
      if ((kind & vscode.FileType.SymbolicLink) !== 0) {
        continue;
      }
      const childRel = `${dirRel}/${name}`;
      if ((kind & vscode.FileType.Directory) !== 0) {
        if (await walk(childRel)) {
          return true;
        }
        continue;
      }
      if ((kind & vscode.FileType.File) !== 0 && predicate(childRel)) {
        return true;
      }
    }
    return false;
  };

  return walk(normalized);
}

async function ensureDirectoryTree(
  folder: vscode.WorkspaceFolder,
  workspaceRelDir: string,
): Promise<void> {
  const parts = workspaceRelDir.split('/');
  let current = '';
  for (const part of parts) {
    current = current === '' ? part : `${current}/${part}`;
    try {
      await vscode.workspace.fs.createDirectory(
        joinWorkspaceRelPath(folder.uri, current),
      );
    } catch (error) {
      if (
        error instanceof vscode.FileSystemError &&
        error.code === 'FileExists'
      ) {
        continue;
      }
      throw error;
    }
  }
}

function safeRelPath(workspaceRelPath: string): string {
  const normalized = toWorkspaceRelative(workspaceRelPath);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    throw new Error(`Invalid migration path: ${workspaceRelPath}`);
  }
  return normalized;
}

function isFileMissing(error: unknown): boolean {
  if (
    error instanceof vscode.FileSystemError &&
    error.code === 'FileNotFound'
  ) {
    return true;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return code === 'FileNotFound' || code === 'ENOENT';
  }
  return false;
}
