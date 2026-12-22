import { mapConcurrent } from './concurrency';
import { utf8ByteLength } from './fileInspector';
import { scanImports, type RelatedFileCandidate } from './importScanner';
import { isGitInternalPath, toWorkspaceRelative } from './paths';
import { findWorkspaceNode } from './selection';
import type { PathAliasRule } from './tsconfigAliases';
import type { WorkspaceNode } from './workspaceScanner';

export const MAX_INDEXED_SOURCE_FILES = 2500;
export const MAX_INDEXED_FILE_BYTES = 256 * 1024;
export const REVERSE_INDEX_TTL_MS = 15_000;
const INDEX_CONCURRENCY = 16;

const SOURCE_CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.cjs',
  '.cts',
  '.vue',
  '.svelte',
  '.py',
  '.rs',
]);

export interface ReverseImportSource {
  tree: WorkspaceNode;
  readText(relPath: string): Promise<string | undefined>;
  fileByteLength?(relPath: string): Promise<number | undefined>;
  aliasRulesForFile?(
    relPath: string,
  ):
    | Promise<readonly PathAliasRule[] | undefined>
    | readonly PathAliasRule[]
    | undefined;
  acceptFile?(relPath: string): boolean;
}

interface ReverseCacheEntry {
  builtAtMs: number;
  forward: Map<string, Set<string>>;
  reverse: Map<string, Set<string>>;
  indexed: Set<string>;
  dirty: Set<string>;
}

const cache = new Map<string, ReverseCacheEntry>();

/** `tsconfig*.json` and `jsconfig.json` changes drop the whole reverse index. */
export function isReverseIndexConfigPath(relPath: string): boolean {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1).toLowerCase();
  return (
    base === 'jsconfig.json' ||
    (base.startsWith('tsconfig.') && base.endsWith('.json'))
  );
}

/**
 * Drop a workspace reverse-import index, or mark one file dirty so the next
 * lookup rewrites only that file's edges.
 */
export function invalidateRelatedFilesCache(
  folderUri: string,
  changedRelPath?: string,
): void {
  if (
    changedRelPath === undefined ||
    !hasFileExtension(changedRelPath) ||
    isReverseIndexConfigPath(changedRelPath)
  ) {
    cache.delete(folderUri);
    return;
  }
  const entry = cache.get(folderUri);
  const normalized = toWorkspaceRelative(changedRelPath);
  if (entry === undefined || normalized === undefined || normalized === '') {
    return;
  }
  entry.dirty.add(normalized);
}

/**
 * Callers of `targetRelPath`, as `imported-by` candidates.
 * The index is reused for `REVERSE_INDEX_TTL_MS` unless `invalidateRelatedFilesCache` runs.
 */
export async function findReverseImporters(
  cacheKey: string,
  source: ReverseImportSource,
  targetRelPath: string,
  nowMs = Date.now(),
): Promise<RelatedFileCandidate[]> {
  const target = toWorkspaceRelative(targetRelPath);
  if (target === undefined || target === '') {
    return [];
  }
  const entry = await loadEntry(cacheKey, source, nowMs);
  const importers = entry.reverse.get(target);
  if (importers === undefined || importers.size === 0) {
    return [];
  }
  const candidates: RelatedFileCandidate[] = [];
  for (const importer of importers) {
    if (importer === target) {
      continue;
    }
    candidates.push({
      workspaceRelPath: importer,
      relationship: 'imported-by',
    });
  }
  candidates.sort((left, right) =>
    left.workspaceRelPath.localeCompare(right.workspaceRelPath),
  );
  return candidates;
}

/**
 * Source-like roots are visited first in each round so a huge early-alphabetical
 * directory cannot consume the whole cap before `src/` or `webview-ui/`.
 */
const PREFERRED_INDEX_ROOTS = [
  'src',
  'webview-ui',
  'app',
  'apps',
  'packages',
  'lib',
  'libs',
  'source',
];

export function collectIndexableSourceFiles(
  tree: WorkspaceNode,
  limit = MAX_INDEXED_SOURCE_FILES,
  acceptFile?: (relPath: string) => boolean,
): string[] {
  if (limit <= 0) {
    return [];
  }
  const groups = new Map<string, string[]>();
  const walk = (node: WorkspaceNode): void => {
    if (node.ignored || node.name === '.git') {
      return;
    }
    if (
      node.workspaceRelPath !== '' &&
      isGitInternalPath(node.workspaceRelPath)
    ) {
      return;
    }
    if (node.kind === 'file') {
      if (
        isIndexableSource(node.workspaceRelPath) &&
        (acceptFile === undefined || acceptFile(node.workspaceRelPath))
      ) {
        const top = topLevelSegment(node.workspaceRelPath);
        const list = groups.get(top);
        if (list !== undefined) {
          list.push(node.workspaceRelPath);
        } else {
          groups.set(top, [node.workspaceRelPath]);
        }
      }
      return;
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  walk(tree);
  return takeRoundRobin(groups, limit);
}

function topLevelSegment(relPath: string): string {
  const slash = relPath.indexOf('/');
  return slash === -1 ? '' : relPath.slice(0, slash);
}

function preferredRootRank(name: string): number {
  const index = PREFERRED_INDEX_ROOTS.indexOf(name);
  return index === -1 ? PREFERRED_INDEX_ROOTS.length : index;
}

/**
 * Share the file cap across top-level directories. A small late directory is
 * fully included once larger siblings are interleaved, instead of being cut off
 * because a depth-first walk hit the cap inside an earlier folder.
 */
function takeRoundRobin(
  groups: ReadonlyMap<string, readonly string[]>,
  limit: number,
): string[] {
  const keys = [...groups.keys()].sort((left, right) => {
    const byRank = preferredRootRank(left) - preferredRootRank(right);
    return byRank !== 0 ? byRank : left.localeCompare(right);
  });
  const lists = keys.map((key) => groups.get(key) ?? []);
  const offsets = lists.map(() => 0);
  const chosen: string[] = [];
  let remaining = lists.reduce((sum, list) => sum + list.length, 0);
  while (chosen.length < limit && remaining > 0) {
    let progressed = false;
    for (
      let index = 0;
      index < lists.length && chosen.length < limit;
      index += 1
    ) {
      const offset = offsets[index] ?? 0;
      const list = lists[index] ?? [];
      if (offset >= list.length) {
        continue;
      }
      const path = list[offset];
      if (path !== undefined) {
        chosen.push(path);
      }
      offsets[index] = offset + 1;
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) {
      break;
    }
  }
  return chosen;
}

async function loadEntry(
  cacheKey: string,
  source: ReverseImportSource,
  nowMs: number,
): Promise<ReverseCacheEntry> {
  const existing = cache.get(cacheKey);
  if (
    existing === undefined ||
    nowMs < existing.builtAtMs ||
    nowMs - existing.builtAtMs >= REVERSE_INDEX_TTL_MS
  ) {
    const built = await buildEntry(source, nowMs);
    cache.set(cacheKey, built);
    return built;
  }
  if (existing.dirty.size > 0) {
    const dirty = [...existing.dirty];
    existing.dirty.clear();
    for (const relPath of dirty) {
      await refreshFile(existing, source, relPath);
    }
  }
  return existing;
}

async function buildEntry(
  source: ReverseImportSource,
  nowMs: number,
): Promise<ReverseCacheEntry> {
  const entry: ReverseCacheEntry = {
    builtAtMs: nowMs,
    forward: new Map(),
    reverse: new Map(),
    indexed: new Set(),
    dirty: new Set(),
  };
  const files = collectIndexableSourceFiles(
    source.tree,
    MAX_INDEXED_SOURCE_FILES,
    source.acceptFile,
  );
  const edges = await mapConcurrent(files, INDEX_CONCURRENCY, async (relPath) =>
    edgesForFile(source, relPath),
  );
  for (let index = 0; index < files.length; index += 1) {
    const relPath = files[index]!;
    setEdges(entry, relPath, edges[index] ?? []);
    entry.indexed.add(relPath);
  }
  return entry;
}

async function refreshFile(
  entry: ReverseCacheEntry,
  source: ReverseImportSource,
  relPath: string,
): Promise<void> {
  const node = findWorkspaceNode(source.tree, relPath);
  const acceptable =
    source.acceptFile === undefined || source.acceptFile(relPath);
  if (
    node === undefined ||
    node.kind !== 'file' ||
    node.ignored ||
    !acceptable ||
    !isIndexableSource(relPath)
  ) {
    clearFile(entry, relPath);
    return;
  }
  if (
    !entry.indexed.has(relPath) &&
    entry.indexed.size >= MAX_INDEXED_SOURCE_FILES
  ) {
    return;
  }
  setEdges(entry, relPath, await edgesForFile(source, relPath));
  entry.indexed.add(relPath);
}

async function edgesForFile(
  source: ReverseImportSource,
  relPath: string,
): Promise<string[]> {
  let knownWithinCap = false;
  if (source.fileByteLength !== undefined) {
    try {
      const size = await source.fileByteLength(relPath);
      if (size !== undefined && size > MAX_INDEXED_FILE_BYTES) {
        return [];
      }
      knownWithinCap = size !== undefined;
    } catch {
      return [];
    }
  }
  let text: string | undefined;
  try {
    text = await source.readText(relPath);
  } catch {
    return [];
  }
  if (text === undefined || (!knownWithinCap && textExceedsIndexCap(text))) {
    return [];
  }
  let rules: readonly PathAliasRule[] = [];
  if (source.aliasRulesForFile !== undefined) {
    try {
      rules = (await source.aliasRulesForFile(relPath)) ?? [];
    } catch {
      rules = [];
    }
  }
  return scanImports(source.tree, relPath, text, rules).map(
    (candidate) => candidate.workspaceRelPath,
  );
}

function textExceedsIndexCap(text: string): boolean {
  if (text.length > MAX_INDEXED_FILE_BYTES) {
    return true;
  }
  if (text.length * 3 <= MAX_INDEXED_FILE_BYTES) {
    return false;
  }
  return utf8ByteLength(text) > MAX_INDEXED_FILE_BYTES;
}

function setEdges(
  entry: ReverseCacheEntry,
  relPath: string,
  targets: readonly string[],
): void {
  const previous = entry.forward.get(relPath);
  if (previous !== undefined) {
    for (const target of previous) {
      const importers = entry.reverse.get(target);
      if (importers === undefined) {
        continue;
      }
      importers.delete(relPath);
      if (importers.size === 0) {
        entry.reverse.delete(target);
      }
    }
  }
  const next = new Set(targets);
  entry.forward.set(relPath, next);
  for (const target of next) {
    let importers = entry.reverse.get(target);
    if (importers === undefined) {
      importers = new Set();
      entry.reverse.set(target, importers);
    }
    importers.add(relPath);
  }
}

function clearFile(entry: ReverseCacheEntry, relPath: string): void {
  setEdges(entry, relPath, []);
  entry.forward.delete(relPath);
  entry.indexed.delete(relPath);
}

function isIndexableSource(relPath: string): boolean {
  return SOURCE_CODE_EXTENSIONS.has(extensionWithDot(relPath));
}

function extensionWithDot(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return '';
  }
  return base.slice(dot).toLowerCase();
}

function hasFileExtension(relPath: string): boolean {
  return extensionWithDot(relPath) !== '';
}
