import { normalizePartMaxKB } from './guards';
import { BYTES_PER_KB, utf8ByteLength } from './fileInspector';
export { normalizePartMaxKB };
import { scanImports } from './importScanner';
import { fileLimitState, type FileDraft } from './outputState';
import { normalizeRelativePath } from './paths';
import { toDisplayRelPath, treeOrder } from './treeRenderer';
import type { PathAliasRule, PathAliasScope } from './tsconfigAliases';
import type { OutputFormat, SizeLimits } from './types';
import type { WorkspaceNode } from './workspaceNode';
import { presetSlug } from './yamlPreset';

export const DEFAULT_PART_MAX_KB = 190;
export const DEFAULT_BASE_OVERHEAD_BYTES = 512;
export const MIN_EFFECTIVE_PART_BUDGET_BYTES = 1024;
export const SPLIT_BANNER_AND_TREE_PAD_BYTES = 256;
export const TASK_SECTION_HEADER_PAD_BYTES = 96;

const SOURCE_SCAN_CHARS = 16_384;
const HUB_IN_DEGREE_LIMIT = 4;
const MAX_STEM_GROUP = 6;
const CODE_EXTENSION = /\.(tsx|ts|jsx|js|mjs|mts|cjs|cts|py|rs|go)$/i;
const TEST_SUFFIX = /(?:\.(?:test|spec)|_(?:test|spec))$/i;
const GENERIC_STEMS = new Set([
  'index',
  'types',
  'utils',
  'constants',
  'config',
  'main',
  'app',
  'helpers',
  'mod',
  'lib',
]);

const ZERO_LIMITS: SizeLimits = {
  fileSoftLimitKB: Number.MAX_SAFE_INTEGER,
  fileHardLimitKB: Number.MAX_SAFE_INTEGER,
  totalSoftLimitKB: Number.MAX_SAFE_INTEGER,
  totalHardLimitKB: Number.MAX_SAFE_INTEGER,
};

export type AutoPackStrategy = 'directory' | 'feature';

export interface PinnedPartInput {
  id: string;
  title: string;
  preamble?: string;
  filePaths: readonly string[];
}

/** Packable file. `sourceText` is optional in-memory source for import affinity. */
export interface AutoPackFileInput extends FileDraft {
  sourceText?: string;
}

export interface AutoPackOptions {
  maxBytesPerPart: number;
  baseOverheadBytes?: number;
  /** Shared overview text rendered in EVERY split part. */
  sharedPreamble?: string;
  /** Resolved task instructions rendered ONLY in the final split part. */
  taskInstructions?: string;
  customRoot?: string;
  parentTitle?: string;
  outputFormat?: OutputFormat;
  /** Packing strategy: 'directory' (default) or 'feature' (import + test-stem affinity). */
  strategy?: AutoPackStrategy;
  /**
   * tsconfig/jsconfig path aliases. Feature packing uses these with `scanImports`
   * so `@/*` imports cluster with the files they resolve to.
   */
  aliasScopes?: readonly PathAliasScope[];
  /** Existing parts marked `pinned: true` to keep intact at the front of the result. */
  pinnedParts?: readonly PinnedPartInput[];
}

export interface PackedPart<T extends FileDraft = FileDraft> {
  id: string;
  title: string;
  partIndex: number;
  files: T[];
  estimatedBytes: number;
  oversized: boolean;
  preamble?: string;
  pinned?: boolean;
}

export interface AutoPackResult<T extends FileDraft = FileDraft> {
  parts: PackedPart<T>[];
  warnings: string[];
}

export function estimateDraftRenderedBytes(
  draft: FileDraft,
  customRoot = '',
  outputFormat: OutputFormat = 'markdown',
): number {
  const displayPath = normalizeRelativePath(
    toDisplayRelPath(draft.workspaceRelPath, customRoot) ??
      draft.workspaceRelPath,
  );
  const payloadBytes = fileLimitState(draft, ZERO_LIMITS).effectiveBytes;
  const noteBytes = utf8ByteLength(draft.prependedFileText ?? '');
  const rangeNotesBytes = draft.rangeRows.reduce(
    (sum, row) =>
      sum + utf8ByteLength(row.spec) + utf8ByteLength(row.prependedText) + 16,
    0,
  );
  const treeLineOverhead = utf8ByteLength(displayPath) + 16;
  const framingOverhead =
    outputFormat === 'xml'
      ? 96 + utf8ByteLength(displayPath)
      : 48 + utf8ByteLength(displayPath);

  return (
    payloadBytes +
    noteBytes +
    rangeNotesBytes +
    treeLineOverhead +
    framingOverhead
  );
}

export function autoPackFilesIntoParts<T extends AutoPackFileInput>(
  drafts: readonly T[],
  options: AutoPackOptions,
): AutoPackResult<T> {
  if (drafts.length === 0) {
    return { parts: [], warnings: [] };
  }

  const maxBytesPerPart =
    Number.isFinite(options.maxBytesPerPart) && options.maxBytesPerPart > 0
      ? Math.floor(options.maxBytesPerPart)
      : DEFAULT_PART_MAX_KB * BYTES_PER_KB;
  const baseOverheadBytes =
    options.baseOverheadBytes !== undefined &&
    Number.isFinite(options.baseOverheadBytes) &&
    options.baseOverheadBytes >= 0
      ? Math.floor(options.baseOverheadBytes)
      : DEFAULT_BASE_OVERHEAD_BYTES;
  const customRoot = options.customRoot ?? '';
  const parentTitle =
    options.parentTitle !== undefined && options.parentTitle.trim() !== ''
      ? options.parentTitle.trim()
      : 'Code Context';
  const outputFormat = options.outputFormat ?? 'markdown';
  const strategy: AutoPackStrategy =
    options.strategy === 'feature' ? 'feature' : 'directory';

  const trimmedShared = (options.sharedPreamble ?? '').trim();
  const sharedOverheadBytes =
    trimmedShared.length > 0
      ? utf8ByteLength(trimmedShared) + SPLIT_BANNER_AND_TREE_PAD_BYTES
      : SPLIT_BANNER_AND_TREE_PAD_BYTES;
  const trimmedTask = (options.taskInstructions ?? '').trim();
  const finalPartTaskBytes =
    trimmedTask.length > 0
      ? utf8ByteLength(trimmedTask) + TASK_SECTION_HEADER_PAD_BYTES
      : 0;
  const perPartFileBudget = Math.max(
    MIN_EFFECTIVE_PART_BUDGET_BYTES,
    maxBytesPerPart - baseOverheadBytes - sharedOverheadBytes,
  );

  const fileBytesOf = (draft: T): number =>
    estimateDraftRenderedBytes(draft, customRoot, outputFormat);
  const frameBytes = (
    fileBytes: number,
    preamble?: string,
    includeTask = false,
  ): number => {
    const preambleBytes = utf8ByteLength((preamble ?? '').trim());
    return (
      baseOverheadBytes +
      sharedOverheadBytes +
      preambleBytes +
      fileBytes +
      (includeTask ? finalPartTaskBytes : 0)
    );
  };
  const sumFileBytes = (files: readonly T[]): number =>
    files.reduce((sum, file) => sum + fileBytesOf(file), 0);

  const ordered = orderByTree(drafts, customRoot);
  const byPath = new Map<string, T>();
  for (const draft of ordered) {
    if (!byPath.has(draft.workspaceRelPath)) {
      byPath.set(draft.workspaceRelPath, draft);
    }
  }

  const claimedPaths = new Set<string>();
  const usedIds = new Set<string>();
  const pinnedPacked: PackedPart<T>[] = [];

  for (const pin of options.pinnedParts ?? []) {
    const id = pin.id.trim();
    if (id === '') {
      continue;
    }
    const files: T[] = [];
    for (const path of pin.filePaths) {
      if (claimedPaths.has(path)) {
        continue;
      }
      const draft = byPath.get(path);
      if (draft === undefined) {
        continue;
      }
      claimedPaths.add(path);
      files.push(draft);
    }
    usedIds.add(id);
    const preamble = pin.preamble?.trim() ? pin.preamble : undefined;
    const fileBytes = sumFileBytes(files);
    const estimatedBytes = frameBytes(fileBytes, preamble);
    pinnedPacked.push({
      id,
      title: pin.title.trim() !== '' ? pin.title : id,
      partIndex: pinnedPacked.length + 1,
      files,
      estimatedBytes,
      oversized: estimatedBytes > maxBytesPerPart,
      ...(preamble !== undefined ? { preamble } : {}),
      pinned: true,
    });
  }

  const unpinned = ordered.filter(
    (draft) => !claimedPaths.has(draft.workspaceRelPath),
  );
  let generated: PackedPart<T>[] = [];
  if (unpinned.length > 0) {
    generated =
      strategy === 'feature'
        ? packByFeature(unpinned)
        : packByDirectory(unpinned);
    generated = applyFinalTaskSpill(generated);
  } else if (finalPartTaskBytes > 0 && pinnedPacked.length > 0) {
    const last = pinnedPacked[pinnedPacked.length - 1]!;
    last.estimatedBytes += finalPartTaskBytes;
    last.oversized = last.estimatedBytes > maxBytesPerPart;
  }

  const parts = [...pinnedPacked, ...generated];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    part.partIndex = index + 1;
    if (!part.pinned) {
      const label = summarizeDirectoryAffinity(part.files, customRoot);
      part.title = `${parentTitle} - Part ${part.partIndex} (${label})`;
    }
  }

  return { parts, warnings: warningsFor(parts) };

  function packByDirectory(files: readonly T[]): PackedPart<T>[] {
    const parts: PackedPart<T>[] = [];
    let current: T[] = [];
    let currentBytes = 0;

    const flush = (): void => {
      if (current.length === 0) {
        return;
      }
      parts.push(makeGeneratedPart(current, currentBytes, false));
      current = [];
      currentBytes = 0;
    };

    for (const draft of files) {
      const fileBytes = fileBytesOf(draft);
      if (fileBytes > perPartFileBudget) {
        flush();
        parts.push(makeGeneratedPart([draft], fileBytes, true));
        continue;
      }
      if (current.length > 0 && currentBytes + fileBytes > perPartFileBudget) {
        flush();
      }
      current.push(draft);
      currentBytes += fileBytes;
    }
    flush();
    return parts;
  }

  function packByFeature(files: readonly T[]): PackedPart<T>[] {
    const clusters = clusterFilesByFeatureAffinity(files);
    const parts: PackedPart<T>[] = [];
    let current: T[] = [];
    let currentBytes = 0;

    const flush = (): void => {
      if (current.length === 0) {
        return;
      }
      parts.push(makeGeneratedPart(current, currentBytes, false));
      current = [];
      currentBytes = 0;
    };

    for (const cluster of clusters) {
      const clusterBytes = sumFileBytes(cluster);
      if (cluster.length === 1 && clusterBytes > perPartFileBudget) {
        flush();
        parts.push(makeGeneratedPart(cluster, clusterBytes, true));
        continue;
      }
      if (
        current.length > 0 &&
        currentBytes + clusterBytes > perPartFileBudget
      ) {
        flush();
      }
      if (clusterBytes > perPartFileBudget) {
        flush();
        const split = packByDirectory(cluster);
        parts.push(...split);
        continue;
      }
      current.push(...cluster);
      currentBytes += clusterBytes;
    }
    flush();
    return parts;
  }

  function makeGeneratedPart(
    files: T[],
    fileBytes: number,
    oversized: boolean,
  ): PackedPart<T> {
    const partIndex = pinnedPacked.length + 1;
    const estimatedBytes = frameBytes(fileBytes);
    return buildPackedPart(
      files,
      partIndex,
      estimatedBytes,
      oversized,
      customRoot,
      parentTitle,
      usedIds,
    );
  }

  function applyFinalTaskSpill(parts: PackedPart<T>[]): PackedPart<T>[] {
    if (finalPartTaskBytes <= 0 || parts.length === 0) {
      return parts;
    }
    const next = parts.map((part) => ({ ...part, files: [...part.files] }));
    const last = next[next.length - 1]!;
    const withTask = last.estimatedBytes + finalPartTaskBytes;
    if (last.files.length <= 1 || withTask <= maxBytesPerPart) {
      last.estimatedBytes = withTask;
      last.oversized = last.oversized || withTask > maxBytesPerPart;
      return next;
    }

    const spillFiles: T[] = [];
    while (last.files.length > 1) {
      const candidate = last.files[last.files.length - 1]!;
      const nextSpill = [candidate, ...spillFiles];
      const spillEstimated = frameBytes(
        sumFileBytes(nextSpill),
        undefined,
        true,
      );
      if (spillFiles.length > 0 && spillEstimated > maxBytesPerPart) {
        break;
      }
      last.files.pop();
      spillFiles.unshift(candidate);
      if (spillEstimated > maxBytesPerPart) {
        break;
      }
    }

    if (spillFiles.length === 0) {
      last.estimatedBytes = withTask;
      last.oversized = last.oversized || withTask > maxBytesPerPart;
      return next;
    }

    usedIds.delete(last.id);
    const lastBytes = sumFileBytes(last.files);
    const rebuiltLast = buildPackedPart(
      last.files,
      last.partIndex,
      frameBytes(lastBytes),
      lastBytes > perPartFileBudget,
      customRoot,
      parentTitle,
      usedIds,
    );
    const spillBytes = sumFileBytes(spillFiles);
    const spillEstimated = frameBytes(spillBytes, undefined, true);
    const spillPart = buildPackedPart(
      spillFiles,
      last.partIndex + 1,
      spillEstimated,
      spillEstimated > maxBytesPerPart,
      customRoot,
      parentTitle,
      usedIds,
    );
    next[next.length - 1] = rebuiltLast;
    next.push(spillPart);
    return next;
  }

  function warningsFor(parts: readonly PackedPart<T>[]): string[] {
    const warnings: string[] = [];
    const budgetLabel = (maxBytesPerPart / BYTES_PER_KB).toFixed(0);
    for (const part of parts) {
      if (!part.oversized || part.pinned || part.files.length !== 1) {
        continue;
      }
      const file = part.files[0]!;
      if (fileBytesOf(file) <= perPartFileBudget) {
        continue;
      }
      warnings.push(
        `Part ${part.partIndex} (${file.workspaceRelPath}) exceeds the ${budgetLabel} KB part budget (${(part.estimatedBytes / BYTES_PER_KB).toFixed(1)} KB). Consider switching it to Line Ranges mode.`,
      );
    }
    return warnings;
  }

  function clusterFilesByFeatureAffinity(files: readonly T[]): T[][] {
    const selectedByPath = new Map<string, number>();
    files.forEach((file, index) => {
      selectedByPath.set(normalizeRelativePath(file.workspaceRelPath), index);
    });

    const parent = files.map((_, index) => index);
    const componentBytes = files.map((file) => fileBytesOf(file));

    const find = (index: number): number => {
      let cursor = index;
      while (parent[cursor] !== cursor) {
        parent[cursor] = parent[parent[cursor]!]!;
        cursor = parent[cursor]!;
      }
      return cursor;
    };
    const union = (left: number, right: number): void => {
      const rootLeft = find(left);
      const rootRight = find(right);
      if (rootLeft === rootRight) {
        return;
      }
      if (
        componentBytes[rootLeft]! + componentBytes[rootRight]! >
        perPartFileBudget
      ) {
        return;
      }
      const [keep, drop] =
        rootLeft < rootRight ? [rootLeft, rootRight] : [rootRight, rootLeft];
      parent[drop] = keep;
      componentBytes[keep] = componentBytes[keep]! + componentBytes[drop]!;
    };

    const stemGroups = new Map<string, number[]>();
    files.forEach((file, index) => {
      const stem = normalizeFeatureStem(file.workspaceRelPath);
      if (stem === undefined) {
        return;
      }
      const group = stemGroups.get(stem);
      if (group !== undefined) {
        group.push(index);
      } else {
        stemGroups.set(stem, [index]);
      }
    });
    for (const group of stemGroups.values()) {
      if (group.length < 2 || group.length > MAX_STEM_GROUP) {
        continue;
      }
      for (let left = 0; left < group.length; left += 1) {
        for (let right = left + 1; right < group.length; right += 1) {
          union(group[left]!, group[right]!);
        }
      }
    }

    const inDegree = files.map(() => 0);
    const importPairs: [number, number][] = [];
    const seenPairs = new Set<string>();
    const selectionTree = treeFromPaths(
      files.map((file) => file.workspaceRelPath),
    );
    const aliasScopes = options.aliasScopes;
    files.forEach((file, importer) => {
      if (file.sourceText === undefined || file.sourceText === '') {
        return;
      }
      const rules = aliasRulesForPack(file.workspaceRelPath, aliasScopes);
      const hits = scanImports(
        selectionTree,
        file.workspaceRelPath,
        file.sourceText.slice(0, SOURCE_SCAN_CHARS),
        rules,
      );
      for (const hit of hits) {
        const target = selectedByPath.get(
          normalizeRelativePath(hit.workspaceRelPath),
        );
        if (target === undefined || target === importer) {
          continue;
        }
        const key = `${importer}->${target}`;
        if (seenPairs.has(key)) {
          continue;
        }
        seenPairs.add(key);
        importPairs.push([importer, target]);
        inDegree[target] = (inDegree[target] ?? 0) + 1;
      }
    });
    for (const [importer, target] of importPairs) {
      if ((inDegree[target] ?? 0) > HUB_IN_DEGREE_LIMIT) {
        continue;
      }
      union(importer, target);
    }

    const members = new Map<number, number[]>();
    files.forEach((_, index) => {
      const root = find(index);
      const group = members.get(root);
      if (group !== undefined) {
        group.push(index);
      } else {
        members.set(root, [index]);
      }
    });

    const clusters = [...members.values()].map((indexes) =>
      [...indexes].sort((left, right) => {
        const testDelta =
          Number(isTestPath(files[left]!.workspaceRelPath)) -
          Number(isTestPath(files[right]!.workspaceRelPath));
        return testDelta !== 0 ? testDelta : left - right;
      }),
    );

    const bucketOrder = new Map<string, number>();
    for (const indexes of clusters) {
      const lead = leadIndex(indexes, files);
      const bucket = directoryBucket(displayPathOf(files[lead]!, customRoot));
      const previous = bucketOrder.get(bucket);
      if (previous === undefined || lead < previous) {
        bucketOrder.set(bucket, lead);
      }
    }
    clusters.sort((left, right) => {
      const leftLead = leadIndex(left, files);
      const rightLead = leadIndex(right, files);
      const leftBucket =
        bucketOrder.get(
          directoryBucket(displayPathOf(files[leftLead]!, customRoot)),
        ) ?? leftLead;
      const rightBucket =
        bucketOrder.get(
          directoryBucket(displayPathOf(files[rightLead]!, customRoot)),
        ) ?? rightLead;
      if (leftBucket !== rightBucket) {
        return leftBucket - rightBucket;
      }
      return leftLead - rightLead;
    });

    return clusters.map((indexes) => indexes.map((index) => files[index]!));
  }
}

function orderByTree<T extends FileDraft>(
  drafts: readonly T[],
  customRoot: string,
): T[] {
  const byDisplay = new Map<string, T[]>();
  const displayPaths: string[] = [];
  for (const draft of drafts) {
    const display = displayPathOf(draft, customRoot);
    const list = byDisplay.get(display);
    if (list !== undefined) {
      list.push(draft);
    } else {
      byDisplay.set(display, [draft]);
      displayPaths.push(display);
    }
  }
  const ordered: T[] = [];
  const seen = new Set<T>();
  for (const path of treeOrder(displayPaths)) {
    const list = byDisplay.get(path);
    if (list === undefined) {
      continue;
    }
    for (const draft of list) {
      if (!seen.has(draft)) {
        seen.add(draft);
        ordered.push(draft);
      }
    }
  }
  for (const draft of drafts) {
    if (!seen.has(draft)) {
      ordered.push(draft);
    }
  }
  return ordered;
}

function buildPackedPart<T extends FileDraft>(
  files: T[],
  partIndex: number,
  estimatedBytes: number,
  oversized: boolean,
  customRoot: string,
  parentTitle: string,
  usedIds: Set<string>,
): PackedPart<T> {
  const dirLabel = summarizeDirectoryAffinity(files, customRoot);
  const dirSlug = presetSlug(dirLabel);
  const id = uniquePartId(dirSlug, usedIds);
  return {
    id,
    title: `${parentTitle} - Part ${partIndex} (${dirLabel})`,
    partIndex,
    files,
    estimatedBytes,
    oversized,
  };
}

function uniquePartId(baseSlug: string, usedIds: Set<string>): string {
  const slug = baseSlug.trim() === '' ? 'part' : baseSlug;
  if (!usedIds.has(slug)) {
    usedIds.add(slug);
    return slug;
  }
  let suffix = 2;
  while (usedIds.has(`${slug}-${suffix}`)) {
    suffix += 1;
  }
  const id = `${slug}-${suffix}`;
  usedIds.add(id);
  return id;
}

function summarizeDirectoryAffinity(
  files: readonly FileDraft[],
  customRoot: string,
): string {
  const counts = new Map<string, number>();
  for (const file of files) {
    const top = directoryBucket(displayPathOf(file, customRoot));
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  let bestLabel = 'files';
  let bestCount = -1;
  for (const [label, count] of counts) {
    if (count > bestCount) {
      bestLabel = label;
      bestCount = count;
    }
  }
  return bestLabel;
}

function displayPathOf(file: FileDraft, customRoot: string): string {
  return normalizeRelativePath(
    toDisplayRelPath(file.workspaceRelPath, customRoot) ??
      file.workspaceRelPath,
  );
}

function directoryBucket(displayPath: string): string {
  const segments = displayPath
    .split('/')
    .filter((segment) => segment.length > 0);
  if (segments.length <= 1) {
    return 'root';
  }
  if (segments.length >= 3) {
    return `${segments[0]}/${segments[1]}`;
  }
  return segments[0]!;
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

function isTestPath(path: string): boolean {
  const stem = basenameOf(path).replace(CODE_EXTENSION, '');
  return TEST_SUFFIX.test(stem);
}

function normalizeFeatureStem(path: string): string | undefined {
  const stem = basenameOf(path)
    .replace(CODE_EXTENSION, '')
    .replace(TEST_SUFFIX, '')
    .toLowerCase();
  if (stem.length < 3 || GENERIC_STEMS.has(stem)) {
    return undefined;
  }
  return stem;
}

function leadIndex(
  indexes: readonly number[],
  files: readonly { workspaceRelPath: string }[],
): number {
  const implementation = indexes.find(
    (index) => !isTestPath(files[index]!.workspaceRelPath),
  );
  return implementation ?? indexes[0]!;
}

function aliasRulesForPack(
  workspaceRelPath: string,
  scopes: readonly PathAliasScope[] | undefined,
): readonly PathAliasRule[] | undefined {
  if (scopes === undefined || scopes.length === 0) {
    return undefined;
  }
  const path = normalizeRelativePath(workspaceRelPath);
  let best: PathAliasScope | undefined;
  let bestLength = -1;
  for (const scope of scopes) {
    const directory = normalizeRelativePath(scope.directory);
    const matches =
      directory === '' ||
      path === directory ||
      path.startsWith(`${directory}/`);
    if (!matches || directory.length < bestLength) {
      continue;
    }
    if (directory.length === bestLength && best !== undefined) {
      continue;
    }
    best = scope;
    bestLength = directory.length;
  }
  return best === undefined || best.rules.length === 0 ? undefined : best.rules;
}

function treeFromPaths(paths: readonly string[]): WorkspaceNode {
  const root: WorkspaceNode = {
    name: '',
    workspaceRelPath: '',
    kind: 'directory',
    ignored: false,
    children: [],
  };
  for (const relPath of paths) {
    const normalized = normalizeRelativePath(relPath);
    if (normalized === '') {
      continue;
    }
    const parts = normalized.split('/');
    let directory = root;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const isFile = index === parts.length - 1;
      const workspaceRelPath = parts.slice(0, index + 1).join('/');
      const children = directory.children ?? [];
      directory.children = children;
      let child = children.find((entry) => entry.name === part);
      if (child === undefined) {
        child = {
          name: part,
          workspaceRelPath,
          kind: isFile ? 'file' : 'directory',
          ignored: false,
          ...(isFile ? {} : { children: [] }),
        };
        children.push(child);
      } else if (!isFile && child.kind === 'file') {
        child.kind = 'directory';
        child.children = child.children ?? [];
      }
      if (!isFile) {
        directory = child;
      }
    }
  }
  return root;
}
