export interface WorkspaceNode {
  name: string;
  /** POSIX path relative to the workspace root. `""` is the root. */
  workspaceRelPath: string;
  kind: 'file' | 'directory';
  /** Gitignore status for `workspaceRelPath`. Independent of any custom root. */
  ignored: boolean;
  children?: WorkspaceNode[];
}
