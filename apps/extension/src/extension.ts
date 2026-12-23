import {
  rangeSpecsFromSelections,
  type EditorSelectionSpan,
} from '@ccb/core/editorSelection';
import type { GlobPreviewCandidate } from '@ccb/core/globPreview';
import {
  MULTI_ROOT_SESSION_KEY,
  scanCompositeTree,
  splitCompositeRelPath,
} from '@ccb/core/multiRootPaths';
import { migrateLegacyJsonPresets } from '@ccb/core/presetMigration';
import { isGitInternalPath } from '@ccb/core/selection';
import { scanWorkspace, type WorkspaceNode } from '@ccb/core/workspaceScanner';
import { getBuilderSession } from '@ccb/node-core/BuilderSession';
import {
  copyMcpCliCommand,
  copyMcpConfig,
  restartMcpServer,
} from '@ccb/node-core/mcp/mcpSignals';
import * as vscode from 'vscode';
import { pickWorkspaceFolder } from './host/activeSession';
import {
  migrateCodeContextDirCommand,
  offerLegacyCodeContextDirMigration,
} from './host/ccbMigrationCommand';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
} from './host/compositeWorkspaceFs';
import { copyActiveContext } from './host/copyActiveContext';
import { bindEgressLogger, openEgressLog } from './host/egressLogger';
import { readExtensionConfig } from './host/extensionConfig';
import {
  applyKbToActiveContextCommand,
  loadKbInBuilderCommand,
  openKbManifestCommand,
  openKbTargetFileCommand,
  refreshKnowledgeBasesCommand,
  type KbCommandTarget,
} from './host/kbCommands';
import {
  clearActiveContextCommand,
  copyPresetBundleCommand,
  crystallizeActiveContextCommand,
  crystallizePresetSnapshotCommand,
  exportPresetFilesCommand,
  openActiveFileCommand,
  openPresetFileCommand,
  openPresetYamlCommand,
  openSnapshotFileCommand,
  type PresetCommandItem,
  type PresetCommandTarget,
} from './host/presetCommands';
import {
  installWorkspaceSkillsCommand,
  startSkillProvisioning,
} from './host/skillCommands';
import {
  SnapshotDiffContentProvider,
  compareSnapshotCommand,
} from './host/snapshotDiff';
import { SNAPSHOT_DIFF_SCHEME } from './host/snapshotDiffModel';
import { StatusBarController } from './host/StatusBarController';
import {
  createLegacyMigrationAccess,
  emitPresetsChanged,
  hasLegacyJsonPresetsFile,
} from './host/vscodePresetStore';
import {
  areSameWorkspaceFolders,
  createVscodeWorkspaceFs,
  workspaceFolderKey,
  workspacePathFromUri,
} from './host/vscodeWorkspaceFs';
import { disposeMcpController, startMcpController } from './mcp/mcpController';
import { resetMcpWriteApprovals } from './mcp/mcpWriteApprovals';
import { ContextBuilderPanel } from './panel/ContextBuilderPanel';
import {
  SettingsPanel,
  type WorkspacePreviewPaths,
} from './panel/SettingsPanel';
import { ActiveContextTreeProvider } from './sidebar/ActiveContextTreeProvider';
import { KnowledgeBasesTreeProvider } from './sidebar/KnowledgeBasesTreeProvider';
import { PresetsTreeProvider } from './sidebar/PresetsTreeProvider';

const LEGACY_MIGRATION_DISMISSED_KEY =
  'codeContextBuilder.legacyMigrationDismissedFolders';

export function activate(context: vscode.ExtensionContext): void {
  const activeTreeProvider = new ActiveContextTreeProvider();
  const presetsTreeProvider = new PresetsTreeProvider(context.workspaceState);
  const knowledgeBasesTreeProvider = new KnowledgeBasesTreeProvider();
  const activeView = vscode.window.createTreeView(
    'codeContextBuilder.activeView',
    {
      treeDataProvider: activeTreeProvider,
    },
  );
  activeTreeProvider.setView(activeView);
  const presetsView = vscode.window.createTreeView(
    'codeContextBuilder.presetsView',
    {
      treeDataProvider: presetsTreeProvider,
      showCollapseAll: true,
    },
  );
  const knowledgeBasesView = vscode.window.createTreeView(
    'codeContextBuilder.knowledgeBasesView',
    {
      treeDataProvider: knowledgeBasesTreeProvider,
      showCollapseAll: true,
    },
  );
  const snapshotDiffProvider = new SnapshotDiffContentProvider();

  context.subscriptions.push(
    bindEgressLogger(context),
    startMcpController(context),
    startSkillProvisioning(context),
    activeTreeProvider,
    presetsTreeProvider,
    knowledgeBasesTreeProvider,
    activeView,
    presetsView,
    knowledgeBasesView,
    snapshotDiffProvider,
    vscode.workspace.registerTextDocumentContentProvider(
      SNAPSHOT_DIFF_SCHEME,
      snapshotDiffProvider,
    ),
    vscode.commands.registerCommand('codeContextBuilder.open', () =>
      runCommand(() => openBuilder(context)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openWithSelection',
      (
        clickedUri: vscode.Uri | undefined,
        selectedUris: readonly vscode.Uri[] | undefined,
      ) =>
        runCommand(() => openWithSelection(context, clickedUri, selectedUris)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.addEditorSelection',
      () => runCommand(() => addEditorSelection(context)),
    ),
    vscode.commands.registerCommand('codeContextBuilder.copyMcpConfig', () =>
      runCommand(() => copyMcpConfig()),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.copyMcpCliCommand',
      () => runCommand(() => copyMcpCliCommand()),
    ),
    vscode.commands.registerCommand('codeContextBuilder.restartMcpServer', () =>
      runCommand(() => restartMcpServer()),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.resetMcpWriteApprovals',
      () =>
        runCommand(async () => {
          await resetMcpWriteApprovals(context.workspaceState);
          void vscode.window.showInformationMessage(
            'Cleared saved MCP write approvals for this workspace.',
          );
        }),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.copyActiveContext',
      () => runCommand(() => copyActiveContext(context)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.migrateLegacyPresets',
      (folder?: vscode.WorkspaceFolder) =>
        runCommand(() => migrateLegacyPresetsCommand(folder)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.migrateCodeContextDir',
      (folder?: vscode.WorkspaceFolder) =>
        runCommand(async () => {
          await migrateCodeContextDirCommand(folder);
        }),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.refreshKnowledgeBases',
      () => runCommand(() => refreshKnowledgeBasesCommand()),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.loadKbInBuilder',
      (target?: KbCommandTarget) =>
        runCommand(() => loadKbInBuilderCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.applyKbToActiveContext',
      (target?: KbCommandTarget) =>
        runCommand(() => applyKbToActiveContextCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openKbManifest',
      (target?: KbCommandTarget) =>
        runCommand(() => openKbManifestCommand(target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openKbTargetFile',
      (target?: KbCommandTarget) =>
        runCommand(() => openKbTargetFileCommand(target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openPresetFile',
      (target?: PresetCommandTarget) =>
        runCommand(() => openPresetFileCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.copyPresetBundle',
      (target?: PresetCommandTarget) =>
        runCommand(() => copyPresetBundleCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.exportPresetFiles',
      (target?: PresetCommandTarget) =>
        runCommand(() => exportPresetFilesCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.crystallizeActiveContext',
      (target?: PresetCommandItem) =>
        runCommand(() => crystallizeActiveContextCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.crystallizePresetSnapshot',
      (target?: PresetCommandTarget) =>
        runCommand(() => crystallizePresetSnapshotCommand(context, target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.clearActiveContext',
      (target?: PresetCommandItem) =>
        runCommand(() => clearActiveContextCommand(target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openPresetYaml',
      (target?: PresetCommandTarget) =>
        runCommand(() => openPresetYamlCommand(target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openSnapshotFile',
      (target?: PresetCommandTarget) =>
        runCommand(() => openSnapshotFileCommand(target)),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.compareSnapshot',
      (target?: PresetCommandTarget) =>
        runCommand(() =>
          compareSnapshotCommand(context, snapshotDiffProvider, target),
        ),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.openActiveFile',
      (target?: PresetCommandItem) =>
        runCommand(() => openActiveFileCommand(target)),
    ),
    vscode.commands.registerCommand('codeContextBuilder.refreshSidebar', () =>
      runCommand(() => {
        activeTreeProvider.refresh();
        presetsTreeProvider.refresh();
        knowledgeBasesTreeProvider.refresh();
        return Promise.resolve();
      }),
    ),
    vscode.commands.registerCommand(
      'codeContextBuilder.installWorkspaceSkills',
      () => runCommand(() => installWorkspaceSkillsCommand()),
    ),
    vscode.commands.registerCommand('codeContextBuilder.openEgressLog', () =>
      runCommand(() => openEgressLog()),
    ),
    vscode.commands.registerCommand('codeContextBuilder.openSettings', () =>
      runCommand(() => {
        SettingsPanel.open({
          context,
          getWorkspacePreviewPaths: () => collectWorkspacePreviewPaths(),
        });
        return Promise.resolve();
      }),
    ),
    new StatusBarController(),
  );
  void offerLegacyPresetMigration(context);
  void offerLegacyCodeContextDirMigration(context);
}

export async function deactivate(): Promise<void> {
  ContextBuilderPanel.disposeCurrent();
  SettingsPanel.disposeCurrent();
  await disposeMcpController();
}

async function openBuilder(context: vscode.ExtensionContext): Promise<void> {
  if (ContextBuilderPanel.revealIfOpen()) {
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length >= 2) {
    ContextBuilderPanel.openUnified(context);
    return;
  }
  const folder = await pickWorkspaceFolder(
    'Open a workspace folder before using Code Context Builder.',
  );
  if (folder === undefined) {
    return;
  }
  ContextBuilderPanel.open(context, folder);
}

async function openWithSelection(
  context: vscode.ExtensionContext,
  clickedUri: vscode.Uri | undefined,
  selectedUris: readonly vscode.Uri[] | undefined,
): Promise<void> {
  const uris =
    selectedUris !== undefined && selectedUris.length > 0
      ? selectedUris
      : clickedUri !== undefined
        ? [clickedUri]
        : [];
  if (uris.length === 0) {
    void vscode.window.showErrorMessage(
      'Open in Code Context Builder needs a file or folder selection.',
    );
    return;
  }

  const anchor = clickedUri ?? uris[0];
  if (anchor === undefined) {
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length >= 2) {
    await openUnifiedSelection(context, uris);
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(anchor);
  if (folder === undefined) {
    void vscode.window.showErrorMessage(
      'That selection is not inside a workspace folder.',
    );
    return;
  }

  const paths: string[] = [];
  let outside = 0;
  for (const uri of uris) {
    const owner = vscode.workspace.getWorkspaceFolder(uri);
    if (
      owner === undefined ||
      !areSameWorkspaceFolders(owner.uri, folder.uri)
    ) {
      outside += 1;
      continue;
    }
    const relative = workspacePathFromUri(folder, uri);
    if (relative === undefined) {
      outside += 1;
      continue;
    }
    paths.push(relative);
  }
  if (outside > 0) {
    void vscode.window.showWarningMessage(
      `Skipped ${outside} selection(s) from outside "${folder.name}".`,
    );
  }
  ContextBuilderPanel.open(context, folder, paths);
}

async function openUnifiedSelection(
  context: vscode.ExtensionContext,
  uris: readonly vscode.Uri[],
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const composite = new CompositeWorkspaceAccess(
    mountWorkspaceFolders(folders),
  );
  const paths: string[] = [];
  let outside = 0;
  for (const uri of uris) {
    const relative = composite.toCompositeRelPath(uri);
    if (
      relative === undefined ||
      relative === '' ||
      isGitInternalPath(relative)
    ) {
      outside += 1;
      continue;
    }
    paths.push(relative);
  }
  if (paths.length === 0) {
    void vscode.window.showErrorMessage(
      'That selection is not inside a workspace folder.',
    );
    return;
  }
  if (outside > 0) {
    void vscode.window.showWarningMessage(
      `Skipped ${outside} selection(s) from outside the open workspace folders.`,
    );
  }
  ContextBuilderPanel.openUnified(context, paths);
}

async function addEditorSelection(
  context: vscode.ExtensionContext,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) {
    void vscode.window.showErrorMessage(
      'Add Selection to Code Context needs an active text editor.',
    );
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  if (folder === undefined) {
    void vscode.window.showErrorMessage(
      'That file is not inside a workspace folder.',
    );
    return;
  }
  const relative = workspacePathFromUri(folder, editor.document.uri);
  if (
    relative === undefined ||
    relative === '' ||
    isGitInternalPath(relative)
  ) {
    void vscode.window.showErrorMessage(
      'That file is not inside a workspace folder.',
    );
    return;
  }
  const rangeSpecs = rangeSpecsFromSelections(
    editor.selections.map(spanFromSelection),
  );
  if (rangeSpecs.length === 0) {
    void vscode.window.showErrorMessage(
      'Add Selection to Code Context needs a cursor or a text selection.',
    );
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const singleFolderPanelOpen =
    ContextBuilderPanel.activeFolder() !== undefined &&
    !ContextBuilderPanel.isUnifiedOpen();
  if (folders.length >= 2 && !singleFolderPanelOpen) {
    const composite = new CompositeWorkspaceAccess(
      mountWorkspaceFolders(folders),
    );
    const compositePath = composite.toCompositeRelPath(editor.document.uri);
    if (
      compositePath === undefined ||
      compositePath === '' ||
      isGitInternalPath(compositePath)
    ) {
      void vscode.window.showErrorMessage(
        'That file is not inside a workspace folder.',
      );
      return;
    }
    ContextBuilderPanel.addCompositeEditorRanges(
      context,
      compositePath,
      rangeSpecs,
    );
    return;
  }
  ContextBuilderPanel.addFileRanges(context, folder, relative, rangeSpecs);
}

function spanFromSelection(selection: vscode.Selection): EditorSelectionSpan {
  return {
    isEmpty: selection.isEmpty,
    activeLine: selection.active.line,
    start: { line: selection.start.line, character: selection.start.character },
    end: { line: selection.end.line, character: selection.end.character },
  };
}

async function migrateLegacyPresetsCommand(
  explicitFolder?: vscode.WorkspaceFolder,
): Promise<void> {
  const folder =
    explicitFolder ??
    (await pickWorkspaceFolder(
      'Open a workspace folder before using Code Context Builder.',
    ));
  if (folder === undefined) {
    return;
  }
  const targetDirectory = readExtensionConfig().presets.directories[0];
  const access = createLegacyMigrationAccess(folder);
  const result = await migrateLegacyJsonPresets(access, { targetDirectory });
  if (!result.found) {
    void vscode.window.showInformationMessage(
      'No legacy .vscode/code-context-presets.json file was found.',
    );
    return;
  }

  const session = getBuilderSession(workspaceFolderKey(folder.uri));
  getBuilderSession(MULTI_ROOT_SESSION_KEY)?.presetStore.invalidate();
  if (session !== undefined) {
    session.presetStore.invalidate();
    const reloaded = await session.presetStore.load();
    ContextBuilderPanel.presetsChanged(folder, reloaded.presets);
  } else {
    emitPresetsChanged();
  }

  const summaryParts = [
    `Migrated ${result.migrated.length} preset(s) to *.ctx.yaml`,
    ...(result.skipped.length > 0
      ? [`skipped ${result.skipped.length} existing`]
      : []),
    ...(result.malformed ? ['some malformed entries were skipped'] : []),
  ];
  const canDeleteLegacy =
    !result.malformed &&
    result.skipped.length === 0 &&
    access.deleteLegacyJson !== undefined;
  if (canDeleteLegacy) {
    const choice = await vscode.window.showInformationMessage(
      `${summaryParts.join('; ')}.`,
      'Delete Legacy JSON',
      'Keep Both',
    );
    if (choice === 'Delete Legacy JSON') {
      await access.deleteLegacyJson?.();
      emitPresetsChanged();
    }
    return;
  }
  void vscode.window.showInformationMessage(`${summaryParts.join('; ')}.`);
}

async function offerLegacyPresetMigration(
  context: vscode.ExtensionContext,
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return;
  }
  const dismissed = new Set(
    context.workspaceState.get<string[]>(LEGACY_MIGRATION_DISMISSED_KEY, []),
  );
  for (const folder of folders) {
    const key = workspaceFolderKey(folder.uri);
    if (dismissed.has(key)) {
      continue;
    }
    if (!(await hasLegacyJsonPresetsFile(folder))) {
      continue;
    }
    const choice = await vscode.window.showInformationMessage(
      `Code Context Builder found legacy presets in "${folder.name}" (.vscode/code-context-presets.json). Migrate them to .ccb/presets/*.ctx.yaml?`,
      'Migrate to .ctx.yaml',
      'Dismiss',
    );
    if (choice === 'Migrate to .ctx.yaml') {
      await migrateLegacyPresetsCommand(folder);
    } else if (choice === 'Dismiss') {
      dismissed.add(key);
      await context.workspaceState.update(LEGACY_MIGRATION_DISMISSED_KEY, [
        ...dismissed,
      ]);
    }
  }
}

async function runCommand(command: () => Promise<void>): Promise<void> {
  try {
    await command();
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : 'Code Context Builder failed.',
    );
  }
}

async function collectWorkspacePreviewPaths(): Promise<WorkspacePreviewPaths> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return { files: [], directories: [] };
  }

  const respectGitignore = readExtensionConfig().respectGitignore;
  if (folders.length >= 2) {
    const mounted = mountWorkspaceFolders(folders);
    const knownAliases = new Set(mounted.map((root) => root.alias));
    const existing = getBuilderSession(MULTI_ROOT_SESSION_KEY);
    const tree =
      existing !== undefined
        ? await existing.ensureTreeScanned()
        : (
            await scanCompositeTree(mounted, {
              skipIgnoredDirectories: respectGitignore,
            })
          ).tree;
    return extractPreviewPaths(tree, knownAliases);
  }

  const folder = folders[0]!; // test comment
  const existing = getBuilderSession(workspaceFolderKey(folder.uri));
  const tree =
    existing !== undefined
      ? await existing.ensureTreeScanned()
      : await scanWorkspace(createVscodeWorkspaceFs(folder), {
          skipIgnoredDirectories: respectGitignore,
        });
  return extractPreviewPaths(tree, undefined);
}

function extractPreviewPaths(
  root: WorkspaceNode,
  knownAliases: ReadonlySet<string> | undefined,
): WorkspacePreviewPaths {
  const files: GlobPreviewCandidate[] = [];
  const directories: string[] = [];
  const walk = (node: WorkspaceNode): void => {
    if (node.workspaceRelPath !== '') {
      if (node.kind === 'file') {
        const innerRelPath =
          knownAliases !== undefined
            ? splitCompositeRelPath(node.workspaceRelPath, knownAliases)
                ?.innerRelPath
            : undefined;
        files.push(
          innerRelPath !== undefined && innerRelPath.length > 0
            ? { displayPath: node.workspaceRelPath, innerRelPath }
            : { displayPath: node.workspaceRelPath },
        );
      } else {
        directories.push(node.workspaceRelPath);
        if (knownAliases !== undefined) {
          const inner = splitCompositeRelPath(
            node.workspaceRelPath,
            knownAliases,
          )?.innerRelPath;
          if (inner !== undefined && inner.length > 0) {
            directories.push(inner);
          }
        }
      }
    }
    if (node.children !== undefined) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(root);
  return { files, directories };
}
