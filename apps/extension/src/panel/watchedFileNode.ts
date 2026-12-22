import { findWorkspaceNode } from '@ccb/core/selection';
import {
  isPathIgnored,
  type GitignoreEngine,
  type WorkspaceNode,
} from '@ccb/core/workspaceScanner';

/** File node for a watcher create. Ignore state comes from the parent and the cached gitignore. */
export function createWatchedFileNode(
  tree: WorkspaceNode,
  workspaceRelPath: string,
  gitignore: GitignoreEngine,
): WorkspaceNode {
  const slash = workspaceRelPath.lastIndexOf('/');
  const parentRelDir = slash === -1 ? '' : workspaceRelPath.slice(0, slash);
  const parent =
    parentRelDir === '' ? tree : findWorkspaceNode(tree, parentRelDir);
  return {
    name: slash === -1 ? workspaceRelPath : workspaceRelPath.slice(slash + 1),
    workspaceRelPath,
    kind: 'file',
    ignored:
      parent?.ignored === true ||
      isPathIgnored(gitignore, workspaceRelPath, 'file'),
  };
}
