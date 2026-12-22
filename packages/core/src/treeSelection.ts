/**
 * Folder-checkbox selection over a scanned tree.
 * This module does not read the filesystem. `ignored` is already computed by the host.
 */

export interface SelectionNode {
  workspaceRelPath: string;
  kind: 'file' | 'directory';
  ignored: boolean;
  children?: readonly SelectionNode[];
}

export type CheckState = 'checked' | 'unchecked' | 'indeterminate';

/**
 * Files a folder checkbox selects. Ignored files are omitted when
 * `respectGitignore` is true. Ignored directories are still walked so a
 * negated (un-ignored) file inside them can be selected. An explicit click
 * on one ignored file is not this helper.
 */
export function filesIncludedByFolderCheck(
  node: SelectionNode,
  respectGitignore: boolean,
): string[] {
  const files: string[] = [];
  collectFiles(node, respectGitignore, files);
  return files;
}

/**
 * Checked when every candidate file is selected and no extra descendant is selected.
 * Unchecked when nothing under the folder is selected. Otherwise indeterminate.
 */
export function folderCheckState(
  node: SelectionNode,
  selected: ReadonlySet<string>,
  respectGitignore: boolean,
  isInsideRoot: (workspaceRelPath: string) => boolean,
): CheckState {
  const candidates = filesIncludedByFolderCheck(node, respectGitignore).filter(
    isInsideRoot,
  );
  const checkedDescendants = filesIncludedByFolderCheck(node, false).filter(
    (workspaceRelPath) =>
      selected.has(workspaceRelPath) && isInsideRoot(workspaceRelPath),
  );
  if (checkedDescendants.length === 0) {
    return 'unchecked';
  }
  const candidateSet = new Set(candidates);
  const allCandidatesChecked =
    candidates.length > 0 &&
    candidates.every((workspaceRelPath) => selected.has(workspaceRelPath));
  const onlyCandidates = checkedDescendants.every((workspaceRelPath) =>
    candidateSet.has(workspaceRelPath),
  );
  if (allCandidatesChecked && onlyCandidates) {
    return 'checked';
  }
  return 'indeterminate';
}

interface FolderTally {
  candidateCount: number;
  checkedCandidateCount: number;
  checkedExtraCount: number;
}

/**
 * One bottom-up pass of {@link folderCheckState} for every directory.
 * File rows are not stored. A missing directory reads as unchecked.
 */
export function computeFolderCheckStates(
  root: SelectionNode,
  selected: ReadonlySet<string>,
  respectGitignore: boolean,
  isInsideRoot: (workspaceRelPath: string) => boolean,
): ReadonlyMap<string, CheckState> {
  const states = new Map<string, CheckState>();
  tallyFolder(
    root,
    selected,
    respectGitignore,
    isInsideRoot,
    states,
    touchedDirectories(selected),
  );
  return states;
}

function touchedDirectories(selected: ReadonlySet<string>): Set<string> {
  const touched = new Set<string>();
  if (selected.size > 0) {
    touched.add('');
  }
  for (const path of selected) {
    const parts = path.split('/');
    for (let index = 0; index < parts.length - 1; index += 1) {
      touched.add(parts.slice(0, index + 1).join('/'));
    }
  }
  return touched;
}

function tallyFolder(
  node: SelectionNode,
  selected: ReadonlySet<string>,
  respectGitignore: boolean,
  isInsideRoot: (workspaceRelPath: string) => boolean,
  states: Map<string, CheckState>,
  touchedDirs: ReadonlySet<string>,
): FolderTally {
  if (node.kind === 'file') {
    if (node.workspaceRelPath === '' || !isInsideRoot(node.workspaceRelPath)) {
      return {
        candidateCount: 0,
        checkedCandidateCount: 0,
        checkedExtraCount: 0,
      };
    }
    const isCandidate = !respectGitignore || !node.ignored;
    const isChecked = selected.has(node.workspaceRelPath);
    return {
      candidateCount: isCandidate ? 1 : 0,
      checkedCandidateCount: isCandidate && isChecked ? 1 : 0,
      checkedExtraCount: !isCandidate && isChecked ? 1 : 0,
    };
  }
  if (
    respectGitignore &&
    node.ignored &&
    !touchedDirs.has(node.workspaceRelPath)
  ) {
    states.set(node.workspaceRelPath, 'unchecked');
    return {
      candidateCount: 0,
      checkedCandidateCount: 0,
      checkedExtraCount: 0,
    };
  }
  const total: FolderTally = {
    candidateCount: 0,
    checkedCandidateCount: 0,
    checkedExtraCount: 0,
  };
  for (const child of node.children ?? []) {
    const tally = tallyFolder(
      child,
      selected,
      respectGitignore,
      isInsideRoot,
      states,
      touchedDirs,
    );
    total.candidateCount += tally.candidateCount;
    total.checkedCandidateCount += tally.checkedCandidateCount;
    total.checkedExtraCount += tally.checkedExtraCount;
  }
  const checked = total.checkedCandidateCount + total.checkedExtraCount;
  const state: CheckState =
    checked === 0
      ? 'unchecked'
      : total.candidateCount > 0 &&
          total.checkedCandidateCount === total.candidateCount &&
          total.checkedExtraCount === 0
        ? 'checked'
        : 'indeterminate';
  states.set(node.workspaceRelPath, state);
  return total;
}

function collectFiles(
  node: SelectionNode,
  respectGitignore: boolean,
  files: string[],
): void {
  if (node.kind === 'file') {
    if (node.workspaceRelPath.length === 0) {
      return;
    }
    if (!respectGitignore || !node.ignored) {
      files.push(node.workspaceRelPath);
    }
    return;
  }
  for (const child of node.children ?? []) {
    collectFiles(child, respectGitignore, files);
  }
}
