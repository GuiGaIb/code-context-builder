import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import {
  DEFAULT_PRESETS_DIRECTORY,
  LEGACY_PRESETS_DIRECTORY,
} from '@ccb/core/config';
import {
  fileDirname,
  isGitInternalPath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import type { LegacyMigrationAccess } from '@ccb/core/presetMigration';
import { YAML_PRESET_EXTENSION } from '@ccb/core/yamlPreset';
import { readExtensionConfig } from './extensionConfig';
import {
  PresetStore,
  SHARED_PRESETS_PATH,
  type PresetMemento,
  type SharedPresetFiles,
} from '@ccb/core/presetStore';
import {
  joinWorkspaceRelPath,
  workspacePathFromUri,
} from './vscodeWorkspaceFs';

/** Local presets in workspace state and shared `*.ctx.yaml` presets in the workspace folder. */
const presetChangeListeners = new Set<() => void>();

export function onDidChangePresets(listener: () => void): vscode.Disposable {
  presetChangeListeners.add(listener);
  return {
    dispose: () => {
      presetChangeListeners.delete(listener);
    },
  };
}

export function emitPresetsChanged(): void {
  for (const listener of presetChangeListeners) {
    listener();
  }
}

export function createFolderPresetStore(
  state: vscode.Memento,
  folder: vscode.WorkspaceFolder,
): PresetStore {
  return new PresetStore(
    workspaceMemento(state),
    sharedYamlPresetFiles(folder),
    {
      defaultDir: () =>
        readExtensionConfig().presets.directories[0] ??
        DEFAULT_PRESETS_DIRECTORY,
    },
  );
}

export function createLegacyMigrationAccess(
  folder: vscode.WorkspaceFolder,
): LegacyMigrationAccess {
  const legacyUri = uriForRelPath(folder, SHARED_PRESETS_PATH);
  const sharedFiles = sharedYamlPresetFiles(folder);
  return {
    async readLegacyJson(): Promise<string | undefined> {
      return readOptionalText(legacyUri);
    },
    listExistingYamlPaths(): Promise<readonly string[]> {
      return sharedFiles.listFiles();
    },
    writeYamlFile(workspaceRelPath: string, text: string): Promise<void> {
      return sharedFiles.writeText(workspaceRelPath, text);
    },
    async deleteLegacyJson(): Promise<void> {
      await deleteOptionalFile(legacyUri);
    },
  };
}

export async function hasLegacyJsonPresetsFile(
  folder: vscode.WorkspaceFolder,
): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uriForRelPath(folder, SHARED_PRESETS_PATH));
    return true;
  } catch (error) {
    if (isFileMissing(error)) {
      return false;
    }
    return false;
  }
}

function workspaceMemento(state: vscode.Memento): PresetMemento {
  return {
    get: (key) => state.get(key),
    update: (key, value) => state.update(key, value),
  };
}

function sharedYamlPresetFiles(
  folder: vscode.WorkspaceFolder,
): SharedPresetFiles {
  const cache = new Map<string, string>();
  let cachedPaths: string[] | undefined;

  const invalidate = (): void => {
    cachedPaths = undefined;
    cache.clear();
  };

  return {
    async listFiles(): Promise<readonly string[]> {
      if (cachedPaths !== undefined) {
        return cachedPaths;
      }
      const discovered = new Set<string>();
      const uris = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, `**/*${YAML_PRESET_EXTENSION}`),
        '**/{node_modules,.git}/**',
      );
      for (const uri of uris) {
        const rel = workspacePathFromUri(folder, uri);
        if (rel !== undefined && rel !== '' && !isGitInternalPath(rel)) {
          discovered.add(rel);
        }
      }
      for (const dir of readExtensionConfig().presets.directories) {
        await collectYamlInDirectory(folder, dir, discovered);
      }
      await collectYamlInDirectory(
        folder,
        LEGACY_PRESETS_DIRECTORY,
        discovered,
      );
      cachedPaths = [...discovered];
      return cachedPaths;
    },
    async readText(workspaceRelPath: string): Promise<string | undefined> {
      const normalized = safeRelPath(workspaceRelPath);
      const cached = cache.get(normalized);
      if (cached !== undefined) {
        return cached;
      }
      const text = await readOptionalText(uriForRelPath(folder, normalized));
      if (text !== undefined) {
        cache.set(normalized, text);
      }
      return text;
    },
    async writeText(workspaceRelPath: string, text: string): Promise<void> {
      const normalized = safeRelPath(workspaceRelPath);
      const fileUri = uriForRelPath(folder, normalized);
      const parentRel = fileDirname(normalized);
      if (parentRel !== '') {
        await ensureDirectoryTree(folder, parentRel);
      }
      await vscode.workspace.fs.writeFile(fileUri, Buffer.from(text, 'utf8'));
      invalidate();
    },
    async deleteFile(workspaceRelPath: string): Promise<void> {
      const normalized = safeRelPath(workspaceRelPath);
      await deleteOptionalFile(uriForRelPath(folder, normalized));
      invalidate();
    },
    invalidate,
  };
}

async function collectYamlInDirectory(
  folder: vscode.WorkspaceFolder,
  workspaceRelDir: string,
  found: Set<string>,
): Promise<void> {
  const normalized = toWorkspaceRelative(workspaceRelDir);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return;
  }
  const dirUri = uriForRelPath(folder, normalized);
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(dirUri);
  } catch {
    return;
  }
  for (const [name, kind] of entries) {
    if (isSymlink(kind)) {
      continue;
    }
    const childRel = `${normalized}/${name}`;
    if ((kind & vscode.FileType.Directory) !== 0) {
      if (name !== 'node_modules' && name !== '.git') {
        await collectYamlInDirectory(folder, childRel, found);
      }
      continue;
    }
    if (
      (kind & vscode.FileType.File) !== 0 &&
      name.toLowerCase().endsWith(YAML_PRESET_EXTENSION)
    ) {
      found.add(childRel);
    }
  }
}

async function readOptionalText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8');
  } catch (error) {
    if (isFileMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

async function deleteOptionalFile(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri, { useTrash: false });
  } catch (error) {
    if (isFileMissing(error)) {
      return;
    }
    throw error;
  }
}

function uriForRelPath(
  folder: vscode.WorkspaceFolder,
  workspaceRelPath: string,
): vscode.Uri {
  return joinWorkspaceRelPath(folder.uri, workspaceRelPath);
}

function safeRelPath(workspaceRelPath: string): string {
  const normalized = toWorkspaceRelative(workspaceRelPath);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    throw new Error(`Invalid preset path: ${workspaceRelPath}`);
  }
  return normalized;
}

async function ensureDirectoryTree(
  folder: vscode.WorkspaceFolder,
  workspaceRelDir: string,
): Promise<void> {
  if (workspaceRelDir === '') {
    return;
  }
  await ensureDirectory(uriForRelPath(folder, workspaceRelDir));
}

function isSymlink(kind: vscode.FileType): boolean {
  return (kind & vscode.FileType.SymbolicLink) !== 0;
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

async function ensureDirectory(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.createDirectory(uri);
  } catch (error) {
    if (
      error instanceof vscode.FileSystemError &&
      error.code === 'FileExists'
    ) {
      return;
    }
    throw error;
  }
}
