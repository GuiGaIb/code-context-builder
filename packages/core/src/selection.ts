import { isGitInternalPath, toWorkspaceRelative } from './paths';
import { filesIncludedByFolderCheck } from './treeSelection';
import { findTreeNode } from './visibleTree';
import type { WorkspaceNode } from './workspaceNode';

export { isGitInternalPath };

/**
 * Resolve one workspace-relative path against a scanned tree.
 * `""` is the root. `..` does not resolve.
 */
export function findWorkspaceNode(
  tree: WorkspaceNode,
  workspaceRelPath: string,
): WorkspaceNode | undefined {
  return findTreeNode(tree, workspaceRelPath);
}

/**
 * Explorer selection to workspace-relative file paths.
 * An explicit file is kept when it is gitignored. A directory expands through
 * `filesIncludedByFolderCheck`. Missing paths and `.git` internals are dropped.
 */
export function expandSelection(
  tree: WorkspaceNode,
  workspaceRelPaths: readonly string[],
  respectGitignore: boolean,
): string[] {
  const selected: string[] = [];
  const seen = new Set<string>();

  const add = (workspaceRelPath: string): void => {
    if (
      workspaceRelPath.length === 0 ||
      seen.has(workspaceRelPath) ||
      isGitInternalPath(workspaceRelPath)
    ) {
      return;
    }
    seen.add(workspaceRelPath);
    selected.push(workspaceRelPath);
  };

  for (const rawPath of workspaceRelPaths) {
    if (
      isGitInternalPath(rawPath) ||
      toWorkspaceRelative(rawPath) === undefined
    ) {
      continue;
    }
    const node = findWorkspaceNode(tree, rawPath);
    if (node === undefined) {
      continue;
    }
    if (node.kind === 'file') {
      add(node.workspaceRelPath);
      continue;
    }
    for (const file of filesIncludedByFolderCheck(node, respectGitignore)) {
      add(file);
    }
  }

  return selected;
}
