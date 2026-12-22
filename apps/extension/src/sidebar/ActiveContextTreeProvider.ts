import * as vscode from 'vscode';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
} from '../host/compositeWorkspaceFs';
import { resolveActiveBuilderTarget } from '../host/activeSession';
import {
  getBuilderSession,
  onDidChangeBuilderSession,
} from '@ccb/node-core/BuilderSession';
import {
  workspaceFolderKey,
  workspaceUriForRelPath,
} from '../host/vscodeWorkspaceFs';
import {
  projectActiveContextTree,
  type ActiveContextViewModel,
  type ActiveTreeNode,
} from './sidebarModels';

export class ActiveContextTreeProvider
  implements vscode.TreeDataProvider<ActiveTreeNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    ActiveTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly subscriptions: vscode.Disposable[] = [];
  private view: vscode.TreeView<ActiveTreeNode> | undefined;
  private model: ActiveContextViewModel = { nodes: [] };
  private activeFolder: vscode.WorkspaceFolder | undefined;
  private unified = false;
  private composite: CompositeWorkspaceAccess | undefined;

  constructor() {
    this.subscriptions.push(
      this.emitter,
      onDidChangeBuilderSession(() => {
        this.refresh();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codeContextBuilder')) {
          this.refresh();
        }
      }),
    );
    this.recompute();
  }

  setView(view: vscode.TreeView<ActiveTreeNode>): void {
    this.view = view;
    this.applyViewDescription();
  }

  refresh(): void {
    this.recompute();
    this.emitter.fire(undefined);
  }

  getTreeItem(element: ActiveTreeNode): vscode.TreeItem {
    if (element.kind === 'empty') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = element.id;
      item.description = element.description;
      item.tooltip = element.tooltip;
      item.contextValue = element.contextValue;
      item.iconPath = new vscode.ThemeIcon('info');
      if (element.commandId !== undefined) {
        item.command = {
          command: element.commandId,
          title: element.label,
        };
      }
      return item;
    }

    if (element.kind === 'part') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = element.id;
      item.description = element.description;
      item.tooltip = element.tooltip;
      item.contextValue = element.contextValue;
      item.iconPath = new vscode.ThemeIcon('layers');
      return item;
    }

    const item = new vscode.TreeItem(
      element.label,
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = element.id;
    item.description = element.description;
    item.tooltip = element.tooltip;
    item.contextValue = element.contextValue;
    item.iconPath = new vscode.ThemeIcon(element.iconId);
    const resourceUri = this.uriForPath(element.workspaceRelPath);
    if (resourceUri !== undefined) {
      item.resourceUri = resourceUri;
      item.command = {
        command: 'codeContextBuilder.openActiveFile',
        title: 'Open File',
        arguments: [
          {
            folder: this.activeFolder,
            workspaceRelPath: element.workspaceRelPath,
          },
        ],
      };
    }
    return item;
  }

  getChildren(element?: ActiveTreeNode): ActiveTreeNode[] {
    if (element !== undefined) {
      return element.kind === 'part' ? element.children : [];
    }
    return this.model.nodes;
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
  }

  private recompute(): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      this.activeFolder = undefined;
      this.unified = false;
      this.composite = undefined;
      this.model = projectActiveContextTree({ hasWorkspace: false });
      this.applyViewDescription();
      return;
    }

    const active = resolveActiveBuilderTarget();
    const folder = active?.folder ?? folders[0]!;
    const folderKey = workspaceFolderKey(folder.uri);
    const session = active?.session ?? getBuilderSession(folderKey);
    this.activeFolder = folder;
    this.unified = session?.isMultiRoot === true;
    this.composite = this.unified
      ? new CompositeWorkspaceAccess(mountWorkspaceFolders(folders))
      : undefined;
    this.model = projectActiveContextTree({
      hasWorkspace: true,
      folderKey: this.unified ? session?.scopeId || folderKey : folderKey,
      folderName: this.unified
        ? session?.folderName || folder.name
        : folder.name,
      snapshot: session?.snapshot,
    });
    this.applyViewDescription();
  }

  private uriForPath(workspaceRelPath: string): vscode.Uri | undefined {
    if (this.unified) {
      return this.composite?.resolveCompositePath(workspaceRelPath)?.uri;
    }
    if (this.activeFolder === undefined) {
      return undefined;
    }
    try {
      return workspaceUriForRelPath(this.activeFolder, workspaceRelPath);
    } catch {
      return undefined;
    }
  }

  private applyViewDescription(): void {
    if (this.view !== undefined) {
      this.view.description = this.model.description;
    }
  }
}
