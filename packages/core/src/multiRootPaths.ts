import type {
  ContextPreset,
  PresetSnapshot,
  SavedPresetFile,
} from './protocol';
import {
  scanWorkspaceWithIgnore,
  type GitignoreEngine,
  type ScanOptions,
  type WorkspaceFs,
  type WorkspaceNode,
} from './workspaceScanner';

/** Unified multi-root scope id used by the panel, webview, and MCP. */
export const MULTI_ROOT_SCOPE_ID = 'all';

/** Builder session key for the unified multi-root workspace. */
export const MULTI_ROOT_SESSION_KEY = 'multi-root://all';

export function unifiedScopeLabel(rootCount: number): string {
  return `All Workspaces (${rootCount})`;
}

export interface WorkspaceRootDescriptor {
  /** Stable folder URI key (from workspaceFolderKey / workspaceUriKey). */
  folderKey: string;
  /** Raw folder display name (folder.name). */
  rawName: string;
}

export interface AllocatedWorkspaceRoot extends WorkspaceRootDescriptor {
  /** Safe single-segment POSIX directory alias (e.g. 'api', 'web', 'app-2'). */
  alias: string;
}

/**
 * Sanitizes raw folder names (replacing '/', '\', ':' or empty names) and
 * disambiguates collisions deterministically ('app', 'app-2', 'app-3').
 */
export function allocateWorkspaceRootAliases(
  roots: readonly WorkspaceRootDescriptor[],
): AllocatedWorkspaceRoot[] {
  const used = new Set<string>();
  return roots.map((root, idx) => {
    const cleaned =
      root.rawName
        .trim()
        .replace(/[\\/:]+/g, '-')
        .replace(/^\.+|\.+$/g, '') || `workspace-${idx + 1}`;
    let alias = cleaned;
    let suffix = 2;
    while (used.has(alias.toLowerCase())) {
      alias = `${cleaned}-${suffix}`;
      suffix += 1;
    }
    used.add(alias.toLowerCase());
    return { ...root, alias };
  });
}

/**
 * Splits a composite POSIX path ('api/src/index.ts' or 'api') into `{ alias, innerRelPath }`.
 * Returns `undefined` if the leading segment does not match a mounted alias or if `innerRelPath`
 * attempts `..` traversal.
 */
export function splitCompositeRelPath(
  compositeRelPath: string,
  knownAliases: ReadonlySet<string>,
): { alias: string; innerRelPath: string } | undefined {
  const normalized = compositeRelPath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalized) {
    return undefined;
  }
  const slashIdx = normalized.indexOf('/');
  const alias = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx);
  if (!knownAliases.has(alias)) {
    return undefined;
  }
  const innerRelPath = slashIdx === -1 ? '' : normalized.slice(slashIdx + 1);
  if (innerRelPath.split('/').some((seg) => seg === '..')) {
    return undefined;
  }
  return { alias, innerRelPath };
}

export function prefixWithAlias(
  workspaceRelPath: string,
  alias: string,
): string {
  if (workspaceRelPath === '') {
    return '';
  }
  if (workspaceRelPath === alias || workspaceRelPath.startsWith(`${alias}/`)) {
    return workspaceRelPath;
  }
  return `${alias}/${workspaceRelPath}`;
}

/** `undefined` when `workspaceRelPath` is not under `alias`. `""` is the alias directory itself. */
export function stripAliasPrefix(
  workspaceRelPath: string,
  alias: string,
): string | undefined {
  if (workspaceRelPath === alias) {
    return '';
  }
  const prefix = `${alias}/`;
  if (workspaceRelPath.startsWith(prefix)) {
    return workspaceRelPath.slice(prefix.length);
  }
  return undefined;
}

/**
 * Recursively clones a single folder's scanned tree under a directory named `alias`.
 * Every descendant `workspaceRelPath` is prefixed with `${alias}/`.
 */
export function prefixWorkspaceTree(
  rootNode: WorkspaceNode,
  alias: string,
): WorkspaceNode {
  return {
    name: alias,
    workspaceRelPath: alias,
    kind: 'directory',
    ignored: false,
    children: (rootNode.children ?? []).map((child) =>
      prefixNode(child, alias),
    ),
  };
}

/**
 * Wraps each mounted folder tree under a synthetic workspace root.
 * `tree` is the unprefixed scan of that folder.
 */
export function buildCompositeSuperTree(
  mountedTrees: readonly { alias: string; tree: WorkspaceNode }[],
): WorkspaceNode {
  return {
    name: '',
    workspaceRelPath: '',
    kind: 'directory',
    ignored: false,
    children: mountedTrees.map(({ alias, tree }) =>
      prefixWorkspaceTree(tree, alias),
    ),
  };
}

/** Inverse of {@link prefixWorkspaceTree} for one mounted alias directory. */
export function unprefixWorkspaceTree(
  node: WorkspaceNode,
  alias: string,
): WorkspaceNode {
  const strip = (path: string): string => {
    if (path === alias) {
      return '';
    }
    const prefix = `${alias}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  };
  const walk = (current: WorkspaceNode): WorkspaceNode => {
    const next: WorkspaceNode = {
      name: current.workspaceRelPath === alias ? '' : current.name,
      workspaceRelPath: strip(current.workspaceRelPath),
      kind: current.kind,
      ignored: current.ignored,
    };
    if (current.children !== undefined) {
      next.children = current.children.map(walk);
    }
    return next;
  };
  if (node.workspaceRelPath === alias && node.kind === 'directory') {
    return {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: (node.children ?? []).map(walk),
    };
  }
  return walk(node);
}

export type SingleRootSelection =
  | { kind: 'empty' }
  | { kind: 'single'; alias: string; strippedPaths: string[] }
  | { kind: 'multi'; aliases: string[] };

/**
 * Inspects selected file paths in unified mode so preset saving knows whether all files
 * belong to a single workspace root (portable) or span 2+ roots (`multiRoot: true`).
 */
export function detectSingleRootSelection(
  compositePaths: readonly string[],
  knownAliases: ReadonlySet<string>,
): SingleRootSelection {
  if (compositePaths.length === 0) {
    return { kind: 'empty' };
  }
  const aliases: string[] = [];
  const seen = new Set<string>();
  const stripped: string[] = [];
  for (const path of compositePaths) {
    const split = splitCompositeRelPath(path, knownAliases);
    if (split === undefined) {
      return { kind: 'multi', aliases: [...seen] };
    }
    if (!seen.has(split.alias)) {
      seen.add(split.alias);
      aliases.push(split.alias);
    }
    if (seen.size > 1) {
      return { kind: 'multi', aliases };
    }
    stripped.push(split.innerRelPath);
  }
  const alias = aliases[0];
  if (alias === undefined) {
    return { kind: 'empty' };
  }
  return { kind: 'single', alias, strippedPaths: stripped };
}

/**
 * Scan each mounted root with its own `.gitignore`, then combine the trees.
 * A rule in one folder never applies to another folder.
 */
export async function scanCompositeTree(
  roots: readonly { alias: string; access: WorkspaceFs }[],
  options?: ScanOptions,
): Promise<{
  tree: WorkspaceNode;
  engines: readonly { alias: string; gitignore: GitignoreEngine }[];
}> {
  const scanned = await Promise.all(
    roots.map(async (root) => {
      const result = await scanWorkspaceWithIgnore(root.access, options);
      return {
        alias: root.alias,
        tree: result.tree,
        gitignore: result.gitignore,
      };
    }),
  );
  return {
    tree: buildCompositeSuperTree(
      scanned.map(({ alias, tree }) => ({ alias, tree })),
    ),
    engines: scanned.map(({ alias, gitignore }) => ({ alias, gitignore })),
  };
}

/**
 * Project a single-repo preset into the unified super-tree.
 * `multiRoot: true` presets already use `<alias>/...` paths and are returned unchanged.
 */
export function projectPresetToUnifiedView(
  preset: ContextPreset,
  ownerAlias: string,
): ContextPreset {
  if (preset.multiRoot === true) {
    return preset;
  }
  const prefixFile = (file: SavedPresetFile): SavedPresetFile => ({
    ...file,
    workspaceRelPath: prefixWithAlias(file.workspaceRelPath, ownerAlias),
  });
  const parts = preset.parts?.map((part) => ({
    ...part,
    files: part.files.map(prefixFile),
  }));
  const files =
    preset.mode === 'split' && parts !== undefined
      ? parts.flatMap((part) => part.files)
      : preset.files.map(prefixFile);
  const customRoot =
    preset.customRoot.trim() === ''
      ? preset.customRoot
      : prefixWithAlias(preset.customRoot.trim(), ownerAlias);
  return {
    ...preset,
    customRoot,
    files,
    ...(parts !== undefined ? { parts } : {}),
    ownerAlias,
  };
}

export interface PreparedUnifiedSave {
  multiRoot: boolean;
  targetAlias: string | undefined;
  normalizedSnapshot: PresetSnapshot;
}

/** Strip a single-root unified selection into a portable preset, or keep cross-root prefixes. */
export function prepareUnifiedSnapshotForSave(
  snapshot: PresetSnapshot,
  knownAliases: ReadonlySet<string>,
): PreparedUnifiedSave {
  const detected = detectSingleRootSelection(
    collectSnapshotPaths(snapshot),
    knownAliases,
  );
  if (detected.kind !== 'single') {
    return {
      multiRoot: true,
      targetAlias: undefined,
      normalizedSnapshot: snapshot,
    };
  }
  const alias = detected.alias;
  const stripFile = (file: SavedPresetFile): SavedPresetFile => ({
    ...file,
    workspaceRelPath:
      stripAliasPrefix(file.workspaceRelPath, alias) ?? file.workspaceRelPath,
  });
  const parts = snapshot.parts?.map((part) => ({
    ...part,
    files: part.files.map(stripFile),
  }));
  const files =
    snapshot.mode === 'split' && parts !== undefined
      ? parts.flatMap((part) => part.files)
      : snapshot.files.map(stripFile);
  return {
    multiRoot: false,
    targetAlias: alias,
    normalizedSnapshot: {
      ...snapshot,
      customRoot: stripCustomRoot(snapshot.customRoot, alias),
      files,
      ...(parts !== undefined ? { parts } : {}),
      multiRoot: undefined,
    },
  };
}

function collectSnapshotPaths(snapshot: PresetSnapshot): string[] {
  if (
    snapshot.mode === 'split' &&
    snapshot.parts !== undefined &&
    snapshot.parts.length > 0
  ) {
    return snapshot.parts.flatMap((part) =>
      part.files.map((file) => file.workspaceRelPath),
    );
  }
  return snapshot.files.map((file) => file.workspaceRelPath);
}

function stripCustomRoot(customRoot: string, alias: string): string {
  if (customRoot === alias) {
    return '';
  }
  const stripped = stripAliasPrefix(customRoot, alias);
  return stripped === undefined ? customRoot : stripped;
}

function prefixNode(node: WorkspaceNode, alias: string): WorkspaceNode {
  const next: WorkspaceNode = {
    name: node.name,
    workspaceRelPath:
      node.workspaceRelPath === ''
        ? alias
        : `${alias}/${node.workspaceRelPath}`,
    kind: node.kind,
    ignored: node.ignored,
  };
  if (node.children !== undefined) {
    next.children = node.children.map((child) => prefixNode(child, alias));
  }
  return next;
}
