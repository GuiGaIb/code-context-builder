import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { toWorkspaceRelative } from '@ccb/core/paths';
import type { FsEntry, WorkspaceFs } from '@ccb/core/workspaceScanner';

function normalizeAbsolute(absolutePath: string): string {
  return absolutePath.replace(/\\/g, '/').replace(/\/+$/g, '');
}

export function workspaceRelativeFromAbsolute(
  root: string,
  target: string,
): string | undefined {
  const normalizedRoot = normalizeAbsolute(root);
  const normalizedTarget = normalizeAbsolute(target);
  if (normalizedRoot.length === 0 || normalizedTarget.length === 0) {
    return undefined;
  }
  if (normalizedTarget === normalizedRoot) {
    return '';
  }
  const prefix = `${normalizedRoot}/`;
  if (!normalizedTarget.startsWith(prefix)) {
    return undefined;
  }
  return toWorkspaceRelative(normalizedTarget.slice(prefix.length));
}

export function createNodeWorkspaceFs(absoluteRoot: string): WorkspaceFs {
  const root = path.resolve(absoluteRoot);

  function toAbsolute(workspaceRelPath: string): string {
    const relative = toWorkspaceRelative(workspaceRelPath);
    if (relative === undefined) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    const parts = relative === '' ? [] : relative.split('/');
    const absolute = parts.length === 0 ? root : path.join(root, ...parts);
    if (workspaceRelativeFromAbsolute(root, absolute) !== relative) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    return absolute;
  }

  return {
    async readDirectory(workspaceRelDir: string): Promise<readonly FsEntry[]> {
      const dirents = await readdir(toAbsolute(workspaceRelDir), {
        withFileTypes: true,
      });
      return dirents.map((dirent) => ({
        name: dirent.name,
        kind: dirent.isSymbolicLink()
          ? 'symlink'
          : dirent.isDirectory()
            ? 'directory'
            : 'file',
      }));
    },
    async readText(workspaceRelPath: string): Promise<string> {
      return readFile(toAbsolute(workspaceRelPath), 'utf8');
    },
  };
}
