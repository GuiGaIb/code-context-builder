import ignore from 'ignore';
import { comparePathSegments, normalizeRelativePath } from './paths';
import { findTreeNode } from './visibleTree';
import type { WorkspaceNode } from './workspaceNode';
import { removeWorkspaceNode } from './workspaceTreePatch';

export type { WorkspaceNode } from './workspaceNode';

export { filesIncludedByFolderCheck } from './treeSelection';

/**
 * Directory listing entry. `symlink` is never descended into: a symlinked
 * directory is recorded as a file so a cycle cannot escape the workspace.
 */
export interface FsEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink';
}

/**
 * Workspace-root filesystem. Every path is POSIX and relative to the
 * workspace root. `""` is the root. Implementations must not spawn a shell.
 */
export interface WorkspaceFs {
  readDirectory(workspaceRelDir: string): Promise<readonly FsEntry[]>;
  readText(workspaceRelPath: string): Promise<string>;
}

type IgnoreMatcher = ReturnType<typeof ignore>;
type Opinion = 'ignored' | 'unignored' | 'none';
type NodeKind = 'file' | 'directory';

export interface GitignoreEngine {
  readonly byDirectory: ReadonlyMap<string, IgnoreMatcher>;
}

interface ScannedFile {
  name: string;
  workspaceRelPath: string;
  kind: 'file';
}

interface ScannedDirectory {
  name: string;
  workspaceRelPath: string;
  kind: 'directory';
  children: ScannedNode[];
  gitignore?: string;
}

type ScannedNode = ScannedFile | ScannedDirectory;

interface MemDirectory {
  kind: 'directory';
  children: Map<string, MemNode>;
}

interface MemFile {
  kind: 'file';
  content: string;
}

type MemNode = MemDirectory | MemFile;

/**
 * `..` rejects the path. `.` segments are dropped, so `./a` and `a/./b` match `a` and `a/b`.
 * Returns `[]` for the workspace root.
 */
function splitWorkspacePath(workspaceRelPath: string): string[] | undefined {
  const normalized = normalizeRelativePath(workspaceRelPath);
  if (normalized === '' || normalized === '.') {
    return [];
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
  return parts;
}

function joinWorkspacePath(parts: readonly string[]): string {
  return parts.join('/');
}

/**
 * One `ignore` instance per directory that has a `.gitignore`.
 * Patterns stay relative to that directory (no rebasing). Matching is
 * case-sensitive: `ignore` defaults to case-insensitive, and reading
 * `core.ignorecase` would require Git.
 */
export function createGitignoreEngine(
  rulesByDir: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): GitignoreEngine {
  const byDirectory = new Map<string, IgnoreMatcher>();
  const entries =
    rulesByDir instanceof Map
      ? [...rulesByDir.entries()]
      : Object.entries(rulesByDir);

  for (const [directory, content] of entries) {
    const parts = splitWorkspacePath(directory);
    if (parts === undefined) {
      continue;
    }
    const key = joinWorkspacePath(parts);
    const existing = byDirectory.get(key);
    if (existing !== undefined) {
      existing.add(content);
      continue;
    }
    byDirectory.set(key, ignore({ ignorecase: false }).add(content));
  }

  return { byDirectory };
}

/**
 * Git's last matching pattern wins. A parent directory that is ignored
 * cannot be re-included by a nested `.gitignore`.
 * `workspaceRelPath` is the only path that is evaluated.
 */
export function isPathIgnored(
  engine: GitignoreEngine,
  workspaceRelPath: string,
  kind: NodeKind = 'file',
): boolean {
  const parts = splitWorkspacePath(workspaceRelPath);
  if (parts === undefined || parts.length === 0) {
    return false;
  }

  const directoryCount = kind === 'directory' ? parts.length : parts.length - 1;
  for (let depth = 1; depth <= directoryCount; depth += 1) {
    const directory = joinWorkspacePath(parts.slice(0, depth));
    if (lastOpinion(engine, directory, true) === 'ignored') {
      return true;
    }
  }

  if (kind === 'directory') {
    return false;
  }
  return lastOpinion(engine, joinWorkspacePath(parts), false) === 'ignored';
}

/**
 * Walk `fs` from the workspace root. `.git` entries are omitted.
 * File bodies other than `.gitignore` are not read. `ignored` is always
 * computed; size limits are not.
 */
export interface ScanOptions {
  /**
   * Keep an ignored heavy directory node but do not walk inside it when no negation can re-include children.
   * Other ignored directories stay in the tree so an explicit file selection can still resolve them.
   */
  skipIgnoredDirectories?: boolean;
}

export async function scanWorkspaceWithIgnore(
  fs: WorkspaceFs,
  options?: ScanOptions,
): Promise<{ tree: WorkspaceNode; gitignore: GitignoreEngine }> {
  const scanned = await readTree(
    fs,
    '',
    '',
    createScanLimiter(SCAN_CONCURRENCY),
    options?.skipIgnoredDirectories === true,
    [],
  );
  const rules = new Map<string, string>();
  collectGitignores(scanned, rules);
  const gitignore = createGitignoreEngine(rules);
  return { tree: publish(scanned, gitignore, []), gitignore };
}

export async function scanWorkspace(
  fs: WorkspaceFs,
  options?: ScanOptions,
): Promise<WorkspaceNode> {
  return (await scanWorkspaceWithIgnore(fs, options)).tree;
}

/** In-memory tree. `null` is an empty directory. Keys may use `\` or `/`. */
export function createMemoryWorkspaceFs(
  entries: Readonly<Record<string, string | null>>,
): WorkspaceFs {
  const root: MemDirectory = { kind: 'directory', children: new Map() };

  for (const [rawPath, content] of Object.entries(entries)) {
    const parts = splitWorkspacePath(rawPath);
    if (parts === undefined || parts.length === 0) {
      throw new Error(`Invalid memory workspace path: ${rawPath}`);
    }
    let directory = root;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const part = parts[index];
      if (part === undefined) {
        continue;
      }
      directory = ensureDirectory(directory, part, rawPath);
    }
    const leaf = parts[parts.length - 1];
    if (leaf === undefined) {
      throw new Error(`Invalid memory workspace path: ${rawPath}`);
    }
    if (content === null) {
      ensureDirectory(directory, leaf, rawPath);
      continue;
    }
    const existing = directory.children.get(leaf);
    if (existing !== undefined && existing.kind === 'directory') {
      throw new Error(`Directory conflicts with file: ${rawPath}`);
    }
    directory.children.set(leaf, { kind: 'file', content });
  }

  return {
    async readDirectory(workspaceRelDir: string): Promise<readonly FsEntry[]> {
      const node = lookupMemory(root, workspaceRelDir);
      if (node === undefined || node.kind !== 'directory') {
        throw new Error(`Not a directory: ${workspaceRelDir}`);
      }
      return [...node.children.entries()].map(([name, child]) => ({
        name,
        kind: child.kind,
      }));
    },
    async readText(workspaceRelPath: string): Promise<string> {
      const node = lookupMemory(root, workspaceRelPath);
      if (node === undefined || node.kind !== 'file') {
        throw new Error(`Not a file: ${workspaceRelPath}`);
      }
      return node.content;
    },
  };
}

function lastOpinion(
  engine: GitignoreEngine,
  fullPath: string,
  asDirectory: boolean,
): Opinion {
  const parts = fullPath.split('/');
  const directories = [''];
  for (let index = 0; index < parts.length - 1; index += 1) {
    directories.push(joinWorkspacePath(parts.slice(0, index + 1)));
  }

  let opinion: Opinion = 'none';
  for (const directory of directories) {
    const matcher = engine.byDirectory.get(directory);
    if (matcher === undefined) {
      continue;
    }
    const relative =
      directory === '' ? fullPath : fullPath.slice(directory.length + 1);
    if (relative.length === 0) {
      continue;
    }
    const result = matcher.test(asDirectory ? `${relative}/` : relative);
    if (result.ignored) {
      opinion = 'ignored';
    } else if (result.unignored) {
      opinion = 'unignored';
    }
  }
  return opinion;
}

const SCAN_CONCURRENCY = 16;

interface MatcherFrame {
  dir: string;
  matcher: IgnoreMatcher;
  content: string;
}

async function readTree(
  fs: WorkspaceFs,
  workspaceRelDir: string,
  name: string,
  limit: <T>(task: () => Promise<T>) => Promise<T>,
  skipIgnoredDirectories: boolean,
  ancestors: readonly MatcherFrame[],
): Promise<ScannedDirectory> {
  let listed: readonly FsEntry[];
  try {
    listed = await limit(() => fs.readDirectory(workspaceRelDir));
  } catch (error) {
    if (workspaceRelDir !== '') {
      return {
        name,
        workspaceRelPath: workspaceRelDir,
        kind: 'directory',
        children: [],
      };
    }
    throw error;
  }
  const entries = [...listed].sort((left, right) =>
    comparePathSegments(left.name, right.name),
  );
  const filtered = entries.filter(
    (entry) =>
      entry.name !== '.git' && entry.name !== '.' && entry.name !== '..',
  );
  const slots: Array<ScannedNode | undefined> = new Array(filtered.length);
  const gitignoreEntry = filtered.find(
    (entry) => entry.kind !== 'directory' && entry.name === '.gitignore',
  );
  let gitignore: string | undefined;
  if (gitignoreEntry !== undefined) {
    const gitignorePath =
      workspaceRelDir === ''
        ? gitignoreEntry.name
        : `${workspaceRelDir}/${gitignoreEntry.name}`;
    try {
      gitignore = await limit(() => fs.readText(gitignorePath));
    } catch {
      gitignore = undefined;
    }
  }
  const frames: readonly MatcherFrame[] =
    gitignore === undefined
      ? ancestors
      : [
          ...ancestors,
          {
            dir: workspaceRelDir,
            matcher: ignore({ ignorecase: false }).add(gitignore),
            content: gitignore,
          },
        ];

  await Promise.all(
    filtered.map(async (entry, index) => {
      const workspaceRelPath =
        workspaceRelDir === ''
          ? entry.name
          : `${workspaceRelDir}/${entry.name}`;
      if (entry.kind === 'directory') {
        if (
          skipIgnoredDirectories &&
          shouldPruneDirectory(frames, workspaceRelPath)
        ) {
          slots[index] = {
            name: entry.name,
            workspaceRelPath,
            kind: 'directory',
            children: [],
          };
          return;
        }
        slots[index] = await readTree(
          fs,
          workspaceRelPath,
          entry.name,
          limit,
          skipIgnoredDirectories,
          frames,
        );
        return;
      }
      slots[index] = { name: entry.name, workspaceRelPath, kind: 'file' };
    }),
  );

  const children: ScannedNode[] = [];
  for (const slot of slots) {
    if (slot !== undefined) {
      children.push(slot);
    }
  }

  const directory: ScannedDirectory = {
    name,
    workspaceRelPath: workspaceRelDir,
    kind: 'directory',
    children,
  };
  if (gitignore !== undefined) {
    directory.gitignore = gitignore;
  }
  return directory;
}

/** Caps in-flight directory reads. A parent releases its slot before reading children. */
function createScanLimiter(
  limit: number,
): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    const next = waiters.shift();
    if (next !== undefined) {
      next();
    }
  };
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
}

function collectGitignores(
  node: ScannedDirectory,
  rules: Map<string, string>,
): void {
  if (node.gitignore !== undefined) {
    rules.set(node.workspaceRelPath, node.gitignore);
  }
  for (const child of node.children) {
    if (child.kind === 'directory') {
      collectGitignores(child, rules);
    }
  }
}

/**
 * Remove one file node. Returns undefined when the path is missing or is a directory.
 * Parent directories stay in the tree, including when they have no remaining children.
 */
export function removeWorkspaceLeaf(
  tree: WorkspaceNode,
  workspaceRelPath: string,
): WorkspaceNode | undefined {
  if (findTreeNode(tree, workspaceRelPath)?.kind !== 'file') {
    return undefined;
  }
  return removeWorkspaceNode(tree, workspaceRelPath);
}

function publish(
  node: ScannedNode,
  engine: GitignoreEngine,
  stack: readonly { dir: string; matcher: IgnoreMatcher }[],
  parentIgnored = false,
): WorkspaceNode {
  const ignored =
    parentIgnored ||
    (node.workspaceRelPath.length > 0 &&
      stackOpinion(stack, node.workspaceRelPath, node.kind === 'directory') ===
        'ignored');
  if (node.kind === 'file') {
    return {
      name: node.name,
      workspaceRelPath: node.workspaceRelPath,
      kind: 'file',
      ignored,
    };
  }
  const matcher = engine.byDirectory.get(node.workspaceRelPath);
  const nextStack =
    matcher === undefined
      ? stack
      : [...stack, { dir: node.workspaceRelPath, matcher }];
  return {
    name: node.name,
    workspaceRelPath: node.workspaceRelPath,
    kind: 'directory',
    ignored,
    children: node.children.map((child) =>
      publish(child, engine, nextStack, ignored),
    ),
  };
}

function stackOpinion(
  stack: readonly { dir: string; matcher: IgnoreMatcher }[],
  fullPath: string,
  asDirectory: boolean,
): Opinion {
  let opinion: Opinion = 'none';
  for (const frame of stack) {
    if (
      frame.dir !== '' &&
      fullPath !== frame.dir &&
      !fullPath.startsWith(`${frame.dir}/`)
    ) {
      continue;
    }
    const relative =
      frame.dir === '' ? fullPath : fullPath.slice(frame.dir.length + 1);
    if (relative.length === 0) {
      continue;
    }
    const result = frame.matcher.test(asDirectory ? `${relative}/` : relative);
    if (result.ignored) {
      opinion = 'ignored';
    } else if (result.unignored) {
      opinion = 'unignored';
    }
  }
  return opinion;
}

/** Install and build output. Ordinary ignored folders such as `logs/` stay walkable. */
const PRUNABLE_IGNORED_DIRS = new Set([
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.cache',
  'dist',
  'out',
  'build',
  'coverage',
  'target',
  'venv',
  '.venv',
  '__pycache__',
]);

function shouldPruneDirectory(
  frames: readonly MatcherFrame[],
  dirPath: string,
): boolean {
  const baseName = dirPath.slice(dirPath.lastIndexOf('/') + 1);
  if (!PRUNABLE_IGNORED_DIRS.has(baseName)) {
    return false;
  }
  if (stackOpinion(frames, dirPath, true) !== 'ignored') {
    return false;
  }
  for (const frame of frames) {
    if (
      frame.dir !== '' &&
      dirPath !== frame.dir &&
      !dirPath.startsWith(`${frame.dir}/`)
    ) {
      continue;
    }
    const relative =
      frame.dir === '' ? dirPath : dirPath.slice(frame.dir.length + 1);
    if (relative.length === 0) {
      continue;
    }
    if (negationCouldReinclude(frame.content, relative)) {
      return false;
    }
  }
  return true;
}

function negationCouldReinclude(content: string, relativeDir: string): boolean {
  const prefix = `${relativeDir}/`;
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || !line.startsWith('!')) {
      continue;
    }
    let pattern = line.slice(1).trim();
    if (pattern.startsWith('/')) {
      pattern = pattern.slice(1);
    }
    if (
      pattern === relativeDir ||
      pattern.startsWith(prefix) ||
      pattern.startsWith('**/') ||
      pattern.includes('**')
    ) {
      return true;
    }
  }
  return false;
}

function ensureDirectory(
  directory: MemDirectory,
  name: string,
  rawPath: string,
): MemDirectory {
  const existing = directory.children.get(name);
  if (existing === undefined) {
    const created: MemDirectory = { kind: 'directory', children: new Map() };
    directory.children.set(name, created);
    return created;
  }
  if (existing.kind !== 'directory') {
    throw new Error(`File conflicts with directory: ${rawPath}`);
  }
  return existing;
}

function lookupMemory(
  root: MemDirectory,
  workspaceRelPath: string,
): MemNode | undefined {
  const parts = splitWorkspacePath(workspaceRelPath);
  if (parts === undefined) {
    return undefined;
  }
  let node: MemNode = root;
  for (const part of parts) {
    if (node.kind !== 'directory') {
      return undefined;
    }
    const child = node.children.get(part);
    if (child === undefined) {
      return undefined;
    }
    node = child;
  }
  return node;
}
