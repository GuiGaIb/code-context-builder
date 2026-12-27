import * as vscode from 'vscode';
import {
  DEFAULT_SNAPSHOTS_DIRECTORY,
  LEGACY_PRESETS_DIRECTORY,
  LEGACY_SNAPSHOTS_DIRECTORY,
} from '@ccb/core/config';
import { toWorkspaceRelative } from '@ccb/core/paths';
import { getBuilderSession } from '@ccb/node-core/BuilderSession';
import { subscribeCtxYamlChanges } from '../host/ctxYamlWatcher';
import { hasLegacyCodeContextDirsForFolder } from '../host/ccbMigrationCommand';
import { readExtensionConfig } from '../host/extensionConfig';
import { SHARED_PRESETS_PATH, type PresetStore } from '@ccb/core/presetStore';
import {
  createFolderPresetStore,
  hasLegacyJsonPresetsFile,
  onDidChangePresets,
} from '../host/vscodePresetStore';
import {
  joinWorkspaceRelPath,
  workspaceFolderKey,
  workspaceUriForRelPath,
} from '../host/vscodeWorkspaceFs';
import {
  projectPresetsTree,
  type PresetsFolderInput,
  type PresetsTreeNode,
  type SnapshotDiskEntry,
} from './sidebarModels';

const WATCHER_DEBOUNCE_MS = 180;

export class PresetsTreeProvider
  implements vscode.TreeDataProvider<PresetsTreeNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    PresetsTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly subscriptions: vscode.Disposable[] = [];
  private watcherSubscriptions: vscode.Disposable[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly fallbackStores = new Map<string, PresetStore>();

  constructor(private readonly state: vscode.Memento) {
    this.subscriptions.push(
      this.emitter,
      onDidChangePresets(() => {
        this.refresh();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.pruneFallbackStores();
        this.rebuildWatchers();
        this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('codeContextBuilder.presets') ||
          event.affectsConfiguration('codeContextBuilder.snapshots')
        ) {
          this.rebuildWatchers();
          this.refresh();
        }
      }),
    );
    this.rebuildWatchers();
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    this.invalidateStores();
    this.emitter.fire(undefined);
  }

  getTreeItem(element: PresetsTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case 'workspace-folder': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = element.id;
        item.description = element.description;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('root-folder');
        return item;
      }
      case 'legacy-migration': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('warning');
        const folder = findFolderByKey(element.folderKey);
        item.command = {
          command: 'codeContextBuilder.migrateLegacyPresets',
          title: 'Migrate Legacy Presets',
          ...(folder !== undefined ? { arguments: [folder] } : {}),
        };
        return item;
      }
      case 'legacy-ccb-dir-migration': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('warning');
        const folder = findFolderByKey(element.folderKey);
        item.command = {
          command: 'codeContextBuilder.migrateCodeContextDir',
          title: 'Move Legacy .code-context Folder to .ccb',
          ...(folder !== undefined ? { arguments: [folder] } : {}),
        };
        return item;
      }
      case 'section': {
        const state = element.defaultExpanded
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed;
        const item = new vscode.TreeItem(element.label, state);
        item.id = element.id;
        item.description = element.description;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon(sectionIcon(element.sectionKind));
        return item;
      }
      case 'preset-directory': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = element.id;
        item.description = element.description;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('folder');
        return item;
      }
      case 'preset': {
        const isSplit = element.preset.mode === 'split';
        const state = isSplit
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None;
        const item = new vscode.TreeItem(element.label, state);
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon(
          element.preset.scope === 'local'
            ? 'lock'
            : isSplit
              ? 'layers'
              : 'bookmark',
        );
        const folder = findFolderByKey(element.folderKey);
        if (
          folder !== undefined &&
          element.preset.scope === 'shared' &&
          element.preset.filePath !== undefined
        ) {
          item.resourceUri = workspaceUriForRelPath(
            folder,
            element.preset.filePath,
          );
        }
        return item;
      }
      case 'preset-part': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('symbol-array');
        return item;
      }
      case 'snapshot-folder': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('archive');
        return item;
      }
      case 'snapshot-file': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon(
          element.label.endsWith('.xml') ? 'code' : 'markdown',
        );
        const folder = findFolderByKey(element.folderKey);
        if (folder !== undefined) {
          const uri = workspaceUriForRelPath(folder, element.workspaceRelPath);
          item.resourceUri = uri;
          item.command = {
            command: 'codeContextBuilder.openSnapshotFile',
            title: 'Open Snapshot',
            arguments: [
              { folder, uri, workspaceRelPath: element.workspaceRelPath },
            ],
          };
        }
        return item;
      }
      case 'empty': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
    }
  }

  async getChildren(element?: PresetsTreeNode): Promise<PresetsTreeNode[]> {
    if (element !== undefined) {
      switch (element.kind) {
        case 'workspace-folder':
        case 'section':
        case 'preset-directory':
        case 'preset':
        case 'snapshot-folder':
          return element.children;
        default:
          return [];
      }
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      return projectPresetsTree([]);
    }

    const snapshotsDir = readExtensionConfig().snapshots.directory;
    const inputs: PresetsFolderInput[] = await Promise.all(
      folders.map(async (folder) => {
        const folderKey = workspaceFolderKey(folder.uri);
        const store = this.storeFor(folder);
        const [loaded, hasLegacyJson, snapshots] = await Promise.all([
          store.load(),
          hasLegacyJsonPresetsFile(folder),
          scanSnapshotsWithLegacyFallback(folder, snapshotsDir),
        ]);
        const hasLegacyFromLoaded =
          loaded.presets.some(
            (preset) =>
              preset.scope === 'shared' &&
              preset.filePath?.startsWith(`${LEGACY_PRESETS_DIRECTORY}/`) ===
                true,
          ) ||
          snapshots.some((snapshot) =>
            snapshot.workspaceRelPath.startsWith(
              `${LEGACY_SNAPSHOTS_DIRECTORY}/`,
            ),
          );
        return {
          folderKey,
          folderName: folder.name,
          presets: loaded.presets,
          presetsMalformed: loaded.malformed,
          snapshots,
          hasLegacyJson,
          hasLegacyCodeContextDir: hasLegacyFromLoaded
            ? true
            : await hasLegacyCodeContextDirsForFolder(folder),
        };
      }),
    );

    return projectPresetsTree(inputs);
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.disposeWatchers();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
  }

  private invalidateStores(): void {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const session = getBuilderSession(workspaceFolderKey(folder.uri));
      session?.presetStore.invalidate();
    }
    for (const store of this.fallbackStores.values()) {
      store.invalidate();
    }
  }

  private storeFor(folder: vscode.WorkspaceFolder): PresetStore {
    const folderKey = workspaceFolderKey(folder.uri);
    const sessionStore = getBuilderSession(folderKey)?.presetStore;
    if (sessionStore !== undefined) {
      return sessionStore;
    }
    const existing = this.fallbackStores.get(folderKey);
    if (existing !== undefined) {
      return existing;
    }
    const created = createFolderPresetStore(this.state, folder);
    this.fallbackStores.set(folderKey, created);
    return created;
  }

  private pruneFallbackStores(): void {
    const live = new Set(
      (vscode.workspace.workspaceFolders ?? []).map((folder) =>
        workspaceFolderKey(folder.uri),
      ),
    );
    for (const key of this.fallbackStores.keys()) {
      if (!live.has(key)) {
        this.fallbackStores.delete(key);
      }
    }
  }

  private scheduleRefresh(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.refresh();
    }, WATCHER_DEBOUNCE_MS);
  }

  private rebuildWatchers(): void {
    this.disposeWatchers();
    const folders = vscode.workspace.workspaceFolders ?? [];
    const snapshotsDir =
      toWorkspaceRelative(readExtensionConfig().snapshots.directory) ??
      DEFAULT_SNAPSHOTS_DIRECTORY;

    this.watcherSubscriptions.push(
      subscribeCtxYamlChanges(() => this.scheduleRefresh()),
    );
    for (const folder of folders) {
      const snapshotDirs = [snapshotsDir];
      if (snapshotsDir === DEFAULT_SNAPSHOTS_DIRECTORY) {
        snapshotDirs.push(LEGACY_SNAPSHOTS_DIRECTORY);
      }
      const patterns = [
        new vscode.RelativePattern(folder, SHARED_PRESETS_PATH),
        new vscode.RelativePattern(folder, `${LEGACY_PRESETS_DIRECTORY}/**/*`),
        ...snapshotDirs.map(
          (dir) => new vscode.RelativePattern(folder, `${dir}/**/*`),
        ),
      ];
      for (const pattern of patterns) {
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        this.watcherSubscriptions.push(
          watcher,
          watcher.onDidCreate(() => this.scheduleRefresh()),
          watcher.onDidChange(() => this.scheduleRefresh()),
          watcher.onDidDelete(() => this.scheduleRefresh()),
        );
      }
    }
  }

  private disposeWatchers(): void {
    for (const watcher of this.watcherSubscriptions) {
      watcher.dispose();
    }
    this.watcherSubscriptions = [];
  }
}

export async function scanSnapshotsWithLegacyFallback(
  folder: vscode.WorkspaceFolder,
  rawSnapshotsDir: string,
): Promise<SnapshotDiskEntry[]> {
  const primary = await scanSnapshotsDirectory(folder, rawSnapshotsDir);
  const dirRel = toWorkspaceRelative(rawSnapshotsDir);
  if (dirRel !== DEFAULT_SNAPSHOTS_DIRECTORY) {
    return primary;
  }
  const legacy = await scanSnapshotsDirectory(
    folder,
    LEGACY_SNAPSHOTS_DIRECTORY,
  );
  return mergeSnapshotEntries(primary, legacy);
}

export function mergeSnapshotEntries(
  primary: readonly SnapshotDiskEntry[],
  legacy: readonly SnapshotDiskEntry[],
): SnapshotDiskEntry[] {
  const seen = new Set(primary.map((entry) => entry.workspaceRelPath));
  const merged = [...primary];
  for (const entry of legacy) {
    if (seen.has(entry.workspaceRelPath)) {
      continue;
    }
    seen.add(entry.workspaceRelPath);
    merged.push(entry);
  }
  return merged;
}

export async function scanSnapshotsDirectory(
  folder: vscode.WorkspaceFolder,
  rawSnapshotsDir: string,
): Promise<SnapshotDiskEntry[]> {
  const dirRel = toWorkspaceRelative(rawSnapshotsDir);
  if (dirRel === undefined || dirRel === '') {
    return [];
  }
  const dirUri = joinWorkspaceRelPath(folder.uri, dirRel);
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(dirUri);
  } catch {
    return [];
  }

  const results: SnapshotDiskEntry[] = [];
  for (const [name, kind] of entries) {
    if ((kind & vscode.FileType.SymbolicLink) !== 0) {
      continue;
    }
    const childRel = `${dirRel}/${name}`;
    if ((kind & vscode.FileType.Directory) !== 0) {
      const children = await readSnapshotSubfolder(folder, childRel);
      if (children.length > 0) {
        results.push({
          kind: 'folder',
          name,
          workspaceRelPath: childRel,
          children,
        });
      }
      continue;
    }
    if ((kind & vscode.FileType.File) !== 0 && isSnapshotArtifact(name)) {
      results.push({
        kind: 'file',
        name,
        workspaceRelPath: childRel,
      });
    }
  }
  return results;
}

async function readSnapshotSubfolder(
  folder: vscode.WorkspaceFolder,
  folderRel: string,
): Promise<SnapshotDiskEntry[]> {
  let entries: [string, vscode.FileType][];
  try {
    entries = await vscode.workspace.fs.readDirectory(
      joinWorkspaceRelPath(folder.uri, folderRel),
    );
  } catch {
    return [];
  }
  const files: SnapshotDiskEntry[] = [];
  for (const [name, kind] of entries) {
    if ((kind & vscode.FileType.SymbolicLink) !== 0) {
      continue;
    }
    if ((kind & vscode.FileType.File) !== 0 && isSnapshotArtifact(name)) {
      files.push({
        kind: 'file',
        name,
        workspaceRelPath: `${folderRel}/${name}`,
      });
    }
  }
  return files;
}

function isSnapshotArtifact(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.xml')
  );
}

function findFolderByKey(
  folderKey: string,
): vscode.WorkspaceFolder | undefined {
  return (vscode.workspace.workspaceFolders ?? []).find(
    (folder) => workspaceFolderKey(folder.uri) === folderKey,
  );
}

function sectionIcon(sectionKind: 'shared' | 'local' | 'snapshots'): string {
  switch (sectionKind) {
    case 'shared':
      return 'folder-library';
    case 'local':
      return 'workspace-trusted';
    case 'snapshots':
      return 'archive';
  }
}
