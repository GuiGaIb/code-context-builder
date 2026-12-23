import { redactorFor } from '@ccb/core/config';
import { readAnchorText, relocatePresetFiles } from '@ccb/core/presetAnchors';
import {
  buildBundle,
  buildSplitBundle,
  curatedPayloadFromValidated,
  savedPresetFileToBundleRequest,
  validateEntries,
  type BundleFileRequest,
  type BundleRequest,
  type BundleResult,
  type BundleWorkspaceAccess,
  type EntryValidationResult,
  type SplitBundleResult,
} from './headlessBundler';
import {
  compileScrubber,
  effectiveScrubReplacements,
} from '@ccb/core/nameScrubber';
import { resolveTaskInstructions } from '@ccb/core/taskTemplates';
import type { OutputFormat } from '@ccb/core/types';
import { normalizePartMaxKB } from '@ccb/core/guards';
import { reconcilePartFilePaths } from '@ccb/core/partPaths';
import { isGitInternalPath, toWorkspaceRelative } from '@ccb/core/paths';
import { findWorkspaceNode } from '@ccb/core/selection';
import { isInsideCustomRoot } from '@ccb/core/visibleTree';
import type { PresetStore } from '@ccb/core/presetStore';
import type {
  ActiveSessionSnapshot,
  ContextPreset,
  CuratedEntry,
  CuratedRange,
  CuratedSelectionPayload,
  ExtensionConfig,
  PresetScope,
  SessionSyncFile,
  SessionSyncPart,
  SessionSyncPayload,
} from '@ccb/core/protocol';
import {
  scanWorkspace,
  type WorkspaceFs,
  type WorkspaceNode,
} from '@ccb/core/workspaceScanner';

export interface BuilderSessionOptions {
  folderName: string;
  access: BundleWorkspaceAccess;
  config: ExtensionConfig;
  presetStore: PresetStore;
  tree?: WorkspaceNode;
  scanTree?: () => Promise<WorkspaceNode>;
  now?: () => string;
  /** True for the unified `all` session whose paths are `<alias>/<inner>`. */
  isMultiRoot?: boolean;
  /** `'all'` or a workspace folder key. Empty for sessions created before scope tracking. */
  scopeId?: string;
}

/**
 * Per-workspace-folder mirror of the builder selection.
 * The snapshot survives a closed webview. Markdown rendering goes through the headless bundler.
 */
export interface SavedPresetBundleOptions {
  outputFormat?: OutputFormat;
  /** Range-drift warnings from relocating saved anchors. Missing-file notes stay with the caller. */
  onDriftWarnings?: (warnings: readonly string[]) => void;
}

export class BuilderSession {
  private folderNameState: string;
  private accessState: BundleWorkspaceAccess;
  readonly presetStore: PresetStore;
  readonly isMultiRoot: boolean;
  readonly scopeId: string;
  private configState: ExtensionConfig;
  private treeState: WorkspaceNode;
  private treeScanned: boolean;
  private scanPromise: Promise<WorkspaceNode> | undefined;
  private scanTree: (() => Promise<WorkspaceNode>) | undefined;
  private snapshotState: ActiveSessionSnapshot;
  private readonly now: () => string;

  constructor(options: BuilderSessionOptions) {
    this.folderNameState = options.folderName;
    this.accessState = options.access;
    this.presetStore = options.presetStore;
    this.isMultiRoot = options.isMultiRoot === true;
    this.scopeId = options.scopeId ?? '';
    this.configState = options.config;
    this.treeState = options.tree ?? emptyTree();
    this.treeScanned = options.tree !== undefined;
    this.scanTree = options.scanTree;
    this.now = options.now ?? (() => new Date().toISOString());
    this.snapshotState = {
      documentTitle: options.config.documentTitle,
      documentPreamble: '',
      customRoot: '',
      totalSizeAck: false,
      files: [],
      isPanelOpen: false,
      updatedAt: this.now(),
    };
  }

  get folderName(): string {
    return this.folderNameState;
  }

  get access(): BundleWorkspaceAccess {
    return this.accessState;
  }

  /** Point a reused session at a new composite tree after folders are added or removed. */
  bindWorkspace(update: {
    folderName?: string;
    access?: BundleWorkspaceAccess;
    scanTree?: () => Promise<WorkspaceNode>;
  }): void {
    if (update.folderName !== undefined) {
      this.folderNameState = update.folderName;
    }
    if (update.access !== undefined) {
      this.accessState = update.access;
    }
    if (update.scanTree !== undefined) {
      this.scanTree = update.scanTree;
    }
  }

  get config(): ExtensionConfig {
    return this.configState;
  }

  get tree(): WorkspaceNode {
    return this.treeState;
  }

  get snapshot(): ActiveSessionSnapshot {
    return this.snapshotState;
  }

  setConfig(config: ExtensionConfig): void {
    const previousTitle = this.configState.documentTitle;
    this.configState = config;
    if (
      this.snapshotState.files.length === 0 &&
      this.snapshotState.documentTitle === previousTitle
    ) {
      this.snapshotState = {
        ...this.snapshotState,
        documentTitle: config.documentTitle,
        updatedAt: this.now(),
      };
    }
    emitBuilderSessionChange();
  }

  setTree(tree: WorkspaceNode): void {
    this.treeState = tree;
    this.treeScanned = true;
    emitBuilderSessionChange();
  }

  /**
   * Ensure the workspace tree has been scanned at least once.
   * Deduplicates concurrent callers so boot-time MCP requests share one scan.
   */
  async ensureTreeScanned(): Promise<WorkspaceNode> {
    if (this.treeScanned) {
      return this.treeState;
    }
    if (this.scanPromise !== undefined) {
      return this.scanPromise;
    }
    const access = this.access;
    const runScan =
      this.scanTree ??
      (isWorkspaceFs(access)
        ? () =>
            scanWorkspace(access, {
              skipIgnoredDirectories: this.configState.respectGitignore,
            })
        : undefined);
    if (runScan === undefined) {
      this.treeScanned = true;
      return this.treeState;
    }
    const pending = runScan()
      .then((tree) => {
        this.setTree(tree);
        return tree;
      })
      .finally(() => {
        if (this.scanPromise === pending) {
          this.scanPromise = undefined;
        }
      });
    this.scanPromise = pending;
    return pending;
  }

  /**
   * Rescan when the panel is closed so Quick Re-Copy sees deleted files and roots.
   * An open panel already watches the workspace.
   */
  async refreshClosedTree(): Promise<void> {
    if (this.snapshotState.isPanelOpen) {
      return;
    }
    if (!this.treeScanned) {
      await this.ensureTreeScanned();
      return;
    }
    if (!isWorkspaceFs(this.access)) {
      return;
    }
    if (this.scanTree !== undefined) {
      this.setTree(await this.scanTree());
      return;
    }
    this.setTree(
      await scanWorkspace(this.access, {
        skipIgnoredDirectories: this.configState.respectGitignore,
      }),
    );
  }

  /**
   * Rescan when a requested path is absent, including while the panel is open.
   * The panel watcher can lag behind a file an agent just created.
   */
  async ensurePathsInTree(rawPaths: readonly string[]): Promise<void> {
    if (!isWorkspaceFs(this.access)) {
      return;
    }
    const missing: string[] = [];
    for (const raw of rawPaths) {
      const relative = toWorkspaceRelative(raw);
      if (
        relative === undefined ||
        relative === '' ||
        isGitInternalPath(relative)
      ) {
        continue;
      }
      if (findWorkspaceNode(this.treeState, relative) === undefined) {
        missing.push(relative);
      }
    }
    if (missing.length === 0) {
      return;
    }
    let existsOnDisk = false;
    for (const relative of missing) {
      try {
        await this.access.fileSize(relative);
        existsOnDisk = true;
        break;
      } catch {
        // A deleted path is absent from the tree on purpose. Don't walk the workspace to confirm it.
      }
    }
    if (!existsOnDisk) {
      return;
    }
    if (this.scanTree !== undefined) {
      this.setTree(await this.scanTree());
      return;
    }
    this.setTree(
      await scanWorkspace(this.access, {
        skipIgnoredDirectories: this.configState.respectGitignore,
      }),
    );
  }

  setPanelOpen(open: boolean): void {
    if (this.snapshotState.isPanelOpen === open) {
      return;
    }
    this.snapshotState = {
      ...this.snapshotState,
      isPanelOpen: open,
      updatedAt: this.now(),
    };
    emitBuilderSessionChange();
  }

  /** Replace the mirrored selection. Does not clear the snapshot when the panel closes. */
  applySync(payload: SessionSyncPayload): void {
    const files: SessionSyncFile[] = payload.files.map((file) => ({
      ...file,
      ranges: file.ranges?.map((range) => ({
        ...range,
        ...(range.anchor !== undefined ? { anchor: { ...range.anchor } } : {}),
      })),
    }));
    const next: ActiveSessionSnapshot = {
      documentTitle: payload.documentTitle,
      documentPreamble: payload.documentPreamble ?? '',
      customRoot: payload.customRoot,
      totalSizeAck: payload.totalSizeAck,
      files,
      isPanelOpen: this.snapshotState.isPanelOpen,
      updatedAt: this.now(),
    };
    if (
      payload.mode === 'split' &&
      payload.parts !== undefined &&
      payload.parts.length > 0
    ) {
      next.mode = 'split';
      next.parts = normalizeSyncParts(payload.parts, files);
    } else if (payload.mode === 'standalone') {
      next.mode = 'standalone';
    }
    const targetPartMaxKB = normalizePartMaxKB(payload.targetPartMaxKB);
    if (targetPartMaxKB !== undefined) {
      next.targetPartMaxKB = targetPartMaxKB;
    }
    if (payload.gitDiffBaseRef !== undefined) {
      next.gitDiffBaseRef = payload.gitDiffBaseRef;
    }
    assignOutputFormat(
      next,
      payload.outputFormat,
      this.snapshotState.outputFormat,
    );
    assignPresetName(
      next,
      payload.activePresetName,
      this.snapshotState.activePresetName,
    );
    assignPresetScope(
      next,
      payload.activePresetScope,
      this.snapshotState.activePresetScope,
    );
    assignPresetFilePath(
      next,
      payload.activePresetFilePath,
      this.snapshotState.activePresetFilePath,
    );
    assignTaskTemplate(next, payload, this.snapshotState);
    assignScrubReplacements(
      next,
      payload.scrubReplacements,
      this.snapshotState.scrubReplacements,
    );
    if (payload.telemetry !== undefined) {
      next.telemetry = payload.telemetry;
    } else if (this.snapshotState.telemetry !== undefined) {
      next.telemetry = this.snapshotState.telemetry;
    }
    this.snapshotState = next;
    emitBuilderSessionChange();
  }

  /** `undefined` selects uncommitted changes against `HEAD`. */
  setGitDiffBaseRef(ref: string | undefined): void {
    if (this.snapshotState.gitDiffBaseRef === ref) {
      return;
    }
    if (ref === undefined) {
      const rest = { ...this.snapshotState };
      delete rest.gitDiffBaseRef;
      this.snapshotState = { ...rest, updatedAt: this.now() };
      emitBuilderSessionChange();
      return;
    }
    this.snapshotState = {
      ...this.snapshotState,
      gitDiffBaseRef: ref,
      updatedAt: this.now(),
    };
    emitBuilderSessionChange();
  }

  setCustomRoot(customRoot: string): void {
    const filteredFiles = this.snapshotState.files.filter((file) =>
      isInsideCustomRoot(file.workspaceRelPath, customRoot),
    );
    const filteredParts = this.snapshotState.parts?.map((part) => ({
      ...part,
      filePaths: part.filePaths.filter((path) =>
        isInsideCustomRoot(path, customRoot),
      ),
    }));
    this.snapshotState = {
      ...this.snapshotState,
      customRoot,
      files: filteredFiles,
      ...(filteredParts !== undefined ? { parts: filteredParts } : {}),
      updatedAt: this.now(),
    };
    emitBuilderSessionChange();
  }

  setActivePresetScope(scope: PresetScope | undefined): void {
    if (this.snapshotState.activePresetScope === scope) {
      return;
    }
    if (scope === undefined) {
      const rest = { ...this.snapshotState };
      delete rest.activePresetScope;
      this.snapshotState = { ...rest, updatedAt: this.now() };
    } else {
      this.snapshotState = {
        ...this.snapshotState,
        activePresetScope: scope,
        updatedAt: this.now(),
      };
    }
    emitBuilderSessionChange();
  }

  setActivePresetName(name: string | undefined): void {
    const trimmed = name?.trim() ?? '';
    if ((this.snapshotState.activePresetName ?? '') === trimmed) {
      return;
    }
    if (trimmed === '') {
      const rest = { ...this.snapshotState };
      delete rest.activePresetName;
      this.snapshotState = { ...rest, updatedAt: this.now() };
    } else {
      this.snapshotState = {
        ...this.snapshotState,
        activePresetName: trimmed,
        updatedAt: this.now(),
      };
    }
    emitBuilderSessionChange();
  }

  setActivePresetFilePath(filePath: string | undefined): void {
    const trimmed = filePath?.trim() ?? '';
    if ((this.snapshotState.activePresetFilePath ?? '') === trimmed) {
      return;
    }
    if (trimmed === '') {
      const rest = { ...this.snapshotState };
      delete rest.activePresetFilePath;
      this.snapshotState = { ...rest, updatedAt: this.now() };
    } else {
      this.snapshotState = {
        ...this.snapshotState,
        activePresetFilePath: trimmed,
        updatedAt: this.now(),
      };
    }
    emitBuilderSessionChange();
  }

  /**
   * Explorer selection replaces the open session.
   * Split parts, preset identity, and the diff ref belong to the previous selection.
   */
  seedPaths(paths: readonly string[]): void {
    this.snapshotState = {
      documentTitle: this.configState.documentTitle,
      documentPreamble: '',
      customRoot: '',
      totalSizeAck: false,
      files: paths.map((workspaceRelPath) => ({
        workspaceRelPath,
        mode: 'full' as const,
        sizeWarningAck: false,
        gitignoreAck: false,
      })),
      isPanelOpen: this.snapshotState.isPanelOpen,
      updatedAt: this.now(),
    };
    emitBuilderSessionChange();
  }

  bundle(request: BundleRequest): Promise<BundleResult> {
    return buildBundle(this.access, this.treeState, this.configState, request);
  }

  bundleActive(requestedFormat?: OutputFormat): Promise<BundleResult> {
    const snapshot = this.snapshotState;
    const taskInstructions = resolveTaskInstructions(
      snapshot.taskTemplateId,
      snapshot.taskCustomText,
    );
    const scrubber = compileScrubber(
      effectiveScrubReplacements(
        snapshot.scrubReplacements,
        this.configState.scrubReplacements,
      ),
    );
    return buildBundle(this.access, this.treeState, this.configState, {
      policy: 'active',
      documentTitle: snapshot.documentTitle,
      documentPreamble: snapshot.documentPreamble,
      ...(taskInstructions !== undefined
        ? { taskInstructions, taskTemplateId: snapshot.taskTemplateId }
        : {}),
      customRoot: snapshot.customRoot,
      totalSizeAck: snapshot.totalSizeAck,
      files: snapshot.files.map(sessionFileToBundleRequest),
      gitDiffBaseRef: snapshot.gitDiffBaseRef,
      outputFormat:
        requestedFormat ??
        snapshot.outputFormat ??
        this.configState.outputFormat,
      redactor: redactorFor(this.configState),
      ...(scrubber !== undefined ? { scrubber } : {}),
    });
  }

  bundleActiveSplit(
    requestedFormat?: OutputFormat,
  ): Promise<SplitBundleResult> {
    return this.bundleSplit('active', requestedFormat);
  }

  bundleSplit(
    policy: 'active' | 'stateless',
    requestedFormat?: OutputFormat,
  ): Promise<SplitBundleResult> {
    const snapshot = this.snapshotState;
    const taskInstructions = resolveTaskInstructions(
      snapshot.taskTemplateId,
      snapshot.taskCustomText,
    );
    const scrubber = compileScrubber(
      effectiveScrubReplacements(
        snapshot.scrubReplacements,
        this.configState.scrubReplacements,
      ),
    );
    const filesByPath = new Map(
      snapshot.files.map((file) => [file.workspaceRelPath, file]),
    );
    const parts = (snapshot.parts ?? []).map((part) => ({
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      files: part.filePaths
        .map((path) => filesByPath.get(path))
        .filter((file): file is SessionSyncFile => file !== undefined)
        .map(sessionFileToBundleRequest),
    }));
    return buildSplitBundle(this.access, this.treeState, this.configState, {
      policy,
      documentTitle: snapshot.documentTitle,
      documentPreamble: snapshot.documentPreamble,
      ...(taskInstructions !== undefined
        ? { taskInstructions, taskTemplateId: snapshot.taskTemplateId }
        : {}),
      customRoot: snapshot.customRoot,
      totalSizeAck: policy === 'active' ? snapshot.totalSizeAck : false,
      parts,
      gitDiffBaseRef: snapshot.gitDiffBaseRef,
      outputFormat:
        requestedFormat ??
        snapshot.outputFormat ??
        this.configState.outputFormat,
      targetPartMaxKB: snapshot.targetPartMaxKB,
      redactor: redactorFor(this.configState),
      ...(scrubber !== undefined ? { scrubber } : {}),
    });
  }

  validateEntries(input: {
    customRoot?: string;
    entries: CuratedSelectionPayload['entries'];
  }): Promise<EntryValidationResult> {
    return validateEntries(
      this.access,
      this.treeState,
      this.configState,
      input,
    );
  }

  /**
   * Normalize agent input before it is posted to the webview.
   * Sensitive and binary files are forced to description mode. A failed check returns no payload.
   */
  async prepareCuratedSelection(input: {
    action: CuratedSelectionPayload['action'];
    entries: CuratedSelectionPayload['entries'];
    customRoot?: string;
    documentTitle?: string;
    documentPreamble?: string;
  }): Promise<
    | { ok: true; payload: CuratedSelectionPayload }
    | { ok: false; errors: string[] }
  > {
    const validated = await this.validateEntries({
      customRoot: input.customRoot,
      entries: input.entries,
    });
    if (!validated.ok) {
      return { ok: false, errors: validated.errors };
    }
    const payload = curatedPayloadFromValidated(input.action, validated, {
      documentTitle: input.documentTitle,
      documentPreamble: input.documentPreamble,
    });
    if (payload === undefined) {
      return { ok: false, errors: validated.errors };
    }
    return { ok: true, payload };
  }

  bundleSavedPreset(
    preset: ContextPreset,
    options?: SavedPresetBundleOptions,
  ): Promise<BundleResult> {
    return this.bundleSavedPresetFiles(preset, options);
  }

  bundleSavedSplitPreset(
    preset: ContextPreset,
    options?: SavedPresetBundleOptions,
  ): Promise<SplitBundleResult> {
    return this.bundleSavedSplitPresetFiles(preset, options);
  }

  private async bundleSavedPresetFiles(
    preset: ContextPreset,
    options?: SavedPresetBundleOptions,
  ): Promise<BundleResult> {
    const paths = preset.files.map((file) => file.workspaceRelPath);
    if (paths.length > 0) {
      await this.ensurePathsInTree(paths);
    }
    const relocated = await relocatePresetFiles(
      preset.files,
      (workspaceRelPath) =>
        readAnchorText(
          this.access,
          workspaceRelPath,
          this.configState.sensitiveFiles,
        ),
    );
    options?.onDriftWarnings?.(relocated.warnings);
    const taskInstructions = resolveTaskInstructions(
      preset.taskTemplateId,
      preset.taskCustomText,
    );
    const scrubber = compileScrubber(
      effectiveScrubReplacements(
        preset.scrubReplacements,
        this.configState.scrubReplacements,
      ),
    );
    return buildBundle(this.access, this.treeState, this.configState, {
      policy: 'stateless',
      missingFiles: 'warning',
      documentTitle: preset.documentTitle,
      documentPreamble: preset.documentPreamble,
      ...(taskInstructions !== undefined
        ? { taskInstructions, taskTemplateId: preset.taskTemplateId }
        : {}),
      customRoot: preset.customRoot,
      files: relocated.files.map(savedPresetFileToBundleRequest),
      outputFormat:
        options?.outputFormat ??
        preset.outputFormat ??
        this.configState.outputFormat,
      redactor: redactorFor(this.configState),
      ...(scrubber !== undefined ? { scrubber } : {}),
    });
  }

  private async bundleSavedSplitPresetFiles(
    preset: ContextPreset,
    options?: SavedPresetBundleOptions,
  ): Promise<SplitBundleResult> {
    const paths = (preset.parts ?? []).flatMap((part) =>
      part.files.map((file) => file.workspaceRelPath),
    );
    if (paths.length > 0) {
      await this.ensurePathsInTree(paths);
    }
    const readText = (workspaceRelPath: string) =>
      readAnchorText(
        this.access,
        workspaceRelPath,
        this.configState.sensitiveFiles,
      );
    const parts = [];
    for (const part of preset.parts ?? []) {
      const relocated = await relocatePresetFiles(part.files, readText);
      options?.onDriftWarnings?.(relocated.warnings);
      parts.push({
        id: part.id,
        title: part.title,
        preamble: part.preamble,
        files: relocated.files.map(savedPresetFileToBundleRequest),
      });
    }
    const taskInstructions = resolveTaskInstructions(
      preset.taskTemplateId,
      preset.taskCustomText,
    );
    const scrubber = compileScrubber(
      effectiveScrubReplacements(
        preset.scrubReplacements,
        this.configState.scrubReplacements,
      ),
    );
    return buildSplitBundle(this.access, this.treeState, this.configState, {
      policy: 'stateless',
      missingFiles: 'warning',
      documentTitle: preset.documentTitle,
      documentPreamble: preset.documentPreamble,
      ...(taskInstructions !== undefined
        ? { taskInstructions, taskTemplateId: preset.taskTemplateId }
        : {}),
      customRoot: preset.customRoot,
      parts,
      outputFormat:
        options?.outputFormat ??
        preset.outputFormat ??
        this.configState.outputFormat,
      targetPartMaxKB: preset.targetPartMaxKB,
      redactor: redactorFor(this.configState),
      ...(scrubber !== undefined ? { scrubber } : {}),
    });
  }
}

const sessions = new Map<string, BuilderSession>();
const sessionListeners = new Set<() => void>();

export function onDidChangeBuilderSession(listener: () => void): {
  dispose(): void;
} {
  sessionListeners.add(listener);
  return {
    dispose: () => {
      sessionListeners.delete(listener);
    },
  };
}

function emitBuilderSessionChange(): void {
  for (const listener of sessionListeners) {
    listener();
  }
}

function assignOutputFormat(
  next: ActiveSessionSnapshot,
  requested: OutputFormat | null | undefined,
  previous: OutputFormat | undefined,
): void {
  if (requested === null) {
    return;
  }
  if (requested !== undefined) {
    next.outputFormat = requested;
    return;
  }
  if (previous !== undefined) {
    next.outputFormat = previous;
  }
}

function assignPresetName(
  next: ActiveSessionSnapshot,
  requested: string | undefined,
  previous: string | undefined,
): void {
  if (requested === undefined) {
    if (previous !== undefined) {
      next.activePresetName = previous;
    }
    return;
  }
  const trimmed = requested.trim();
  if (trimmed !== '') {
    next.activePresetName = trimmed;
  }
}

function assignPresetScope(
  next: ActiveSessionSnapshot,
  requested: PresetScope | null | undefined,
  previous: PresetScope | undefined,
): void {
  if (requested === undefined) {
    if (previous !== undefined) {
      next.activePresetScope = previous;
    }
    return;
  }
  if (requested !== null) {
    next.activePresetScope = requested;
  }
}

function assignPresetFilePath(
  next: ActiveSessionSnapshot,
  requested: string | null | undefined,
  previous: string | undefined,
): void {
  if (requested === undefined) {
    if (previous !== undefined) {
      next.activePresetFilePath = previous;
    }
    return;
  }
  if (requested === null) {
    return;
  }
  const trimmed = requested.trim();
  if (trimmed !== '') {
    next.activePresetFilePath = trimmed;
  }
}

function assignTaskTemplate(
  next: ActiveSessionSnapshot,
  payload: SessionSyncPayload,
  previous: ActiveSessionSnapshot,
): void {
  if (payload.taskTemplateId !== undefined) {
    if (payload.taskTemplateId !== 'none') {
      next.taskTemplateId = payload.taskTemplateId;
    }
  } else if (previous.taskTemplateId !== undefined) {
    next.taskTemplateId = previous.taskTemplateId;
  }
  if (payload.taskCustomText !== undefined) {
    if (payload.taskCustomText.trim() !== '') {
      next.taskCustomText = payload.taskCustomText;
    }
  } else if (
    payload.taskTemplateId === undefined &&
    previous.taskCustomText !== undefined
  ) {
    next.taskCustomText = previous.taskCustomText;
  }
}

function assignScrubReplacements(
  next: ActiveSessionSnapshot,
  requested: Record<string, string> | null | undefined,
  previous: Record<string, string> | undefined,
): void {
  if (requested === null) {
    return;
  }
  if (requested !== undefined) {
    next.scrubReplacements = { ...requested };
    return;
  }
  if (previous !== undefined) {
    next.scrubReplacements = { ...previous };
  }
}

export function getBuilderSession(
  folderKey: string,
): BuilderSession | undefined {
  return sessions.get(folderKey);
}

/** Reuse the folder session so a closed panel keeps its snapshot. */
export function getOrCreateBuilderSession(
  folderKey: string,
  options: BuilderSessionOptions,
): BuilderSession {
  const existing = sessions.get(folderKey);
  if (existing !== undefined) {
    existing.setConfig(options.config);
    return existing;
  }
  const created = new BuilderSession(options);
  sessions.set(folderKey, created);
  return created;
}

export function resetBuilderSessionsForTests(): void {
  sessions.clear();
}

/** Restore the open panel from the mirror without forcing secret files back to description. */
export function curatedSelectionFromSnapshot(
  snapshot: ActiveSessionSnapshot,
): CuratedSelectionPayload {
  const payload: CuratedSelectionPayload = {
    action: 'replace',
    customRoot: snapshot.customRoot,
    documentTitle: snapshot.documentTitle,
    documentPreamble: snapshot.documentPreamble,
    entries: snapshot.files.map((file) => {
      const entry: CuratedEntry = {
        path: file.workspaceRelPath,
        mode: file.mode,
      };
      if (file.sensitive !== undefined) {
        entry.sensitive = file.sensitive;
      }
      if (file.prependedFileText !== undefined) {
        entry.prependedFileText = file.prependedFileText;
      }
      if (file.description !== undefined) {
        entry.description = file.description;
      }
      if (file.ranges !== undefined) {
        entry.ranges = file.ranges.map((range) => {
          const next: CuratedRange = { spec: range.spec };
          if (range.prependedText !== undefined) {
            next.prependedText = range.prependedText;
          }
          if (range.anchor !== undefined) {
            next.anchor = { ...range.anchor };
          }
          return next;
        });
      }
      return entry;
    }),
  };
  if (
    snapshot.mode === 'split' &&
    snapshot.parts !== undefined &&
    snapshot.parts.length > 0
  ) {
    payload.mode = 'split';
    payload.parts = snapshot.parts.map((part) => ({
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      ...(part.pinned === true ? { pinned: true } : {}),
      filePaths: [...part.filePaths],
    }));
  } else if (snapshot.mode === 'standalone') {
    payload.mode = 'standalone';
  }
  if (snapshot.targetPartMaxKB !== undefined) {
    payload.targetPartMaxKB = snapshot.targetPartMaxKB;
  }
  if (snapshot.activePresetName !== undefined) {
    payload.activePresetName = snapshot.activePresetName;
  } else {
    payload.activePresetName = null;
  }
  if (snapshot.activePresetScope !== undefined) {
    payload.activePresetScope = snapshot.activePresetScope;
  } else {
    payload.activePresetScope = null;
  }
  if (snapshot.activePresetFilePath !== undefined) {
    payload.activePresetFilePath = snapshot.activePresetFilePath;
  } else {
    payload.activePresetFilePath = null;
  }
  if (snapshot.outputFormat !== undefined) {
    payload.outputFormat = snapshot.outputFormat;
  }
  if (snapshot.taskTemplateId !== undefined) {
    payload.taskTemplateId = snapshot.taskTemplateId;
  }
  if (snapshot.taskCustomText !== undefined) {
    payload.taskCustomText = snapshot.taskCustomText;
  }
  if (snapshot.scrubReplacements !== undefined) {
    payload.scrubReplacements = { ...snapshot.scrubReplacements };
  } else {
    payload.scrubReplacements = null;
  }
  payload.gitDiffBaseRef = snapshot.gitDiffBaseRef ?? null;
  return payload;
}

function sessionFileToBundleRequest(file: SessionSyncFile): BundleFileRequest {
  const request: BundleFileRequest = {
    workspaceRelPath: file.workspaceRelPath,
    mode: file.mode,
    description: file.description,
    prependedFileText: file.prependedFileText,
    ranges: file.ranges?.map((range) => ({
      spec: range.spec,
      ...(range.prependedText !== undefined
        ? { prependedText: range.prependedText }
        : {}),
      ...(range.anchor !== undefined ? { anchor: { ...range.anchor } } : {}),
    })),
    sizeWarningAck: file.sizeWarningAck,
    gitignoreAck: file.gitignoreAck,
    ...(file.driftAck !== undefined ? { driftAck: file.driftAck } : {}),
  };
  if (file.sensitive !== undefined) {
    request.sensitive = file.sensitive;
  }
  return request;
}

function normalizeSyncParts(
  rawParts: readonly SessionSyncPart[],
  files: readonly SessionSyncFile[],
): SessionSyncPart[] {
  return reconcilePartFilePaths(
    rawParts.map((part) => ({
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined && part.preamble.trim() !== ''
        ? { preamble: part.preamble }
        : {}),
      ...(part.pinned === true ? { pinned: true } : {}),
      filePaths: part.filePaths,
    })),
    files.map((file) => file.workspaceRelPath),
  );
}

function isWorkspaceFs(
  access: BundleWorkspaceAccess,
): access is BundleWorkspaceAccess & WorkspaceFs {
  const candidate = access as Partial<WorkspaceFs>;
  return (
    typeof candidate.readDirectory === 'function' &&
    typeof candidate.readText === 'function'
  );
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
