import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import { loadWebviewHtml } from './webviewHtml';
import { isNoisyWatchPath } from './noisyWatchPath';
import { recordEgress } from '../host/egressLogger';
import { readExtensionConfig } from '../host/extensionConfig';
import { subscribeKbChanges } from '../host/kbWatcher';
import {
  createFolderKnowledgeBaseStore,
  emitKnowledgeBasesChanged,
  onDidChangeKnowledgeBases,
} from '../host/vscodeKbWorkspaceFs';
import { KB_MULTI_ROOT_MESSAGE, kbSlug } from '@ccb/core/knowledgeBase';
import { matchesKbDiscoveryGlobs } from '@ccb/node-core/knowledgeBaseStore';
import {
  formatByteSize,
  formatTokenEstimate,
  suggestOutputFileName,
} from '@ccb/core/format';
import type { OutputFormat, OutputMode, TreeStyle } from '@ccb/core/types';
import {
  BINARY_SAMPLE_BYTES,
  BYTES_PER_KB,
  isBinary,
  isBinaryPath,
  lineCount,
  MAX_RANGED_FILE_BYTES,
  maxInspectTextBytes,
  normalizeLineEndings,
  normalizeTrimmedText,
  sliceLines,
  splitLines,
} from '@ccb/core/fileInspector';
import {
  isKnownTextExtension,
  matchSensitiveFile,
  resolveLanguage,
} from '@ccb/core/globResolver';
import {
  MULTI_ROOT_SCOPE_ID,
  MULTI_ROOT_SESSION_KEY,
  prefixWithAlias,
  stripAliasPrefix,
  unifiedScopeLabel,
} from '@ccb/core/multiRootPaths';
import { createBoundedCache } from '@ccb/core/boundedCache';
import { mapConcurrent } from '@ccb/core/concurrency';
import {
  comparePathSegments,
  fileBasename,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import {
  expandSelection,
  findWorkspaceNode,
  isGitInternalPath,
} from '@ccb/core/selection';
import { toDisplayRelPath } from '@ccb/core/treeRenderer';
import { isInsideCustomRoot } from '@ccb/core/visibleTree';
import { attachRangeAnchors, readAnchorText } from '@ccb/core/presetAnchors';
import { evaluateRangeDrift, scanLines } from '@ccb/core/rangeDrift';
import { isRecord, parseRangeAnchor } from '@ccb/core/guards';
import {
  createGitignoreEngine,
  isPathIgnored,
  scanWorkspaceWithIgnore,
  type GitignoreEngine,
  type WorkspaceNode,
} from '@ccb/core/workspaceScanner';
import {
  removeWorkspaceNode,
  upsertWorkspaceChild,
} from '@ccb/core/workspaceTreePatch';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
  type MountedWorkspaceRoot,
} from '../host/compositeWorkspaceFs';
import {
  clearGitRefProbeCache,
  hasGitRepository,
  listChangedPathsAgainstRef,
  listChangedWorkspacePaths,
  listCompositeChangedPaths,
  listCompositeChangedPathsAgainstRef,
  listCompositeGitRefChoices,
  listGitRefChoices,
  readBlobAtRef,
  readCompositeBlobAtRef,
  watchGitAvailability,
  watchGitRepositoryState,
} from '../host/gitIntegration';
import type { GitRefChoice } from '../host/gitRefSelection';
import {
  curatedSelectionFromSnapshot,
  getOrCreateBuilderSession,
  type BuilderSession,
} from '@ccb/node-core/BuilderSession';
import {
  PresetStore,
  SHARED_PRESET_READ_ERROR,
  SHARED_PRESETS_PATH,
  parsePresetSnapshot,
  parseSessionSyncPayload,
  selectSavedSharedPresetPath,
} from '@ccb/core/presetStore';
import {
  resolveSnapshotHostFolder,
  UnifiedPresetStore,
  createUnifiedPresetStore,
} from '../host/unifiedPresetStore';
import {
  createFolderPresetStore,
  emitPresetsChanged,
} from '../host/vscodePresetStore';
import {
  copyMcpConfig,
  isMcpActive,
  onMcpActiveChanged,
} from '@ccb/node-core/mcp/mcpSignals';
import {
  areSameWorkspaceFolders,
  createVscodeWorkspaceFs,
  workspaceFolderKey,
  workspacePathFromUri,
  type VscodeWorkspaceAccess,
} from '../host/vscodeWorkspaceFs';
import {
  batchExportSplitBundle,
  crystallizeSnapshot,
} from '../host/snapshotExporter';
import { isReverseIndexConfigPath } from '@ccb/core/reverseImportIndex';
import type { PathAliasScope } from '@ccb/core/tsconfigAliases';
import {
  collectWorkspaceAliasScopes,
  findRelatedFiles,
  invalidateRelatedFilesCache,
  type RelatedRelationship,
} from '../host/relatedFiles';
import {
  compileScrubber,
  effectiveScrubReplacements,
  normalizeScrubReplacements,
} from '@ccb/core/nameScrubber';
import {
  parseTaskTemplateId,
  resolveTaskInstructions,
} from '@ccb/core/taskTemplates';
import { redactorFor } from '@ccb/core/config';
import {
  maskStraddlingRangeSlice,
  scanFileForRangeRedaction,
} from '@ccb/core/secretRedactor';
import { batchExportIndexFileName } from '@ccb/core/snapshotFormat';
import {
  renderIndexForSplitBundle,
  splitPartSuggestedFileName,
  type SplitBundlePartResult,
  type SplitBundleResult,
} from '@ccb/node-core/splitBundler';
import { createWatchedFileNode } from './watchedFileNode';
import type {
  ActiveSessionSnapshot,
  BatchExportSplitPayload,
  ContentReadPurpose,
  ContextPreset,
  CopyStats,
  CrystallizeSnapshotPayload,
  ExportRenderMeta,
  ExtensionConfig,
  FileContentSliceRequestItem,
  FileContentSliceResultItem,
  FileDiffBaseRequestItem,
  FileDiffBaseResultItem,
  FileMetadata,
  FileOutlineRequestItem,
  FileOutlineResultItem,
  FsChanges,
  HostToWebviewMessage,
  LineRange,
  PresetScope,
  SliceAnchorRequest,
  PresetSnapshot,
  RenderedSplitPartPayload,
  WorkspaceScopeOption,
  SavedPresetFile,
  KnowledgeBaseSummary,
  SaveDescriptionsToKbPayload,
  WebviewToHostMessage,
} from '@ccb/core/protocol';

export { isNoisyWatchPath } from './noisyWatchPath';

const FS_DEBOUNCE_MS = 150;
const CONTENT_CONCURRENCY = 8;

interface CachedFileText {
  byteSize: number;
  text: string;
  totalLines: number;
}

interface RootPickItem extends vscode.QuickPickItem {
  workspaceRelDir: string;
}

interface PresetScopeItem extends vscode.QuickPickItem {
  scope: PresetScope;
}

interface GitRefPickItem extends vscode.QuickPickItem {
  choice: GitRefChoice;
}

/**
 * One Code Context Builder panel.
 * Soft and hard size limits are not applied here; the webview owns that state machine.
 */
export class ContextBuilderPanel {
  private static current: ContextBuilderPanel | undefined;

  static revealIfOpen(): boolean {
    if (this.current === undefined) {
      return false;
    }
    this.current.reveal();
    return true;
  }

  static open(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
    selection?: readonly string[],
    column: vscode.ViewColumn = vscode.ViewColumn.Active,
    options?: { unified?: boolean },
  ): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const unified = options?.unified === true && folders.length >= 2;
    const current = this.current;
    if (current !== undefined && current.matchesScope(folder, unified)) {
      current.reveal(column);
      if (selection !== undefined) {
        current.setSelection(selection);
      }
      return;
    }
    if (current !== undefined) {
      const label = unified ? unifiedScopeLabel(folders.length) : folder.name;
      void vscode.window.showInformationMessage(
        `Code Context Builder switched to workspace folder "${label}".`,
      );
      current.dispose();
    }
    const panel = new ContextBuilderPanel(context, folder, column, { unified });
    this.current = panel;
    if (selection !== undefined) {
      panel.setSelection(selection);
    }
  }

  /** Open the unified multi-root scope when two or more folders are open. */
  static openUnified(
    context: vscode.ExtensionContext,
    selection?: readonly string[],
    column: vscode.ViewColumn = vscode.ViewColumn.Active,
  ): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const first = folders[0];
    if (first === undefined) {
      void vscode.window.showErrorMessage(
        'Open a workspace folder before using Code Context Builder.',
      );
      return;
    }
    if (folders.length < 2) {
      this.open(context, first, selection, column);
      return;
    }
    this.open(context, first, selection, column, { unified: true });
  }

  static showUnified(context: vscode.ExtensionContext): void {
    const current = this.current;
    if (current?.isUnified()) {
      if (!current.panel.visible) {
        current.panel.reveal(current.panel.viewColumn, true);
      }
      current.applySnapshotToWebview();
      return;
    }
    this.openUnified(context, undefined, vscode.ViewColumn.Beside);
  }

  static activeSessionKey(): string | undefined {
    return this.current?.sessionKey();
  }

  static isUnifiedOpen(): boolean {
    return this.current?.isUnified() === true;
  }

  static resolveOpenUri(workspaceRelPath: string): vscode.Uri | undefined {
    return this.current?.resolveOpenUri(workspaceRelPath);
  }

  /**
   * Apply the session snapshot into the open panel without disrupting its editor column,
   * or open beside the editor if no panel is currently open for this workspace.
   */
  static showCurated(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
  ): void {
    const current = this.current;
    if (current !== undefined && current.matchesScope(folder, false)) {
      if (!current.panel.visible) {
        current.panel.reveal(current.panel.viewColumn, true);
      }
      current.applySnapshotToWebview();
      return;
    }
    this.open(context, folder, undefined, vscode.ViewColumn.Beside);
  }

  /**
   * Open (or focus) the panel for `folder` and apply the current `BuilderSession` snapshot.
   * Used by explicit user commands from Explorer or Sidebar.
   */
  static openAndApplySession(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
  ): void {
    const current = this.current;
    if (current !== undefined && current.matchesScope(folder, false)) {
      current.reveal();
      current.applySnapshotToWebview();
      return;
    }
    this.open(context, folder, undefined, vscode.ViewColumn.Active);
  }

  /** Open (or focus) the unified multi-root panel and apply the unified `BuilderSession` snapshot. */
  static openAndApplyUnifiedSession(context: vscode.ExtensionContext): void {
    const current = this.current;
    if (current?.isUnified()) {
      current.reveal();
      current.applySnapshotToWebview();
      return;
    }
    this.openUnified(context, undefined, vscode.ViewColumn.Active);
  }

  /** Push the current `BuilderSession` snapshot into an already-open panel without opening or focusing it. */
  static syncOpenPanel(folder: vscode.WorkspaceFolder, unified = false): void {
    const current = this.current;
    if (current === undefined || !current.matchesScope(folder, unified)) {
      return;
    }
    current.applySnapshotToWebview();
  }

  static notify(message: string): void {
    void vscode.window.showInformationMessage(message);
  }

  /** Push a preset list into the open panel for `folder`. A closed panel reloads presets on boot. */
  static presetsChanged(
    folder: vscode.WorkspaceFolder,
    presets: ContextPreset[],
  ): void {
    const current = this.current;
    if (current === undefined) {
      return;
    }
    if (current.isUnified()) {
      void current.refreshPresets(true);
      return;
    }
    if (!current.matchesScope(folder, false)) {
      return;
    }
    current.publishPresets(presets);
  }

  /** Reload presets in the open unified multi-root panel. No-op when closed or single-root. */
  static unifiedPresetsChanged(): void {
    const current = this.current;
    if (current?.isUnified()) {
      void current.refreshPresets(true);
    }
  }

  /** Reload Knowledge Bases and push `KNOWLEDGE_BASES_UPDATED` into the open panel. */
  static knowledgeBasesChanged(folder?: vscode.WorkspaceFolder): void {
    const current = this.current;
    if (current === undefined) {
      return;
    }
    if (
      folder !== undefined &&
      !current.isUnified() &&
      !current.matchesScope(folder, false)
    ) {
      return;
    }
    void current.publishKnowledgeBases();
  }

  static disposeCurrent(): void {
    this.current?.dispose();
  }

  /** Folder name of the open panel, used when several workspace folders are open. */
  static activeFolderName(): string | undefined {
    return this.current?.folder.name;
  }

  static activeFolder(): vscode.WorkspaceFolder | undefined {
    return this.current?.folder;
  }

  /** Reveal the builder and turn on the Issues Only filter. */
  static revealIssues(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
    unified = false,
  ): void {
    const current = this.current;
    if (current !== undefined && current.matchesScope(folder, unified)) {
      current.reveal();
      current.armIssuesFocus();
      return;
    }
    if (unified) {
      this.openUnified(context, undefined, vscode.ViewColumn.Active);
    } else {
      this.open(context, folder);
    }
    this.current?.armIssuesFocus();
  }

  /**
   * Reveal the panel for `folder` and add line ranges to one file.
   * An already open panel keeps its current selection. `open` is not given a
   * replacement selection, because that re-sends `INIT_STATE` and clears the webview.
   */
  static addFileRanges(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
    workspaceRelPath: string,
    rangeSpecs: readonly string[],
  ): void {
    const current = this.current;
    if (current?.isUnified()) {
      const alias = current.aliasForFolder(folder);
      if (alias !== undefined) {
        current.reveal();
        current.queueEditorRanges(
          prefixWithAlias(workspaceRelPath, alias),
          rangeSpecs,
        );
        return;
      }
    }
    this.open(context, folder);
    const opened = this.current;
    if (opened === undefined || !opened.matchesScope(folder, false)) {
      return;
    }
    opened.queueEditorRanges(workspaceRelPath, rangeSpecs);
  }

  /**
   * Add ranges to the unified panel using an already-composite `<alias>/<inner>` path.
   * Opens the unified panel when none is showing. Does not prefix the path again.
   */
  static addCompositeEditorRanges(
    context: vscode.ExtensionContext,
    compositeRelPath: string,
    rangeSpecs: readonly string[],
  ): void {
    if (!this.isUnifiedOpen()) {
      this.openUnified(context);
    }
    const opened = this.current;
    if (opened === undefined || !opened.isUnified()) {
      return;
    }
    opened.reveal();
    opened.queueEditorRanges(compositeRelPath, rangeSpecs);
  }

  private readonly context: vscode.ExtensionContext;
  private folder: vscode.WorkspaceFolder;
  private session!: BuilderSession;
  private access!: VscodeWorkspaceAccess;
  private readonly panel: vscode.WebviewPanel;
  private readonly subscriptions: vscode.Disposable[] = [];
  private scopeDisposables: vscode.Disposable[] = [];
  private composite: CompositeWorkspaceAccess | undefined;
  private mountedRoots: MountedWorkspaceRoot[] = [];
  private scopeId = '';
  private gitignoreByAlias = new Map<string, GitignoreEngine>();
  private gitByFolder = new Map<string, boolean>();
  private readonly pending: Record<keyof FsChanges, Set<string>> = {
    created: new Set(),
    changed: new Set(),
    deleted: new Set(),
  };

  private presetStore!: PresetStore;
  private tree: WorkspaceNode = emptyTree();
  private gitignore: GitignoreEngine = createGitignoreEngine({});
  private config: ExtensionConfig;
  private presets: ContextPreset[] = [];
  private knowledgeBases: KnowledgeBaseSummary[] = [];
  private customRoot = '';
  private rawSelection: string[] = [];
  private webviewReady = false;
  private disposed = false;
  private scanError: string | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** Boot HTML plus the first workspace scan. Content reads wait on this and nothing later. */
  private readyQueue: Promise<void> = Promise.resolve();
  private readActive = 0;
  private readonly readWaiters: Array<() => void> = [];
  /** Text already read for a file at or under the hard limit, evicted by size. */
  private readonly textCache = createBoundedCache<CachedFileText>();
  /** Bumped on a full rescan so an in-flight read cannot repopulate the cache afterward. */
  private cacheStamp = 0;
  private readonly pathStamp = new Map<string, number>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private kbDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ranges waiting until the webview has applied `INIT_STATE`. */
  private editorRanges: { workspaceRelPath: string; rangeSpecs: string[] }[] =
    [];
  /** Posted after init, or immediately when the webview is already showing the session. */
  private focusIssues = false;
  /** False until `vscode.git` reports a repository for this folder. */
  private gitAvailable = true;
  /** True after the Git watcher has reported, so a late READY does not overwrite it. */
  private gitObserved = false;
  /** Compiled tsconfig/jsconfig aliases for feature auto-pack. */
  private aliasScopes: PathAliasScope[] = [];

  private constructor(
    context: vscode.ExtensionContext,
    folder: vscode.WorkspaceFolder,
    column: vscode.ViewColumn,
    options?: { unified?: boolean },
  ) {
    this.context = context;
    this.folder = folder;
    const config = readExtensionConfig();
    this.config = config;
    ContextBuilderPanel.current = this;
    const webviewRoot = vscode.Uri.joinPath(
      context.extensionUri,
      'dist',
      'webview',
    );
    this.panel = vscode.window.createWebviewPanel(
      'codeContextBuilder',
      'Code Context Builder',
      column,
      {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: true,
        localResourceRoots: [webviewRoot],
      },
    );
    const folders = vscode.workspace.workspaceFolders ?? [];
    const unified = options?.unified === true && folders.length >= 2;
    this.installScope(
      unified ? MULTI_ROOT_SCOPE_ID : workspaceFolderKey(folder.uri),
      folder,
    );
    this.subscriptions.push(
      this.panel.webview.onDidReceiveMessage((raw: unknown) => {
        const message = parseWebviewMessage(raw);
        if (message === undefined) {
          this.enqueue(async () => {
            this.post({
              type: 'HOST_ERROR',
              message: 'Unrecognized webview message.',
            });
          });
          return;
        }
        if (isContentReadMessage(message)) {
          void this.runRead(() => this.handle(message));
          return;
        }
        this.enqueue(async () => {
          await this.handle(message);
        });
      }),
      this.panel.onDidDispose(() => {
        this.dispose();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('codeContextBuilder')) {
          return;
        }
        this.enqueue(async () => {
          this.config = readExtensionConfig();
          this.session.setConfig(this.config);
          this.config = this.session.config;
          this.post({ type: 'CONFIG_UPDATED', config: this.config });
          if (
            event.affectsConfiguration('codeContextBuilder.respectGitignore')
          ) {
            await this.rescanAndPublish(
              { created: [], changed: [], deleted: [] },
              false,
            );
          }
          if (event.affectsConfiguration('codeContextBuilder.presets')) {
            await this.refreshPresets(this.webviewReady);
          }
          if (event.affectsConfiguration('codeContextBuilder.knowledgeBases')) {
            await this.publishKnowledgeBases();
          }
        });
      }),
      onMcpActiveChanged((active) => {
        this.post({ type: 'MCP_STATUS', active });
      }),
      subscribeKbChanges((uri) => {
        this.scheduleKbRefreshIfRelevant(uri);
      }),
      onDidChangeKnowledgeBases(() => {
        void this.publishKnowledgeBases();
      }),
    );
    this.readyQueue = this.enqueue(async () => {
      this.panel.webview.html = await loadWebviewHtml(
        this.panel.webview,
        webviewRoot,
        'builder',
      );
      await this.rescan();
    });
  }

  private isUnified(): boolean {
    return this.scopeId === MULTI_ROOT_SCOPE_ID && this.composite !== undefined;
  }

  private egressWorkspaceLabel(fallbackFolder: vscode.WorkspaceFolder): string {
    return this.isUnified() ? this.session.folderName : fallbackFolder.name;
  }

  private sessionKey(): string {
    return this.isUnified()
      ? MULTI_ROOT_SESSION_KEY
      : workspaceFolderKey(this.folder.uri);
  }

  private matchesScope(
    folder: vscode.WorkspaceFolder,
    unified: boolean,
  ): boolean {
    if (unified) {
      return this.isUnified();
    }
    return (
      !this.isUnified() && areSameWorkspaceFolders(this.folder.uri, folder.uri)
    );
  }

  private aliasForFolder(folder: vscode.WorkspaceFolder): string | undefined {
    const key = workspaceFolderKey(folder.uri);
    const mounted = this.mountedRoots.find((root) => root.folderKey === key);
    if (mounted !== undefined) {
      return mounted.alias;
    }
    return mountWorkspaceFolders(vscode.workspace.workspaceFolders ?? []).find(
      (root) => root.folderKey === key,
    )?.alias;
  }

  private resolveOpenUri(workspaceRelPath: string): vscode.Uri | undefined {
    if (this.composite !== undefined) {
      return this.composite.resolveCompositePath(workspaceRelPath)?.uri;
    }
    try {
      return this.access.toUri(workspaceRelPath);
    } catch {
      return undefined;
    }
  }

  private workspaceScopeOptions(): WorkspaceScopeOption[] | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length < 2) {
      return undefined;
    }
    const roots =
      this.mountedRoots.length > 0
        ? this.mountedRoots
        : mountWorkspaceFolders(folders);
    return [
      { id: MULTI_ROOT_SCOPE_ID, label: unifiedScopeLabel(roots.length) },
      ...roots.map((root) => ({
        id: root.folderKey,
        label: root.folder.name,
        alias: root.alias,
      })),
    ];
  }

  private installScope(
    scopeId: string,
    primaryFolder: vscode.WorkspaceFolder,
  ): void {
    const previous = this.session;
    this.disposeScopeWatchers();
    this.folder = primaryFolder;
    this.scopeId = scopeId;
    const config = this.config;
    if (scopeId === MULTI_ROOT_SCOPE_ID) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      this.mountedRoots = mountWorkspaceFolders(folders);
      const composite = new CompositeWorkspaceAccess(this.mountedRoots);
      this.composite = composite;
      this.access = composite;
      const label = unifiedScopeLabel(this.mountedRoots.length);
      const scanTree = (): Promise<WorkspaceNode> =>
        composite
          .scanCompositeTree({
            skipIgnoredDirectories: this.config.respectGitignore,
          })
          .then((scanned) => scanned.tree);
      this.session = getOrCreateBuilderSession(MULTI_ROOT_SESSION_KEY, {
        folderName: label,
        access: composite,
        config,
        presetStore: createUnifiedPresetStore(
          this.context.workspaceState,
          this.mountedRoots,
        ),
        isMultiRoot: true,
        scopeId: MULTI_ROOT_SCOPE_ID,
        scanTree,
      });
      this.session.bindWorkspace({
        folderName: label,
        access: composite,
        scanTree,
      });
      const unifiedStore = this.session.presetStore;
      if (unifiedStore instanceof UnifiedPresetStore) {
        unifiedStore.setRoots(this.mountedRoots);
      }
      for (const root of this.mountedRoots) {
        this.watchFolder(root.folder, root.folderKey);
      }
      this.scopeDisposables.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
          this.enqueue(() => this.onWorkspaceFoldersChanged());
        }),
      );
    } else {
      this.composite = undefined;
      this.mountedRoots = [];
      this.gitignoreByAlias.clear();
      this.access = createVscodeWorkspaceFs(primaryFolder);
      const scanTree = (): Promise<WorkspaceNode> =>
        scanWorkspaceWithIgnore(this.access, {
          skipIgnoredDirectories: this.config.respectGitignore,
        }).then((scanned) => scanned.tree);
      this.session = getOrCreateBuilderSession(
        workspaceFolderKey(primaryFolder.uri),
        {
          folderName: primaryFolder.name,
          access: this.access,
          config,
          presetStore: createFolderPresetStore(
            this.context.workspaceState,
            primaryFolder,
          ),
          isMultiRoot: false,
          scopeId: workspaceFolderKey(primaryFolder.uri),
          scanTree,
        },
      );
      this.session.bindWorkspace({
        folderName: primaryFolder.name,
        access: this.access,
        scanTree,
      });
      this.watchFolder(primaryFolder, workspaceFolderKey(primaryFolder.uri));
    }
    if (previous !== undefined && previous !== this.session) {
      previous.setPanelOpen(false);
    }
    this.presetStore = this.session.presetStore;
    this.session.setConfig(config);
    this.config = this.session.config;
    this.session.setPanelOpen(true);
  }

  private watchFolder(folder: vscode.WorkspaceFolder, folderKey: string): void {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '**/*'),
    );
    this.scopeDisposables.push(
      watcher,
      watcher.onDidCreate((uri) => {
        this.noteChange('created', uri);
      }),
      watcher.onDidChange((uri) => {
        this.noteChange('changed', uri);
      }),
      watcher.onDidDelete((uri) => {
        this.noteChange('deleted', uri);
      }),
      watchGitAvailability(folder, (available) => {
        this.noteGit(folderKey, available);
      }),
      watchGitRepositoryState(folder, () => {
        clearGitRefProbeCache();
        if (this.webviewReady) {
          this.post({ type: 'GIT_STATE_CHANGED' });
        }
      }),
    );
  }

  private noteGit(folderKey: string, available: boolean): void {
    this.gitByFolder.set(folderKey, available);
    this.gitObserved = true;
    const next = [...this.gitByFolder.values()].some((value) => value);
    if (this.gitAvailable === next) {
      return;
    }
    this.gitAvailable = next;
    if (this.webviewReady) {
      this.post({ type: 'SESSION_META', gitAvailable: next });
    }
  }

  private disposeScopeWatchers(): void {
    for (const disposable of this.scopeDisposables) {
      disposable.dispose();
    }
    this.scopeDisposables = [];
    this.gitByFolder.clear();
  }

  private async onWorkspaceFoldersChanged(): Promise<void> {
    if (!this.isUnified() || this.disposed) {
      return;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const only = folders[0];
    if (folders.length < 2) {
      if (only !== undefined) {
        await this.switchScope(workspaceFolderKey(only.uri));
      }
      return;
    }
    const snapshot = this.session.snapshot;
    this.installScope(MULTI_ROOT_SCOPE_ID, only ?? this.folder);
    this.session.applySync(snapshotAsSync(snapshot));
    this.rawSelection = [];
    this.customRoot = this.session.snapshot.customRoot;
    await this.rescan();
    await this.refreshPresets(false);
    await this.loadKnowledgeBases();
    if (this.webviewReady) {
      this.postInit();
    }
  }

  private async switchScope(scopeId: string): Promise<void> {
    if (scopeId === this.scopeId || this.disposed) {
      return;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (scopeId === MULTI_ROOT_SCOPE_ID && folders.length < 2) {
      return;
    }
    const sourceSnapshot = this.session.snapshot;
    const sourceScope = this.scopeId;
    const sourceAlias = this.isUnified()
      ? undefined
      : this.aliasForFolder(this.folder);
    let targetFolder: vscode.WorkspaceFolder;
    let targetAlias: string | undefined;
    if (scopeId !== MULTI_ROOT_SCOPE_ID) {
      const mounted =
        this.mountedRoots.length > 0
          ? this.mountedRoots
          : mountWorkspaceFolders(folders);
      const target = mounted.find((root) => root.folderKey === scopeId);
      if (target === undefined) {
        return;
      }
      targetFolder = target.folder;
      targetAlias = target.alias;
    } else {
      targetFolder = folders[0] ?? this.folder;
    }
    this.installScope(scopeId, targetFolder);
    if (scopeId === MULTI_ROOT_SCOPE_ID && sourceAlias !== undefined) {
      this.session.applySync(
        snapshotAsSync(prefixSnapshot(sourceSnapshot, sourceAlias)),
      );
    } else if (
      sourceScope === MULTI_ROOT_SCOPE_ID &&
      targetAlias !== undefined
    ) {
      this.session.applySync(
        snapshotAsSync(stripSnapshot(sourceSnapshot, targetAlias)),
      );
    }
    this.rawSelection = [];
    this.customRoot = this.session.snapshot.customRoot;
    this.textCache.clear();
    await this.rescan();
    await this.refreshPresets(false);
    await this.loadKnowledgeBases();
    if (this.webviewReady) {
      this.postInit();
    }
  }

  private reveal(column: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    this.panel.reveal(column);
  }

  private armIssuesFocus(): void {
    this.focusIssues = true;
    if (this.webviewReady) {
      this.postIssuesFocus();
    }
  }

  private postIssuesFocus(): void {
    if (!this.focusIssues) {
      return;
    }
    this.focusIssues = false;
    this.post({ type: 'FOCUS_ISSUES' });
  }

  /** Replace the open webview selection with the mirrored snapshot. */
  private applySnapshotToWebview(): void {
    this.rawSelection = [];
    this.customRoot = this.session.snapshot.customRoot;
    if (!this.webviewReady) {
      return;
    }
    this.enqueue(async () => {
      if (this.tree !== this.session.tree) {
        this.tree = this.session.tree;
        this.post({
          type: 'FS_UPDATED',
          changes: { created: [], changed: [], deleted: [] },
          workspaceTree: this.tree,
        });
      }
      this.post({
        type: 'APPLY_CURATED_SELECTION',
        payload: curatedSelectionFromSnapshot(this.session.snapshot),
      });
    });
  }

  private setSelection(paths: readonly string[]): void {
    this.rawSelection = [...paths];
    if (paths.length > 0) {
      this.customRoot = '';
    }
    if (this.webviewReady) {
      this.enqueue(() => {
        this.postInit();
        return Promise.resolve();
      });
    }
  }

  private queueEditorRanges(
    workspaceRelPath: string,
    rangeSpecs: readonly string[],
  ): void {
    const specs = uniqueStrings(rangeSpecs);
    if (specs.length === 0) {
      return;
    }
    this.editorRanges.push({ workspaceRelPath, rangeSpecs: specs });
    if (!this.webviewReady) {
      return;
    }
    this.enqueue(() => {
      this.flushEditorRanges();
      return Promise.resolve();
    });
  }

  private flushEditorRanges(): void {
    if (!this.webviewReady) {
      return;
    }
    const queued = this.editorRanges.splice(0);
    for (const item of queued) {
      this.postEditorRanges(item.workspaceRelPath, item.rangeSpecs);
    }
  }

  private postEditorRanges(
    rawPath: string,
    rangeSpecs: readonly string[],
  ): void {
    const resolved = this.resolveFile(rawPath);
    if (resolved.error !== undefined) {
      this.post({ type: 'TOAST_INFO', message: resolved.error });
      return;
    }
    if (!isInsideCustomRoot(resolved.path, this.customRoot)) {
      this.customRoot = '';
    }
    this.post({
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: resolved.path,
      rangeSpecs: [...rangeSpecs],
    });
  }

  private dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (ContextBuilderPanel.current === this) {
      ContextBuilderPanel.current = undefined;
    }
    this.session.setPanelOpen(false);
    this.disposeScopeWatchers();
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.kbDebounceTimer !== undefined) {
      clearTimeout(this.kbDebounceTimer);
      this.kbDebounceTimer = undefined;
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.panel.dispose();
  }

  /** Dialogs must not block metadata, slices, or session sync. */
  private runDetached(task: () => Promise<void>): void {
    void task().catch((error: unknown) => {
      if (!this.disposed) {
        this.post({ type: 'HOST_ERROR', message: errorText(error) });
      }
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue
      .then(async () => {
        if (this.disposed) {
          return;
        }
        await task();
      })
      .catch((error: unknown) => {
        if (!this.disposed) {
          this.post({ type: 'HOST_ERROR', message: errorText(error) });
        }
      });
    this.queue = run;
    return run;
  }

  /** Content and diff reads share one pool and do not wait behind session mutations. */
  private runRead(task: () => Promise<void>): Promise<void> {
    return this.readyQueue
      .then(async () => {
        if (this.disposed) {
          return;
        }
        await task();
      })
      .catch((error: unknown) => {
        if (!this.disposed) {
          this.post({ type: 'HOST_ERROR', message: errorText(error) });
        }
      });
  }

  private async withReadSlot<T>(task: () => Promise<T>): Promise<T> {
    await this.acquireReadSlot();
    try {
      return await task();
    } finally {
      this.releaseReadSlot();
    }
  }

  private acquireReadSlot(): Promise<void> {
    if (this.readActive < CONTENT_CONCURRENCY) {
      this.readActive += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.readWaiters.push(() => {
        this.readActive += 1;
        resolve();
      });
    });
  }

  private releaseReadSlot(): void {
    this.readActive -= 1;
    const next = this.readWaiters.shift();
    if (next !== undefined) {
      next();
    }
  }

  private async handle(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case 'READY': {
        this.webviewReady = true;
        await this.refreshPresets(false);
        await this.loadKnowledgeBases();
        const discovered = await this.discoverGit();
        if (!this.gitObserved || discovered) {
          this.gitAvailable = discovered;
        }
        this.postInit();
        this.post({ type: 'MCP_STATUS', active: isMcpActive() });
        return;
      }
      case 'COPY_MCP_CONFIG':
        await copyMcpConfig();
        return;
      case 'OPEN_SETTINGS_UI':
        await vscode.commands.executeCommand('codeContextBuilder.openSettings');
        return;
      case 'SET_CUSTOM_ROOT':
        this.setCustomRoot(message.workspaceRelDir);
        return;
      case 'PICK_CUSTOM_ROOT':
        this.runDetached(() => this.pickCustomRoot());
        return;
      case 'LOAD_FILE_METADATA':
        await this.loadMetadata(message.workspaceRelPaths, message.epochs);
        return;
      case 'GET_FILE_CONTENT_SLICE':
        await this.sliceFile(
          {
            workspaceRelPath: message.workspaceRelPath,
            ...(message.ranges !== undefined ? { ranges: message.ranges } : {}),
            ...(message.anchors !== undefined
              ? { anchors: message.anchors }
              : {}),
            ...(message.purpose !== undefined
              ? { purpose: message.purpose }
              : {}),
            includeSensitive: message.includeSensitive === true,
            token: message.token,
          },
          message.epoch,
        );
        return;
      case 'GET_FILE_CONTENT_SLICES':
        await this.readSlices(message.items);
        return;
      case 'OPEN_FILE_IN_EDITOR':
        await this.openInEditor(message.workspaceRelPath);
        return;
      case 'COPY_TO_CLIPBOARD':
        await this.copyToClipboard(message.markdown, message.stats);
        return;
      case 'SAVE_TO_FILE':
        this.runDetached(() =>
          this.saveToFile(
            message.markdown,
            message.suggestedName,
            message.stats,
            message.outputFormat,
          ),
        );
        return;
      case 'SELECT_OPEN_TABS':
        this.selectOpenTabs();
        return;
      case 'SELECT_GIT_CHANGES':
        await this.selectGitChanges();
        return;
      case 'PICK_GIT_REF_SELECTION':
        this.runDetached(() => this.pickGitRef());
        return;
      case 'GET_FILE_DIFF_BASES':
        await this.readDiffBases(message.items);
        return;
      case 'GET_FILE_OUTLINES':
        await this.readOutlines(message.items);
        return;
      case 'PICK_RELATED_FILES':
        this.runDetached(() => this.pickRelatedFiles(message.workspaceRelPath));
        return;
      case 'PROMPT_SAVE_PRESET':
        this.runDetached(() => this.promptSavePreset(message.snapshot));
        return;
      case 'UPDATE_PRESET':
        await this.overwritePreset(
          message.name,
          message.scope,
          message.snapshot,
          message.filePath,
        );
        return;
      case 'DELETE_PRESET':
        await this.deletePreset(message.name, message.scope, message.filePath);
        return;
      case 'SYNC_SESSION_STATE':
        this.session.applySync(message.snapshot);
        this.customRoot = message.snapshot.customRoot;
        return;
      case 'CRYSTALLIZE_SNAPSHOT':
        this.runDetached(() => this.crystallizeFromWebview(message.payload));
        return;
      case 'BATCH_EXPORT_SPLIT':
        this.runDetached(() =>
          this.batchExportSplitFromWebview(message.payload),
        );
        return;
      case 'MIGRATE_LEGACY_PRESETS':
        this.runDetached(() => this.migrateLegacyPresets());
        return;
      case 'SET_WORKSPACE_SCOPE':
        await this.switchScope(message.scopeId);
        return;
      case 'REQUEST_KNOWLEDGE_BASES':
        await this.publishKnowledgeBases();
        return;
      case 'SAVE_DESCRIPTIONS_TO_KB':
        await this.saveDescriptionsToKb(message.payload);
        return;
      default: {
        const unreachable: never = message;
        return unreachable;
      }
    }
  }

  private postInit(): void {
    const expanded = expandSelection(
      this.tree,
      this.rawSelection,
      this.config.respectGitignore,
    );
    const restore =
      this.rawSelection.length === 0 && this.session.snapshot.files.length > 0;
    if (restore) {
      this.customRoot = this.session.snapshot.customRoot;
    } else if (this.rawSelection.length > 0) {
      this.session.seedPaths(expanded);
    }
    this.post({
      type: 'INIT_STATE',
      config: this.config,
      workspaceTree: this.tree,
      initialSelectedPaths: restore ? [] : expanded,
      customRoot: this.customRoot,
      presets: this.presets,
      gitAvailable: this.gitAvailable,
      pathAliasScopes: this.aliasScopes,
      kbSupported: this.kbSupported(),
      knowledgeBases: this.knowledgeBases,
      ...this.scopeInitFields(),
    });
    if (restore) {
      this.post({
        type: 'APPLY_CURATED_SELECTION',
        payload: curatedSelectionFromSnapshot(this.session.snapshot),
      });
    }
    this.postIssuesFocus();
    this.postScanError();
    this.flushEditorRanges();
  }

  private async rescan(): Promise<boolean> {
    this.cacheStamp += 1;
    this.textCache.clear();
    this.pathStamp.clear();
    try {
      if (this.composite !== undefined) {
        const scanned = await this.composite.scanCompositeTree({
          skipIgnoredDirectories: this.config.respectGitignore,
        });
        this.tree = scanned.tree;
        this.gitignoreByAlias = new Map(
          scanned.engines.map((entry) => [entry.alias, entry.gitignore]),
        );
        this.gitignore = createGitignoreEngine({});
      } else {
        const scanned = await scanWorkspaceWithIgnore(this.access, {
          skipIgnoredDirectories: this.config.respectGitignore,
        });
        this.tree = scanned.tree;
        this.gitignore = scanned.gitignore;
        this.gitignoreByAlias.clear();
      }
      this.session.setTree(this.tree);
      await this.refreshAliasScopes();
      this.scanError = undefined;
      this.dropMissingCustomRoot();
      return true;
    } catch (error) {
      this.scanError = errorText(error);
      return false;
    }
  }

  /** A deleted custom root falls back to the workspace root. Globs stay workspace-relative. */
  private dropMissingCustomRoot(): void {
    if (this.customRoot === '') {
      return;
    }
    const node = findWorkspaceNode(this.tree, this.customRoot);
    if (node !== undefined && node.kind === 'directory') {
      return;
    }
    this.customRoot = '';
    this.session.setCustomRoot('');
    if (this.webviewReady) {
      this.post({ type: 'CUSTOM_ROOT_UPDATED', customRoot: '' });
    }
  }

  private postScanError(): void {
    if (this.scanError !== undefined) {
      this.post({ type: 'HOST_ERROR', message: this.scanError });
    }
  }

  private noteChange(kind: keyof FsChanges, uri: vscode.Uri): void {
    const relative = this.pathFromUri(uri);
    if (relative === undefined) {
      return;
    }
    const owner = vscode.workspace.getWorkspaceFolder(uri);
    const cachePath =
      this.composite?.resolveCompositePath(relative)?.innerRelPath || relative;
    invalidateRelatedFilesCache(
      (owner ?? this.folder).uri.toString(),
      cachePath,
    );
    if (this.composite !== undefined) {
      invalidateRelatedFilesCache(this.workspaceCacheKey(), relative);
    }
    if (
      this.config.respectGitignore &&
      isNoisyWatchPath(relative) &&
      this.pathIgnored(relative) &&
      !this.session.snapshot.files.some(
        (file) => file.workspaceRelPath === relative,
      )
    ) {
      this.textCache.delete(relative);
      return;
    }
    this.invalidateText(relative);
    this.pending[kind].add(relative);
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushChanges();
    }, FS_DEBOUNCE_MS);
  }

  private async anyCreatedDirectory(
    paths: readonly string[],
  ): Promise<boolean> {
    if (paths.length === 0) {
      return false;
    }
    let found = false;
    await mapConcurrent(
      paths,
      CONTENT_CONCURRENCY,
      async (workspaceRelPath) => {
        if (found) {
          return;
        }
        let uri: vscode.Uri;
        try {
          uri = this.access.toUri(workspaceRelPath);
        } catch {
          found = true;
          return;
        }
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if ((stat.type & vscode.FileType.Directory) !== 0) {
            found = true;
          }
        } catch {
          found = true;
        }
      },
    );
    return found;
  }

  private flushChanges(): void {
    if (this.disposed) {
      return;
    }
    const changes: FsChanges = {
      created: [...this.pending.created],
      changed: [...this.pending.changed],
      deleted: [...this.pending.deleted],
    };
    this.pending.created.clear();
    this.pending.changed.clear();
    this.pending.deleted.clear();
    this.enqueue(async () => {
      const presetTouched = changesIncludeSharedPresets(
        changes,
        this.config.presets.directories,
        this.presets,
      );
      const touched = [
        ...changes.created,
        ...changes.changed,
        ...changes.deleted,
      ];
      const gitignoreTouched = touched.some((changedPath) =>
        isGitignorePath(changedPath),
      );
      const aliasTouched = touched.some((changedPath) =>
        isReverseIndexConfigPath(changedPath),
      );
      const directoryCreated = await this.anyCreatedDirectory(changes.created);
      if (
        this.scanError !== undefined ||
        gitignoreTouched ||
        directoryCreated
      ) {
        await this.rescanAndPublish(changes, presetTouched);
        return;
      }
      if (changes.created.length === 0 && changes.deleted.length === 0) {
        if (aliasTouched) {
          await this.refreshAliasScopes();
        }
        if (this.webviewReady) {
          this.post({
            type: 'FS_UPDATED',
            changes,
            ...(aliasTouched ? { pathAliasScopes: this.aliasScopes } : {}),
          });
        }
        if (presetTouched) {
          await this.refreshPresets(this.webviewReady);
        }
        return;
      }
      let next = this.tree;
      for (const deleted of changes.deleted) {
        const pruned = removeWorkspaceNode(next, deleted);
        if (pruned === undefined) {
          await this.rescanAndPublish(changes, presetTouched);
          return;
        }
        next = pruned;
      }
      for (const created of changes.created) {
        const parentRelDir = parentRelDirOf(created);
        const parent =
          parentRelDir === '' ? next : findWorkspaceNode(next, parentRelDir);
        const pruned =
          parent !== undefined &&
          parent.kind === 'directory' &&
          this.config.respectGitignore &&
          parent.ignored &&
          (parent.children?.length ?? 0) === 0;
        if (parent === undefined || parent.kind !== 'directory' || pruned) {
          await this.rescanAndPublish(changes, presetTouched);
          return;
        }
      }
      const upsertedNodes: { parentRelDir: string; node: WorkspaceNode }[] = [];
      for (const created of changes.created) {
        const node = this.watchedFileNode(next, created);
        const parentRelDir = parentRelDirOf(created);
        next = upsertWorkspaceChild(next, parentRelDir, node);
        upsertedNodes.push({ parentRelDir, node });
      }
      this.tree = next;
      this.session.setTree(next);
      this.dropMissingCustomRoot();
      if (aliasTouched) {
        await this.refreshAliasScopes();
      }
      if (this.webviewReady) {
        this.post({
          type: 'FS_UPDATED',
          changes,
          treePatch: {
            ...(changes.deleted.length > 0
              ? { deletedPaths: changes.deleted }
              : {}),
            ...(upsertedNodes.length > 0 ? { upsertedNodes } : {}),
          },
          ...(aliasTouched ? { pathAliasScopes: this.aliasScopes } : {}),
        });
      }
      if (presetTouched) {
        await this.refreshPresets(this.webviewReady);
      }
    });
  }

  private async rescanAndPublish(
    changes: FsChanges,
    presetTouched: boolean,
  ): Promise<void> {
    const scanned = await this.rescan();
    if (!this.webviewReady) {
      if (presetTouched) {
        await this.refreshPresets(false);
      }
      return;
    }
    if (!scanned) {
      this.postScanError();
    } else {
      this.post({
        type: 'FS_UPDATED',
        changes,
        workspaceTree: this.tree,
        pathAliasScopes: this.aliasScopes,
      });
    }
    if (presetTouched) {
      await this.refreshPresets(true);
    }
  }

  private setCustomRoot(raw: string): void {
    const relative = toWorkspaceRelative(raw);
    if (relative === undefined) {
      this.post({
        type: 'HOST_ERROR',
        message: `Custom root escapes the workspace: ${raw}`,
      });
      return;
    }
    if (relative !== '') {
      const node = findWorkspaceNode(this.tree, relative);
      if (node === undefined || node.kind !== 'directory') {
        this.post({
          type: 'HOST_ERROR',
          message: `Custom root must be a directory inside the workspace: ${relative}`,
        });
        return;
      }
    }
    this.customRoot = relative;
    this.session.setCustomRoot(relative);
    this.post({ type: 'CUSTOM_ROOT_UPDATED', customRoot: this.customRoot });
  }

  private async pickCustomRoot(): Promise<void> {
    const items: RootPickItem[] = collectDirectories(this.tree)
      .sort((left, right) => comparePathSegments(left, right))
      .map((workspaceRelDir) => ({
        label: workspaceRelDir === '' ? 'Workspace Root (.)' : workspaceRelDir,
        workspaceRelDir,
      }));
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Select Custom Root Directory',
      placeHolder: 'Directory relative to the workspace root',
    });
    if (picked === undefined) {
      return;
    }
    this.setCustomRoot(picked.workspaceRelDir);
  }

  private async loadMetadata(
    rawPaths: readonly string[],
    epochs?: Readonly<Record<string, number>>,
  ): Promise<void> {
    const results = await Promise.all(
      rawPaths.map((rawPath) =>
        this.withReadSlot(
          async (): Promise<{ metadata?: FileMetadata; error?: string }> => {
            const resolved = this.resolveFile(rawPath);
            if (resolved.error !== undefined) {
              return { error: resolved.error };
            }
            try {
              const metadata = await this.inspectFile(resolved.path);
              const requestedEpoch =
                epochs?.[rawPath] ?? epochs?.[resolved.path];
              if (
                requestedEpoch !== undefined &&
                Number.isFinite(requestedEpoch)
              ) {
                metadata.epoch = requestedEpoch;
              }
              return { metadata };
            } catch (error) {
              return { error: errorText(error) };
            }
          },
        ),
      ),
    );
    const orderedErrors = results.flatMap((result) =>
      result.error !== undefined ? [result.error] : [],
    );
    if (orderedErrors.length > 0) {
      this.post({ type: 'HOST_ERROR', message: orderedErrors.join('\n') });
    }
    this.post({
      type: 'FILE_DATA_RESULT',
      payload: results.flatMap((result) =>
        result.metadata !== undefined ? [result.metadata] : [],
      ),
    });
  }

  private async inspectFile(workspaceRelPath: string): Promise<FileMetadata> {
    const config = this.config;
    const customRoot = this.customRoot;
    const node = findWorkspaceNode(this.tree, workspaceRelPath);
    const byteSize = await this.access.fileSize(workspaceRelPath);
    let binary = isBinaryPath(workspaceRelPath);
    let totalLines = 0;
    let linesDeferred = false;
    if (!binary) {
      const hardLimitBytes = config.fileHardLimitKB * BYTES_PER_KB;
      if (byteSize > maxInspectTextBytes(config.fileHardLimitKB)) {
        if (!isKnownTextExtension(workspaceRelPath)) {
          const sample = await this.access.readFileSample(
            workspaceRelPath,
            BINARY_SAMPLE_BYTES,
          );
          binary = isBinary(workspaceRelPath, sample);
        }
        if (!binary) {
          linesDeferred = true;
        }
      } else {
        const loaded = await this.loadWorkspaceText(
          workspaceRelPath,
          byteSize,
          hardLimitBytes,
        );
        binary = loaded.binary;
        if (!loaded.binary) {
          totalLines = loaded.totalLines;
        }
      }
    }
    const metadata: FileMetadata = {
      workspaceRelPath,
      byteSize,
      isBinary: binary,
      totalLines,
      languageId: resolveLanguage(
        workspaceRelPath,
        config.languageOverrides,
        this.composite?.innerRelPath(workspaceRelPath),
      ),
      ignored: node?.ignored ?? false,
    };
    if (linesDeferred) {
      metadata.linesDeferred = true;
    }
    const displayRelPath = toDisplayRelPath(workspaceRelPath, customRoot);
    if (displayRelPath !== undefined) {
      metadata.displayRelPath = displayRelPath;
    }
    const sensitiveMessage = matchSensitiveFile(
      workspaceRelPath,
      config.sensitiveFiles,
      this.composite?.innerRelPath(workspaceRelPath),
    );
    if (sensitiveMessage !== undefined) {
      metadata.sensitiveMessage = sensitiveMessage;
    }
    return metadata;
  }

  /**
   * Read a workspace file once.
   * A known text extension skips the leading sample. Any other extension is sampled first so a
   * null-byte file is never passed to `readFileBytes`. The decoded text is cached only at or under
   * the hard limit, which is the size the webview will ask to show in full.
   */
  private async loadWorkspaceText(
    workspaceRelPath: string,
    byteSize: number,
    hardLimitBytes: number,
  ): Promise<
    { binary: true } | { binary: false; text: string; totalLines: number }
  > {
    const cached = this.textCache.get(workspaceRelPath);
    if (cached !== undefined && cached.byteSize === byteSize) {
      return {
        binary: false,
        text: cached.text,
        totalLines: cached.totalLines,
      };
    }
    if (cached !== undefined) {
      this.textCache.delete(workspaceRelPath);
    }
    const stamp = this.cacheStamp;
    const seen = this.pathStamp.get(workspaceRelPath) ?? 0;
    let bytes: Uint8Array;
    if (isKnownTextExtension(workspaceRelPath)) {
      bytes = await this.access.readFileBytes(workspaceRelPath);
      if (isBinary(workspaceRelPath, bytes)) {
        return { binary: true };
      }
    } else {
      const sample = await this.access.readFileSample(
        workspaceRelPath,
        BINARY_SAMPLE_BYTES,
      );
      if (isBinary(workspaceRelPath, sample)) {
        return { binary: true };
      }
      bytes =
        byteSize <= sample.byteLength
          ? sample
          : await this.access.readFileBytes(workspaceRelPath);
    }
    const text = normalizeLineEndings(Buffer.from(bytes).toString('utf8'));
    const totalLines = lineCount(text);
    const current = this.pathStamp.get(workspaceRelPath) ?? 0;
    if (
      byteSize <= hardLimitBytes &&
      this.cacheStamp === stamp &&
      current === seen
    ) {
      this.textCache.set(
        workspaceRelPath,
        { byteSize, text, totalLines },
        text.length,
      );
    }
    return { binary: false, text, totalLines };
  }

  private invalidateText(workspaceRelPath: string): void {
    const wasCached = this.textCache.get(workspaceRelPath) !== undefined;
    this.textCache.delete(workspaceRelPath);
    if (wasCached || this.readActive > 0) {
      this.pathStamp.set(
        workspaceRelPath,
        (this.pathStamp.get(workspaceRelPath) ?? 0) + 1,
      );
    }
  }

  private async readSlices(
    items: readonly FileContentSliceRequestItem[],
  ): Promise<void> {
    const results = await Promise.all(
      items.map((item) => this.withReadSlot(() => this.readFileSlice(item))),
    );
    if (this.disposed) {
      return;
    }
    this.post({ type: 'FILE_SLICE_RESULTS', items: results });
  }

  private async sliceFile(
    item: FileContentSliceRequestItem,
    requestedEpoch?: number,
  ): Promise<void> {
    const result = await this.withReadSlot(() => this.readFileSlice(item));
    if (this.disposed) {
      return;
    }
    if (result.error !== undefined) {
      const epoch = requestedEpoch ?? parseTokenEpoch(item.token);
      this.post({
        type: 'HOST_ERROR',
        message: result.error,
        workspaceRelPath: result.workspaceRelPath,
        ...(item.token !== '' ? { token: item.token } : {}),
        ...(epoch !== undefined ? { epoch } : {}),
      });
      return;
    }
    this.post({
      type: 'FILE_SLICE_RESULT',
      workspaceRelPath: result.workspaceRelPath,
      token: item.token,
      ...(result.content !== undefined ? { content: result.content } : {}),
      ...(result.slices !== undefined ? { slices: result.slices } : {}),
      ...(result.totalLines !== undefined
        ? { totalLines: result.totalLines }
        : {}),
      ...(item.purpose !== undefined ? { purpose: item.purpose } : {}),
    });
  }

  private async readFileSlice(
    item: FileContentSliceRequestItem,
  ): Promise<FileContentSliceResultItem> {
    const config = this.config;
    const sessionFiles = this.session.snapshot.files;
    const resolved = this.resolveFile(item.workspaceRelPath);
    const fail = (
      message: string,
      path = resolved.path ?? item.workspaceRelPath,
    ): FileContentSliceResultItem => ({
      workspaceRelPath: path,
      error: message,
      token: item.token,
    });
    if (resolved.error !== undefined || resolved.path === undefined) {
      return fail(resolved.error ?? 'Not a workspace file.');
    }
    const path = resolved.path;
    if (isBinaryPath(path)) {
      return fail(`Binary files cannot be read as text: ${path}`, path);
    }
    try {
      const byteSize = await this.access.fileSize(path);
      const ranges = item.ranges;
      const intent = item.purpose ?? (ranges === undefined ? 'peek' : 'full');
      if (
        !item.includeSensitive &&
        sensitivePeekBlocked(
          path,
          sessionFiles,
          config.sensitiveFiles,
          this.composite?.innerRelPath(path),
        )
      ) {
        return fail(
          intent === 'peek'
            ? `Sensitive files are not loaded into Inline Code Peek: ${path}. Uncheck Sensitive to load lines.`
            : `Sensitive files are not read as text: ${path}. Uncheck Sensitive to load file contents.`,
          path,
        );
      }
      const hardLimitBytes = config.fileHardLimitKB * BYTES_PER_KB;
      const peekLimitBytes = maxInspectTextBytes(config.fileHardLimitKB);
      if (intent === 'diff') {
        if (byteSize > MAX_RANGED_FILE_BYTES) {
          return fail(
            `${path} is larger than 25 MB, so a diff was not loaded.`,
            path,
          );
        }
      } else if (intent === 'peek' && ranges === undefined) {
        if (byteSize > peekLimitBytes) {
          return fail(
            `Inline Code Peek supports files up to ${formatByteSize(peekLimitBytes)} (${path} is ${formatByteSize(byteSize)}). Open the file in the editor to view line numbers.`,
            path,
          );
        }
      } else if (ranges === undefined && byteSize > hardLimitBytes) {
        return fail(
          `Full text was not loaded for ${path} because it exceeds the ${config.fileHardLimitKB} KB hard limit.`,
          path,
        );
      }
      if (ranges !== undefined && byteSize > MAX_RANGED_FILE_BYTES) {
        return fail(
          `${path} is larger than 25 MB, so line ranges were not loaded. Use a custom description or skip message.`,
          path,
        );
      }
      const loaded = await this.loadWorkspaceText(
        path,
        byteSize,
        hardLimitBytes,
      );
      if (loaded.binary) {
        return fail(`Binary files cannot be read as text: ${path}`, path);
      }
      const lines = splitLines(loaded.text);
      const totalLines = lines.length;
      if (ranges === undefined) {
        return {
          workspaceRelPath: path,
          content: loaded.text,
          totalLines,
          token: item.token,
        };
      }
      const anchors = item.anchors;
      const scan = scanLines(lines);
      const redactor = redactorFor(config);
      const rangeScan =
        redactor === undefined
          ? undefined
          : scanFileForRangeRedaction(loaded.text, redactor);
      return {
        workspaceRelPath: path,
        totalLines,
        token: item.token,
        slices: ranges.map((range) => {
          const anchor = anchors?.find(
            (entry) => entry.start === range.start && entry.end === range.end,
          )?.anchor;
          const sliced = sliceLines(lines, range.start, range.end);
          const masked =
            redactor === undefined || rangeScan === undefined
              ? { content: sliced }
              : maskStraddlingRangeSlice(
                  loaded.text,
                  range.start,
                  range.end,
                  redactor,
                  rangeScan,
                );
          return {
            start: range.start,
            end: range.end,
            content: masked.content,
            drift: evaluateRangeDrift(lines, range, anchor, scan),
            ...(masked.redacted !== undefined
              ? { redacted: masked.redacted }
              : {}),
          };
        }),
      };
    } catch (error) {
      return fail(errorText(error), path);
    }
  }

  private async openInEditor(rawPath: string): Promise<void> {
    const resolved = this.resolveFile(rawPath);
    if (resolved.error !== undefined) {
      this.post({ type: 'HOST_ERROR', message: resolved.error });
      return;
    }
    await vscode.window.showTextDocument(this.access.toUri(resolved.path), {
      viewColumn: vscode.ViewColumn.Beside,
      preview: true,
    });
  }

  private selectOpenTabs(): void {
    const paths: string[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const uri = textTabUri(tab);
        if (uri === undefined) {
          continue;
        }
        const relative = this.pathFromUri(uri);
        if (relative === undefined) {
          continue;
        }
        paths.push(relative);
      }
    }
    const { accepted, outsideRoot } = this.acceptWorkspaceFiles(paths);
    if (accepted.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: 'No open text tabs found under the current root.',
      });
      return;
    }
    this.postSelected(accepted, outsideRoot, 'open tab');
  }

  private async selectGitChanges(): Promise<void> {
    const result =
      this.composite !== undefined
        ? await listCompositeChangedPaths(this.mountedRoots)
        : await listChangedWorkspacePaths(this.folder);
    if (!result.available) {
      this.post({
        type: 'TOAST_INFO',
        message:
          'No Git repository or uncommitted changes found for this workspace.',
      });
      return;
    }
    this.session.setGitDiffBaseRef(undefined);
    const { accepted, outsideRoot } = this.acceptWorkspaceFiles(result.paths);
    if (accepted.length === 0) {
      this.post({
        type: 'ADD_SELECTED_PATHS',
        workspaceRelPaths: [],
        gitDiffBaseRef: null,
        toast:
          outsideRoot > 0
            ? 'No Git changes found under the current root.'
            : 'No Git repository or uncommitted changes found for this workspace.',
      });
      return;
    }
    this.postSelected(accepted, outsideRoot, 'Git change', null);
  }

  private async pickGitRef(): Promise<void> {
    const listed =
      this.composite !== undefined
        ? await listCompositeGitRefChoices(this.mountedRoots)
        : await listGitRefChoices(this.folder);
    if (!listed.available) {
      this.post({
        type: 'TOAST_INFO',
        message: 'No Git repository found for this workspace.',
      });
      return;
    }
    const picked = await vscode.window.showQuickPick<GitRefPickItem>(
      listed.choices.map((choice) => ({
        label: choice.label,
        description: choice.description,
        choice,
      })),
      {
        title: 'Select Git Changes vs. Ref',
        placeHolder: 'Compare the workspace with a branch, tag, or commit',
      },
    );
    if (picked === undefined) {
      return;
    }
    if (picked.choice.ref === undefined) {
      await this.selectGitChanges();
      return;
    }
    await this.selectGitRef(picked.choice.ref);
  }

  private async selectGitRef(ref: string): Promise<void> {
    const result =
      this.composite !== undefined
        ? await listCompositeChangedPathsAgainstRef(this.mountedRoots, ref)
        : await listChangedPathsAgainstRef(this.folder, ref);
    if (!result.available) {
      this.post({
        type: 'TOAST_INFO',
        message: `Could not compare this workspace with ${ref}.`,
      });
      return;
    }
    this.session.setGitDiffBaseRef(ref);
    const { accepted, outsideRoot } = this.acceptWorkspaceFiles(result.paths);
    if (accepted.length === 0) {
      this.post({
        type: 'ADD_SELECTED_PATHS',
        workspaceRelPaths: [],
        gitDiffBaseRef: ref,
        toast:
          outsideRoot > 0
            ? 'No Git changes found under the current root.'
            : `No changes found relative to ${ref}.`,
      });
      return;
    }
    this.postSelected(accepted, outsideRoot, 'Git change', ref);
  }

  private async readDiffBases(
    items: readonly FileDiffBaseRequestItem[],
  ): Promise<void> {
    const results = await Promise.all(
      items.map((item) => this.withReadSlot(() => this.readDiffBase(item))),
    );
    if (this.disposed) {
      return;
    }
    this.post({ type: 'FILE_DIFF_BASE_RESULTS', items: results });
  }

  private async readDiffBase(
    item: FileDiffBaseRequestItem,
  ): Promise<FileDiffBaseResultItem> {
    const config = this.config;
    const sessionFiles = this.session.snapshot.files;
    const gitDiffBaseRef = this.session.snapshot.gitDiffBaseRef;
    const resolved = this.resolveFile(item.workspaceRelPath);
    const fail = (
      message: string,
      path = resolved.path ?? item.workspaceRelPath,
      ref = item.ref ?? 'HEAD',
    ): FileDiffBaseResultItem => ({
      workspaceRelPath: path,
      ref,
      error: message,
      token: item.token,
    });
    if (resolved.error !== undefined || resolved.path === undefined) {
      return fail(resolved.error ?? 'Not a workspace file.');
    }
    if (
      !item.includeSensitive &&
      sensitivePeekBlocked(
        resolved.path,
        sessionFiles,
        config.sensitiveFiles,
        this.composite?.innerRelPath(resolved.path),
      )
    ) {
      return fail(
        `Sensitive files cannot be diffed: ${resolved.path}. Uncheck Sensitive to load diffs.`,
        resolved.path,
      );
    }
    const requested = item.ref?.trim() ?? '';
    const ref = requested !== '' ? requested : (gitDiffBaseRef ?? 'HEAD');
    if (ref.trim().startsWith('-')) {
      return fail(`Ref is not allowed: ${ref}`, resolved.path, ref);
    }
    const byteSize = await this.access.fileSize(resolved.path).catch(() => 0);
    if (byteSize > MAX_RANGED_FILE_BYTES) {
      return fail(
        `${resolved.path} is larger than 25 MB, so a diff was not loaded.`,
        resolved.path,
        ref,
      );
    }
    const blob =
      this.composite !== undefined
        ? await readCompositeBlobAtRef(
            this.composite.byAlias,
            resolved.path,
            ref,
          )
        : await readBlobAtRef(this.folder, ref, resolved.path);
    const notice = 'notice' in blob ? blob.notice : undefined;
    if (typeof notice === 'string' && notice !== '') {
      return fail(notice, resolved.path, ref);
    }
    if (!blob.available) {
      return fail(
        `Diff mode is unavailable (${resolved.path}).`,
        resolved.path,
        ref,
      );
    }
    if (Buffer.byteLength(blob.text, 'utf8') > MAX_RANGED_FILE_BYTES) {
      return fail(
        `${resolved.path} is larger than 25 MB at ${ref}, so a diff was not loaded.`,
        resolved.path,
        ref,
      );
    }
    return {
      workspaceRelPath: resolved.path,
      ref,
      baseText: blob.text,
      token: item.token,
    };
  }

  private async readOutlines(
    items: readonly FileOutlineRequestItem[],
  ): Promise<void> {
    const results = await Promise.all(
      items.map((item) => this.withReadSlot(() => this.readFileOutline(item))),
    );
    if (this.disposed) {
      return;
    }
    this.post({ type: 'FILE_OUTLINE_RESULTS', items: results });
  }

  private async readFileOutline(
    item: FileOutlineRequestItem,
  ): Promise<FileOutlineResultItem> {
    const config = this.config;
    const sessionFiles = this.session.snapshot.files;
    const resolved = this.resolveFile(item.workspaceRelPath);
    const fail = (
      message: string,
      path = resolved.path ?? item.workspaceRelPath,
    ): FileOutlineResultItem => ({
      workspaceRelPath: path,
      error: message,
      token: item.token,
    });
    if (resolved.error !== undefined || resolved.path === undefined) {
      return fail(resolved.error ?? 'Not a workspace file.');
    }
    const path = resolved.path;
    if (isBinaryPath(path)) {
      return fail(`Binary files cannot be outlined: ${path}`, path);
    }
    if (
      !item.includeSensitive &&
      sensitivePeekBlocked(
        path,
        sessionFiles,
        config.sensitiveFiles,
        this.composite?.innerRelPath(path),
      )
    ) {
      return fail(
        `Sensitive files cannot be outlined: ${path}. Uncheck Sensitive to load outline.`,
        path,
      );
    }
    try {
      const byteSize = await this.access.fileSize(path);
      if (byteSize > MAX_RANGED_FILE_BYTES) {
        return fail(
          `${path} is larger than 25 MB, so an outline was not loaded.`,
          path,
        );
      }
      const hardLimitBytes = config.fileHardLimitKB * BYTES_PER_KB;
      const loaded = await this.loadWorkspaceText(
        path,
        byteSize,
        hardLimitBytes,
      );
      if (loaded.binary) {
        return fail(`Binary files cannot be outlined: ${path}`, path);
      }
      const outlineText =
        (await this.access
          .readOutline(path, loaded.text)
          .catch(() => undefined)) ??
        '_No document symbols available for this file._';
      return { workspaceRelPath: path, outlineText, token: item.token };
    } catch (error) {
      return fail(errorText(error), path);
    }
  }

  private async pickRelatedFiles(rawPath: string): Promise<void> {
    const resolved = this.resolveFile(rawPath);
    if (resolved.error !== undefined || resolved.path === undefined) {
      this.post({
        type: 'TOAST_INFO',
        message: resolved.error ?? 'Not a workspace file.',
      });
      return;
    }
    const related = await this.relatedCandidates(resolved.path);
    const candidates = related.candidates;
    const alreadySelected = new Set(
      this.session.snapshot.files.map((file) => file.workspaceRelPath),
    );
    const available = candidates.filter(
      (candidate) => !alreadySelected.has(candidate.workspaceRelPath),
    );
    if (available.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: `No additional related files found for ${resolved.path}.`,
      });
      return;
    }
    const items = available.map((candidate) => ({
      label: candidate.workspaceRelPath,
      description: relationshipLabel(candidate.relationship),
      picked: candidate.relationship === 'imports',
      workspaceRelPath: candidate.workspaceRelPath,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: `Add Related Files — ${fileBasename(resolved.path)}`,
      placeHolder:
        'Direct imports are pre-selected. Choose files to add to context.',
    });
    if (picked === undefined || picked.length === 0) {
      return;
    }
    const paths = picked.map((item) => item.workspaceRelPath);
    const { accepted, outsideRoot } = this.acceptWorkspaceFiles(paths);
    if (accepted.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: 'Selected related files are outside the current root.',
      });
      return;
    }
    this.postSelected(accepted, outsideRoot, 'related file');
  }

  /**
   * Keep files that exist in the scanned tree and sit under the custom root.
   * Gitignored files stay. Paths outside the root are counted once.
   */
  private acceptWorkspaceFiles(paths: readonly string[]): {
    accepted: string[];
    outsideRoot: number;
  } {
    const accepted: string[] = [];
    const seen = new Set<string>();
    const outside = new Set<string>();
    for (const rawPath of paths) {
      if (rawPath === '' || isGitInternalPath(rawPath)) {
        continue;
      }
      const node = findWorkspaceNode(this.tree, rawPath);
      if (node === undefined || node.kind !== 'file') {
        continue;
      }
      if (!isInsideCustomRoot(node.workspaceRelPath, this.customRoot)) {
        outside.add(node.workspaceRelPath);
        continue;
      }
      if (seen.has(node.workspaceRelPath)) {
        continue;
      }
      seen.add(node.workspaceRelPath);
      accepted.push(node.workspaceRelPath);
    }
    return { accepted, outsideRoot: outside.size };
  }

  private postSelected(
    paths: readonly string[],
    outsideRoot: number,
    noun: string,
    gitDiffBaseRef?: string | null,
  ): void {
    const refField = gitDiffBaseRef === undefined ? {} : { gitDiffBaseRef };
    if (outsideRoot > 0) {
      const label = outsideRoot === 1 ? noun : `${noun}s`;
      this.post({
        type: 'ADD_SELECTED_PATHS',
        workspaceRelPaths: [...paths],
        toast: `Skipped ${outsideRoot} ${label} outside the current root.`,
        ...refField,
      });
      return;
    }
    this.post({
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: [...paths],
      ...refField,
    });
  }

  private async saveToFile(
    markdown: string,
    suggestedName: string,
    stats: CopyStats,
    outputFormat?: OutputFormat,
  ): Promise<void> {
    const format =
      outputFormat ??
      this.session.snapshot.outputFormat ??
      this.config.outputFormat;
    const xml = format === 'xml';
    const filename = suggestOutputFileName(suggestedName, format);
    const folder = await this.folderForHostedOutput(
      'Select workspace folder for the saved context file',
    );
    if (folder === undefined) {
      return;
    }
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(folder.uri, filename),
      filters: xml ? { XML: ['xml'] } : { Markdown: ['md', 'markdown'] },
      saveLabel: xml ? 'Save Context XML' : 'Save Context Markdown',
    });
    if (target === undefined) {
      return;
    }
    await vscode.workspace.fs.writeFile(target, Buffer.from(markdown, 'utf8'));
    recordEgress({
      workspace: this.egressWorkspaceLabel(folder),
      action: 'save',
      format,
      files: stats.fileCount,
      bytes: stats.bytes,
      estimatedTokens: stats.tokens,
      content: markdown,
      redactedMatchCount: stats.redactedMatchCount ?? 0,
    });
    const savedPath =
      target.scheme === 'file' ? target.fsPath : target.toString();
    void vscode.window.showInformationMessage(
      `Saved Code Context to ${fileBasename(savedPath)} (${formatByteSize(stats.bytes)}, ~${formatTokenEstimate(stats.tokens)} est. tokens)`,
    );
    this.post({ type: 'SAVE_SUCCESS', savedPath });
  }

  /** `undefined` means the payload root was rejected and the caller must stop. */
  private customRootForExport(raw: string | undefined): string | undefined {
    if (raw === undefined) {
      return this.customRoot;
    }
    const relative = toWorkspaceRelative(raw);
    if (relative === undefined || isGitInternalPath(relative)) {
      this.post({
        type: 'HOST_ERROR',
        message: `Custom root escapes the workspace: ${raw}`,
      });
      return undefined;
    }
    return relative;
  }

  /**
   * Payload scrub wins over the debounced session snapshot.
   * `null` matches `SYNC_SESSION_STATE`: no session override, so workspace rules apply
   * and a stale snapshot map must not win. An explicit map, including `{}`, is the
   * session override. Omitted falls back to the snapshot.
   */
  private scrubReplacementsForExport(
    payloadScrub: Record<string, string> | null | undefined,
  ): Record<string, string> | undefined {
    const sessionScrub =
      payloadScrub === null
        ? undefined
        : (payloadScrub ?? this.session.snapshot.scrubReplacements);
    return effectiveScrubReplacements(
      sessionScrub,
      this.config.scrubReplacements,
    );
  }

  private async crystallizeFromWebview(
    payload: CrystallizeSnapshotPayload,
  ): Promise<void> {
    const snapshotsDir = this.config.snapshots.directory;
    const taskTemplateId =
      payload.taskTemplateId ?? this.session.snapshot.taskTemplateId;
    const taskCustomText =
      payload.taskCustomText ?? this.session.snapshot.taskCustomText;
    const scrubber = compileScrubber(
      this.scrubReplacementsForExport(payload.scrubReplacements),
    );
    const scrubField = scrubber === undefined ? {} : { scrubber };
    const redactor = redactorFor(this.config);
    const folder = await this.folderForCrystallize();
    if (folder === undefined) {
      return;
    }
    const workspaceLabel = this.egressWorkspaceLabel(folder);
    if (payload.kind === 'standalone') {
      const result = await crystallizeSnapshot(folder, {
        kind: 'standalone',
        content: payload.content,
        format: payload.format,
        title: payload.title,
        presetName: payload.presetName,
        snapshotsDir,
        workspaceLabel,
        ...(payload.redactedMatchCount !== undefined
          ? { redactedMatchCount: payload.redactedMatchCount }
          : {}),
        ...scrubField,
      });
      const first = result.writtenFiles[0];
      if (first !== undefined) {
        this.post({ type: 'SAVE_SUCCESS', savedPath: first.uri.fsPath });
        this.post({
          type: 'TOAST_INFO',
          message: `Crystallized snapshot: ${first.fileName}`,
        });
        const choice = await vscode.window.showInformationMessage(
          `Crystallized snapshot ${first.fileName} (${formatByteSize(first.bytes)}).`,
          'Open Snapshot',
        );
        if (choice === 'Open Snapshot') {
          await vscode.window.showTextDocument(first.uri);
        }
      }
      return;
    }

    const customRoot = this.customRootForExport(payload.customRoot);
    if (customRoot === undefined) {
      return;
    }
    const taskInstructions = resolveTaskInstructions(
      taskTemplateId,
      taskCustomText,
    );
    const bundle = toSplitBundleResult(
      payload.parentTitle,
      payload.format,
      customRoot,
      payload.parts,
      payload.sharedPreamble,
      payload.treeStyle ?? this.config.treeStyle,
      false,
      taskInstructions,
      taskTemplateId,
      scrubber,
      redactor,
    );
    const result = await crystallizeSnapshot(folder, {
      kind: 'split',
      bundle,
      presetName: payload.presetName,
      snapshotsDir,
      workspaceLabel,
      ...(redactor !== undefined ? { redactor } : {}),
      ...scrubField,
    });
    const totalBytes = result.writtenFiles.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    const first = result.writtenFiles[0];
    if (first !== undefined) {
      this.post({ type: 'SAVE_SUCCESS', savedPath: first.uri.fsPath });
    }
    this.post({
      type: 'TOAST_INFO',
      message: `Crystallized ${result.writtenFiles.length} split snapshot file(s) (${formatByteSize(totalBytes)}).`,
    });
    const choice = await vscode.window.showInformationMessage(
      `Crystallized ${result.writtenFiles.length} split snapshot file(s) (${formatByteSize(totalBytes)}).`,
      ...(first !== undefined ? ['Open Index'] : []),
    );
    if (choice === 'Open Index' && first !== undefined) {
      await vscode.window.showTextDocument(first.uri);
    }
  }

  private async batchExportSplitFromWebview(
    payload: BatchExportSplitPayload,
  ): Promise<void> {
    const customRoot = this.customRootForExport(payload.customRoot);
    if (customRoot === undefined) {
      return;
    }
    const taskTemplateId =
      payload.taskTemplateId ?? this.session.snapshot.taskTemplateId;
    const taskCustomText =
      payload.taskCustomText ?? this.session.snapshot.taskCustomText;
    const taskInstructions = resolveTaskInstructions(
      taskTemplateId,
      taskCustomText,
    );
    const scrubber = compileScrubber(
      this.scrubReplacementsForExport(payload.scrubReplacements),
    );
    const redactor = redactorFor(this.config);
    const bundle = toSplitBundleResult(
      payload.parentTitle,
      payload.format,
      customRoot,
      payload.parts,
      payload.sharedPreamble,
      payload.treeStyle ?? this.config.treeStyle,
      true,
      taskInstructions,
      taskTemplateId,
      scrubber,
      redactor,
    );
    const folder = await this.folderForHostedOutput(
      'Select workspace folder for the split context export',
    );
    if (folder === undefined) {
      return;
    }
    const exported = await batchExportSplitBundle(folder, bundle, {
      snapshotsDir: this.config.snapshots.directory,
      workspaceLabel: this.egressWorkspaceLabel(folder),
      ...(scrubber !== undefined ? { scrubber } : {}),
      ...(redactor !== undefined ? { redactor } : {}),
    });
    if (exported.cancelled) {
      return;
    }
    const totalBytes = exported.writtenFiles.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    const first = exported.writtenFiles[0];
    if (first !== undefined) {
      this.post({ type: 'SAVE_SUCCESS', savedPath: first.uri.fsPath });
    }
    this.post({
      type: 'TOAST_INFO',
      message: `Exported ${bundle.parts.length} part(s) + index (${formatByteSize(totalBytes)}).`,
    });
    void vscode.window.showInformationMessage(
      `Exported ${bundle.parts.length} part(s) + index (${formatByteSize(totalBytes)}).`,
    );
  }

  private async migrateLegacyPresets(): Promise<void> {
    await vscode.commands.executeCommand(
      'codeContextBuilder.migrateLegacyPresets',
    );
    await this.refreshPresets(true);
  }

  private async promptSavePreset(snapshot: PresetSnapshot): Promise<void> {
    if (snapshot.files.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: 'Select at least one file before saving a preset.',
      });
      return;
    }
    const name = await vscode.window.showInputBox({
      title: 'Save Context Preset',
      prompt: 'Preset name',
      placeHolder: 'Auth Flow',
      validateInput: (value) =>
        value.trim().length === 0 ? 'Enter a preset name.' : undefined,
    });
    if (name === undefined) {
      return;
    }
    const picked = await vscode.window.showQuickPick<PresetScopeItem>(
      [
        {
          label: 'Workspace Local (Private)',
          description: 'Stored in workspace state. Not committed.',
          scope: 'local',
        },
        {
          label: 'Shared (.ccb/presets/*.ctx.yaml)',
          description: 'Committed with the repository.',
          scope: 'shared',
        },
      ],
      {
        title: 'Save Context Preset',
        placeHolder: 'Where should this preset be stored?',
      },
    );
    if (picked === undefined) {
      return;
    }
    await this.persistPreset(picked.scope, name, snapshot);
  }

  private async overwritePreset(
    name: string,
    scope: PresetScope,
    snapshot: PresetSnapshot,
    filePath?: string,
  ): Promise<void> {
    const trimmed = name.trim();
    if (trimmed === '') {
      this.post({
        type: 'TOAST_INFO',
        message: 'Apply a preset before updating it.',
      });
      return;
    }
    if (snapshot.files.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: 'Select at least one file before updating a preset.',
      });
      return;
    }
    await this.persistPreset(scope, trimmed, snapshot, filePath);
    this.post({ type: 'PRESET_OVERWRITTEN' });
    this.post({ type: 'TOAST_INFO', message: `Updated preset '${trimmed}'.` });
  }

  private async persistPreset(
    scope: PresetScope,
    name: string,
    snapshot: PresetSnapshot,
    filePath?: string,
  ): Promise<void> {
    const attach = (list: readonly SavedPresetFile[]) =>
      attachRangeAnchors(
        list,
        (workspaceRelPath) =>
          readAnchorText(
            this.access,
            workspaceRelPath,
            this.config.sensitiveFiles,
          ),
        { preserveExistingAnchors: true },
      );
    const files = await attach(snapshot.files);
    const parts =
      snapshot.parts === undefined
        ? undefined
        : await Promise.all(
            snapshot.parts.map(async (part) => ({
              ...part,
              files: await attach(part.files),
            })),
          );
    const trimmed = name.trim();
    const previousUpdatedAt = new Map<string, string>();
    for (const preset of this.presets) {
      if (
        preset.scope === 'shared' &&
        preset.name === trimmed &&
        preset.filePath !== undefined
      ) {
        previousUpdatedAt.set(preset.filePath, preset.updatedAt);
      }
    }
    const ownerFolderKey =
      snapshot.ownerFolderKey ??
      (filePath === undefined
        ? undefined
        : (this.presets.find(
            (preset) =>
              preset.scope === 'shared' &&
              preset.filePath === filePath &&
              preset.name === trimmed,
          )?.ownerFolderKey ??
          this.presets.find(
            (preset) =>
              preset.scope === 'shared' && preset.filePath === filePath,
          )?.ownerFolderKey));
    const saved = await this.presetStore.save(
      scope,
      name,
      {
        ...snapshot,
        files,
        ...(parts !== undefined ? { parts } : {}),
      },
      filePath !== undefined
        ? {
            filePath,
            overwrite: true,
            ...(ownerFolderKey !== undefined ? { ownerFolderKey } : {}),
          }
        : undefined,
    );
    this.publishPresets(saved);
    const savedPath =
      scope === 'shared'
        ? selectSavedSharedPresetPath(
            saved,
            trimmed,
            filePath,
            previousUpdatedAt,
          )
        : undefined;
    this.session.setActivePresetName(trimmed);
    this.session.setActivePresetScope(scope);
    this.session.setActivePresetFilePath(savedPath);
    this.post({
      type: 'SESSION_META',
      activePresetName: trimmed,
      activePresetScope: scope,
      activePresetFilePath: savedPath ?? null,
    });
  }

  private async deletePreset(
    name: string,
    scope: PresetScope,
    filePath?: string,
  ): Promise<void> {
    this.publishPresets(await this.presetStore.delete(scope, name, filePath));
  }

  private publishPresets(presets: ContextPreset[]): void {
    this.presets = presets;
    if (this.webviewReady) {
      this.post({ type: 'PRESETS_UPDATED', presets });
    }
    emitPresetsChanged();
  }

  private async refreshPresets(notify: boolean): Promise<void> {
    this.presetStore.invalidate();
    const loaded = await this.presetStore.load();
    this.presets = loaded.presets;
    if (loaded.malformed && this.webviewReady) {
      this.post({ type: 'TOAST_INFO', message: SHARED_PRESET_READ_ERROR });
    }
    if (notify && this.webviewReady) {
      this.post({ type: 'PRESETS_UPDATED', presets: this.presets });
    }
  }

  private kbSupported(): boolean {
    return (
      !this.isUnified() &&
      (vscode.workspace.workspaceFolders?.length ?? 0) === 1
    );
  }

  private async loadKnowledgeBases(): Promise<void> {
    if (!this.kbSupported()) {
      this.knowledgeBases = [];
      return;
    }
    const store = createFolderKnowledgeBaseStore(this.folder);
    this.knowledgeBases = await store.discover(
      this.config.knowledgeBases.globs,
    );
  }

  private scheduleKbRefreshIfRelevant(uri: vscode.Uri | undefined): void {
    if (this.disposed) {
      return;
    }
    if (uri !== undefined) {
      if (!this.kbSupported()) {
        return;
      }
      const relative = workspacePathFromUri(this.folder, uri);
      if (
        relative !== undefined &&
        relative !== '' &&
        !relative.endsWith('.kb.md') &&
        !relative.endsWith('manifest.kb.yaml') &&
        !this.isTrackedKbPathOrAncestor(relative)
      ) {
        return;
      }
    }
    if (this.kbDebounceTimer !== undefined) {
      clearTimeout(this.kbDebounceTimer);
    }
    this.kbDebounceTimer = setTimeout(() => {
      this.kbDebounceTimer = undefined;
      void this.publishKnowledgeBases();
    }, 180);
  }

  private isTrackedKbPathOrAncestor(relative: string): boolean {
    const prefix = `${relative}/`;
    for (const kb of this.knowledgeBases) {
      if (
        kb.kbDir === relative ||
        kb.kbDir.startsWith(prefix) ||
        relative.startsWith(`${kb.kbDir}/`)
      ) {
        return true;
      }
      for (const entry of kb.entries) {
        if (
          entry.workspaceRelPath === relative ||
          entry.workspaceRelPath.startsWith(prefix)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private async publishKnowledgeBases(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.loadKnowledgeBases();
    if (this.disposed || !this.webviewReady) {
      return;
    }
    this.post({
      type: 'KNOWLEDGE_BASES_UPDATED',
      kbSupported: this.kbSupported(),
      knowledgeBases: this.knowledgeBases,
    });
  }

  private async saveDescriptionsToKb(
    payload: SaveDescriptionsToKbPayload,
  ): Promise<void> {
    if (!this.kbSupported()) {
      this.post({
        type: 'HOST_ERROR',
        message: KB_MULTI_ROOT_MESSAGE,
      });
      return;
    }
    if (payload.entries.length === 0) {
      this.post({
        type: 'TOAST_INFO',
        message: 'Select at least one file with a custom description.',
      });
      return;
    }

    const sessionSensitive = new Set(
      this.session.snapshot.files
        .filter((file) => file.sensitive === true)
        .map((file) => file.workspaceRelPath),
    );
    for (const entry of payload.entries) {
      const rel = toWorkspaceRelative(entry.workspaceRelPath);
      if (
        rel !== undefined &&
        (sessionSensitive.has(rel) ||
          matchSensitiveFile(rel, this.config.sensitiveFiles) !== undefined)
      ) {
        this.post({
          type: 'HOST_ERROR',
          message: `Refusing to save sensitive file "${rel}" to Knowledge Base: sensitive files are never read or hashed.`,
        });
        return;
      }
    }

    const store = createFolderKnowledgeBaseStore(this.folder);
    let kbDir: string;
    let name: string | undefined;
    let description: string | undefined;

    if (payload.createNew === true) {
      name = payload.name.trim();
      if (name === '') {
        this.post({
          type: 'HOST_ERROR',
          message: 'Enter a Knowledge Base name.',
        });
        return;
      }
      const slug = kbSlug(payload.slug ?? name);
      kbDir =
        payload.kbDir !== undefined && payload.kbDir.trim() !== ''
          ? (toWorkspaceRelative(payload.kbDir) ?? '')
          : `.ccb/kb/${slug}`;
      if (kbDir === '') {
        this.post({
          type: 'HOST_ERROR',
          message: `Invalid Knowledge Base directory "${payload.kbDir ?? ''}".`,
        });
        return;
      }
      const existing = await store.get(kbDir);
      if (existing !== undefined) {
        this.post({
          type: 'HOST_ERROR',
          message: `Knowledge Base already exists at ${kbDir}. Choose Update Existing KB or a different directory.`,
        });
        return;
      }
      description = payload.description;
    } else {
      const normalized = toWorkspaceRelative(payload.kbDir);
      if (normalized === undefined || normalized === '') {
        this.post({
          type: 'HOST_ERROR',
          message: `Invalid Knowledge Base directory "${payload.kbDir}".`,
        });
        return;
      }
      kbDir = normalized;
    }

    try {
      const result = await store.upsert({
        kbDir,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        entries: payload.entries,
        sensitiveFiles: this.config.sensitiveFiles,
      });
      await this.publishKnowledgeBases();
      emitKnowledgeBasesChanged();
      const writtenCount = payload.entries.length;
      const matchesGlobs = matchesKbDiscoveryGlobs(
        result.kbDir,
        this.config.knowledgeBases.globs,
      );
      const discoveryHint = matchesGlobs
        ? ''
        : ` Note: "${result.kbDir}" is outside codeContextBuilder.knowledgeBases.globs; add it to your KB globs to discover it automatically.`;
      this.post({
        type: 'TOAST_INFO',
        message: `Saved ${writtenCount} description(s) to Knowledge Base "${result.knowledgeBase.name}" (${result.kbDir}).${discoveryHint}`,
      });
    } catch (error) {
      this.post({
        type: 'HOST_ERROR',
        message:
          error instanceof Error
            ? error.message
            : 'Could not save descriptions to the Knowledge Base.',
      });
    }
  }

  private async copyToClipboard(
    markdown: string,
    stats: CopyStats,
  ): Promise<void> {
    await vscode.env.clipboard.writeText(markdown);
    recordEgress({
      workspace: this.egressWorkspaceLabel(this.folder),
      action: 'clipboard',
      format: this.session.snapshot.outputFormat ?? this.config.outputFormat,
      files: stats.fileCount,
      bytes: stats.bytes,
      estimatedTokens: stats.tokens,
      content: markdown,
      redactedMatchCount: stats.redactedMatchCount ?? 0,
    });
    void vscode.window.showInformationMessage(
      `Copied Code Context to clipboard (${formatByteSize(stats.bytes)}, ~${formatTokenEstimate(stats.tokens)} est. tokens)`,
    );
    this.post({ type: 'COPY_SUCCESS' });
  }

  private resolveFile(
    rawPath: string,
  ): { path: string; error?: undefined } | { path?: undefined; error: string } {
    const relative = toWorkspaceRelative(rawPath);
    if (relative === undefined) {
      return { error: `Path escapes the workspace: ${rawPath}` };
    }
    if (relative === '' || isGitInternalPath(relative)) {
      return { error: `Not a workspace file: ${rawPath}` };
    }
    const node = findWorkspaceNode(this.tree, relative);
    if (node === undefined || node.kind !== 'file') {
      return { error: `Not a workspace file: ${relative}` };
    }
    return { path: node.workspaceRelPath };
  }

  private scopeInitFields(): {
    workspaceScopes?: WorkspaceScopeOption[];
    activeWorkspaceScopeId?: string;
  } {
    const workspaceScopes = this.workspaceScopeOptions();
    if (workspaceScopes === undefined) {
      return {};
    }
    return { workspaceScopes, activeWorkspaceScopeId: this.scopeId };
  }

  private async discoverGit(): Promise<boolean> {
    if (this.composite !== undefined) {
      const flags = await Promise.all(
        this.mountedRoots.map((root) => hasGitRepository(root.folder)),
      );
      return flags.some(Boolean);
    }
    return hasGitRepository(this.folder);
  }

  private pathFromUri(uri: vscode.Uri): string | undefined {
    const relative =
      this.composite !== undefined
        ? this.composite.toCompositeRelPath(uri)
        : workspacePathFromUri(this.folder, uri);
    if (
      relative === undefined ||
      relative === '' ||
      isGitInternalPath(relative)
    ) {
      return undefined;
    }
    return relative;
  }

  private pathIgnored(workspaceRelPath: string): boolean {
    const resolved = this.composite?.resolveCompositePath(workspaceRelPath);
    if (resolved === undefined) {
      return isPathIgnored(this.gitignore, workspaceRelPath);
    }
    const engine = this.gitignoreByAlias.get(resolved.root.alias);
    if (engine === undefined) {
      return false;
    }
    return isPathIgnored(
      engine,
      resolved.innerRelPath === '' ? workspaceRelPath : resolved.innerRelPath,
    );
  }

  private watchedFileNode(
    tree: WorkspaceNode,
    workspaceRelPath: string,
  ): WorkspaceNode {
    const resolved = this.composite?.resolveCompositePath(workspaceRelPath);
    const engine =
      resolved === undefined
        ? this.gitignore
        : (this.gitignoreByAlias.get(resolved.root.alias) ??
          createGitignoreEngine({}));
    const node = createWatchedFileNode(
      tree,
      workspaceRelPath,
      resolved === undefined ? engine : createGitignoreEngine({}),
    );
    if (resolved === undefined) {
      return node;
    }
    const parentIgnored = node.ignored;
    return {
      ...node,
      ignored:
        parentIgnored || isPathIgnored(engine, resolved.innerRelPath, 'file'),
    };
  }

  private async relatedCandidates(
    workspaceRelPath: string,
  ): Promise<{ candidates: Awaited<ReturnType<typeof findRelatedFiles>> }> {
    if (this.composite === undefined) {
      return {
        candidates: await findRelatedFiles(
          this.folder,
          this.tree,
          this.access,
          workspaceRelPath,
          {
            customRoot: this.customRoot,
            sensitiveFiles: this.config.sensitiveFiles,
          },
        ),
      };
    }
    const resolved = this.composite.resolveCompositePath(workspaceRelPath);
    if (resolved === undefined || resolved.innerRelPath === '') {
      return { candidates: [] };
    }
    return {
      candidates: await findRelatedFiles(
        resolved.root.folder,
        this.tree,
        this.access,
        workspaceRelPath,
        {
          customRoot: this.customRoot,
          sensitiveFiles: this.config.sensitiveFiles,
          cacheKey: this.workspaceCacheKey(),
          uriToRelPath: (uri) => this.composite?.toCompositeRelPath(uri),
        },
      ),
    };
  }

  private workspaceCacheKey(): string {
    if (this.composite === undefined) {
      return this.folder.uri.toString();
    }
    return `unified:${this.mountedRoots.map((root) => root.folderKey).join('|')}`;
  }

  private async refreshAliasScopes(): Promise<void> {
    try {
      this.aliasScopes = await collectWorkspaceAliasScopes(
        this.workspaceCacheKey(),
        this.tree,
        this.access,
      );
    } catch {
      this.aliasScopes = [];
    }
  }

  private folderForCrystallize(): Promise<vscode.WorkspaceFolder | undefined> {
    return this.folderForHostedOutput(
      'Select workspace folder to store crystallized multi-root snapshot',
    );
  }

  /**
   * Folder that should receive a saved file, split export, or snapshot.
   * A unified selection that lives entirely in one workspace folder uses that
   * folder. A cross-folder selection asks which folder should host the output.
   */
  private async folderForHostedOutput(
    placeHolder: string,
  ): Promise<vscode.WorkspaceFolder | undefined> {
    if (this.composite === undefined) {
      return this.folder;
    }
    const paths = this.session.snapshot.files.map(
      (file) => file.workspaceRelPath,
    );
    return resolveSnapshotHostFolder(
      this.mountedRoots,
      paths,
      placeHolder,
      this.folder,
    );
  }

  private post(message: HostToWebviewMessage): void {
    if (this.disposed) {
      return;
    }
    void this.panel.webview.postMessage(message);
  }
}

function snapshotAsSync(snapshot: {
  mode?: ActiveSessionSnapshot['mode'];
  documentTitle: string;
  documentPreamble: string;
  taskTemplateId?: ActiveSessionSnapshot['taskTemplateId'];
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  totalSizeAck: boolean;
  files: ActiveSessionSnapshot['files'];
  parts?: ActiveSessionSnapshot['parts'];
  targetPartMaxKB?: number;
  gitDiffBaseRef?: string;
  outputFormat?: ActiveSessionSnapshot['outputFormat'];
  activePresetName?: string;
  activePresetScope?: ActiveSessionSnapshot['activePresetScope'];
  activePresetFilePath?: string;
  telemetry?: ActiveSessionSnapshot['telemetry'];
}): Parameters<BuilderSession['applySync']>[0] {
  return {
    mode: snapshot.mode,
    documentTitle: snapshot.documentTitle,
    documentPreamble: snapshot.documentPreamble,
    ...(snapshot.taskTemplateId !== undefined
      ? { taskTemplateId: snapshot.taskTemplateId }
      : {}),
    ...(snapshot.taskCustomText !== undefined
      ? { taskCustomText: snapshot.taskCustomText }
      : {}),
    ...(snapshot.scrubReplacements !== undefined
      ? { scrubReplacements: snapshot.scrubReplacements }
      : {}),
    customRoot: snapshot.customRoot,
    totalSizeAck: snapshot.totalSizeAck,
    files: snapshot.files.map((file) => ({ ...file })),
    ...(snapshot.parts !== undefined
      ? {
          parts: snapshot.parts.map((part) => ({
            ...part,
            filePaths: [...part.filePaths],
          })),
        }
      : {}),
    ...(snapshot.targetPartMaxKB !== undefined
      ? { targetPartMaxKB: snapshot.targetPartMaxKB }
      : {}),
    ...(snapshot.gitDiffBaseRef !== undefined
      ? { gitDiffBaseRef: snapshot.gitDiffBaseRef }
      : {}),
    ...(snapshot.outputFormat !== undefined
      ? { outputFormat: snapshot.outputFormat }
      : {}),
    ...(snapshot.activePresetName !== undefined
      ? { activePresetName: snapshot.activePresetName }
      : {}),
    ...(snapshot.activePresetScope !== undefined
      ? { activePresetScope: snapshot.activePresetScope }
      : {}),
    ...(snapshot.activePresetFilePath !== undefined
      ? { activePresetFilePath: snapshot.activePresetFilePath }
      : {}),
    ...(snapshot.telemetry !== undefined
      ? { telemetry: snapshot.telemetry }
      : {}),
  };
}

function prefixSnapshot<
  T extends {
    customRoot: string;
    files: { workspaceRelPath: string }[];
    parts?: { filePaths: string[] }[];
  },
>(snapshot: T, alias: string): T {
  return {
    ...snapshot,
    customRoot:
      snapshot.customRoot === ''
        ? ''
        : prefixWithAlias(snapshot.customRoot, alias),
    files: snapshot.files.map((file) => ({
      ...file,
      workspaceRelPath: prefixWithAlias(file.workspaceRelPath, alias),
    })),
    ...(snapshot.parts !== undefined
      ? {
          parts: snapshot.parts.map((part) => ({
            ...part,
            filePaths: part.filePaths.map((path) =>
              prefixWithAlias(path, alias),
            ),
          })),
        }
      : {}),
  };
}

function stripSnapshot<
  T extends {
    customRoot: string;
    files: { workspaceRelPath: string }[];
    parts?: { filePaths: string[] }[];
  },
>(snapshot: T, alias: string): T {
  const files = snapshot.files.flatMap((file) => {
    const stripped = stripAliasPrefix(file.workspaceRelPath, alias);
    return stripped === undefined || stripped === ''
      ? []
      : [{ ...file, workspaceRelPath: stripped }];
  });
  const keep = new Set(files.map((file) => file.workspaceRelPath));
  return {
    ...snapshot,
    customRoot: stripAliasPrefix(snapshot.customRoot, alias) ?? '',
    files,
    ...(snapshot.parts !== undefined
      ? {
          parts: snapshot.parts.map((part) => ({
            ...part,
            filePaths: part.filePaths.flatMap((path) => {
              const stripped = stripAliasPrefix(path, alias);
              return stripped !== undefined &&
                stripped !== '' &&
                keep.has(stripped)
                ? [stripped]
                : [];
            }),
          })),
        }
      : {}),
  };
}

function emptyTree(): WorkspaceNode {
  return {
    name: '',
    workspaceRelPath: '',
    kind: 'directory',
    ignored: false,
    children: [],
  };
}

function collectDirectories(node: WorkspaceNode): string[] {
  if (node.kind !== 'directory') {
    return [];
  }
  const directories = [node.workspaceRelPath];
  for (const child of node.children ?? []) {
    directories.push(...collectDirectories(child));
  }
  return directories;
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Unexpected extension host error.';
}

function parseWebviewMessage(value: unknown): WebviewToHostMessage | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return undefined;
  }
  switch (value.type) {
    case 'READY':
      return { type: 'READY' };
    case 'OPEN_SETTINGS_UI':
      return { type: 'OPEN_SETTINGS_UI' };
    case 'PICK_CUSTOM_ROOT':
      return { type: 'PICK_CUSTOM_ROOT' };
    case 'SET_CUSTOM_ROOT':
      return typeof value.workspaceRelDir === 'string'
        ? { type: 'SET_CUSTOM_ROOT', workspaceRelDir: value.workspaceRelDir }
        : undefined;
    case 'LOAD_FILE_METADATA': {
      if (!isStringArray(value.workspaceRelPaths)) {
        return undefined;
      }
      const epochs = parseEpochMap(value.epochs);
      if (value.epochs !== undefined && epochs === undefined) {
        return undefined;
      }
      return {
        type: 'LOAD_FILE_METADATA',
        workspaceRelPaths: value.workspaceRelPaths,
        ...(epochs !== undefined ? { epochs } : {}),
      };
    }
    case 'GET_FILE_CONTENT_SLICE': {
      if (
        typeof value.workspaceRelPath !== 'string' ||
        typeof value.token !== 'string' ||
        value.token === ''
      ) {
        return undefined;
      }
      const purpose = parseContentPurpose(value.purpose);
      if (value.purpose !== undefined && purpose === undefined) {
        return undefined;
      }
      let epoch: number | undefined;
      if (value.epoch !== undefined) {
        if (typeof value.epoch !== 'number' || !Number.isFinite(value.epoch)) {
          return undefined;
        }
        epoch = value.epoch;
      }
      const includeSensitive = value.includeSensitive === true;
      if (value.ranges === undefined) {
        return {
          type: 'GET_FILE_CONTENT_SLICE',
          workspaceRelPath: value.workspaceRelPath,
          purpose,
          includeSensitive,
          token: value.token,
          ...(epoch !== undefined ? { epoch } : {}),
        };
      }
      const ranges = parseRanges(value.ranges);
      if (ranges === undefined) {
        return undefined;
      }
      if (value.anchors === undefined) {
        return {
          type: 'GET_FILE_CONTENT_SLICE',
          workspaceRelPath: value.workspaceRelPath,
          ranges,
          purpose,
          includeSensitive,
          token: value.token,
          ...(epoch !== undefined ? { epoch } : {}),
        };
      }
      const anchors = parseSliceAnchors(value.anchors);
      if (anchors === undefined) {
        return undefined;
      }
      return {
        type: 'GET_FILE_CONTENT_SLICE',
        workspaceRelPath: value.workspaceRelPath,
        ranges,
        anchors,
        purpose,
        includeSensitive,
        token: value.token,
        ...(epoch !== undefined ? { epoch } : {}),
      };
    }
    case 'GET_FILE_CONTENT_SLICES': {
      const items = parseContentSliceItems(value.items);
      return items === undefined
        ? undefined
        : { type: 'GET_FILE_CONTENT_SLICES', items };
    }
    case 'OPEN_FILE_IN_EDITOR':
      return typeof value.workspaceRelPath === 'string'
        ? {
            type: 'OPEN_FILE_IN_EDITOR',
            workspaceRelPath: value.workspaceRelPath,
          }
        : undefined;
    case 'COPY_TO_CLIPBOARD':
      return parseCopyMessage(value);
    case 'SAVE_TO_FILE':
      return parseSaveMessage(value);
    case 'SELECT_OPEN_TABS':
      return { type: 'SELECT_OPEN_TABS' };
    case 'SELECT_GIT_CHANGES':
      return { type: 'SELECT_GIT_CHANGES' };
    case 'PICK_GIT_REF_SELECTION':
      return { type: 'PICK_GIT_REF_SELECTION' };
    case 'GET_FILE_DIFF_BASES': {
      const items = parseDiffBaseItems(value.items);
      return items === undefined
        ? undefined
        : { type: 'GET_FILE_DIFF_BASES', items };
    }
    case 'GET_FILE_OUTLINES': {
      const items = parseOutlineItems(value.items);
      return items === undefined
        ? undefined
        : { type: 'GET_FILE_OUTLINES', items };
    }
    case 'PICK_RELATED_FILES':
      return typeof value.workspaceRelPath === 'string'
        ? {
            type: 'PICK_RELATED_FILES',
            workspaceRelPath: value.workspaceRelPath,
          }
        : undefined;
    case 'PROMPT_SAVE_PRESET': {
      const snapshot = parsePresetSnapshot(value.snapshot);
      return snapshot === undefined
        ? undefined
        : { type: 'PROMPT_SAVE_PRESET', snapshot };
    }
    case 'UPDATE_PRESET': {
      const snapshot = parsePresetSnapshot(value.snapshot);
      const filePath =
        typeof value.filePath === 'string' ? value.filePath : undefined;
      return typeof value.name === 'string' &&
        isPresetScope(value.scope) &&
        snapshot !== undefined
        ? {
            type: 'UPDATE_PRESET',
            name: value.name,
            scope: value.scope,
            snapshot,
            ...(filePath !== undefined ? { filePath } : {}),
          }
        : undefined;
    }
    case 'DELETE_PRESET': {
      if (typeof value.name !== 'string' || !isPresetScope(value.scope)) {
        return undefined;
      }
      const filePath =
        typeof value.filePath === 'string' ? value.filePath : undefined;
      return {
        type: 'DELETE_PRESET',
        name: value.name,
        scope: value.scope,
        ...(filePath !== undefined ? { filePath } : {}),
      };
    }
    case 'SYNC_SESSION_STATE': {
      const snapshot = parseSessionSyncPayload(value.snapshot);
      return snapshot === undefined
        ? undefined
        : { type: 'SYNC_SESSION_STATE', snapshot };
    }
    case 'COPY_MCP_CONFIG':
      return { type: 'COPY_MCP_CONFIG' };
    case 'CRYSTALLIZE_SNAPSHOT':
      return parseCrystallizeMessage(value.payload);
    case 'BATCH_EXPORT_SPLIT':
      return parseBatchExportMessage(value.payload);
    case 'MIGRATE_LEGACY_PRESETS':
      return { type: 'MIGRATE_LEGACY_PRESETS' };
    case 'SET_WORKSPACE_SCOPE':
      return typeof value.scopeId === 'string' && value.scopeId.trim() !== ''
        ? { type: 'SET_WORKSPACE_SCOPE', scopeId: value.scopeId }
        : undefined;
    case 'REQUEST_KNOWLEDGE_BASES':
      return { type: 'REQUEST_KNOWLEDGE_BASES' };
    case 'SAVE_DESCRIPTIONS_TO_KB': {
      const payload = parseSaveDescriptionsToKbPayload(value.payload);
      return payload === undefined
        ? undefined
        : { type: 'SAVE_DESCRIPTIONS_TO_KB', payload };
    }
    default:
      return undefined;
  }
}

function parseSaveDescriptionsToKbPayload(
  value: unknown,
): SaveDescriptionsToKbPayload | undefined {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    return undefined;
  }
  const entries: SaveDescriptionsToKbPayload['entries'] = [];
  for (const raw of value.entries) {
    if (
      !isRecord(raw) ||
      typeof raw.workspaceRelPath !== 'string' ||
      typeof raw.description !== 'string'
    ) {
      return undefined;
    }
    entries.push({
      workspaceRelPath: raw.workspaceRelPath,
      description: raw.description,
    });
  }
  if (value.createNew === true) {
    if (typeof value.name !== 'string') {
      return undefined;
    }
    return {
      createNew: true,
      name: value.name,
      entries,
      ...(typeof value.slug === 'string' ? { slug: value.slug } : {}),
      ...(typeof value.kbDir === 'string' ? { kbDir: value.kbDir } : {}),
      ...(typeof value.description === 'string'
        ? { description: value.description }
        : {}),
    };
  }
  if (typeof value.kbDir !== 'string') {
    return undefined;
  }
  return { createNew: false, kbDir: value.kbDir, entries };
}

function parseCrystallizeMessage(
  value: unknown,
): WebviewToHostMessage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const format = value.format;
  if (format !== 'markdown' && format !== 'xml') {
    return undefined;
  }
  if (value.kind === 'standalone') {
    if (typeof value.content !== 'string' || typeof value.title !== 'string') {
      return undefined;
    }
    if (
      value.presetName !== undefined &&
      typeof value.presetName !== 'string'
    ) {
      return undefined;
    }
    if (
      value.redactedMatchCount !== undefined &&
      !isNonNegativeFinite(value.redactedMatchCount)
    ) {
      return undefined;
    }
    return {
      type: 'CRYSTALLIZE_SNAPSHOT',
      payload: {
        kind: 'standalone',
        content: value.content,
        format,
        title: value.title,
        ...(value.presetName !== undefined
          ? { presetName: value.presetName }
          : {}),
        ...(isNonNegativeFinite(value.redactedMatchCount)
          ? { redactedMatchCount: value.redactedMatchCount }
          : {}),
        ...parseExportRenderMeta(value),
      },
    };
  }
  if (value.kind === 'split') {
    if (typeof value.parentTitle !== 'string') {
      return undefined;
    }
    if (
      value.presetName !== undefined &&
      typeof value.presetName !== 'string'
    ) {
      return undefined;
    }
    if (
      value.sharedPreamble !== undefined &&
      typeof value.sharedPreamble !== 'string'
    ) {
      return undefined;
    }
    if (
      value.treeStyle !== undefined &&
      value.treeStyle !== 'unicode' &&
      value.treeStyle !== 'ascii'
    ) {
      return undefined;
    }
    const parts = parseRenderedSplitParts(value.parts);
    if (parts === undefined || parts.length === 0) {
      return undefined;
    }
    return {
      type: 'CRYSTALLIZE_SNAPSHOT',
      payload: {
        kind: 'split',
        parentTitle: value.parentTitle,
        ...(value.sharedPreamble !== undefined
          ? { sharedPreamble: value.sharedPreamble }
          : {}),
        ...(value.treeStyle !== undefined
          ? { treeStyle: value.treeStyle }
          : {}),
        format,
        ...(value.presetName !== undefined
          ? { presetName: value.presetName }
          : {}),
        ...(typeof value.customRoot === 'string'
          ? { customRoot: value.customRoot }
          : {}),
        parts,
        ...parseExportRenderMeta(value),
      },
    };
  }
  return undefined;
}

function parseBatchExportMessage(
  value: unknown,
): WebviewToHostMessage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const format = value.format;
  if (
    (format !== 'markdown' && format !== 'xml') ||
    typeof value.parentTitle !== 'string'
  ) {
    return undefined;
  }
  if (
    value.sharedPreamble !== undefined &&
    typeof value.sharedPreamble !== 'string'
  ) {
    return undefined;
  }
  if (
    value.treeStyle !== undefined &&
    value.treeStyle !== 'unicode' &&
    value.treeStyle !== 'ascii'
  ) {
    return undefined;
  }
  const parts = parseRenderedSplitParts(value.parts);
  if (parts === undefined || parts.length === 0) {
    return undefined;
  }
  return {
    type: 'BATCH_EXPORT_SPLIT',
    payload: {
      parentTitle: value.parentTitle,
      ...(value.sharedPreamble !== undefined
        ? { sharedPreamble: value.sharedPreamble }
        : {}),
      ...(value.treeStyle !== undefined ? { treeStyle: value.treeStyle } : {}),
      format,
      ...(typeof value.customRoot === 'string'
        ? { customRoot: value.customRoot }
        : {}),
      parts,
      ...parseExportRenderMeta(value),
    },
  };
}

function parseExportRenderMeta(raw: Record<string, unknown>): ExportRenderMeta {
  const meta: ExportRenderMeta = {};
  if (raw.taskTemplateId !== undefined) {
    const parsedId = parseTaskTemplateId(raw.taskTemplateId);
    if (parsedId !== undefined) {
      meta.taskTemplateId = parsedId;
    }
  }
  if (typeof raw.taskCustomText === 'string') {
    meta.taskCustomText = raw.taskCustomText;
  }
  if (raw.scrubReplacements === null) {
    meta.scrubReplacements = null;
  } else if (isRecord(raw.scrubReplacements)) {
    meta.scrubReplacements =
      normalizeScrubReplacements(raw.scrubReplacements) ?? {};
  }
  return meta;
}

function parseRenderedSplitParts(
  value: unknown,
): RenderedSplitPartPayload[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: RenderedSplitPartPayload[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.title !== 'string' ||
      typeof entry.content !== 'string' ||
      !isNonNegativeFinite(entry.partIndex) ||
      !isNonNegativeFinite(entry.fileCount) ||
      !isNonNegativeFinite(entry.bytes) ||
      !isNonNegativeFinite(entry.tokens)
    ) {
      return undefined;
    }
    if (entry.preamble !== undefined && typeof entry.preamble !== 'string') {
      return undefined;
    }
    if (
      entry.redactedMatchCount !== undefined &&
      !isNonNegativeFinite(entry.redactedMatchCount)
    ) {
      return undefined;
    }
    let includedFiles:
      | { displayRelPath: string; mode: OutputMode }[]
      | undefined;
    if (entry.includedFiles !== undefined) {
      if (!Array.isArray(entry.includedFiles)) {
        return undefined;
      }
      includedFiles = [];
      for (const file of entry.includedFiles) {
        if (
          !isRecord(file) ||
          typeof file.displayRelPath !== 'string' ||
          (file.mode !== 'full' &&
            file.mode !== 'ranges' &&
            file.mode !== 'outline' &&
            file.mode !== 'diff' &&
            file.mode !== 'description')
        ) {
          return undefined;
        }
        includedFiles.push({
          displayRelPath: file.displayRelPath,
          mode: file.mode,
        });
      }
    }
    parts.push({
      id: entry.id,
      title: entry.title,
      partIndex: entry.partIndex,
      ...(entry.preamble !== undefined ? { preamble: entry.preamble } : {}),
      ...(includedFiles !== undefined ? { includedFiles } : {}),
      content: entry.content,
      fileCount: entry.fileCount,
      bytes: entry.bytes,
      tokens: entry.tokens,
      ...(isNonNegativeFinite(entry.redactedMatchCount)
        ? { redactedMatchCount: entry.redactedMatchCount }
        : {}),
    });
  }
  return parts;
}

function toSplitBundleResult(
  parentTitle: string,
  outputFormat: OutputFormat,
  customRoot: string,
  parts: readonly RenderedSplitPartPayload[],
  sharedPreamble?: string,
  treeStyle: TreeStyle = 'unicode',
  includeIndex = true,
  taskInstructions?: string,
  taskTemplateId?: string,
  scrubber?: ReturnType<typeof compileScrubber>,
  redactor?: ReturnType<typeof redactorFor>,
): SplitBundleResult {
  const totalParts = parts.length;
  const bundleParts: SplitBundlePartResult[] = parts.map((part) => ({
    ok: true,
    outputFormat,
    documentTitle: part.title,
    customRoot,
    fileCount: part.fileCount,
    includedFiles: part.includedFiles ?? [],
    totalDocBytes: part.bytes,
    estimatedTokens: part.tokens,
    redactedMatchCount: part.redactedMatchCount ?? 0,
    markdown: part.content,
    warnings: [],
    copyBlockers: [],
    errors: [],
    id: part.id,
    title: part.title,
    partIndex: part.partIndex,
    totalParts,
    ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
    suggestedFileName: splitPartSuggestedFileName(
      parentTitle,
      part.partIndex,
      part.id,
      outputFormat,
      scrubber,
    ),
    exceedsTargetMaxKB: false,
  }));
  const trimmedShared =
    sharedPreamble === undefined
      ? undefined
      : normalizeTrimmedText(sharedPreamble);
  const trimmedTask =
    taskInstructions === undefined
      ? undefined
      : normalizeTrimmedText(taskInstructions);
  const scrubbedTitle =
    scrubber !== undefined ? scrubber.scrubText(parentTitle).text : parentTitle;
  const bundle: SplitBundleResult = {
    ok: true,
    outputFormat,
    parentTitle,
    ...(trimmedShared !== undefined && trimmedShared !== ''
      ? { sharedPreamble: trimmedShared }
      : {}),
    ...(trimmedTask !== undefined && trimmedTask !== ''
      ? { taskInstructions: trimmedTask }
      : {}),
    ...(taskTemplateId !== undefined ? { taskTemplateId } : {}),
    treeStyle,
    customRoot,
    parts: bundleParts,
    indexSuggestedFileName: batchExportIndexFileName(
      scrubbedTitle,
      outputFormat,
    ),
    totalFileCount: parts.reduce((sum, part) => sum + part.fileCount, 0),
    totalDocBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    totalEstimatedTokens: parts.reduce((sum, part) => sum + part.tokens, 0),
    totalRedactedMatchCount: parts.reduce(
      (sum, part) => sum + (part.redactedMatchCount ?? 0),
      0,
    ),
    warnings: [],
    copyBlockers: [],
    errors: [],
  };
  if (includeIndex) {
    bundle.indexContent = renderIndexForSplitBundle(
      bundle,
      (partIndex, partId) =>
        splitPartSuggestedFileName(
          scrubbedTitle,
          partIndex,
          partId,
          outputFormat,
        ),
      scrubber,
      redactor,
    ).content;
  }
  return bundle;
}

function parseSaveMessage(
  value: Record<string, unknown>,
): WebviewToHostMessage | undefined {
  if (typeof value.suggestedName !== 'string') {
    return undefined;
  }
  const copy = parseCopyMessage(value);
  if (copy === undefined || copy.type !== 'COPY_TO_CLIPBOARD') {
    return undefined;
  }
  const message: WebviewToHostMessage = {
    type: 'SAVE_TO_FILE',
    markdown: copy.markdown,
    suggestedName: value.suggestedName,
    stats: copy.stats,
  };
  if (value.outputFormat === 'markdown' || value.outputFormat === 'xml') {
    return { ...message, outputFormat: value.outputFormat };
  }
  return message;
}

function parseCopyMessage(
  value: Record<string, unknown>,
): WebviewToHostMessage | undefined {
  const stats = value.stats;
  if (typeof value.markdown !== 'string' || !isRecord(stats)) {
    return undefined;
  }
  const bytes = stats.bytes;
  const tokens = stats.tokens;
  const fileCount = stats.fileCount;
  if (
    !isNonNegativeFinite(bytes) ||
    !isNonNegativeFinite(tokens) ||
    !isNonNegativeFinite(fileCount)
  ) {
    return undefined;
  }
  const redactedMatchCount = stats.redactedMatchCount;
  return {
    type: 'COPY_TO_CLIPBOARD',
    markdown: value.markdown,
    stats: {
      bytes,
      tokens,
      fileCount,
      ...(isNonNegativeFinite(redactedMatchCount)
        ? { redactedMatchCount }
        : {}),
    },
  };
}

function parseContentSliceItems(
  value: unknown,
): FileContentSliceRequestItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: FileContentSliceRequestItem[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.workspaceRelPath !== 'string' ||
      typeof entry.token !== 'string'
    ) {
      return undefined;
    }
    const purpose = parseContentPurpose(entry.purpose);
    if (entry.purpose !== undefined && purpose === undefined) {
      return undefined;
    }
    const item: FileContentSliceRequestItem = {
      workspaceRelPath: entry.workspaceRelPath,
      includeSensitive: entry.includeSensitive === true,
      token: entry.token,
      ...(purpose !== undefined ? { purpose } : {}),
    };
    if (entry.ranges !== undefined) {
      const ranges = parseRanges(entry.ranges);
      if (ranges === undefined) {
        return undefined;
      }
      item.ranges = ranges;
    }
    if (entry.anchors !== undefined) {
      const anchors = parseSliceAnchors(entry.anchors);
      if (anchors === undefined) {
        return undefined;
      }
      item.anchors = anchors;
    }
    items.push(item);
  }
  return items;
}

function parseDiffBaseItems(
  value: unknown,
): FileDiffBaseRequestItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: FileDiffBaseRequestItem[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.workspaceRelPath !== 'string' ||
      typeof entry.token !== 'string'
    ) {
      return undefined;
    }
    if (entry.ref !== undefined && typeof entry.ref !== 'string') {
      return undefined;
    }
    items.push({
      workspaceRelPath: entry.workspaceRelPath,
      includeSensitive: entry.includeSensitive === true,
      token: entry.token,
      ...(typeof entry.ref === 'string' ? { ref: entry.ref } : {}),
    });
  }
  return items;
}

function parseOutlineItems(
  value: unknown,
): FileOutlineRequestItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: FileOutlineRequestItem[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.workspaceRelPath !== 'string' ||
      typeof entry.token !== 'string'
    ) {
      return undefined;
    }
    items.push({
      workspaceRelPath: entry.workspaceRelPath,
      includeSensitive: entry.includeSensitive === true,
      token: entry.token,
    });
  }
  return items;
}

function relationshipLabel(relationship: RelatedRelationship): string {
  switch (relationship) {
    case 'imports':
      return 'Direct Import';
    case 'definition':
      return 'Definition';
    case 'imported-by':
      return 'Imported By';
    case 'reference':
      return 'Referenced By / Caller';
  }
}

function parseContentPurpose(value: unknown): ContentReadPurpose | undefined {
  if (value === 'full' || value === 'diff' || value === 'peek') {
    return value;
  }
  return undefined;
}

function parseSliceAnchors(value: unknown): SliceAnchorRequest[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const anchors: SliceAnchorRequest[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const start = entry.start;
    const end = entry.end;
    const anchor = parseRangeAnchor(entry.anchor);
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      anchor === undefined
    ) {
      return undefined;
    }
    anchors.push({ start, end, anchor });
  }
  return anchors;
}

function parseRanges(value: unknown): LineRange[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ranges: LineRange[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const start = entry.start;
    const end = entry.end;
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end)
    ) {
      return undefined;
    }
    ranges.push({ start, end });
  }
  return ranges;
}

function textTabUri(tab: vscode.Tab): vscode.Uri | undefined {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputTextDiff) {
    return input.modified;
  }
  return undefined;
}

/** Full-file peek stays blocked while the file is marked sensitive, unless the user turned that off. */
function sensitivePeekBlocked(
  workspaceRelPath: string,
  files: readonly { workspaceRelPath: string; sensitive?: boolean }[],
  sensitiveFiles: Readonly<Record<string, string>>,
  innerRelPath?: string,
): boolean {
  const synced = files.find(
    (file) => file.workspaceRelPath === workspaceRelPath,
  );
  if (synced?.sensitive === false) {
    return false;
  }
  if (synced?.sensitive === true) {
    return true;
  }
  return (
    matchSensitiveFile(workspaceRelPath, sensitiveFiles, innerRelPath) !==
    undefined
  );
}

function uniqueStrings(values: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function parseTokenEpoch(token: string): number | undefined {
  const match = /^(\d+)(?:$|:)/.exec(token);
  if (match === null) {
    return undefined;
  }
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function isContentReadMessage(message: WebviewToHostMessage): boolean {
  return (
    message.type === 'LOAD_FILE_METADATA' ||
    message.type === 'GET_FILE_CONTENT_SLICE' ||
    message.type === 'GET_FILE_CONTENT_SLICES' ||
    message.type === 'GET_FILE_DIFF_BASES' ||
    message.type === 'GET_FILE_OUTLINES'
  );
}

function isGitignorePath(workspaceRelPath: string): boolean {
  return (
    workspaceRelPath === '.gitignore' ||
    workspaceRelPath.endsWith('/.gitignore')
  );
}

function parentRelDirOf(workspaceRelPath: string): string {
  const slash = workspaceRelPath.lastIndexOf('/');
  return slash === -1 ? '' : workspaceRelPath.slice(0, slash);
}

function parseEpochMap(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const epochs: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isNonNegativeFinite(entry)) {
      return undefined;
    }
    epochs[key] = entry;
  }
  return epochs;
}

function changesIncludeSharedPresets(
  changes: FsChanges,
  presetDirectories: readonly string[],
  presets: readonly { filePath?: string }[],
): boolean {
  const paths = [...changes.created, ...changes.changed, ...changes.deleted];
  return paths.some((path) => {
    if (
      path.toLowerCase().endsWith('.ctx.yaml') ||
      path === SHARED_PRESETS_PATH ||
      SHARED_PRESETS_PATH.startsWith(`${path}/`)
    ) {
      return true;
    }
    if (
      presetDirectories.some(
        (dir) =>
          path === dir ||
          dir.startsWith(`${path}/`) ||
          path.startsWith(`${dir}/`),
      )
    ) {
      return true;
    }
    return presets.some(
      (preset) =>
        preset.filePath !== undefined &&
        (preset.filePath === path || preset.filePath.startsWith(`${path}/`)),
    );
  });
}

function isPresetScope(value: unknown): value is PresetScope {
  return value === 'local' || value === 'shared';
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
