import { isBinaryPath } from './fileInspector';
import { toWorkspaceRelative } from './paths';
import { toDisplayRelPath } from './treeRenderer';

/** Structural tree node. The host `WorkspaceTreeNode` satisfies this. */
export interface VisibleTreeNode {
  name: string;
  workspaceRelPath: string;
  kind: 'file' | 'directory';
  ignored: boolean;
  children?: VisibleTreeNode[];
}

export interface VisibleRow {
  workspaceRelPath: string;
  name: string;
  kind: 'file' | 'directory';
  depth: number;
  ignored: boolean;
  expanded: boolean;
}

export function findTreeNode<T extends VisibleTreeNode>(
  tree: T,
  workspaceRelPath: string,
): T | undefined {
  const relative = toWorkspaceRelative(workspaceRelPath);
  if (relative === undefined) {
    return undefined;
  }
  if (relative === '') {
    return tree.workspaceRelPath === '' ? tree : undefined;
  }
  let current: T | undefined = tree;
  for (const part of relative.split('/')) {
    const children = current.children as readonly T[] | undefined;
    current = children?.find((child) => child.name === part);
    if (current === undefined) {
      return undefined;
    }
  }
  return current;
}

/** A file is inside the custom root when it has a display path. The root directory itself is not a file. */
export function isInsideCustomRoot(
  workspaceRelPath: string,
  customRoot: string,
): boolean {
  return toDisplayRelPath(workspaceRelPath, customRoot) !== undefined;
}

/** Directory paths from the workspace root down to, but not including, the file. */
export function ancestorDirectories(workspaceRelPath: string): string[] {
  const relative = toWorkspaceRelative(workspaceRelPath);
  if (relative === undefined || relative === '') {
    return [];
  }
  const parts = relative.split('/');
  const directories: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    directories.push(parts.slice(0, index + 1).join('/'));
  }
  return directories;
}

/**
 * Rows under `customRoot`. The root row itself is omitted.
 * Collapsed directories hide their children. A non-empty filter keeps name matches
 * and their ancestors, and opens those ancestors in the projection only.
 */
export function projectVisibleRows(
  tree: VisibleTreeNode,
  customRoot: string,
  expanded: ReadonlySet<string>,
  filter: string,
): VisibleRow[] {
  const root = findTreeNode(tree, customRoot);
  if (root === undefined || root.kind !== 'directory') {
    return [];
  }
  const query = filter.trim().toLocaleLowerCase();
  const rows: VisibleRow[] = [];
  if (query.length === 0) {
    appendChildren(root, 0, query, expanded, rows);
    return rows;
  }
  const matchedSubtree = new Set<VisibleTreeNode>();
  const matchingDescendant = new Set<VisibleTreeNode>();
  collectMatches(root, query, matchedSubtree, matchingDescendant);
  appendChildren(
    root,
    0,
    query,
    expanded,
    rows,
    matchedSubtree,
    matchingDescendant,
  );
  return rows;
}

/**
 * Directory paths Expand All should open. Ignored directories and everything
 * inside them are omitted. The custom root itself is not included; its children
 * are already the top of the projection.
 */
export function expandAllDirectories(
  tree: VisibleTreeNode,
  customRoot: string,
): string[] {
  const root = findTreeNode(tree, customRoot);
  if (root === undefined || root.kind !== 'directory') {
    return [];
  }
  const paths: string[] = [];
  collectExpandable(root, paths);
  return paths;
}

/** Visible files that Select All should check. Gitignored files and known binary extensions are skipped. */
export function selectAllVisible(rows: readonly VisibleRow[]): string[] {
  const selected: string[] = [];
  for (const row of rows) {
    if (
      row.kind !== 'file' ||
      row.ignored ||
      isBinaryPath(row.workspaceRelPath)
    ) {
      continue;
    }
    selected.push(row.workspaceRelPath);
  }
  return selected;
}

function appendChildren(
  directory: VisibleTreeNode,
  depth: number,
  query: string,
  expanded: ReadonlySet<string>,
  rows: VisibleRow[],
  matchedSubtree?: ReadonlySet<VisibleTreeNode>,
  matchingDescendant?: ReadonlySet<VisibleTreeNode>,
): void {
  for (const child of directory.children ?? []) {
    if (
      query.length > 0 &&
      matchedSubtree !== undefined &&
      !matchedSubtree.has(child)
    ) {
      continue;
    }
    const childExpanded =
      child.kind === 'directory' &&
      (query.length > 0
        ? matchingDescendant?.has(child) === true
        : expanded.has(child.workspaceRelPath));
    rows.push({
      workspaceRelPath: child.workspaceRelPath,
      name: child.name,
      kind: child.kind,
      depth,
      ignored: child.ignored,
      expanded: childExpanded,
    });
    if (child.kind === 'directory' && childExpanded) {
      appendChildren(
        child,
        depth + 1,
        query,
        expanded,
        rows,
        matchedSubtree,
        matchingDescendant,
      );
    }
  }
}

function collectMatches(
  node: VisibleTreeNode,
  query: string,
  matchedSubtree: Set<VisibleTreeNode>,
  matchingDescendant: Set<VisibleTreeNode>,
): boolean {
  let childMatched = false;
  for (const child of node.children ?? []) {
    if (collectMatches(child, query, matchedSubtree, matchingDescendant)) {
      childMatched = true;
    }
  }
  if (childMatched) {
    matchingDescendant.add(node);
  }
  if (childMatched || node.name.toLocaleLowerCase().includes(query)) {
    matchedSubtree.add(node);
    return true;
  }
  return false;
}

function collectExpandable(directory: VisibleTreeNode, paths: string[]): void {
  for (const child of directory.children ?? []) {
    if (child.kind !== 'directory' || child.ignored) {
      continue;
    }
    paths.push(child.workspaceRelPath);
    collectExpandable(child, paths);
  }
}
