import { comparePathSegments } from './paths';
import type { WorkspaceNode } from './workspaceNode';

/** Remove a file or directory. Parent directories stay, including when they become empty. */
export function removeWorkspaceNode(
  tree: WorkspaceNode,
  workspaceRelPath: string,
): WorkspaceNode | undefined {
  const parts = workspaceRelPath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return undefined;
  }
  return removeNodeAt(tree, parts);
}

function removeNodeAt(
  node: WorkspaceNode,
  parts: readonly string[],
): WorkspaceNode | undefined {
  if (
    node.kind !== 'directory' ||
    node.children === undefined ||
    parts.length === 0
  ) {
    return undefined;
  }
  const [head, ...rest] = parts;
  if (head === undefined) {
    return undefined;
  }
  const index = node.children.findIndex((child) => child.name === head);
  if (index < 0) {
    return undefined;
  }
  const child = node.children[index];
  if (child === undefined) {
    return undefined;
  }
  if (rest.length === 0) {
    return {
      ...node,
      children: node.children.filter((_, childIndex) => childIndex !== index),
    };
  }
  const nextChild = removeNodeAt(child, rest);
  if (nextChild === undefined) {
    return undefined;
  }
  const children = node.children.slice();
  children[index] = nextChild;
  return { ...node, children };
}

/** Insert or replace `node` under `parentRelDir` (`""` is the workspace root). */
export function upsertWorkspaceChild(
  tree: WorkspaceNode,
  parentRelDir: string,
  node: WorkspaceNode,
): WorkspaceNode {
  if (parentRelDir === '') {
    return replaceChild(tree, node);
  }
  const parts = parentRelDir.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return tree;
  }
  return upsertAt(tree, parts, node) ?? tree;
}

function upsertAt(
  directory: WorkspaceNode,
  parts: readonly string[],
  node: WorkspaceNode,
): WorkspaceNode | undefined {
  if (
    directory.kind !== 'directory' ||
    directory.children === undefined ||
    parts.length === 0
  ) {
    return undefined;
  }
  const [head, ...rest] = parts;
  if (head === undefined) {
    return undefined;
  }
  const index = directory.children.findIndex((child) => child.name === head);
  if (index < 0) {
    return undefined;
  }
  const child = directory.children[index];
  if (child === undefined) {
    return undefined;
  }
  const nextChild =
    rest.length === 0 ? replaceChild(child, node) : upsertAt(child, rest, node);
  if (nextChild === undefined) {
    return undefined;
  }
  const children = directory.children.slice();
  children[index] = nextChild;
  return { ...directory, children };
}

function replaceChild(
  directory: WorkspaceNode,
  node: WorkspaceNode,
): WorkspaceNode {
  const children = (directory.children ?? []).filter(
    (child) => child.name !== node.name,
  );
  children.push(node);
  children.sort((left, right) => comparePathSegments(left.name, right.name));
  return { ...directory, children };
}

export function applyWorkspaceTreePatch(
  tree: WorkspaceNode,
  patch: {
    upsertedNodes?: readonly { parentRelDir: string; node: WorkspaceNode }[];
    deletedPaths?: readonly string[];
  },
): WorkspaceNode {
  let next = tree;
  for (const deleted of patch.deletedPaths ?? []) {
    next = removeWorkspaceNode(next, deleted) ?? next;
  }
  for (const { parentRelDir, node } of patch.upsertedNodes ?? []) {
    next = upsertWorkspaceChild(next, parentRelDir, node);
  }
  return next;
}
