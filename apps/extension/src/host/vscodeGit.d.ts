import type * as vscode from 'vscode';

/** Subset of the built-in Git extension's `GitExtension` export. */
export interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): GitAPI;
}

/** Subset of `vscode.git` API version 1. */
export interface GitAPI {
  readonly state: 'uninitialized' | 'initialized';
  readonly repositories: readonly GitRepository[];
  readonly onDidOpenRepository?: vscode.Event<GitRepository>;
  readonly onDidCloseRepository?: vscode.Event<GitRepository>;
  readonly onDidChangeState?: vscode.Event<'uninitialized' | 'initialized'>;
}

export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly state: GitRepositoryState;
  getBranches(query?: { remote?: boolean }): Promise<GitBranch[]>;
  /** Changes between two commits, branches, or other refs. `HEAD` is the current commit. */
  diffBetween(ref1: string, ref2: string): Promise<GitChange[]>;
  /** Working tree and index changes relative to `ref`. */
  diffWith(ref: string): Promise<GitChange[]>;
  /**
   * File contents at `ref`.
   * `path` is relative to `rootUri`. Throws when the blob does not exist.
   */
  show(ref: string, path: string): Promise<string>;
}

export interface GitRepositoryState {
  readonly HEAD?: GitRef;
  readonly workingTreeChanges: readonly GitChange[];
  readonly indexChanges: readonly GitChange[];
  readonly mergeChanges: readonly GitChange[];
  readonly onDidChange?: vscode.Event<void>;
}

export interface GitRef {
  readonly name?: string;
  readonly commit?: string;
}

/** `type` is the Git extension's numeric ref type. */
export interface GitBranch {
  readonly name?: string;
  readonly commit?: string;
  readonly type: number;
  readonly remote?: string;
}

/** `status` is the Git extension's numeric `Status` enum. */
export interface GitChange {
  readonly uri: vscode.Uri;
  readonly status: number;
}
