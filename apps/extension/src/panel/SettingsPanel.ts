import * as vscode from 'vscode';
import { isRecord } from '@ccb/core/guards';
import {
  evaluateDirectoryPrefixPreview,
  evaluateOrderedGlobMapPreview,
  type GlobPreviewCandidate,
} from '@ccb/core/globPreview';
import {
  inspectAllExtensionSettings,
  resetExtensionSetting,
  writeExtensionSetting,
} from '../host/settingsInspector';
import type {
  SettingsHostToWebviewMessage,
  SettingsQuickActionId,
  SettingsScopeTab,
  SettingsWebviewToHostMessage,
} from '@ccb/core/settingsProtocol';
import { loadWebviewHtml } from './webviewHtml';

export interface WorkspacePreviewPaths {
  files: GlobPreviewCandidate[];
  directories: string[];
}

export interface SettingsPanelDeps {
  context: vscode.ExtensionContext;
  getWorkspacePreviewPaths: () => Promise<WorkspacePreviewPaths>;
}

const QUICK_ACTION_COMMANDS: Readonly<Record<SettingsQuickActionId, string>> = {
  openEgressLog: 'codeContextBuilder.openEgressLog',
  migrateLegacyPresets: 'codeContextBuilder.migrateLegacyPresets',
  migrateCodeContextDir: 'codeContextBuilder.migrateCodeContextDir',
  copyMcpConfig: 'codeContextBuilder.copyMcpConfig',
  copyMcpCli: 'codeContextBuilder.copyMcpCliCommand',
  restartMcpServer: 'codeContextBuilder.restartMcpServer',
  installWorkspaceSkills: 'codeContextBuilder.installWorkspaceSkills',
};

export class SettingsPanel implements vscode.Disposable {
  private static current: SettingsPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly deps: SettingsPanelDeps;
  private readonly disposables: vscode.Disposable[] = [];
  private cachedPreviewPaths: WorkspacePreviewPaths | undefined;
  private disposed = false;
  /** Serializes `settings.json` writes so overlapping updates cannot conflict. */
  private settingsWriteQueue: Promise<void> = Promise.resolve();
  /** While a queued write is in progress, configuration events must not echo a partial file. */
  private suppressConfigEcho = 0;

  static open(deps: SettingsPanelDeps): SettingsPanel {
    if (SettingsPanel.current !== undefined) {
      SettingsPanel.current.panel.reveal(
        SettingsPanel.current.panel.viewColumn,
      );
      return SettingsPanel.current;
    }
    const created = new SettingsPanel(deps);
    SettingsPanel.current = created;
    return created;
  }

  static disposeCurrent(): void {
    SettingsPanel.current?.dispose();
  }

  private constructor(deps: SettingsPanelDeps) {
    this.deps = deps;
    const webviewRoot = vscode.Uri.joinPath(
      deps.context.extensionUri,
      'dist',
      'webview',
    );
    this.panel = vscode.window.createWebviewPanel(
      'codeContextBuilder.settings',
      'Code Context Settings',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [webviewRoot],
      },
    );

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((raw) => {
        void this.handleMessage(raw);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          this.suppressConfigEcho > 0 ||
          !event.affectsConfiguration('codeContextBuilder')
        ) {
          return;
        }
        void this.pushState();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void this.pushState();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.cachedPreviewPaths = undefined;
        void this.pushState();
      }),
    );

    void loadWebviewHtml(this.panel.webview, webviewRoot, 'settings').then(
      (html) => {
        if (!this.disposed) {
          this.panel.webview.html = html;
        }
      },
    );
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (SettingsPanel.current === this) {
      SettingsPanel.current = undefined;
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
    this.panel.dispose();
  }

  private enqueueSettingsWrite(task: () => Promise<void>): Promise<void> {
    const run = this.settingsWriteQueue.then(async () => {
      this.suppressConfigEcho += 1;
      try {
        await task();
      } finally {
        this.suppressConfigEcho -= 1;
      }
    });
    this.settingsWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private post(message: SettingsHostToWebviewMessage): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  private async ensurePreviewPaths(): Promise<WorkspacePreviewPaths> {
    if (this.cachedPreviewPaths !== undefined) {
      return this.cachedPreviewPaths;
    }
    try {
      const paths = await this.deps.getWorkspacePreviewPaths();
      this.cachedPreviewPaths = paths;
      return paths;
    } catch {
      return { files: [], directories: [] };
    }
  }

  private async pushState(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const hasWorkspace = folders.length > 0;
    const workspaceLabel = formatWorkspaceLabel(folders);
    const isTrusted = vscode.workspace.isTrusted;
    const paths = hasWorkspace
      ? await this.ensurePreviewPaths()
      : { files: [], directories: [] };
    const payload = inspectAllExtensionSettings(
      hasWorkspace,
      isTrusted,
      workspaceLabel,
      paths.files.length,
    );
    this.post({ type: 'SETTINGS_STATE', payload });
  }

  private async handleMessage(raw: unknown): Promise<void> {
    const message = parseSettingsMessage(raw);
    if (message === undefined) {
      return;
    }
    try {
      switch (message.type) {
        case 'SETTINGS_READY': {
          await this.pushState();
          break;
        }
        case 'UPDATE_SETTING': {
          await this.enqueueSettingsWrite(async () => {
            await writeExtensionSetting(
              message.scope,
              message.key,
              message.value,
            );
            await this.pushState();
          });
          break;
        }
        case 'UPDATE_SETTINGS': {
          await this.enqueueSettingsWrite(async () => {
            for (const update of message.updates) {
              await writeExtensionSetting(
                message.scope,
                update.key,
                update.value,
              );
            }
            await this.pushState();
          });
          break;
        }
        case 'RESET_SETTING': {
          await this.enqueueSettingsWrite(async () => {
            await resetExtensionSetting(message.scope, message.key);
            await this.pushState();
          });
          break;
        }
        case 'PREVIEW_GLOB_RULES': {
          const paths = await this.ensurePreviewPaths();
          if (message.targetKind === 'directories') {
            const rules = evaluateDirectoryPrefixPreview(
              paths.directories,
              message.patterns,
            );
            this.post({
              type: 'GLOB_PREVIEW_RESULT',
              requestId: message.requestId,
              settingKey: message.settingKey,
              rules,
              totalScannedPaths: paths.directories.length,
            });
          } else {
            const rules = evaluateOrderedGlobMapPreview(
              paths.files,
              message.patterns,
              {
                firstMatchWins: true,
              },
            );
            this.post({
              type: 'GLOB_PREVIEW_RESULT',
              requestId: message.requestId,
              settingKey: message.settingKey,
              rules,
              totalScannedPaths: paths.files.length,
            });
          }
          break;
        }
        case 'OPEN_SETTINGS_JSON': {
          const hasWorkspace =
            (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
          const command =
            message.scope === 'workspace' && hasWorkspace
              ? 'workbench.action.openWorkspaceSettingsFile'
              : 'workbench.action.openSettingsJson';
          await vscode.commands.executeCommand(command);
          break;
        }
        case 'RUN_QUICK_ACTION': {
          const command = QUICK_ACTION_COMMANDS[message.action];
          await vscode.commands.executeCommand(command);
          break;
        }
      }
    } catch (error) {
      const text =
        error instanceof Error ? error.message : 'Failed to update setting.';
      this.post({ type: 'SETTINGS_ERROR', message: text });
    }
  }
}

function formatWorkspaceLabel(
  folders: readonly vscode.WorkspaceFolder[],
): string {
  if (folders.length === 0) {
    return 'No Workspace';
  }
  if (folders.length === 1) {
    return folders[0]!.name;
  }
  return `${folders[0]!.name} (+${folders.length - 1})`;
}

function isScopeTab(value: unknown): value is SettingsScopeTab {
  return value === 'user' || value === 'workspace';
}

function isSettingUpdate(
  value: unknown,
): value is { key: string; value: unknown } {
  return isRecord(value) && typeof value.key === 'string';
}

function isQuickActionId(value: unknown): value is SettingsQuickActionId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(QUICK_ACTION_COMMANDS, value)
  );
}

function parseSettingsMessage(
  raw: unknown,
): SettingsWebviewToHostMessage | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return undefined;
  }
  switch (raw.type) {
    case 'SETTINGS_READY':
      return { type: 'SETTINGS_READY' };
    case 'UPDATE_SETTING':
      if (isScopeTab(raw.scope) && typeof raw.key === 'string') {
        return {
          type: 'UPDATE_SETTING',
          scope: raw.scope,
          key: raw.key,
          value: raw.value,
        };
      }
      return undefined;
    case 'UPDATE_SETTINGS':
      if (
        isScopeTab(raw.scope) &&
        Array.isArray(raw.updates) &&
        raw.updates.length > 0 &&
        raw.updates.length <= 32 &&
        raw.updates.every(isSettingUpdate)
      ) {
        return {
          type: 'UPDATE_SETTINGS',
          scope: raw.scope,
          updates: raw.updates.map((update) => ({
            key: update.key,
            value: update.value,
          })),
        };
      }
      return undefined;
    case 'RESET_SETTING':
      if (isScopeTab(raw.scope) && typeof raw.key === 'string') {
        return { type: 'RESET_SETTING', scope: raw.scope, key: raw.key };
      }
      return undefined;
    case 'PREVIEW_GLOB_RULES':
      if (
        typeof raw.requestId === 'string' &&
        typeof raw.settingKey === 'string' &&
        Array.isArray(raw.patterns) &&
        raw.patterns.every((item) => typeof item === 'string') &&
        (raw.targetKind === 'files' || raw.targetKind === 'directories')
      ) {
        return {
          type: 'PREVIEW_GLOB_RULES',
          requestId: raw.requestId,
          settingKey: raw.settingKey,
          patterns: raw.patterns,
          targetKind: raw.targetKind,
        };
      }
      return undefined;
    case 'OPEN_SETTINGS_JSON':
      if (isScopeTab(raw.scope)) {
        return { type: 'OPEN_SETTINGS_JSON', scope: raw.scope };
      }
      return undefined;
    case 'RUN_QUICK_ACTION':
      if (isQuickActionId(raw.action)) {
        return { type: 'RUN_QUICK_ACTION', action: raw.action };
      }
      return undefined;
    default:
      return undefined;
  }
}
