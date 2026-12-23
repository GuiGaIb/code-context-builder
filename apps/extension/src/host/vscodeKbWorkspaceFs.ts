import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import { DEFAULT_KB_DISCOVERY_GLOBS } from '@ccb/core/config';
import {
  KB_ENTRY_EXTENSION,
  KB_MANIFEST_FILENAME,
} from '@ccb/core/knowledgeBase';
import {
  comparePathSegments,
  fileDirname,
  isGitInternalPath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import {
  createKnowledgeBaseStore,
  KB_SKIP_DIRS,
  type KbFileStat,
  type KbWorkspaceFs,
  type KnowledgeBaseStore,
} from '@ccb/node-core/knowledgeBaseStore';
import { readExtensionConfig } from './extensionConfig';
import { subscribeKbChanges } from './kbWatcher';
import {
  joinWorkspaceRelPath,
  workspaceFolderKey,
  workspacePathFromUri,
} from './vscodeWorkspaceFs';

const kbChangeListeners = new Set<() => void>();
const sharedFolderStores = new Map<string, KnowledgeBaseStore>();
let watcherAttached = false;

export function onDidChangeKnowledgeBases(
  listener: () => void,
): vscode.Disposable {
  kbChangeListeners.add(listener);
  return {
    dispose: () => {
      kbChangeListeners.delete(listener);
    },
  };
}

export function emitKnowledgeBasesChanged(): void {
  for (const listener of kbChangeListeners) {
    listener();
  }
}

export function invalidateAllKnowledgeBaseStores(): void {
  for (const store of sharedFolderStores.values()) {
    store.invalidate();
  }
}

function ensureSharedInvalidationHooks(): void {
  if (watcherAttached) {
    return;
  }
  watcherAttached = true;
  subscribeKbChanges((uri) => {
    if (uri === undefined) {
      invalidateAllKnowledgeBaseStores();
      return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder === undefined) {
      invalidateAllKnowledgeBaseStores();
      return;
    }
    const store = sharedFolderStores.get(workspaceFolderKey(folder.uri));
    if (store === undefined) {
      return;
    }
    const relative = workspacePathFromUri(folder, uri);
    store.invalidate(relative);
  });
  vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('codeContextBuilder.knowledgeBases')) {
      invalidateAllKnowledgeBaseStores();
    }
  });
  vscode.workspace.onDidChangeWorkspaceFolders(() => {
    sharedFolderStores.clear();
  });
}

/**
 * Shared per-folder Knowledge Base store so the panel, sidebar, commands, and MCP tools
 * reuse one discovery cache invalidated by `kbWatcher`.
 */
export function createFolderKnowledgeBaseStore(
  folder: vscode.WorkspaceFolder,
): KnowledgeBaseStore {
  ensureSharedInvalidationHooks();
  const key = workspaceFolderKey(folder.uri);
  const existing = sharedFolderStores.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const globs = readExtensionConfig().knowledgeBases.globs;
  const created = createKnowledgeBaseStore(createVscodeKbWorkspaceFs(folder), {
    globs: globs.length > 0 ? globs : [...DEFAULT_KB_DISCOVERY_GLOBS],
    sensitiveFiles: () => readExtensionConfig().sensitiveFiles,
  });
  sharedFolderStores.set(key, created);
  return created;
}

/** `vscode.workspace.fs` adapter that walks gitignored `.ccb/kb/` directories. */
export function createVscodeKbWorkspaceFs(
  folder: vscode.WorkspaceFolder,
): KbWorkspaceFs {
  const toUri = (workspaceRelPath: string): vscode.Uri => {
    const relative = toWorkspaceRelative(workspaceRelPath);
    if (relative === undefined) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    return joinWorkspaceRelPath(folder.uri, relative);
  };

  async function isRegularFile(workspaceRelPath: string): Promise<boolean> {
    try {
      const stat = await vscode.workspace.fs.stat(toUri(workspaceRelPath));
      return (
        (stat.type & vscode.FileType.File) !== 0 &&
        (stat.type & vscode.FileType.SymbolicLink) === 0
      );
    } catch (error) {
      if (isFileMissing(error)) {
        return false;
      }
      throw error;
    }
  }

  return {
    async listManifestPaths(
      globs: readonly string[],
    ): Promise<readonly string[]> {
      const matchers = compileDirGlobs(globs);
      if (matchers.length === 0) {
        return [];
      }
      const startRoots = walkRootsForGlobs(globs);
      const found = new Set<string>();
      const visitedDirs = new Set<string>();

      const walk = async (relDir: string): Promise<void> => {
        if (visitedDirs.has(relDir)) {
          return;
        }
        visitedDirs.add(relDir);

        let entries: [string, vscode.FileType][];
        try {
          entries = await vscode.workspace.fs.readDirectory(toUri(relDir));
        } catch (error) {
          if (isFileMissing(error) || isNotDirectory(error)) {
            return;
          }
          throw error;
        }

        if (relDir !== '' && matchers.some((match) => match(relDir))) {
          const manifestRel = `${relDir}/${KB_MANIFEST_FILENAME}`;
          if (await isRegularFile(manifestRel)) {
            found.add(manifestRel);
          }
        }

        for (const [name, kind] of entries) {
          if (isSymlink(kind) || (kind & vscode.FileType.Directory) === 0) {
            continue;
          }
          if (KB_SKIP_DIRS.has(name)) {
            continue;
          }
          const childRel = relDir === '' ? name : `${relDir}/${name}`;
          await walk(childRel);
        }
      };

      for (const startRoot of startRoots) {
        await walk(startRoot);
      }

      return [...found].sort(comparePathSegments);
    },

    async listEntryPaths(kbDir: string): Promise<readonly string[]> {
      const cleanDir = toWorkspaceRelative(kbDir);
      if (cleanDir === undefined || isGitInternalPath(cleanDir)) {
        return [];
      }
      const found: string[] = [];

      const walk = async (relDir: string): Promise<void> => {
        let entries: [string, vscode.FileType][];
        try {
          entries = await vscode.workspace.fs.readDirectory(toUri(relDir));
        } catch (error) {
          if (isFileMissing(error) || isNotDirectory(error)) {
            return;
          }
          throw error;
        }

        for (const [name, kind] of entries) {
          if (isSymlink(kind)) {
            continue;
          }
          const childRel = relDir === '' ? name : `${relDir}/${name}`;
          if ((kind & vscode.FileType.Directory) !== 0) {
            if (KB_SKIP_DIRS.has(name)) {
              continue;
            }
            await walk(childRel);
            continue;
          }
          if (
            (kind & vscode.FileType.File) !== 0 &&
            name.endsWith(KB_ENTRY_EXTENSION)
          ) {
            found.push(childRel);
          }
        }
      };

      await walk(cleanDir);
      return found.sort(comparePathSegments);
    },

    async stat(workspaceRelPath: string): Promise<KbFileStat | undefined> {
      const relative = toWorkspaceRelative(workspaceRelPath);
      if (
        relative === undefined ||
        relative === '' ||
        isGitInternalPath(relative)
      ) {
        return undefined;
      }
      try {
        const uri = toUri(relative);
        const stat = await vscode.workspace.fs.stat(uri);
        if (
          (stat.type & vscode.FileType.File) === 0 ||
          (stat.type & vscode.FileType.SymbolicLink) !== 0
        ) {
          return undefined;
        }
        return { size: stat.size, mtimeMs: stat.mtime };
      } catch (error) {
        if (isFileMissing(error) || isNotDirectory(error)) {
          return undefined;
        }
        throw error;
      }
    },

    async readBytes(workspaceRelPath: string): Promise<Uint8Array | undefined> {
      const relative = toWorkspaceRelative(workspaceRelPath);
      if (
        relative === undefined ||
        relative === '' ||
        isGitInternalPath(relative)
      ) {
        return undefined;
      }
      try {
        const uri = toUri(relative);
        const stat = await vscode.workspace.fs.stat(uri);
        if (
          (stat.type & vscode.FileType.File) === 0 ||
          (stat.type & vscode.FileType.SymbolicLink) !== 0
        ) {
          return undefined;
        }
        return await vscode.workspace.fs.readFile(uri);
      } catch (error) {
        if (isFileMissing(error) || isNotDirectory(error)) {
          return undefined;
        }
        throw error;
      }
    },

    async writeText(workspaceRelPath: string, content: string): Promise<void> {
      const relative = safeRelPath(workspaceRelPath);
      const parentRel = fileDirname(relative);
      if (parentRel !== '') {
        await ensureDirectoryTree(folder, parentRel);
      }
      await vscode.workspace.fs.writeFile(
        toUri(relative),
        Buffer.from(content, 'utf8'),
      );
    },

    async deleteFile(workspaceRelPath: string): Promise<void> {
      const relative = toWorkspaceRelative(workspaceRelPath);
      if (
        relative === undefined ||
        relative === '' ||
        isGitInternalPath(relative)
      ) {
        return;
      }
      try {
        await vscode.workspace.fs.delete(toUri(relative), { useTrash: false });
      } catch (error) {
        if (!isFileMissing(error)) {
          throw error;
        }
      }
    },
  };
}

export function kbDirFromManifestUri(
  folder: vscode.WorkspaceFolder,
  uri: vscode.Uri,
): string | undefined {
  const relative = workspacePathFromUri(folder, uri);
  if (relative === undefined || relative === '') {
    return undefined;
  }
  const suffix = `/${KB_MANIFEST_FILENAME}`;
  if (relative === KB_MANIFEST_FILENAME) {
    return undefined;
  }
  if (!relative.endsWith(suffix) && relative !== KB_MANIFEST_FILENAME) {
    return undefined;
  }
  const kbDir = relative.endsWith(suffix)
    ? relative.slice(0, -suffix.length)
    : undefined;
  return kbDir === undefined || kbDir === '' ? undefined : kbDir;
}

function compileDirGlobs(
  globs: readonly string[],
): ((relDir: string) => boolean)[] {
  const matchers: ((relDir: string) => boolean)[] = [];
  for (const rawGlob of globs) {
    const normalized = toWorkspaceRelative(rawGlob.trim());
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      continue;
    }
    const regex = globToRegExp(normalized);
    matchers.push((relDir) => regex.test(relDir));
  }
  return matchers;
}

function walkRootsForGlobs(globs: readonly string[]): string[] {
  const prefixes: string[] = [];
  for (const rawGlob of globs) {
    const normalized = toWorkspaceRelative(rawGlob.trim());
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      continue;
    }
    const segments = normalized.split('/');
    const literal: string[] = [];
    for (const seg of segments) {
      if (seg.includes('*') || seg.includes('?')) {
        break;
      }
      literal.push(seg);
    }
    prefixes.push(literal.join('/'));
  }
  if (prefixes.length === 0 || prefixes.includes('')) {
    return [''];
  }
  const sorted = [...new Set(prefixes)].sort(comparePathSegments);
  const minimal: string[] = [];
  for (const prefix of sorted) {
    if (
      minimal.some(
        (parent) => prefix === parent || prefix.startsWith(`${parent}/`),
      )
    ) {
      continue;
    }
    minimal.push(prefix);
  }
  return minimal;
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:.+/)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('/**', i) && i + 3 === pattern.length) {
      out += '(?:/.*)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('**', i)) {
      out += '.*';
      i += 2;
      continue;
    }
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

function safeRelPath(workspaceRelPath: string): string {
  const normalized = toWorkspaceRelative(workspaceRelPath);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    throw new Error(`Invalid Knowledge Base path: ${workspaceRelPath}`);
  }
  return normalized;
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

function isNotDirectory(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return code === 'FileNotADirectory' || code === 'ENOTDIR';
  }
  return false;
}
