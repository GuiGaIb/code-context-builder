import * as vscode from 'vscode';
import { subscribeKbChanges } from '../host/kbWatcher';
import { readExtensionConfig } from '../host/extensionConfig';
import {
  createFolderKnowledgeBaseStore,
  onDidChangeKnowledgeBases,
} from '../host/vscodeKbWorkspaceFs';
import {
  workspaceFolderKey,
  workspacePathFromUri,
  workspaceUriForRelPath,
} from '../host/vscodeWorkspaceFs';
import { projectKnowledgeBasesTree, type KbTreeNode } from './sidebarModels';

const WATCHER_DEBOUNCE_MS = 180;

export class KnowledgeBasesTreeProvider
  implements vscode.TreeDataProvider<KbTreeNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<KbTreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly subscriptions: vscode.Disposable[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private trackedTargets = new Set<string>();
  private trackedKbDirs = new Set<string>();

  constructor() {
    this.subscriptions.push(
      this.emitter,
      onDidChangeKnowledgeBases(() => {
        this.refresh();
      }),
      subscribeKbChanges((uri) => {
        this.scheduleRefreshIfRelevant(uri);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codeContextBuilder.knowledgeBases')) {
          this.refresh();
        }
      }),
    );
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    this.emitter.fire(undefined);
  }

  getTreeItem(element: KbTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case 'kb-unsupported':
      case 'kb-empty': {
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
      case 'kb-root': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon(
          element.warning ? 'warning' : 'book',
        );
        const folder = findFolderByKey(element.folderKey);
        if (folder !== undefined) {
          item.resourceUri = workspaceUriForRelPath(
            folder,
            `${element.kbDir}/manifest.kb.yaml`,
          );
        }
        return item;
      }
      case 'kb-entry': {
        const item = new vscode.TreeItem(
          element.label,
          vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        item.description = element.description;
        item.tooltip = element.tooltip;
        item.contextValue = element.contextValue;
        item.iconPath = new vscode.ThemeIcon(
          element.status === 'missing_target'
            ? 'warning'
            : element.status === 'stale'
              ? 'warning'
              : 'markdown',
        );
        const folder = findFolderByKey(element.folderKey);
        if (folder !== undefined) {
          const uri = workspaceUriForRelPath(folder, element.artifactRelPath);
          item.resourceUri = uri;
          item.command = {
            command: 'vscode.open',
            title: 'Open Knowledge Base Entry',
            arguments: [uri],
          };
        }
        return item;
      }
    }
  }

  async getChildren(element?: KbTreeNode): Promise<KbTreeNode[]> {
    if (element !== undefined) {
      return element.kind === 'kb-root' ? element.children : [];
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length !== 1) {
      this.trackedTargets = new Set();
      this.trackedKbDirs = new Set();
      return projectKnowledgeBasesTree({
        folderCount: folders.length,
        kbs: [],
      });
    }

    const folder = folders[0];
    if (folder === undefined) {
      this.trackedTargets = new Set();
      this.trackedKbDirs = new Set();
      return projectKnowledgeBasesTree({
        folderCount: 0,
        kbs: [],
      });
    }
    const store = createFolderKnowledgeBaseStore(folder);
    const kbs = await store.discover(
      readExtensionConfig().knowledgeBases.globs,
    );
    this.trackedTargets = new Set(
      kbs.flatMap((kb) => kb.entries.map((entry) => entry.workspaceRelPath)),
    );
    this.trackedKbDirs = new Set(kbs.map((kb) => kb.kbDir));
    return projectKnowledgeBasesTree({
      folderCount: 1,
      folderKey: workspaceFolderKey(folder.uri),
      kbs,
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
  }

  private scheduleRefreshIfRelevant(uri: vscode.Uri | undefined): void {
    if (uri !== undefined) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const folder = folders.length === 1 ? folders[0] : undefined;
      if (folder !== undefined) {
        const relative = workspacePathFromUri(folder, uri);
        if (
          relative !== undefined &&
          relative !== '' &&
          !relative.endsWith('.kb.md') &&
          !relative.endsWith('manifest.kb.yaml') &&
          !this.isTrackedPathOrAncestor(relative)
        ) {
          return;
        }
      }
    }
    this.scheduleRefresh();
  }

  private isTrackedPathOrAncestor(relative: string): boolean {
    if (this.trackedTargets.has(relative) || this.trackedKbDirs.has(relative)) {
      return true;
    }
    const prefix = `${relative}/`;
    for (const target of this.trackedTargets) {
      if (target.startsWith(prefix)) {
        return true;
      }
    }
    for (const kbDir of this.trackedKbDirs) {
      if (kbDir.startsWith(prefix) || relative.startsWith(`${kbDir}/`)) {
        return true;
      }
    }
    return false;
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
}

function findFolderByKey(
  folderKey: string,
): vscode.WorkspaceFolder | undefined {
  return (vscode.workspace.workspaceFolders ?? []).find(
    (folder) => workspaceFolderKey(folder.uri) === folderKey,
  );
}
