/** One row in the Git ref quick pick. A missing `ref` means uncommitted changes. */
export interface GitRefChoice {
  ref?: string;
  label: string;
  description?: string;
}

const PRIORITY_BRANCHES = ['main', 'master', 'develop'] as const;

/**
 * Quick-pick order: uncommitted, last commit, then `main` / `master` / `develop`, then every other name.
 * Duplicate and blank names are dropped. Does not call Git.
 */
export function gitRefChoices(branchNames: readonly string[]): GitRefChoice[] {
  const branches = orderedBranchNames(branchNames);
  return [
    { label: 'Working Tree & Staged (Uncommitted)' },
    { ref: 'HEAD~1', label: 'HEAD~1 (Last Commit)' },
    ...branches.map((name) => {
      const choice: GitRefChoice = { ref: name, label: name };
      if (priorityRank(name) < PRIORITY_BRANCHES.length) {
        choice.description = 'Branch';
      }
      return choice;
    }),
  ];
}

/** Longer root paths first, so a nested repository is tried before its parent. */
export function deepestRootFirst<T>(
  items: readonly T[],
  rootPath: (item: T) => string,
): T[] {
  return [...items].sort((left, right) => {
    const leftPath = rootPath(left);
    const rightPath = rootPath(right);
    if (rightPath.length !== leftPath.length) {
      return rightPath.length - leftPath.length;
    }
    if (leftPath < rightPath) {
      return -1;
    }
    return leftPath > rightPath ? 1 : 0;
  });
}

/**
 * Workspace root first, then the shortest enclosing repository, then nested repositories.
 * An exact path match wins over a shorter unrelated path.
 */
export function shallowestRootFirst<T>(
  items: readonly T[],
  rootPath: (item: T) => string,
  workspacePath?: string,
): T[] {
  return [...items].sort((left, right) => {
    const leftPath = rootPath(left);
    const rightPath = rootPath(right);
    const leftExact = workspacePath !== undefined && leftPath === workspacePath;
    const rightExact =
      workspacePath !== undefined && rightPath === workspacePath;
    if (leftExact !== rightExact) {
      return leftExact ? -1 : 1;
    }
    if (leftPath.length !== rightPath.length) {
      return leftPath.length - rightPath.length;
    }
    if (leftPath < rightPath) {
      return -1;
    }
    return leftPath > rightPath ? 1 : 0;
  });
}

/**
 * Try repositories deepest-first. `undefined` skips a repo that does not contain the file.
 * A thrown read tries the next repo. Every failure yields `""`.
 */
export async function readFirstRepositoryBlob<T>(
  repos: readonly T[],
  rootPath: (repo: T) => string,
  read: (repo: T) => Promise<string | undefined>,
): Promise<string> {
  for (const repo of deepestRootFirst(repos, rootPath)) {
    try {
      const text = await read(repo);
      if (text !== undefined) {
        return text;
      }
    } catch {
      continue;
    }
  }
  return '';
}

/** First-seen order across groups. Blank paths are dropped. */
export function mergeChangedPaths(
  groups: readonly (readonly string[])[],
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const path of group) {
      if (path === '' || seen.has(path)) {
        continue;
      }
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}

function orderedBranchNames(branchNames: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of branchNames) {
    const trimmed = name.trim();
    if (trimmed === '' || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  unique.sort((left, right) => {
    const rank = priorityRank(left) - priorityRank(right);
    if (rank !== 0) {
      return rank;
    }
    return left.localeCompare(right);
  });
  return unique;
}

function priorityRank(name: string): number {
  const tip = branchLeaf(name);
  const index = PRIORITY_BRANCHES.indexOf(
    tip as (typeof PRIORITY_BRANCHES)[number],
  );
  return index === -1 ? PRIORITY_BRANCHES.length : index;
}

function branchLeaf(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash === -1 ? name : name.slice(slash + 1);
}
