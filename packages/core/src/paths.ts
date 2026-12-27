/**
 * Directory names skipped by Knowledge Base discovery and noisy filesystem watchers.
 * Shared so Nx/TypeScript/Python/Rust cache trees do not trigger full workspace rescans.
 */
export const COMMON_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.nx',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.cache',
  'dist',
  'out',
  'out-tsc',
  'build',
  'coverage',
  'target',
  'venv',
  '.venv',
  '__pycache__',
  'vendor',
]);

/** POSIX relative path: `/` separators, no leading or trailing slash. */
export function normalizeRelativePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');
}

/**
 * Workspace-relative POSIX path.
 * `""` and `"."` are the workspace root. `.` segments are dropped.
 * Returns `undefined` when the path contains `..` (it is not resolved).
 */
export function toWorkspaceRelative(path: string): string | undefined {
  const normalized = normalizeRelativePath(path);
  if (normalized === '' || normalized === '.') {
    return '';
  }
  const parts: string[] = [];
  for (const part of normalized.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      return undefined;
    }
    parts.push(part);
  }
  return parts.join('/');
}

/**
 * Case-insensitive segment order used by the workspace tree and the Markdown tree.
 * `.` sorts before letters (`a.localeCompare` with `sensitivity: 'base'`).
 */
export function comparePathSegments(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: 'base' });
}

/** Final path segment. `""` stays `""`. */
export function fileBasename(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath);
  const slash = normalized.lastIndexOf('/');
  return slash === -1 ? normalized : normalized.slice(slash + 1);
}

/** Parent of a workspace-relative POSIX path. Does not normalize separators or resolve `..`. */
export function fileDirname(relativePath: string | undefined): string {
  if (relativePath === undefined) {
    return '';
  }
  const slash = relativePath.lastIndexOf('/');
  return slash === -1 ? '' : relativePath.slice(0, slash);
}

/**
 * Lowercase extension after the last `.` in the basename.
 * Dotfiles with no secondary extension (`.env`, `.gitignore`) have none.
 */
export function fileExtension(relativePath: string): string | undefined {
  const base = fileBasename(relativePath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return undefined;
  }
  const extension = base.slice(dot + 1).toLowerCase();
  return extension.length > 0 ? extension : undefined;
}

/** True when any segment is `.git`. The scanner never emits these nodes. */
export function isGitInternalPath(workspaceRelPath: string): boolean {
  const relative = toWorkspaceRelative(workspaceRelPath);
  if (relative === undefined || relative === '') {
    return false;
  }
  return relative.split('/').includes('.git');
}

export interface WorkspaceUriLike {
  scheme: string;
  authority: string;
  path: string;
}

/** Normalize trailing slashes and Windows drive-letter casing (`c:` / `C:` / `%3A`). */
export function normalizeWorkspaceUriPath(uriPath: string): string {
  const stripped = uriPath.length > 1 ? uriPath.replace(/\/+$/g, '') : uriPath;
  return stripped.replace(
    /^\/([A-Za-z])(?:%3A|:)/i,
    (_match, drive: string) => `/${drive.toLowerCase()}:`,
  );
}

/** Canonical key for matching workspace folders across Windows drive-letter casing differences. */
export function workspaceUriKey(uri: WorkspaceUriLike): string {
  return `${uri.scheme.toLowerCase()}://${uri.authority.toLowerCase()}${normalizeWorkspaceUriPath(uri.path)}`;
}

export function areSameWorkspaceUriParts(
  left: WorkspaceUriLike,
  right: WorkspaceUriLike,
): boolean {
  return workspaceUriKey(left) === workspaceUriKey(right);
}
