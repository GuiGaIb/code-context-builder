import * as vscode from 'vscode';
import { splitCompositeRelPath } from '@ccb/core/multiRootPaths';
import { toWorkspaceRelative } from '@ccb/core/paths';
import {
  gitRefChoices,
  mergeChangedPaths,
  readFirstRepositoryBlob,
  shallowestRootFirst,
  type GitRefChoice,
} from './gitRefSelection';
import { workspacePathFromUri, urisOverlap } from './vscodeWorkspaceFs';
import type {
  GitAPI,
  GitChange,
  GitExtension,
  GitRepository,
} from './vscodeGit';

/** `vscode.git` `Status.UNTRACKED`. `git diff <ref>` omits these working-tree files. */
const GIT_STATUS_UNTRACKED = 7;

export interface GitChangePaths {
  /** False when `vscode.git` is missing, disabled, or this folder is not a repository. */
  available: boolean;
  /** Workspace-relative paths. Deleted paths may still appear until the tree check drops them. */
  paths: string[];
}

export interface GitRefList {
  available: boolean;
  choices: GitRefChoice[];
}

export interface GitHeadCommitInfo {
  available: boolean;
  ref?: string;
  sha?: string;
  shortSha?: string;
}

/**
 * Current HEAD branch/ref and commit SHA from VS Code's built-in Git extension.
 * Does not spawn `git`.
 */
export async function readHeadCommitInfo(
  folder: vscode.WorkspaceFolder,
): Promise<GitHeadCommitInfo> {
  const repos = await repositoriesFor(folder);
  if (repos === undefined || repos.length === 0) {
    return { available: false };
  }
  const ordered = shallowestRootFirst(
    repos,
    (repo) => repo.rootUri.path,
    folder.uri.path,
  );
  const head = ordered[0]?.state.HEAD;
  const ref = head?.name?.trim() || undefined;
  const sha = head?.commit?.trim() || undefined;
  const shortSha = sha !== undefined ? sha.slice(0, 7) : undefined;
  return {
    available: true,
    ...(ref !== undefined ? { ref } : {}),
    ...(sha !== undefined ? { sha } : {}),
    ...(shortSha !== undefined ? { shortSha } : {}),
  };
}

/**
 * Uncommitted paths from VS Code's built-in Git extension.
 * Does not spawn `git` or any other child process.
 */
export async function listChangedWorkspacePaths(
  folder: vscode.WorkspaceFolder,
): Promise<GitChangePaths> {
  const repos = await repositoriesFor(folder);
  if (repos === undefined) {
    return { available: false, paths: [] };
  }
  return { available: true, paths: collectChangePaths(folder, repos) };
}

/** Branch and preset rows for the ref quick pick. Does not spawn `git`. */
export async function listGitRefChoices(
  folder: vscode.WorkspaceFolder,
): Promise<GitRefList> {
  const repos = await repositoriesFor(folder);
  if (repos === undefined) {
    return { available: false, choices: [] };
  }
  const names: string[] = [];
  for (const repo of repos) {
    try {
      const branches = await repo.getBranches({ remote: true });
      for (const branch of branches) {
        if (branch.name !== undefined && branch.name.trim() !== '') {
          names.push(branch.name);
        }
      }
    } catch {
      // The two built-in presets still apply when branch listing fails.
    }
  }
  return { available: true, choices: gitRefChoices(names) };
}

/** A ref that starts with `-` would be an option if it were passed to Git. */
export function gitRefRejected(ref: string): boolean {
  return ref.trim().startsWith('-');
}

/**
 * Files changed between `ref` and `HEAD`, plus uncommitted changes against `ref`.
 * Does not spawn `git`.
 */
export async function listChangedPathsAgainstRef(
  folder: vscode.WorkspaceFolder,
  ref: string,
): Promise<GitChangePaths> {
  if (gitRefRejected(ref)) {
    return { available: false, paths: [] };
  }
  const repos = await repositoriesFor(folder);
  if (repos === undefined) {
    return { available: false, paths: [] };
  }
  const groups: string[][] = [];
  let compared = false;
  for (const repo of repos) {
    const between = await readChanges(() => repo.diffBetween(ref, 'HEAD'));
    const working = await readChanges(() => repo.diffWith(ref));
    if (between === undefined && working === undefined) {
      continue;
    }
    compared = true;
    const untracked = repo.state.workingTreeChanges.filter(
      (change) => change.status === GIT_STATUS_UNTRACKED,
    );
    groups.push(pathsFromChanges(folder, between ?? []));
    groups.push(pathsFromChanges(folder, working ?? []));
    groups.push(pathsFromChanges(folder, untracked));
  }
  if (!compared) {
    return { available: false, paths: [] };
  }
  return { available: true, paths: mergeChangedPaths(groups) };
}

/**
 * Whether `ref` can be diffed in `folder`. Concurrent readers share one probe.
 * `clearGitRefProbeCache` drops a result that finishes after Git state changes.
 */
let refProbeGeneration = 0;
const refProbes = new Map<string, Promise<boolean>>();

export function clearGitRefProbeCache(): void {
  refProbeGeneration += 1;
  refProbes.clear();
}

function refIsPresent(
  folder: vscode.WorkspaceFolder,
  ref: string,
): Promise<boolean> {
  const key = `${folder.uri.toString()}\0${ref}`;
  const cached = refProbes.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const generation = refProbeGeneration;
  const pending = listChangedPathsAgainstRef(folder, ref).then(
    (probe) => {
      if (generation !== refProbeGeneration && refProbes.get(key) === pending) {
        refProbes.delete(key);
      }
      return probe.available;
    },
    (error: unknown) => {
      if (refProbes.get(key) === pending) {
        refProbes.delete(key);
      }
      throw error;
    },
  );
  if (generation === refProbeGeneration) {
    refProbes.set(key, pending);
  }
  return pending;
}

/**
 * Follow `vscode.git` as repositories open.
 * A missing Git extension yields a no-op disposable.
 */
export function watchGitAvailability(
  folder: vscode.WorkspaceFolder,
  onChange: (available: boolean) => void,
): vscode.Disposable {
  const gitExt = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (gitExt === undefined) {
    return {
      dispose() {
        // Git is unavailable, so there is nothing to unsubscribe.
      },
    };
  }
  const subscriptions: vscode.Disposable[] = [];
  let disposed = false;
  const listen = (api: GitAPI): void => {
    if (disposed) {
      return;
    }
    const emit = (): void => {
      if (disposed) {
        return;
      }
      const repos = api.repositories.filter((repo) =>
        urisOverlap(folder.uri, repo.rootUri),
      );
      onChange(repos.length > 0);
    };
    if (api.onDidOpenRepository !== undefined) {
      subscriptions.push(api.onDidOpenRepository(() => emit()));
    }
    if (api.onDidCloseRepository !== undefined) {
      subscriptions.push(api.onDidCloseRepository(() => emit()));
    }
    if (api.onDidChangeState !== undefined) {
      subscriptions.push(api.onDidChangeState(() => emit()));
    }
    emit();
  };
  const start = (git: GitExtension): void => {
    if (disposed || !git.enabled) {
      return;
    }
    listen(git.getAPI(1));
  };
  if (gitExt.isActive) {
    start(gitExt.exports);
  } else {
    void gitExt.activate().then(start, () => undefined);
  }
  return {
    dispose() {
      disposed = true;
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      subscriptions.length = 0;
    },
  };
}

const GIT_HEAD_DEBOUNCE_MS = 150;

/**
 * Follow HEAD name and commit on repositories that overlap `folder`.
 * Working-tree edits still arrive through the workspace file watcher.
 */
export function watchGitRepositoryState(
  folder: vscode.WorkspaceFolder,
  onHeadChanged: () => void,
): vscode.Disposable {
  const gitExt = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (gitExt === undefined) {
    return {
      dispose() {
        // Git is unavailable, so there is nothing to unsubscribe.
      },
    };
  }
  const subscriptions: vscode.Disposable[] = [];
  const repoSubscriptions: vscode.Disposable[] = [];
  let disposed = false;
  let initialized = false;
  let fingerprint = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let api: GitAPI | undefined;

  const overlapping = (): readonly GitRepository[] =>
    api === undefined
      ? []
      : api.repositories.filter((repo) =>
          urisOverlap(folder.uri, repo.rootUri),
        );

  const headFingerprint = (repos: readonly GitRepository[]): string =>
    repos
      .map(
        (repo) =>
          `${repo.rootUri.toString()}:${repo.state.HEAD?.name ?? ''}:${repo.state.HEAD?.commit ?? ''}`,
      )
      .join('|');

  const emitIfChanged = (): void => {
    const next = headFingerprint(overlapping());
    if (!initialized) {
      initialized = true;
      fingerprint = next;
      return;
    }
    if (next === fingerprint) {
      return;
    }
    fingerprint = next;
    onHeadChanged();
  };

  const schedule = (): void => {
    if (disposed) {
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) {
        emitIfChanged();
      }
    }, GIT_HEAD_DEBOUNCE_MS);
  };

  const bindRepositories = (): void => {
    for (const subscription of repoSubscriptions) {
      subscription.dispose();
    }
    repoSubscriptions.length = 0;
    for (const repo of overlapping()) {
      if (repo.state.onDidChange !== undefined) {
        repoSubscriptions.push(repo.state.onDidChange(() => schedule()));
      }
    }
    schedule();
  };

  const listen = (gitApi: GitAPI): void => {
    if (disposed) {
      return;
    }
    api = gitApi;
    if (gitApi.onDidOpenRepository !== undefined) {
      subscriptions.push(gitApi.onDidOpenRepository(() => bindRepositories()));
    }
    if (gitApi.onDidCloseRepository !== undefined) {
      subscriptions.push(gitApi.onDidCloseRepository(() => bindRepositories()));
    }
    bindRepositories();
  };

  const start = (git: GitExtension): void => {
    if (disposed || !git.enabled) {
      return;
    }
    listen(git.getAPI(1));
  };
  if (gitExt.isActive) {
    start(gitExt.exports);
  } else {
    void gitExt.activate().then(start, () => undefined);
  }
  return {
    dispose() {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const subscription of [...subscriptions, ...repoSubscriptions]) {
        subscription.dispose();
      }
      subscriptions.length = 0;
      repoSubscriptions.length = 0;
    },
  };
}

/** True when VS Code's built-in Git extension has a repository for `folder`. Does not spawn `git`. */
export async function hasGitRepository(
  folder: vscode.WorkspaceFolder,
): Promise<boolean> {
  const repos = await repositoriesFor(folder);
  return repos !== undefined;
}

/**
 * Blob text at `ref`. `available` is false when this folder is not a Git repository.
 * `text` is `""` when the file is new, untracked, or outside every repository.
 * `show` receives the path relative to the repository root. Does not spawn `git`.
 */
export async function readBlobAtRef(
  folder: vscode.WorkspaceFolder,
  ref: string,
  workspaceRelPath: string,
): Promise<{ available: boolean; text: string }> {
  if (gitRefRejected(ref)) {
    return { available: false, text: '' };
  }
  const repos = await repositoriesFor(folder);
  if (repos === undefined) {
    return { available: false, text: '' };
  }
  const fileUri = workspaceFileUri(folder, workspaceRelPath);
  if (fileUri === undefined) {
    return { available: true, text: '' };
  }
  const text = await readFirstRepositoryBlob(
    repos,
    (repo) => repo.rootUri.path,
    async (repo) => {
      const relative = workspacePathFromUri(folderFor(repo.rootUri), fileUri);
      if (relative === undefined || relative === '') {
        return undefined;
      }
      return repo.show(ref, relative);
    },
  );
  return { available: true, text };
}

async function repositoriesFor(
  folder: vscode.WorkspaceFolder,
): Promise<readonly GitRepository[] | undefined> {
  try {
    const gitExt = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (gitExt === undefined) {
      return undefined;
    }
    const git = gitExt.isActive ? gitExt.exports : await gitExt.activate();
    if (!git.enabled) {
      return undefined;
    }
    const api = git.getAPI(1);
    const repos = api.repositories.filter((repo) =>
      urisOverlap(folder.uri, repo.rootUri),
    );
    return repos.length === 0 ? undefined : repos;
  } catch {
    return undefined;
  }
}

function collectChangePaths(
  folder: vscode.WorkspaceFolder,
  repos: readonly GitRepository[],
): string[] {
  return mergeChangedPaths(
    repos.map((repo) =>
      pathsFromChanges(folder, [
        ...repo.state.workingTreeChanges,
        ...repo.state.indexChanges,
        ...repo.state.mergeChanges,
      ]),
    ),
  );
}

function pathsFromChanges(
  folder: vscode.WorkspaceFolder,
  changes: readonly GitChange[],
): string[] {
  const paths: string[] = [];
  for (const change of changes) {
    const relative = workspacePathFromUri(folder, change.uri);
    if (relative === undefined || relative === '') {
      continue;
    }
    paths.push(relative);
  }
  return paths;
}

async function readChanges(
  load: () => Promise<GitChange[]>,
): Promise<GitChange[] | undefined> {
  try {
    return await load();
  } catch {
    return undefined;
  }
}

function workspaceFileUri(
  folder: vscode.WorkspaceFolder,
  workspaceRelPath: string,
): vscode.Uri | undefined {
  const relative = toWorkspaceRelative(workspaceRelPath);
  if (relative === undefined) {
    return undefined;
  }
  return relative === ''
    ? folder.uri
    : vscode.Uri.joinPath(folder.uri, ...relative.split('/'));
}

function folderFor(uri: vscode.Uri): vscode.WorkspaceFolder {
  return { uri, name: '', index: 0 };
}

export interface CompositeGitRoot {
  alias: string;
  folder: vscode.WorkspaceFolder;
}

/** Uncommitted paths from every mounted repository, prefixed with `<alias>/`. */
export async function listCompositeChangedPaths(
  roots: readonly CompositeGitRoot[],
): Promise<GitChangePaths> {
  const results = await Promise.all(
    roots.map(async (root) => ({
      root,
      changes: await listChangedWorkspacePaths(root.folder),
    })),
  );
  return {
    available: results.some((entry) => entry.changes.available),
    paths: results.flatMap((entry) =>
      entry.changes.paths.map((path) => `${entry.root.alias}/${path}`),
    ),
  };
}

/**
 * Union of branch and preset rows across mounted repositories.
 * A branch that exists in only some repos is annotated with that alias or repo count.
 */
export async function listCompositeGitRefChoices(
  roots: readonly CompositeGitRoot[],
): Promise<GitRefList> {
  const listed = await Promise.all(
    roots.map(async (root) => ({
      alias: root.alias,
      listed: await listGitRefChoices(root.folder),
    })),
  );
  const available = listed.filter((entry) => entry.listed.available);
  const only = available[0];
  if (available.length === 0 || only === undefined) {
    return { available: false, choices: [] };
  }
  if (available.length === 1) {
    return only.listed;
  }
  const branchAliases = new Map<string, string[]>();
  for (const entry of available) {
    for (const choice of entry.listed.choices) {
      if (choice.ref === undefined || choice.ref === 'HEAD~1') {
        continue;
      }
      const aliases = branchAliases.get(choice.ref) ?? [];
      aliases.push(entry.alias);
      branchAliases.set(choice.ref, aliases);
    }
  }
  const repoCount = available.length;
  return {
    available: true,
    choices: gitRefChoices([...branchAliases.keys()]).map((choice) => {
      if (choice.ref === undefined || choice.ref === 'HEAD~1') {
        return choice;
      }
      const aliases = branchAliases.get(choice.ref) ?? [];
      if (aliases.length === 1) {
        return { ...choice, description: `branch (${aliases[0]})` };
      }
      return {
        ...choice,
        description: `branch (${aliases.length || repoCount} repos)`,
      };
    }),
  };
}

/**
 * Changed paths against `ref` from every mounted repo that contains `ref`.
 * A repo without `ref` is skipped so the others still return.
 */
export async function listCompositeChangedPathsAgainstRef(
  roots: readonly CompositeGitRoot[],
  ref: string,
): Promise<GitChangePaths> {
  const results = await Promise.all(
    roots.map(async (root) => ({
      root,
      changes: await listChangedPathsAgainstRef(root.folder, ref),
    })),
  );
  return {
    available: results.some((entry) => entry.changes.available),
    paths: results.flatMap((entry) =>
      entry.changes.available
        ? entry.changes.paths.map((path) => `${entry.root.alias}/${path}`)
        : [],
    ),
  };
}

export interface CompositeBlobResult {
  available: boolean;
  text: string;
  /** Set when `ref` is missing in the file's repository. The read does not throw. */
  notice?: string;
}

/**
 * Blob at `ref` for a composite path.
 * A missing ref returns an empty baseline plus a notice instead of failing the bundle.
 * A new file at a ref that does exist still returns empty text with no notice.
 */
export async function readCompositeBlobAtRef(
  rootsByAlias: ReadonlyMap<string, CompositeGitRoot>,
  compositeRelPath: string,
  ref: string,
): Promise<CompositeBlobResult> {
  const split = splitCompositeRelPath(
    compositeRelPath,
    new Set(rootsByAlias.keys()),
  );
  if (split === undefined || split.innerRelPath === '') {
    return {
      available: false,
      text: '',
      notice: `Invalid path: ${compositeRelPath}`,
    };
  }
  const root = rootsByAlias.get(split.alias);
  if (root === undefined) {
    return {
      available: false,
      text: '',
      notice: `Unknown workspace alias "${split.alias}".`,
    };
  }
  const git = await hasGitRepository(root.folder);
  if (!git) {
    return { available: false, text: '' };
  }
  if (gitRefRejected(ref)) {
    return { available: true, text: '', notice: `Ref is not allowed: ${ref}` };
  }
  if (ref !== 'HEAD') {
    const present = await refIsPresent(root.folder, ref);
    if (!present) {
      return {
        available: true,
        text: '',
        notice: `Ref not present in ${split.alias} repository`,
      };
    }
  }
  return readBlobAtRef(root.folder, ref, split.innerRelPath);
}
