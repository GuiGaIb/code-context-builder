import { comparePathSegments, normalizeRelativePath } from './paths';
import type { TreeStyle } from './types';

interface TreeConnectors {
  intermediate: string;
  last: string;
  vertical: string;
  empty: string;
}

const UNICODE_CONNECTORS: TreeConnectors = {
  intermediate: '├── ',
  last: '└── ',
  vertical: '│   ',
  empty: '    ',
};

const ASCII_CONNECTORS: TreeConnectors = {
  intermediate: '|-- ',
  // Backtick + "-- " keeps the branch 4 columns wide, matching "|-- ".
  last: '`-- ',
  vertical: '|   ',
  empty: '    ',
};

interface TreeNode {
  name: string;
  children: Map<string, TreeNode>;
}

/**
 * Path of `workspaceRelPath` relative to `customRootRelToWorkspace`.
 * Returns `undefined` when the file is outside the custom root.
 * `""` and `"."` both mean the workspace root.
 */
export function toDisplayRelPath(
  workspaceRelPath: string,
  customRootRelToWorkspace: string,
): string | undefined {
  const file = normalizeRelativePath(workspaceRelPath);
  const root = normalizeRelativePath(customRootRelToWorkspace);
  if (root === '' || root === '.') {
    return file;
  }
  if (file === root) {
    return undefined;
  }
  const prefix = `${root}/`;
  if (!file.startsWith(prefix)) {
    return undefined;
  }
  return file.slice(prefix.length);
}

export function renderTree(
  displayRelPaths: readonly string[],
  style: TreeStyle,
): string {
  return walkTree(displayRelPaths, style).text;
}

/** Checked files in the same depth-first order as {@link renderTree}. */
export function treeOrder(displayRelPaths: readonly string[]): string[] {
  return walkTree(displayRelPaths, 'unicode').orderedPaths;
}

/** Files in {@link treeOrder}, preserving the original order of duplicate paths. */
export function orderSelectedFiles<T extends { displayRelPath: string }>(
  files: readonly T[],
): T[] {
  const entries = files.map((file) => ({
    file,
    path: normalizeRelativePath(file.displayRelPath),
  }));
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const group = groups.get(entry.path);
    if (group) {
      group.push(entry.file);
    } else {
      groups.set(entry.path, [entry.file]);
    }
  }

  const ordered: T[] = [];
  for (const path of treeOrder(entries.map((entry) => entry.path))) {
    const group = groups.get(path);
    if (group) {
      ordered.push(...group);
    }
  }
  return ordered;
}

function walkTree(
  displayRelPaths: readonly string[],
  style: TreeStyle,
): { text: string; orderedPaths: string[] } {
  const root = buildTree(displayRelPaths);
  const connectors = style === 'ascii' ? ASCII_CONNECTORS : UNICODE_CONNECTORS;
  const lines: string[] = [];
  const orderedPaths: string[] = [];
  renderChildren(root, '', true, '', connectors, lines, orderedPaths);
  return { text: lines.join('\n'), orderedPaths };
}

function buildTree(displayRelPaths: readonly string[]): TreeNode {
  const root: TreeNode = { name: '', children: new Map() };
  for (const displayRelPath of displayRelPaths) {
    const parts = normalizeRelativePath(displayRelPath)
      .split('/')
      .filter((part) => part.length > 0);
    if (parts.length === 0) {
      continue;
    }
    let node = root;
    for (const part of parts) {
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
  }
  return root;
}

function renderChildren(
  node: TreeNode,
  prefix: string,
  atTop: boolean,
  parentPath: string,
  connectors: TreeConnectors,
  lines: string[],
  orderedPaths: string[],
): void {
  const children = [...node.children.values()].sort((left, right) =>
    comparePathSegments(left.name, right.name),
  );

  children.forEach((child, index) => {
    const isLast = index === children.length - 1;
    const childPath =
      parentPath.length > 0 ? `${parentPath}/${child.name}` : child.name;
    const isDirectory = child.children.size > 0;
    const label = isDirectory ? `${child.name}/` : child.name;

    if (!isDirectory) {
      orderedPaths.push(childPath);
    }

    if (atTop) {
      lines.push(label);
      renderChildren(
        child,
        '',
        false,
        childPath,
        connectors,
        lines,
        orderedPaths,
      );
      return;
    }

    const connector = isLast ? connectors.last : connectors.intermediate;
    lines.push(`${prefix}${connector}${label}`);
    const nextPrefix =
      prefix + (isLast ? connectors.empty : connectors.vertical);
    renderChildren(
      child,
      nextPrefix,
      false,
      childPath,
      connectors,
      lines,
      orderedPaths,
    );
  });
}
