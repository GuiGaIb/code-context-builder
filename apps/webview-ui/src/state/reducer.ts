import { DEFAULT_CONFIG, limitsFromConfig } from '@ccb/core/config';
import { matchSensitiveFile } from '@ccb/core/globResolver';
import { normalizePartMaxKB } from '@ccb/core/guards';
import { reconcilePartFilePaths } from '@ccb/core/partPaths';
import { BYTES_PER_KB, normalizeTrimmedText } from '@ccb/core/fileInspector';
import { applyWorkspaceTreePatch } from '@ccb/core/workspaceTreePatch';
import {
  alignDiffDisplay,
  acknowledgeDriftWarning,
  annotateRangeDrift,
  acknowledgeGitignore,
  acknowledgeSizeWarning,
  applyMetadata,
  createDraft,
  relinkAllDrifted,
  relinkDriftedRange,
  setContent,
  setDescription,
  setDiffBase,
  setMode,
  setOutlineText,
  setPrependedFileText,
  setRangeRows,
  setSensitive,
  suppressWarnings,
  syncSizeAck,
  useSkipMessage,
  resetSensitiveDescription,
  createRangeRow,
  clearContentReadError,
  clearReadError,
  joinRangeNotes,
  mergeAdjacentRangeRows,
  modeAllowed,
  type FileDraft,
  type FileFacts,
  type InspectorSort,
  type RangeRow,
} from '@ccb/core/outputState';
import {
  autoPackFilesIntoParts,
  DEFAULT_PART_MAX_KB,
  type AutoPackStrategy,
} from '@ccb/core/partAutoPacker';
import { isGitInternalPath, toWorkspaceRelative } from '@ccb/core/paths';
import { canonicalRangeSpec } from '@ccb/core/rangeParser';
import {
  filesIncludedByFolderCheck,
  folderCheckState,
} from '@ccb/core/treeSelection';
import {
  ancestorDirectories,
  expandAllDirectories,
  findTreeNode,
  isInsideCustomRoot,
  projectVisibleRows,
  selectAllVisible,
} from '@ccb/core/visibleTree';
import {
  resolveTaskInstructions,
  type BuiltInTaskTemplateId,
} from '@ccb/core/taskTemplates';
import type { PathAliasScope } from '@ccb/core/tsconfigAliases';
import type { LimitLevel, OutputFormat, OutputMode } from '@ccb/core/types';
import type {
  ContextPreset,
  CuratedEntry,
  CuratedSelectionPayload,
  ExtensionConfig,
  HostToWebviewMessage,
  KnowledgeBaseSummary,
  PresetMode,
  PresetScope,
  SavedPresetFile,
  SavedPresetRange,
  SessionTelemetry,
  WorkspaceScopeOption,
  WorkspaceTreeNode,
} from '@ccb/core/protocol';

export interface DraftPart {
  id: string;
  title: string;
  preamble: string;
  /** When true, Auto-Pack keeps this part and its files instead of repacking them. */
  pinned?: boolean;
  filePaths: string[];
}

export interface TrackedFile {
  draft: FileDraft;
  epoch: number;
  metaEpoch: number;
  contentEpoch: number;
}

export interface BuilderState {
  booted: boolean;
  config: ExtensionConfig;
  tree: WorkspaceTreeNode;
  customRoot: string;
  documentTitle: string;
  titleEdited: boolean;
  documentPreamble: string;
  preambleEdited: boolean;
  taskTemplateId: BuiltInTaskTemplateId;
  taskCustomText: string;
  /** Session-level scrub override. Undefined inherits `config.scrubReplacements`. */
  scrubReplacements?: Record<string, string>;
  presets: ContextPreset[];
  files: TrackedFile[];
  expanded: string[];
  filter: string;
  rightTab: 'configure' | 'preview';
  issuesOnly: boolean;
  focusedPath?: string;
  /** Bumps on every tree focus, including a re-click of the already focused file. */
  focusSeq: number;
  totalSizeAck: boolean;
  copied: boolean;
  saved: boolean;
  /** True while the loopback MCP server is listening. The token stays on the host. */
  mcpActive: boolean;
  /** Comparison ref for diff mode. Omitted means uncommitted changes against HEAD. */
  gitDiffBaseRef?: string;
  /** Preset paths that are missing or outside the active root. They are not rendered. */
  missingPresetPaths: string[];
  hostError?: string;
  toast?: string;
  narrowTab: 'tree' | 'inspector';
  /** Next epoch assigned to a newly tracked file. Avoids reusing an epoch the host already answered. */
  nextEpoch: number;
  /** Empty string clears the status-bar preset name on the next sync. */
  activePresetName?: string;
  /** Scope of the applied preset. Needed to overwrite it without asking again. */
  activePresetScope?: PresetScope;
  /** Shared `*.ctx.yaml` path when the active preset name is not unique. */
  activePresetFilePath?: string;
  /** Runtime owner of the applied shared preset in unified multi-root mode. */
  activePresetOwnerFolderKey?: string;
  /** `null` clears a session format override. Omitted until a preset sets one. */
  outputFormat?: OutputFormat | null;
  /** Configure-tab card order. The generated document always stays in tree order. */
  inspectorSort: InspectorSort;
  /** False when the host reports that this folder is not a Git repository. */
  gitAvailable: boolean;
  /** Document stats mirrored to the native status bar. */
  telemetry?: SessionTelemetry;
  /** Standalone or split multi-part preset workspace mode. */
  presetMode: PresetMode;
  /** Logical slices when `presetMode === 'split'`. File assignment is 1:1 with `files`. */
  parts: DraftPart[];
  /** Currently focused split part id. */
  activePartId: string;
  /** Soft per-part budget in KB for split mode and Auto-Pack. */
  targetPartMaxKB: number;
  /** Empty unless two or more workspace folders are open. */
  workspaceScopes: WorkspaceScopeOption[];
  /** `'all'` or a single folder key. */
  activeWorkspaceScopeId: string;
  /** tsconfig/jsconfig path aliases for feature auto-pack. */
  pathAliasScopes: readonly PathAliasScope[];
  /** False when Knowledge Bases are unavailable (multi-root workspaces). */
  kbSupported: boolean;
  /** Discovered Knowledge Bases for the active single-folder workspace. */
  knowledgeBases: KnowledgeBaseSummary[];
}

export type BuilderAction =
  | { type: 'host'; message: HostToWebviewMessage }
  | { type: 'set-title'; title: string }
  | { type: 'set-preamble'; preamble: string }
  | { type: 'set-task-template'; templateId: BuiltInTaskTemplateId }
  | { type: 'set-task-custom-text'; text: string }
  | {
      type: 'set-scrub-replacements';
      replacements: Record<string, string> | undefined;
    }
  | { type: 'apply-preset'; preset: ContextPreset }
  | { type: 'set-filter'; filter: string }
  | { type: 'set-right-tab'; tab: 'configure' | 'preview' }
  | { type: 'set-issues-only'; value: boolean }
  | { type: 'set-narrow-tab'; tab: 'tree' | 'inspector' }
  | { type: 'toggle-expand'; path: string }
  | { type: 'expand-all' }
  | { type: 'collapse-all' }
  | { type: 'select-visible' }
  | { type: 'clear-selection' }
  | { type: 'toggle-file'; path: string }
  | { type: 'toggle-folder'; path: string }
  | { type: 'focus'; path: string }
  | { type: 'uncheck'; path: string }
  | { type: 'set-output-format'; format: OutputFormat }
  | { type: 'set-inspector-sort'; sort: InspectorSort }
  | { type: 'set-selected-diff' }
  | { type: 'set-mode'; path: string; mode: OutputMode }
  | { type: 'set-sensitive'; path: string; sensitive: boolean }
  | { type: 'set-description'; path: string; description: string }
  | { type: 'set-prepended'; path: string; text: string }
  | { type: 'set-range-rows'; path: string; rows: RangeRow[] }
  | { type: 'merge-ranges'; path: string }
  | { type: 'relink-drifted-range'; path: string; rowId: string }
  | { type: 'set-telemetry'; telemetry: SessionTelemetry }
  | { type: 'relink-all-drifted' }
  | { type: 'ack-size'; path: string }
  | { type: 'ack-gitignore'; path: string }
  | { type: 'ack-drift'; path: string }
  | { type: 'skip-message'; path: string }
  | { type: 'reset-sensitive'; path: string }
  | { type: 'suppress-all'; totalLevel: LimitLevel }
  | { type: 'set-total-ack'; value: boolean }
  | { type: 'set-preset-mode'; mode: PresetMode }
  | { type: 'set-active-part'; partId: string }
  | { type: 'set-target-part-max-kb'; value: number }
  | { type: 'add-part' }
  | { type: 'update-part'; partId: string; title?: string; preamble?: string }
  | { type: 'delete-part'; partId: string }
  | { type: 'move-file-to-part'; path: string; targetPartId: string }
  | { type: 'toggle-pin-part'; partId: string }
  | { type: 'auto-pack-parts'; strategy?: AutoPackStrategy }
  | { type: 'dismiss-error' }
  | { type: 'dismiss-toast' }
  | { type: 'clear-copied' }
  | { type: 'clear-saved' }
  | { type: 'clear-missing-presets' }
  | {
      type: 'APPLY_KB_DESCRIPTIONS';
      entries: readonly { workspaceRelPath: string; description: string }[];
      addUnselected: boolean;
    };

const EMPTY_TREE: WorkspaceTreeNode = {
  name: '',
  workspaceRelPath: '',
  kind: 'directory',
  ignored: false,
  children: [],
};

export const initialState: BuilderState = {
  booted: false,
  config: DEFAULT_CONFIG,
  tree: EMPTY_TREE,
  customRoot: '',
  documentTitle: DEFAULT_CONFIG.documentTitle,
  titleEdited: false,
  documentPreamble: '',
  preambleEdited: false,
  taskTemplateId: 'none',
  taskCustomText: '',
  presets: [],
  files: [],
  expanded: [],
  filter: '',
  rightTab: 'configure',
  issuesOnly: false,
  focusSeq: 0,
  totalSizeAck: false,
  copied: false,
  saved: false,
  mcpActive: false,
  missingPresetPaths: [],
  narrowTab: 'tree',
  nextEpoch: 1,
  inspectorSort: 'tree',
  gitAvailable: true,
  presetMode: 'standalone',
  parts: [],
  activePartId: '',
  targetPartMaxKB: DEFAULT_PART_MAX_KB,
  workspaceScopes: [],
  activeWorkspaceScopeId: 'all',
  pathAliasScopes: [],
  kbSupported: true,
  knowledgeBases: [],
};

export function reducer(
  state: BuilderState,
  action: BuilderAction,
): BuilderState {
  switch (action.type) {
    case 'host':
      return reduceHost(state, action.message);
    case 'set-title':
      return { ...state, documentTitle: action.title, titleEdited: true };
    case 'set-preamble':
      return {
        ...state,
        documentPreamble: action.preamble,
        preambleEdited: true,
      };
    case 'set-task-template':
      return {
        ...state,
        taskTemplateId: action.templateId,
        taskCustomText:
          action.templateId === 'custom' ? state.taskCustomText : '',
      };
    case 'set-task-custom-text':
      return { ...state, taskCustomText: action.text };
    case 'set-scrub-replacements':
      return { ...state, scrubReplacements: action.replacements };
    case 'apply-preset':
      return applyPreset(state, action.preset);
    case 'set-filter':
      return { ...state, filter: action.filter };
    case 'set-right-tab':
      return { ...state, rightTab: action.tab };
    case 'set-issues-only':
      return { ...state, issuesOnly: action.value };
    case 'set-narrow-tab':
      return { ...state, narrowTab: action.tab };
    case 'toggle-expand':
      return {
        ...state,
        expanded: state.expanded.includes(action.path)
          ? state.expanded.filter((path) => path !== action.path)
          : [...state.expanded, action.path],
      };
    case 'expand-all':
      return {
        ...state,
        expanded: expandAllDirectories(state.tree, state.customRoot),
      };
    case 'collapse-all':
      return { ...state, expanded: [] };
    case 'select-visible':
      return selectVisible(state);
    case 'clear-selection':
      return syncPartsWithFiles({
        ...state,
        files: [],
        focusedPath: undefined,
        missingPresetPaths: [],
        activePresetName: '',
        activePresetScope: undefined,
        activePresetFilePath: undefined,
        activePresetOwnerFolderKey: undefined,
        gitDiffBaseRef: undefined,
        taskTemplateId: 'none',
        taskCustomText: '',
        scrubReplacements: undefined,
      });
    case 'set-output-format':
      return { ...state, outputFormat: action.format };
    case 'set-inspector-sort':
      return { ...state, inspectorSort: action.sort };
    case 'set-selected-diff':
      return {
        ...state,
        files: state.files.map((file) =>
          modeAllowed(file.draft, 'diff', state.gitAvailable)
            ? {
                ...file,
                draft: syncSizeAck(
                  setMode(
                    file.draft,
                    'diff',
                    state.customRoot,
                    state.gitAvailable,
                  ),
                  limitsFromConfig(state.config),
                ),
              }
            : file,
        ),
      };
    case 'clear-missing-presets':
      return { ...state, missingPresetPaths: [] };
    case 'toggle-file':
      return toggleFile(state, action.path);
    case 'toggle-folder':
      return toggleFolder(state, action.path);
    case 'focus': {
      const ownerId = ownerPartId(state, action.path);
      return {
        ...state,
        focusedPath: action.path,
        focusSeq: state.focusSeq + 1,
        rightTab: 'configure',
        narrowTab: 'inspector',
        ...(ownerId !== undefined ? { activePartId: ownerId } : {}),
      };
    }
    case 'uncheck':
      return removePaths(state, new Set([action.path]));
    case 'set-mode':
      return mapDraft(state, action.path, (draft) =>
        setMode(draft, action.mode, state.customRoot, state.gitAvailable),
      );
    case 'set-sensitive':
      return mapDraft(state, action.path, (draft) =>
        setSensitive(draft, action.sensitive),
      );
    case 'set-description':
      return mapDraft(state, action.path, (draft) =>
        setDescription(draft, action.description),
      );
    case 'set-prepended':
      return mapDraft(state, action.path, (draft) =>
        setPrependedFileText(draft, action.text),
      );
    case 'set-range-rows':
      return mapDraft(state, action.path, (draft) =>
        setRangeRows(draft, action.rows),
      );
    case 'merge-ranges':
      return mapDraft(state, action.path, (draft) => mergeDraftRanges(draft));
    case 'relink-drifted-range':
      return mapDraft(state, action.path, (draft) =>
        relinkDriftedRange(draft, action.rowId),
      );
    case 'set-telemetry':
      return sameTelemetry(state.telemetry, action.telemetry)
        ? state
        : { ...state, telemetry: action.telemetry };
    case 'relink-all-drifted':
      return {
        ...state,
        files: state.files.map((file) => ({
          ...file,
          draft: syncSizeAck(
            relinkAllDrifted(file.draft),
            limitsFromConfig(state.config),
          ),
        })),
      };
    case 'ack-size':
      return mapDraft(state, action.path, (draft) =>
        acknowledgeSizeWarning(draft, limitsFromConfig(state.config)),
      );
    case 'ack-gitignore':
      return mapDraft(state, action.path, (draft) =>
        acknowledgeGitignore(draft),
      );
    case 'ack-drift':
      return mapDraft(state, action.path, (draft) =>
        acknowledgeDriftWarning(draft),
      );
    case 'skip-message':
      return mapDraft(state, action.path, (draft) =>
        useSkipMessage(draft, limitsFromConfig(state.config)),
      );
    case 'reset-sensitive':
      return mapDraft(state, action.path, (draft) =>
        resetSensitiveDescription(draft),
      );
    case 'suppress-all':
      return suppressAll(state, action.totalLevel);
    case 'set-total-ack':
      return { ...state, totalSizeAck: action.value };
    case 'set-preset-mode':
      return setPresetMode(state, action.mode);
    case 'set-active-part':
      return setActivePart(state, action.partId);
    case 'set-target-part-max-kb': {
      const rounded = normalizePartMaxKB(action.value);
      return rounded === undefined
        ? state
        : { ...state, targetPartMaxKB: rounded };
    }
    case 'add-part':
      return addPart(state);
    case 'update-part':
      return updatePart(state, action.partId, action.title, action.preamble);
    case 'delete-part':
      return deletePart(state, action.partId);
    case 'move-file-to-part':
      return moveFileToPart(state, action.path, action.targetPartId);
    case 'toggle-pin-part':
      return togglePinPart(state, action.partId);
    case 'auto-pack-parts':
      return autoPackParts(state, action.strategy);
    case 'dismiss-error':
      return { ...state, hostError: undefined };
    case 'dismiss-toast':
      return { ...state, toast: undefined };
    case 'clear-copied':
      return { ...state, copied: false };
    case 'clear-saved':
      return { ...state, saved: false };
    case 'APPLY_KB_DESCRIPTIONS':
      return applyKbDescriptions(state, action.entries, action.addUnselected);
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

function reduceHost(
  state: BuilderState,
  message: HostToWebviewMessage,
): BuilderState {
  switch (message.type) {
    case 'INIT_STATE':
      return applyInit(state, message);
    case 'CONFIG_UPDATED':
      return applyConfig(state, message.config);
    case 'FS_UPDATED':
      return applyFs(
        state,
        message.workspaceTree ??
          (message.treePatch !== undefined
            ? applyWorkspaceTreePatch(state.tree, message.treePatch)
            : state.tree),
        message.changes.deleted,
        message.changes.changed,
        message.pathAliasScopes,
      );
    case 'CUSTOM_ROOT_UPDATED':
      return applyRoot(state, message.customRoot);
    case 'FILE_DATA_RESULT':
      return applyFacts(state, message.payload);
    case 'FILE_SLICE_RESULT':
      return applySliceResult(state, message);
    case 'FILE_SLICE_RESULTS':
      return applySliceResults(state, message.items);
    case 'FILE_DIFF_BASE_RESULTS':
      return applyDiffBaseResults(state, message.items);
    case 'FILE_OUTLINE_RESULTS':
      return applyOutlineResults(state, message.items);
    case 'COPY_SUCCESS':
      return { ...state, copied: true };
    case 'SAVE_SUCCESS':
      return { ...state, saved: true };
    case 'HOST_ERROR':
      return applyHostError(state, message);
    case 'ADD_SELECTED_PATHS':
      return applySelectedPaths(state, message);
    case 'UPSERT_FILE_RANGES':
      return applyUpsertRanges(state, message);
    case 'PRESETS_UPDATED':
      return presetsUpdated(state, message.presets);
    case 'TOAST_INFO':
      return { ...state, toast: message.message };
    case 'APPLY_CURATED_SELECTION':
      return applyCuratedSelection(state, message.payload);
    case 'MCP_STATUS':
      return { ...state, mcpActive: message.active };
    case 'FOCUS_ISSUES':
      return {
        ...state,
        issuesOnly: true,
        rightTab: 'configure',
        narrowTab: 'inspector',
      };
    case 'SESSION_META':
      return applySessionMeta(state, message);
    case 'KNOWLEDGE_BASES_UPDATED':
      return {
        ...state,
        kbSupported: message.kbSupported,
        knowledgeBases: message.knowledgeBases,
      };
    case 'PRESET_OVERWRITTEN':
      return { ...state, missingPresetPaths: [] };
    case 'GIT_STATE_CHANGED':
      return applyGitStateChanged(state);
    default: {
      const unreachable: never = message;
      return unreachable;
    }
  }
}

function applySessionMeta(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'SESSION_META' }>,
): BuilderState {
  const nextGitAvailable =
    message.gitAvailable !== undefined
      ? message.gitAvailable
      : state.gitAvailable;
  const limits = limitsFromConfig(state.config);
  const files =
    message.gitAvailable === false
      ? state.files.map((file) =>
          file.draft.mode === 'diff'
            ? {
                ...file,
                draft: syncSizeAck(
                  applyRequestedMode(
                    file.draft,
                    'diff',
                    state.customRoot,
                    false,
                  ),
                  limits,
                ),
              }
            : file,
        )
      : state.files;
  return {
    ...state,
    files,
    gitAvailable: nextGitAvailable,
    ...(message.activePresetName !== undefined
      ? { activePresetName: message.activePresetName }
      : {}),
    ...(message.activePresetScope !== undefined
      ? {
          activePresetScope:
            message.activePresetScope === null
              ? undefined
              : message.activePresetScope,
        }
      : {}),
    ...(message.activePresetFilePath !== undefined
      ? {
          activePresetFilePath:
            message.activePresetFilePath === null
              ? undefined
              : message.activePresetFilePath,
        }
      : {}),
    ...(message.outputFormat !== undefined
      ? { outputFormat: message.outputFormat }
      : {}),
    ...(message.workspaceScopes !== undefined
      ? { workspaceScopes: message.workspaceScopes }
      : {}),
    ...(message.activeWorkspaceScopeId !== undefined
      ? { activeWorkspaceScopeId: message.activeWorkspaceScopeId }
      : {}),
    ...(message.kbSupported !== undefined
      ? { kbSupported: message.kbSupported }
      : {}),
    ...(message.knowledgeBases !== undefined
      ? { knowledgeBases: message.knowledgeBases }
      : {}),
  };
}

function applyHostError(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'HOST_ERROR' }>,
): BuilderState {
  if (message.workspaceRelPath === undefined) {
    return { ...state, hostError: message.message };
  }
  const path = message.workspaceRelPath;
  const target = state.files.find(
    (file) => file.draft.workspaceRelPath === path,
  );
  if (
    target === undefined ||
    (message.epoch !== undefined && message.epoch !== target.epoch)
  ) {
    return state;
  }
  return {
    ...state,
    hostError: message.message,
    files: state.files.map((file) =>
      file.draft.workspaceRelPath === path
        ? { ...file, draft: { ...file.draft, readError: message.message } }
        : file,
    ),
  };
}

function applyInit(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'INIT_STATE' }>,
): BuilderState {
  const files = message.initialSelectedPaths.map((path) =>
    trackNew(path, message.workspaceTree, state.nextEpoch),
  );
  const focused = files[0]?.draft.workspaceRelPath;
  const resetSession = state.booted || message.initialSelectedPaths.length > 0;
  return syncPartsWithFiles({
    ...state,
    booted: true,
    config: message.config,
    tree: message.workspaceTree,
    customRoot: message.customRoot,
    documentTitle:
      resetSession || !state.titleEdited
        ? message.config.documentTitle
        : state.documentTitle,
    titleEdited: resetSession ? false : state.titleEdited,
    documentPreamble:
      resetSession || !state.preambleEdited ? '' : state.documentPreamble,
    preambleEdited: resetSession ? false : state.preambleEdited,
    presets: message.presets,
    files,
    expanded: union(
      state.expanded,
      message.initialSelectedPaths.flatMap((path) => ancestorDirectories(path)),
    ),
    focusedPath: focused,
    nextEpoch: state.nextEpoch + 1,
    totalSizeAck: false,
    copied: false,
    saved: false,
    hostError: undefined,
    missingPresetPaths: [],
    gitAvailable: message.gitAvailable !== false,
    workspaceScopes: message.workspaceScopes ?? [],
    activeWorkspaceScopeId: message.activeWorkspaceScopeId ?? 'all',
    pathAliasScopes: message.pathAliasScopes ?? state.pathAliasScopes,
    kbSupported: message.kbSupported !== false,
    knowledgeBases: message.knowledgeBases ?? [],
    ...(resetSession
      ? {
          presetMode: 'standalone' as const,
          parts: [],
          activePartId: '',
          activePresetName: undefined,
          activePresetScope: undefined,
          activePresetFilePath: undefined,
          activePresetOwnerFolderKey: undefined,
          gitDiffBaseRef: undefined,
          outputFormat: undefined,
          taskTemplateId: 'none' as const,
          taskCustomText: '',
          scrubReplacements: undefined,
        }
      : {}),
  });
}

/**
 * Replace the current context with a saved preset.
 * A missing custom root falls back to the workspace root. Files that are gone
 * from the tree are skipped. Metadata and content load again through a new epoch.
 */
function applyPreset(state: BuilderState, preset: ContextPreset): BuilderState {
  const requestedRoot = toWorkspaceRelative(preset.customRoot) ?? '';
  const customRoot = resolvedPresetRoot(state.tree, preset.customRoot);
  const missingRoot =
    requestedRoot !== '' && customRoot !== requestedRoot
      ? preset.customRoot
      : undefined;

  const files: TrackedFile[] = [];
  const missingPresetPaths: string[] = [];
  const seen = new Set<string>();
  const parts: DraftPart[] = [];
  const isSplit =
    preset.mode === 'split' &&
    preset.parts !== undefined &&
    preset.parts.length > 0;

  if (isSplit && preset.parts !== undefined) {
    for (const part of preset.parts) {
      const filePaths: string[] = [];
      for (const entry of part.files) {
        const path = takePresetFile(
          state,
          entry,
          customRoot,
          seen,
          files,
          missingPresetPaths,
        );
        if (path !== undefined) {
          filePaths.push(path);
        }
      }
      parts.push({
        id: part.id,
        title: part.title,
        preamble: normalizeTrimmedText(part.preamble),
        ...(part.pinned ? { pinned: true } : {}),
        filePaths,
      });
    }
  } else {
    for (const entry of preset.files) {
      takePresetFile(state, entry, customRoot, seen, files, missingPresetPaths);
    }
  }

  const focused = files[0]?.draft.workspaceRelPath;
  const preamble = normalizeTrimmedText(preset.documentPreamble);
  return {
    ...state,
    customRoot,
    documentTitle: preset.documentTitle,
    titleEdited: true,
    documentPreamble: preamble,
    preambleEdited: true,
    taskTemplateId: preset.taskTemplateId ?? 'none',
    taskCustomText: preset.taskCustomText ?? '',
    scrubReplacements: preset.scrubReplacements
      ? { ...preset.scrubReplacements }
      : undefined,
    files,
    presetMode: isSplit ? 'split' : 'standalone',
    parts: isSplit ? parts : [],
    activePartId: isSplit ? (parts[0]?.id ?? '') : '',
    targetPartMaxKB:
      preset.targetPartMaxKB !== undefined
        ? (normalizePartMaxKB(preset.targetPartMaxKB) ?? state.targetPartMaxKB)
        : state.targetPartMaxKB,
    missingPresetPaths,
    expanded: union(
      state.expanded,
      files.flatMap((file) => ancestorDirectories(file.draft.workspaceRelPath)),
    ),
    focusedPath: focused,
    rightTab: focused === undefined ? state.rightTab : 'configure',
    narrowTab: focused === undefined ? state.narrowTab : 'inspector',
    totalSizeAck: false,
    nextEpoch: state.nextEpoch + 1,
    toast: presetLoadToast(preset.name, missingRoot, missingPresetPaths),
    activePresetName: preset.name,
    activePresetScope: preset.scope,
    activePresetFilePath:
      preset.scope === 'shared' ? preset.filePath : undefined,
    activePresetOwnerFolderKey: preset.ownerFolderKey,
    outputFormat: preset.outputFormat ?? null,
    gitDiffBaseRef: undefined,
  };
}

function applyCuratedSelection(
  state: BuilderState,
  payload: CuratedSelectionPayload,
): BuilderState {
  const rootProvided = payload.customRoot !== undefined;
  const requestedRoot = rootProvided
    ? (toWorkspaceRelative(payload.customRoot ?? '') ?? '')
    : state.customRoot;
  const customRoot = rootProvided
    ? resolvedPresetRoot(state.tree, payload.customRoot ?? '')
    : state.customRoot;
  const missingRoot =
    rootProvided && requestedRoot !== '' && customRoot !== requestedRoot
      ? payload.customRoot
      : undefined;

  const files: TrackedFile[] =
    payload.action === 'replace'
      ? []
      : state.files.filter((file) =>
          isInsideCustomRoot(file.draft.workspaceRelPath, customRoot),
        );
  const indexByPath = new Map(
    files.map((file, index) => [file.draft.workspaceRelPath, index]),
  );
  let skipped = 0;

  for (const entry of payload.entries) {
    const saved = curatedToSaved(entry);
    if (saved === undefined) {
      skipped += 1;
      continue;
    }
    const node = findTreeNode(state.tree, saved.workspaceRelPath);
    if (
      node === undefined ||
      node.kind !== 'file' ||
      !isInsideCustomRoot(saved.workspaceRelPath, customRoot)
    ) {
      skipped += 1;
      continue;
    }
    const existing = indexByPath.get(saved.workspaceRelPath);
    if (existing === undefined) {
      indexByPath.set(saved.workspaceRelPath, files.length);
      files.push({
        draft: syncSizeAck(
          draftFromPreset(
            saved,
            saved.workspaceRelPath,
            node.ignored,
            true,
            customRoot,
            state.gitAvailable,
          ),
          limitsFromConfig(state.config),
        ),
        epoch: state.nextEpoch,
        metaEpoch: -1,
        contentEpoch: -1,
      });
      continue;
    }
    const current = files[existing];
    if (current === undefined) {
      continue;
    }
    files[existing] = {
      ...current,
      epoch: state.nextEpoch,
      metaEpoch: -1,
      contentEpoch: -1,
      draft: clearReadError(
        syncSizeAck(
          mergeCuratedDraft(
            current.draft,
            entry,
            customRoot,
            state.gitAvailable,
          ),
          limitsFromConfig(state.config),
        ),
      ),
    };
  }

  const focused = files[0]?.draft.workspaceRelPath;
  const titleProvided = payload.documentTitle !== undefined;
  const preambleProvided = payload.documentPreamble !== undefined;
  const incomingParts = payload.parts;
  let hydratedParts: DraftPart[] | undefined;
  if (
    payload.mode === 'split' &&
    incomingParts !== undefined &&
    incomingParts.length > 0
  ) {
    hydratedParts = incomingParts.map((part) => ({
      id: part.id,
      title: part.title,
      preamble: normalizeTrimmedText(part.preamble),
      ...(part.pinned ? { pinned: true } : {}),
      filePaths: [...part.filePaths],
    }));
  } else if (payload.mode === 'standalone') {
    hydratedParts = [];
  }
  const splitPayload = payload.mode === 'split' && hydratedParts !== undefined;
  const built: BuilderState = {
    ...state,
    customRoot,
    documentTitle: titleProvided
      ? (payload.documentTitle ?? state.documentTitle)
      : state.documentTitle,
    titleEdited: titleProvided ? true : state.titleEdited,
    documentPreamble: preambleProvided
      ? normalizeTrimmedText(payload.documentPreamble)
      : state.documentPreamble,
    preambleEdited: preambleProvided ? true : state.preambleEdited,
    ...(payload.taskTemplateId !== undefined
      ? { taskTemplateId: payload.taskTemplateId }
      : {}),
    ...(payload.taskCustomText !== undefined
      ? { taskCustomText: payload.taskCustomText }
      : {}),
    ...(payload.scrubReplacements !== undefined
      ? {
          scrubReplacements:
            payload.scrubReplacements === null
              ? undefined
              : { ...payload.scrubReplacements },
        }
      : {}),
    files,
    ...(splitPayload && hydratedParts !== undefined
      ? {
          presetMode: 'split' as const,
          parts: hydratedParts,
          activePartId: hydratedParts[0]?.id ?? '',
        }
      : payload.mode === 'standalone'
        ? {
            presetMode: 'standalone' as const,
            parts: [],
            activePartId: '',
          }
        : {}),
    ...(payload.targetPartMaxKB !== undefined
      ? {
          targetPartMaxKB:
            normalizePartMaxKB(payload.targetPartMaxKB) ??
            state.targetPartMaxKB,
        }
      : {}),
    expanded: union(
      state.expanded,
      files.flatMap((file) => ancestorDirectories(file.draft.workspaceRelPath)),
    ),
    focusedPath: focused,
    rightTab: focused === undefined ? state.rightTab : 'configure',
    narrowTab: focused === undefined ? state.narrowTab : 'inspector',
    totalSizeAck: payload.action === 'replace' ? false : state.totalSizeAck,
    nextEpoch: state.nextEpoch + 1,
    toast: curatedToast(missingRoot, skipped),
    missingPresetPaths:
      payload.action === 'replace' ? [] : state.missingPresetPaths,
    ...(payload.activePresetName !== undefined
      ? {
          activePresetName:
            payload.activePresetName === null ? '' : payload.activePresetName,
          ...(payload.activePresetName === null ||
          payload.activePresetName === ''
            ? { activePresetOwnerFolderKey: undefined }
            : {}),
        }
      : {}),
    ...(payload.activePresetScope !== undefined
      ? {
          activePresetScope:
            payload.activePresetScope === null
              ? undefined
              : payload.activePresetScope,
        }
      : {}),
    ...(payload.activePresetFilePath !== undefined
      ? {
          activePresetFilePath:
            payload.activePresetFilePath === null ||
            payload.activePresetFilePath === ''
              ? undefined
              : payload.activePresetFilePath,
        }
      : {}),
    ...(payload.outputFormat !== undefined
      ? { outputFormat: payload.outputFormat }
      : {}),
  };
  const builtState = syncPartsWithFiles(built);
  if (payload.gitDiffBaseRef === undefined) {
    return builtState;
  }
  return applyGitRef(builtState, payload.gitDiffBaseRef);
}

function curatedToSaved(entry: CuratedEntry): SavedPresetFile | undefined {
  const path = toWorkspaceRelative(entry.path);
  if (path === undefined || path === '' || isGitInternalPath(path)) {
    return undefined;
  }
  const file: SavedPresetFile = {
    workspaceRelPath: path,
    mode: curatedMode(entry),
  };
  if (entry.sensitive !== undefined) {
    file.sensitive = entry.sensitive;
  }
  if (entry.description !== undefined) {
    file.description = entry.description;
  }
  if (entry.prependedFileText !== undefined && entry.prependedFileText !== '') {
    file.prependedFileText = entry.prependedFileText;
  }
  if (file.mode === 'ranges' && entry.ranges !== undefined) {
    const ranges = entry.ranges.flatMap((range) => {
      const spec = range.spec.trim();
      if (spec === '') {
        return [];
      }
      const next: SavedPresetRange = { spec };
      if (range.prependedText !== undefined && range.prependedText !== '') {
        next.prependedText = range.prependedText;
      }
      if (range.anchor !== undefined) {
        next.anchor = range.anchor;
      }
      return [next];
    });
    if (ranges.length > 0) {
      file.ranges = ranges;
    }
  }
  return file;
}

function curatedMode(entry: CuratedEntry): SavedPresetFile['mode'] {
  if (entry.mode !== undefined) {
    return entry.mode;
  }
  if (
    entry.ranges !== undefined &&
    entry.ranges.some((range) => range.spec.trim() !== '')
  ) {
    return 'ranges';
  }
  if (entry.description !== undefined && entry.description.trim() !== '') {
    return 'description';
  }
  return 'full';
}

function mergeCuratedDraft(
  draft: FileDraft,
  entry: CuratedEntry,
  customRoot: string,
  gitAvailable: boolean,
): FileDraft {
  let next = draft;
  const mode =
    entry.mode ??
    (entry.ranges !== undefined && entry.ranges.length > 0
      ? 'ranges'
      : undefined);
  if (mode !== undefined && mode !== next.mode) {
    next = applyRequestedMode(next, mode, customRoot, gitAvailable);
  }
  if (entry.prependedFileText !== undefined) {
    next = { ...next, prependedFileText: entry.prependedFileText };
  }
  if (entry.description !== undefined) {
    next = { ...next, description: entry.description, descriptionEdited: true };
  }
  if (entry.ranges !== undefined && next.mode === 'ranges') {
    next = {
      ...next,
      modeTouched: true,
      rangeRows: mergeRangeRows(next.rangeRows, entry.ranges),
    };
  }
  return next;
}

function mergeRangeRows(
  current: readonly RangeRow[],
  incoming: readonly { spec: string; prependedText?: string }[],
): RangeRow[] {
  const rows: RangeRow[] = [];
  const bySpec = new Map<string, RangeRow>();
  for (const row of current) {
    const spec = canonicalRangeSpec(row.spec);
    if (spec === '') {
      rows.push({ ...row, spec: '' });
      continue;
    }
    const existing = bySpec.get(spec);
    if (existing !== undefined) {
      existing.prependedText = joinRangeNotes(
        existing.prependedText,
        row.prependedText,
      );
      continue;
    }
    const next = { ...row, spec };
    rows.push(next);
    bySpec.set(spec, next);
  }
  for (const range of incoming) {
    const spec = canonicalRangeSpec(range.spec);
    if (spec === '') {
      continue;
    }
    const found = bySpec.get(spec);
    if (found !== undefined) {
      if (range.prependedText !== undefined) {
        found.prependedText = joinRangeNotes(
          found.prependedText,
          range.prependedText,
        );
      }
      continue;
    }
    const created = createRangeRow(spec, range.prependedText ?? '');
    rows.push(created);
    bySpec.set(spec, created);
  }
  return rows;
}

function curatedToast(
  missingRoot: string | undefined,
  skipped: number,
): string | undefined {
  if (missingRoot === undefined && skipped === 0) {
    return undefined;
  }
  const skippedText =
    skipped > 0 ? ` (skipped ${skipped} ${pathWord(skipped)})` : '';
  if (missingRoot !== undefined) {
    return `Custom root "${missingRoot}" no longer exists. Applied the selection from the workspace root${skippedText}.`;
  }
  const verb = skipped === 1 ? 'is' : 'are';
  const kind = skipped === 1 ? 'a file' : 'files';
  return `Skipped ${skipped} ${pathWord(skipped)} that ${verb} missing, outside the root, or not ${kind}.`;
}

function pathWord(count: number): string {
  return count === 1 ? 'path' : 'paths';
}

function draftFromPreset(
  entry: SavedPresetFile,
  workspaceRelPath: string,
  ignored: boolean,
  allowSensitiveOptOut = false,
  customRoot = '',
  gitAvailable = true,
): FileDraft {
  const draft: FileDraft = {
    ...createDraft(workspaceRelPath, ignored),
    sensitive: entry.sensitive === true,
    sensitiveManual: allowSensitiveOptOut
      ? entry.sensitive !== undefined
      : entry.sensitive === true,
    description: entry.description ?? '',
    descriptionEdited: entry.description !== undefined,
    prependedFileText: entry.prependedFileText ?? '',
    rangeRows:
      entry.mode === 'ranges'
        ? mergeRangeRows(
            (entry.ranges ?? []).map((range) =>
              createRangeRow(
                canonicalRangeSpec(range.spec),
                range.prependedText ?? '',
                range.anchor,
              ),
            ),
            [],
          )
        : [],
  };
  return applyRequestedMode(draft, entry.mode, customRoot, gitAvailable);
}

/** Use `setMode` so a saved diff or range cannot land on a mode the inspector would refuse. */
function applyRequestedMode(
  draft: FileDraft,
  mode: OutputMode,
  customRoot: string,
  gitAvailable: boolean,
): FileDraft {
  const requested = modeAllowed(draft, mode, gitAvailable)
    ? mode
    : fallbackMode(draft, gitAvailable);
  const next = setMode(draft, requested, customRoot, gitAvailable);
  return {
    ...next,
    modeTouched: true,
    rangeRows: next.mode === 'ranges' ? next.rangeRows : [],
  };
}

function fallbackMode(draft: FileDraft, gitAvailable: boolean): OutputMode {
  if (
    !modeAllowed(draft, 'full', gitAvailable) &&
    modeAllowed(draft, 'description', gitAvailable)
  ) {
    return 'description';
  }
  return 'full';
}

/** Directory a preset can activate. A missing directory becomes the workspace root. */
export function resolvedPresetRoot(
  tree: WorkspaceTreeNode,
  customRoot: string,
): string {
  const requested = toWorkspaceRelative(customRoot) ?? '';
  if (requested === '') {
    return '';
  }
  const node = findTreeNode(tree, requested);
  if (node === undefined || node.kind !== 'directory') {
    return '';
  }
  return requested;
}

function takePresetFile(
  state: BuilderState,
  entry: SavedPresetFile,
  customRoot: string,
  seen: Set<string>,
  files: TrackedFile[],
  missingPresetPaths: string[],
): string | undefined {
  const path = toWorkspaceRelative(entry.workspaceRelPath);
  if (path === undefined || path === '' || isGitInternalPath(path)) {
    return undefined;
  }
  if (seen.has(path)) {
    return undefined;
  }
  seen.add(path);
  const node = findTreeNode(state.tree, path);
  if (
    node === undefined ||
    node.kind !== 'file' ||
    !isInsideCustomRoot(path, customRoot)
  ) {
    missingPresetPaths.push(path);
    return undefined;
  }
  files.push({
    draft: syncSizeAck(
      draftFromPreset(
        entry,
        path,
        node.ignored,
        false,
        customRoot,
        state.gitAvailable,
      ),
      limitsFromConfig(state.config),
    ),
    epoch: state.nextEpoch,
    metaEpoch: -1,
    contentEpoch: -1,
  });
  return path;
}

function presetLoadToast(
  name: string,
  missingRoot: string | undefined,
  missing: readonly string[],
): string | undefined {
  if (missingRoot === undefined && missing.length === 0) {
    return undefined;
  }
  const skippedText =
    missing.length > 0
      ? ` (skipped ${missing.length} missing ${missing.length === 1 ? 'file' : 'files'}: ${missing.join(', ')})`
      : '';
  if (missingRoot !== undefined) {
    return `Custom root "${missingRoot}" no longer exists. Loaded preset '${name}' from the workspace root${skippedText}.`;
  }
  return `Loaded preset '${name}'${skippedText}.`;
}

function applyConfig(
  state: BuilderState,
  config: ExtensionConfig,
): BuilderState {
  const turnedOff = state.config.respectGitignore && !config.respectGitignore;
  let nextEpoch = state.nextEpoch;
  const files = state.files.map((file) => {
    const bumped = nextFileEpoch(file.epoch, nextEpoch);
    nextEpoch = bumped.nextEpoch;
    return {
      ...file,
      epoch: bumped.epoch,
      draft: clearReadError(
        turnedOff ? { ...file.draft, gitignoreAck: false } : file.draft,
      ),
    };
  });
  return {
    ...state,
    config,
    documentTitle: state.titleEdited
      ? state.documentTitle
      : config.documentTitle,
    files,
    nextEpoch,
  };
}

function applyFs(
  state: BuilderState,
  tree: WorkspaceTreeNode,
  deleted: readonly string[],
  changed: readonly string[],
  pathAliasScopes: readonly PathAliasScope[] | undefined,
): BuilderState {
  const removed = new Set(deleted);
  const edited = new Set(changed);
  const files: TrackedFile[] = [];
  let nextEpoch = state.nextEpoch;
  for (const file of state.files) {
    const path = file.draft.workspaceRelPath;
    if (removed.has(path)) {
      continue;
    }
    const node = findTreeNode(tree, path);
    if (node === undefined || node.kind !== 'file') {
      continue;
    }
    if (edited.has(path)) {
      const cleared = {
        ...file.draft,
        content: undefined,
        peekContent: undefined,
        outlineText: undefined,
        metadata: undefined,
        rangeSlices: undefined,
        ignoredHint: node.ignored,
      };
      const bumped = nextFileEpoch(file.epoch, nextEpoch);
      nextEpoch = bumped.nextEpoch;
      files.push({
        ...file,
        epoch: bumped.epoch,
        draft: clearReadError(refreshClearedDiff(cleared)),
      });
      continue;
    }
    files.push({
      ...file,
      draft: {
        ...file.draft,
        ignoredHint: node.ignored,
        metadata:
          file.draft.metadata === undefined
            ? undefined
            : { ...file.draft.metadata, ignored: node.ignored },
      },
    });
  }
  return syncPartsWithFiles({
    ...state,
    tree,
    files,
    nextEpoch,
    ...(pathAliasScopes !== undefined ? { pathAliasScopes } : {}),
    focusedPath: files.some(
      (file) => file.draft.workspaceRelPath === state.focusedPath,
    )
      ? state.focusedPath
      : undefined,
  });
}

function applyRoot(state: BuilderState, customRoot: string): BuilderState {
  const kept = state.files.filter((file) =>
    isInsideCustomRoot(file.draft.workspaceRelPath, customRoot),
  );
  const dropped = state.files.length - kept.length;
  return syncPartsWithFiles({
    ...state,
    customRoot,
    files: kept.map((file) => ({
      ...file,
      draft: alignDiffDisplay(file.draft, customRoot),
    })),
    focusedPath: kept.some(
      (file) => file.draft.workspaceRelPath === state.focusedPath,
    )
      ? state.focusedPath
      : undefined,
    toast:
      dropped > 0
        ? `Unselected ${dropped} file${dropped === 1 ? '' : 's'} outside the new root.`
        : state.toast,
  });
}

function applyFacts(
  state: BuilderState,
  payload: Extract<
    HostToWebviewMessage,
    { type: 'FILE_DATA_RESULT' }
  >['payload'],
): BuilderState {
  const byPath = new Map(payload.map((item) => [item.workspaceRelPath, item]));
  return {
    ...state,
    files: state.files.map((file) => {
      const meta = byPath.get(file.draft.workspaceRelPath);
      if (meta === undefined) {
        return file;
      }
      const facts: FileFacts = {
        byteSize: meta.byteSize,
        isBinary: meta.isBinary,
        totalLines: meta.totalLines,
        languageId: meta.languageId,
        ignored: meta.ignored,
      };
      if (meta.linesDeferred === true) {
        facts.linesDeferred = true;
      }
      if (meta.sensitiveMessage !== undefined) {
        facts.sensitiveMessage = meta.sensitiveMessage;
      }
      return {
        ...file,
        metaEpoch: file.epoch,
        draft: syncSizeAck(
          preferFullForSingleLine(applyMetadata(file.draft, facts)),
          limitsFromConfig(state.config),
        ),
      };
    }),
  };
}

function applySliceResult(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'FILE_SLICE_RESULT' }>,
): BuilderState {
  const tracked = state.files.find(
    (entry) => entry.draft.workspaceRelPath === message.workspaceRelPath,
  );
  const byteSize = tracked?.draft.metadata?.byteSize ?? 0;
  const peekText = message.content;
  if (
    message.purpose === 'peek' &&
    peekText !== undefined &&
    tracked !== undefined &&
    byteSize > state.config.fileHardLimitKB * BYTES_PER_KB
  ) {
    return {
      ...state,
      files: state.files.map((entry) => {
        if (entry.draft.workspaceRelPath !== message.workspaceRelPath) {
          return entry;
        }
        let draft = clearContentReadError({
          ...entry.draft,
          peekContent: peekText,
        });
        if (message.totalLines !== undefined && draft.metadata !== undefined) {
          draft = {
            ...draft,
            metadata: {
              ...draft.metadata,
              totalLines: message.totalLines,
              linesDeferred: false,
            },
          };
        }
        return {
          ...entry,
          draft: syncSizeAck(draft, limitsFromConfig(state.config)),
        };
      }),
    };
  }
  return applySliceResults(state, [
    {
      workspaceRelPath: message.workspaceRelPath,
      token: message.token,
      ...(message.content !== undefined ? { content: message.content } : {}),
      ...(message.slices !== undefined ? { slices: message.slices } : {}),
      ...(message.totalLines !== undefined
        ? { totalLines: message.totalLines }
        : {}),
    },
  ]);
}

function applySliceResults(
  state: BuilderState,
  items: Extract<HostToWebviewMessage, { type: 'FILE_SLICE_RESULTS' }>['items'],
): BuilderState {
  const byPath = new Map(items.map((item) => [item.workspaceRelPath, item]));
  return {
    ...state,
    files: state.files.map((file) => {
      const item = byPath.get(file.draft.workspaceRelPath);
      if (item === undefined) {
        return file;
      }
      if (item.error !== undefined) {
        return { ...file, draft: { ...file.draft, readError: item.error } };
      }
      let draft = clearContentReadError(file.draft);
      if (item.totalLines !== undefined && draft.metadata !== undefined) {
        draft = preferFullForSingleLine({
          ...draft,
          metadata: {
            ...draft.metadata,
            totalLines: item.totalLines,
            linesDeferred: false,
          },
        });
      }
      if (item.slices !== undefined) {
        draft = annotateRangeDrift({ ...draft, rangeSlices: item.slices });
      }
      if (item.content !== undefined) {
        draft = {
          ...setContent(draft, item.content, state.customRoot),
          rangeSlices: undefined,
        };
      }
      return {
        ...file,
        contentEpoch:
          item.content !== undefined ? file.epoch : file.contentEpoch,
        draft: syncSizeAck(draft, limitsFromConfig(state.config)),
      };
    }),
  };
}

function applyDiffBaseResults(
  state: BuilderState,
  items: Extract<
    HostToWebviewMessage,
    { type: 'FILE_DIFF_BASE_RESULTS' }
  >['items'],
): BuilderState {
  const expected = state.gitDiffBaseRef ?? 'HEAD';
  const byPath = new Map(items.map((item) => [item.workspaceRelPath, item]));
  return {
    ...state,
    files: state.files.map((file) => {
      const item = byPath.get(file.draft.workspaceRelPath);
      if (item === undefined || file.draft.mode !== 'diff') {
        return file;
      }
      if (item.error !== undefined) {
        return { ...file, draft: { ...file.draft, diffReadError: item.error } };
      }
      if (item.ref !== expected || item.baseText === undefined) {
        return file;
      }
      return {
        ...file,
        draft: syncSizeAck(
          setDiffBase(file.draft, item.baseText, item.ref, state.customRoot),
          limitsFromConfig(state.config),
        ),
      };
    }),
  };
}

function applyOutlineResults(
  state: BuilderState,
  items: Extract<
    HostToWebviewMessage,
    { type: 'FILE_OUTLINE_RESULTS' }
  >['items'],
): BuilderState {
  const byPath = new Map(items.map((item) => [item.workspaceRelPath, item]));
  return {
    ...state,
    files: state.files.map((file) => {
      const item = byPath.get(file.draft.workspaceRelPath);
      if (item === undefined || file.draft.mode !== 'outline') {
        return file;
      }
      if (item.error !== undefined) {
        return {
          ...file,
          draft: { ...file.draft, outlineReadError: item.error },
        };
      }
      if (item.outlineText === undefined) {
        return file;
      }
      return {
        ...file,
        draft: syncSizeAck(
          setOutlineText(file.draft, item.outlineText),
          limitsFromConfig(state.config),
        ),
      };
    }),
  };
}

function applySelectedPaths(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'ADD_SELECTED_PATHS' }>,
): BuilderState {
  const accepted: string[] = [];
  for (const rawPath of message.workspaceRelPaths) {
    if (rawPath === '' || isGitInternalPath(rawPath)) {
      continue;
    }
    const node = findTreeNode(state.tree, rawPath);
    if (node === undefined || node.kind !== 'file') {
      continue;
    }
    if (!isInsideCustomRoot(node.workspaceRelPath, state.customRoot)) {
      continue;
    }
    accepted.push(node.workspaceRelPath);
  }
  const next = applyGitRef(addPaths(state, accepted), message.gitDiffBaseRef);
  if (message.toast === undefined) {
    return next;
  }
  return { ...next, toast: message.toast };
}

function applyGitRef(
  state: BuilderState,
  ref: string | null | undefined,
): BuilderState {
  if (ref === undefined) {
    return state;
  }
  const nextRef = ref === null ? undefined : ref;
  if (nextRef === state.gitDiffBaseRef) {
    return state;
  }
  return {
    ...state,
    ...(nextRef === undefined
      ? { gitDiffBaseRef: undefined }
      : { gitDiffBaseRef: nextRef }),
    files: state.files.map((file) => ({
      ...file,
      draft: clearDiffCache(file.draft, nextRef),
    })),
  };
}

function clearDiffCache(draft: FileDraft, ref: string | undefined): FileDraft {
  const next: FileDraft = clearReadError({ ...draft, diffText: undefined });
  delete next.diffBaseText;
  if (ref === undefined) {
    delete next.diffBaseRef;
  } else {
    next.diffBaseRef = ref;
  }
  return next;
}

/** Drop a cached diff once the working copy is gone, and keep the Git blob for the next read. */
function refreshClearedDiff(draft: FileDraft): FileDraft {
  if (draft.diffText === undefined) {
    return draft;
  }
  const next: FileDraft = { ...draft };
  delete next.diffText;
  return next;
}

function applyGitStateChanged(state: BuilderState): BuilderState {
  if (isPinnedCommitSha(state.gitDiffBaseRef)) {
    return state;
  }
  let nextEpoch = state.nextEpoch;
  const files = state.files.map((file) => {
    const draft = clearMovedDiff(file.draft);
    if (file.draft.mode !== 'diff') {
      return { ...file, draft };
    }
    const bumped = nextFileEpoch(file.epoch, nextEpoch);
    nextEpoch = bumped.nextEpoch;
    return { ...file, draft, epoch: bumped.epoch };
  });
  return { ...state, files, nextEpoch };
}

function nextFileEpoch(
  fileEpoch: number,
  nextEpoch: number,
): { epoch: number; nextEpoch: number } {
  const epoch = Math.max(fileEpoch + 1, nextEpoch);
  return { epoch, nextEpoch: epoch + 1 };
}

function isPinnedCommitSha(ref: string | undefined): boolean {
  return ref !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref);
}

function clearMovedDiff(draft: FileDraft): FileDraft {
  const next: FileDraft = { ...draft };
  delete next.diffText;
  delete next.diffBaseText;
  delete next.diffReadError;
  return next;
}

function presetsUpdated(
  state: BuilderState,
  presets: ContextPreset[],
): BuilderState {
  const name = state.activePresetName?.trim() ?? '';
  const scope = state.activePresetScope;
  const filePath = state.activePresetFilePath;
  const stillThere =
    name !== '' &&
    scope !== undefined &&
    presets.some(
      (preset) =>
        preset.name === name &&
        preset.scope === scope &&
        (filePath === undefined || preset.filePath === filePath) &&
        (state.activePresetOwnerFolderKey === undefined ||
          preset.ownerFolderKey === state.activePresetOwnerFolderKey),
    );
  if (name !== '' && scope !== undefined && !stillThere) {
    return {
      ...state,
      presets,
      activePresetName: '',
      activePresetScope: undefined,
      activePresetFilePath: undefined,
      activePresetOwnerFolderKey: undefined,
    };
  }
  return { ...state, presets };
}

function sameTelemetry(
  current: SessionTelemetry | undefined,
  next: SessionTelemetry,
): boolean {
  if (current === undefined) {
    return false;
  }
  return (
    current.totalDocBytes === next.totalDocBytes &&
    current.estimatedTokens === next.estimatedTokens &&
    current.redactedMatchCount === next.redactedMatchCount &&
    current.hasSoftWarning === next.hasSoftWarning &&
    current.blocker === next.blocker
  );
}

function applyUpsertRanges(
  state: BuilderState,
  message: Extract<HostToWebviewMessage, { type: 'UPSERT_FILE_RANGES' }>,
): BuilderState {
  if (
    message.workspaceRelPath === '' ||
    isGitInternalPath(message.workspaceRelPath)
  ) {
    return {
      ...state,
      toast: `Not a workspace file: ${message.workspaceRelPath}`,
    };
  }
  const node = findTreeNode(state.tree, message.workspaceRelPath);
  if (node === undefined || node.kind !== 'file') {
    return {
      ...state,
      toast: `Not a workspace file: ${message.workspaceRelPath}`,
    };
  }
  const path = node.workspaceRelPath;
  const specs = uniqueSpecs(message.rangeSpecs);
  let next = state;
  let toast: string | undefined;
  if (!isInsideCustomRoot(path, state.customRoot)) {
    next = {
      ...state,
      customRoot: '',
      files: state.files.map((file) => ({
        ...file,
        draft: alignDiffDisplay(file.draft, ''),
      })),
    };
    toast = `Reset custom root to Workspace Root to include ${path}.`;
  }
  const existing = next.files.find(
    (file) => file.draft.workspaceRelPath === path,
  );
  if (existing === undefined) {
    const tracked = trackNew(path, next.tree, next.nextEpoch);
    const draft =
      specs.length === 0
        ? tracked.draft
        : applyRangeUpdate(tracked.draft, specs);
    return withFocus(
      syncPartsWithFiles({
        ...next,
        files: [
          ...next.files,
          {
            ...tracked,
            draft: syncSizeAck(draft, limitsFromConfig(next.config)),
          },
        ],
        nextEpoch: next.nextEpoch + 1,
      }),
      path,
      toast,
    );
  }
  const draft =
    specs.length === 0
      ? existing.draft
      : applyRangeUpdate(existing.draft, specs);
  return withFocus(
    {
      ...next,
      files: next.files.map((file) =>
        file.draft.workspaceRelPath === path
          ? {
              ...file,
              draft: syncSizeAck(draft, limitsFromConfig(next.config)),
            }
          : file,
      ),
    },
    path,
    toast,
  );
}

/**
 * Known one-line files stay in full mode. A deferred line count is not one line yet.
 * Ranges are not valid for those files, so description mode falls back to full as well.
 */
function applyRangeUpdate(
  draft: FileDraft,
  specs: readonly string[],
): FileDraft {
  if (draft.sensitive || draft.metadata?.isBinary) {
    if (draft.mode === 'description') {
      return draft;
    }
    return clearReadError({ ...draft, mode: 'description', modeTouched: true });
  }
  if (isKnownSingleLine(draft)) {
    return clearReadError({
      ...draft,
      mode: 'full',
      modeTouched: true,
      rangeRows: [],
    });
  }
  if (draft.mode === 'ranges') {
    const present = new Set(
      draft.rangeRows.map((row) => canonicalRangeSpec(row.spec)),
    );
    const added = specs.filter(
      (spec) => !present.has(canonicalRangeSpec(spec)),
    );
    if (added.length === 0) {
      return draft;
    }
    return clearReadError({
      ...draft,
      modeTouched: true,
      rangeRows: [
        ...draft.rangeRows,
        ...added.map((spec) => createRangeRow(spec)),
      ],
    });
  }
  return clearReadError({
    ...draft,
    mode: 'ranges',
    modeTouched: true,
    rangeRows: specs.map((spec) => createRangeRow(spec)),
  });
}

function preferFullForSingleLine(draft: FileDraft): FileDraft {
  if (draft.mode !== 'ranges' || !isKnownSingleLine(draft)) {
    return draft;
  }
  return clearReadError({ ...draft, mode: 'full', rangeRows: [] });
}

function isKnownSingleLine(draft: FileDraft): boolean {
  const metadata = draft.metadata;
  if (metadata === undefined) {
    return false;
  }
  if (metadata.linesDeferred === true && metadata.totalLines === 0) {
    return false;
  }
  return metadata.totalLines <= 1;
}

function uniqueSpecs(specs: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    const canonical = canonicalRangeSpec(spec);
    if (canonical === '' || seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    result.push(canonical);
  }
  return result;
}

function ownerPartId(state: BuilderState, path: string): string | undefined {
  if (state.presetMode !== 'split') {
    return undefined;
  }
  return partIdByPath(state.parts).get(path);
}

function partIdByPath(
  parts: readonly { id: string; filePaths: readonly string[] }[],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const part of parts) {
    for (const path of part.filePaths) {
      if (!owners.has(path)) {
        owners.set(path, part.id);
      }
    }
  }
  return owners;
}

function withFocus(
  state: BuilderState,
  path: string,
  toast?: string,
): BuilderState {
  const ownerId = ownerPartId(state, path);
  const next: BuilderState = {
    ...state,
    focusedPath: path,
    rightTab: 'configure',
    narrowTab: 'inspector',
    expanded: union(state.expanded, ancestorDirectories(path)),
    ...(ownerId !== undefined ? { activePartId: ownerId } : {}),
  };
  if (toast !== undefined) {
    next.toast = toast;
  }
  return next;
}

function selectVisible(state: BuilderState): BuilderState {
  const rows = projectVisibleRows(
    state.tree,
    state.customRoot,
    new Set(state.expanded),
    state.filter,
  );
  return addPaths(state, selectAllVisible(rows));
}

function applyKbDescriptions(
  state: BuilderState,
  entries: readonly { workspaceRelPath: string; description: string }[],
  addUnselected: boolean,
): BuilderState {
  const draftByPath = new Map(
    state.files.map((file) => [file.draft.workspaceRelPath, file.draft]),
  );
  const overlay = new Map<string, string>();
  const toAdd: string[] = [];

  for (const entry of entries) {
    const path = entry.workspaceRelPath;
    const description = entry.description.trim();
    if (path === '' || description === '') {
      continue;
    }
    const existingDraft = draftByPath.get(path);
    if (existingDraft !== undefined) {
      if (
        existingDraft.sensitive ||
        matchSensitiveFile(path, state.config.sensitiveFiles) !== undefined
      ) {
        continue;
      }
      overlay.set(path, description);
      continue;
    }
    if (!addUnselected) {
      continue;
    }
    const node = findTreeNode(state.tree, path);
    if (
      node === undefined ||
      node.kind !== 'file' ||
      !isInsideCustomRoot(node.workspaceRelPath, state.customRoot) ||
      matchSensitiveFile(node.workspaceRelPath, state.config.sensitiveFiles) !==
        undefined
    ) {
      continue;
    }
    overlay.set(node.workspaceRelPath, description);
    toAdd.push(node.workspaceRelPath);
  }

  if (overlay.size === 0) {
    return state;
  }

  const withSelection = toAdd.length > 0 ? addPaths(state, toAdd) : state;
  const limits = limitsFromConfig(withSelection.config);
  let applied = 0;
  const files = withSelection.files.map((file) => {
    if (file.draft.sensitive) {
      return file;
    }
    const description = overlay.get(file.draft.workspaceRelPath);
    if (description === undefined) {
      return file;
    }
    let draft = file.draft;
    if (draft.mode !== 'description') {
      draft = setMode(
        draft,
        'description',
        withSelection.customRoot,
        withSelection.gitAvailable,
      );
    }
    draft = setDescription(draft, description);
    applied += 1;
    return {
      ...file,
      draft: syncSizeAck(draft, limits),
    };
  });

  if (applied === 0) {
    return state;
  }

  return {
    ...withSelection,
    files,
    toast: `Applied ${applied} Knowledge Base summar${applied === 1 ? 'y' : 'ies'}.`,
  };
}

function toggleFile(state: BuilderState, path: string): BuilderState {
  if (state.files.some((file) => file.draft.workspaceRelPath === path)) {
    return removePaths(state, new Set([path]));
  }
  return addPaths(state, [path], path);
}

function toggleFolder(state: BuilderState, path: string): BuilderState {
  const node = findTreeNode(state.tree, path);
  if (node === undefined || node.kind !== 'directory') {
    return state;
  }
  const inside = (workspaceRelPath: string): boolean =>
    isInsideCustomRoot(workspaceRelPath, state.customRoot);
  const selected = new Set(
    state.files.map((file) => file.draft.workspaceRelPath),
  );
  const candidates = filesIncludedByFolderCheck(
    node,
    state.config.respectGitignore,
  ).filter(inside);
  const check = folderCheckState(
    node,
    selected,
    state.config.respectGitignore,
    inside,
  );
  const candidatesSelected =
    candidates.length > 0 && candidates.every((path) => selected.has(path));
  if (
    check === 'checked' ||
    (check === 'indeterminate' && candidatesSelected)
  ) {
    return removePaths(state, new Set(filesIncludedByFolderCheck(node, false)));
  }
  return addPaths(state, candidates);
}

function addPaths(
  state: BuilderState,
  paths: readonly string[],
  focus?: string,
): BuilderState {
  const selected = new Set(
    state.files.map((file) => file.draft.workspaceRelPath),
  );
  const added = paths
    .filter((path) => !selected.has(path))
    .map((path) => trackNew(path, state.tree, state.nextEpoch));
  if (added.length === 0) {
    if (focus === undefined) {
      return state;
    }
    const ownerId = ownerPartId(state, focus);
    return {
      ...state,
      focusedPath: focus,
      rightTab: 'configure',
      narrowTab: 'inspector',
      ...(ownerId !== undefined ? { activePartId: ownerId } : {}),
    };
  }
  const last = added[added.length - 1];
  return syncPartsWithFiles({
    ...state,
    files: [...state.files, ...added],
    expanded: union(
      state.expanded,
      added.flatMap((file) => ancestorDirectories(file.draft.workspaceRelPath)),
    ),
    focusedPath: focus ?? last?.draft.workspaceRelPath ?? state.focusedPath,
    rightTab: 'configure',
    nextEpoch: state.nextEpoch + 1,
  });
}

function removePaths(
  state: BuilderState,
  paths: ReadonlySet<string>,
): BuilderState {
  const files = state.files.filter(
    (file) => !paths.has(file.draft.workspaceRelPath),
  );
  return syncPartsWithFiles({
    ...state,
    files,
    focusedPath: files.some(
      (file) => file.draft.workspaceRelPath === state.focusedPath,
    )
      ? state.focusedPath
      : undefined,
  });
}

function mergeDraftRanges(draft: FileDraft): FileDraft {
  const totalLines = draft.metadata?.totalLines ?? 0;
  const deferred = draft.metadata?.linesDeferred === true && totalLines === 0;
  const parseTotal = deferred ? Number.MAX_SAFE_INTEGER : totalLines;
  const rangeRows = mergeAdjacentRangeRows(draft.rangeRows, parseTotal);
  if (draft.content === undefined) {
    return clearReadError(
      annotateRangeDrift({
        ...draft,
        rangeRows,
        rangeSlices: undefined,
        driftAck: false,
      }),
    );
  }
  return setRangeRows(draft, rangeRows);
}

function mapDraft(
  state: BuilderState,
  path: string,
  update: (draft: FileDraft) => FileDraft,
): BuilderState {
  return {
    ...state,
    files: state.files.map((file) =>
      file.draft.workspaceRelPath === path
        ? {
            ...file,
            draft: syncSizeAck(
              update(file.draft),
              limitsFromConfig(state.config),
            ),
          }
        : file,
    ),
  };
}

function suppressAll(
  state: BuilderState,
  totalLevel: LimitLevel,
): BuilderState {
  const result = suppressWarnings(
    state.files.map((file) => file.draft),
    limitsFromConfig(state.config),
    state.config.respectGitignore,
    totalLevel,
  );
  return {
    ...state,
    files: state.files.map((file, index) => {
      const draft = result.drafts[index];
      return draft === undefined ? file : { ...file, draft };
    }),
    totalSizeAck: result.acknowledgeTotal ? true : state.totalSizeAck,
  };
}

function trackNew(
  path: string,
  tree: WorkspaceTreeNode,
  epoch: number,
): TrackedFile {
  const node = findTreeNode(tree, path);
  return {
    draft: createDraft(path, node?.ignored ?? false),
    epoch,
    metaEpoch: -1,
    contentEpoch: -1,
  };
}

function union(current: readonly string[], extra: readonly string[]): string[] {
  return [...new Set([...current, ...extra])];
}

function defaultPartTitle(documentTitle: string, index: number): string {
  const base =
    documentTitle.trim() !== '' ? documentTitle.trim() : 'Code Context';
  return `${base} - Part ${index}`;
}

function nextPartIdentity(
  parts: readonly DraftPart[],
  documentTitle: string,
): { id: string; title: string } {
  const existingIds = new Set(parts.map((part) => part.id));
  for (let index = 1; ; index += 1) {
    const id = `part-${index}`;
    if (!existingIds.has(id)) {
      return { id, title: defaultPartTitle(documentTitle, index) };
    }
  }
}

function syncPartsWithFiles(state: BuilderState): BuilderState {
  const live = new Set(state.files.map((file) => file.draft.workspaceRelPath));
  if (state.presetMode !== 'split') {
    if (state.parts.length === 0) {
      return state;
    }
    const pruned = state.parts.map((part) => ({
      ...part,
      filePaths: part.filePaths.filter((path) => live.has(path)),
    }));
    return { ...state, parts: pruned };
  }

  if (state.parts.length === 0) {
    const identity = nextPartIdentity([], state.documentTitle);
    const filePaths = state.files.map((file) => file.draft.workspaceRelPath);
    return {
      ...state,
      parts: [
        { id: identity.id, title: identity.title, preamble: '', filePaths },
      ],
      activePartId: identity.id,
    };
  }

  const activeIndex = state.parts.findIndex(
    (part) => part.id === state.activePartId,
  );
  const targetIndex = activeIndex >= 0 ? activeIndex : 0;
  const parts = reconcilePartFilePaths(
    state.parts,
    state.files.map((file) => file.draft.workspaceRelPath),
    targetIndex,
  );
  const resolvedActiveId = parts[targetIndex]?.id ?? parts[0]?.id ?? '';
  return {
    ...state,
    parts,
    activePartId: resolvedActiveId,
  };
}

function setPresetMode(state: BuilderState, mode: PresetMode): BuilderState {
  if (mode === state.presetMode) {
    return state;
  }
  if (mode === 'standalone') {
    return { ...state, presetMode: 'standalone' };
  }
  return syncPartsWithFiles({ ...state, presetMode: 'split' });
}

function setActivePart(state: BuilderState, partId: string): BuilderState {
  const part = state.parts.find((entry) => entry.id === partId);
  if (part === undefined) {
    return state;
  }
  const keepFocus =
    state.focusedPath !== undefined &&
    part.filePaths.includes(state.focusedPath);
  return {
    ...state,
    activePartId: part.id,
    focusedPath: keepFocus ? state.focusedPath : part.filePaths[0],
  };
}

function addPart(state: BuilderState): BuilderState {
  const synced =
    state.presetMode === 'split'
      ? syncPartsWithFiles(state)
      : syncPartsWithFiles({ ...state, presetMode: 'split' });
  const identity = nextPartIdentity(synced.parts, synced.documentTitle);
  const nextPart: DraftPart = {
    id: identity.id,
    title: identity.title,
    preamble: '',
    filePaths: [],
  };
  return {
    ...synced,
    presetMode: 'split',
    parts: [...synced.parts, nextPart],
    activePartId: nextPart.id,
  };
}

function updatePart(
  state: BuilderState,
  partId: string,
  title: string | undefined,
  preamble: string | undefined,
): BuilderState {
  return {
    ...state,
    parts: state.parts.map((part) => {
      if (part.id !== partId) {
        return part;
      }
      return {
        ...part,
        ...(title !== undefined ? { title } : {}),
        ...(preamble !== undefined ? { preamble } : {}),
      };
    }),
  };
}

function deletePart(state: BuilderState, partId: string): BuilderState {
  if (state.parts.length <= 1) {
    return state;
  }
  const index = state.parts.findIndex((part) => part.id === partId);
  if (index === -1) {
    return state;
  }
  const removed = state.parts[index]!;
  const remaining = state.parts.filter((part) => part.id !== partId);
  const recipientIndex = Math.min(index, remaining.length - 1);
  const recipient = remaining[recipientIndex];
  if (recipient === undefined) {
    return state;
  }
  const updated = remaining.map((part, idx) =>
    idx === recipientIndex
      ? { ...part, filePaths: [...part.filePaths, ...removed.filePaths] }
      : part,
  );
  const nextActiveId =
    state.activePartId === partId ? recipient.id : state.activePartId;
  return {
    ...state,
    parts: updated,
    activePartId: nextActiveId,
  };
}

function moveFileToPart(
  state: BuilderState,
  path: string,
  targetPartId: string,
): BuilderState {
  if (!state.files.some((file) => file.draft.workspaceRelPath === path)) {
    return state;
  }
  if (!state.parts.some((part) => part.id === targetPartId)) {
    return state;
  }
  const owners = state.parts.filter((part) => part.filePaths.includes(path));
  if (owners.length === 1 && owners[0]?.id === targetPartId) {
    return state;
  }
  const parts = state.parts.map((part) => {
    const filtered = part.filePaths.filter((entry) => entry !== path);
    if (part.id !== targetPartId) {
      return { ...part, filePaths: filtered };
    }
    return { ...part, filePaths: [...filtered, path] };
  });
  return { ...state, parts };
}

function togglePinPart(state: BuilderState, partId: string): BuilderState {
  if (!state.parts.some((part) => part.id === partId)) {
    return state;
  }
  return {
    ...state,
    parts: state.parts.map((part) =>
      part.id === partId ? { ...part, pinned: !part.pinned } : part,
    ),
  };
}

function autoPackParts(
  state: BuilderState,
  strategy: AutoPackStrategy = 'directory',
): BuilderState {
  const format =
    state.outputFormat === 'markdown' || state.outputFormat === 'xml'
      ? state.outputFormat
      : state.config.outputFormat;
  const taskInstructions = resolveTaskInstructions(
    state.taskTemplateId,
    state.taskCustomText,
  );
  const pinnedParts =
    state.presetMode === 'split'
      ? state.parts
          .filter((part) => part.pinned)
          .map((part) => ({
            id: part.id,
            title: part.title,
            ...(part.preamble.trim() ? { preamble: part.preamble } : {}),
            filePaths: part.filePaths,
          }))
      : [];
  const packed = autoPackFilesIntoParts(
    state.files.map((file) => {
      const sourceText = file.draft.content ?? file.draft.peekContent;
      return sourceText !== undefined
        ? { ...file.draft, sourceText }
        : file.draft;
    }),
    {
      maxBytesPerPart: state.targetPartMaxKB * BYTES_PER_KB,
      customRoot: state.customRoot,
      parentTitle: state.documentTitle,
      outputFormat: format,
      sharedPreamble: state.documentPreamble,
      ...(taskInstructions !== undefined ? { taskInstructions } : {}),
      strategy,
      pinnedParts,
      aliasScopes: state.pathAliasScopes,
    },
  );

  if (packed.parts.length === 0) {
    const identity = nextPartIdentity([], state.documentTitle);
    return {
      ...state,
      presetMode: 'split',
      parts: [
        { id: identity.id, title: identity.title, preamble: '', filePaths: [] },
      ],
      activePartId: identity.id,
      toast: 'No files selected to auto-pack.',
    };
  }

  const parts: DraftPart[] = packed.parts.map((part) => ({
    id: part.id,
    title: part.title,
    preamble: part.preamble ?? '',
    ...(part.pinned ? { pinned: true } : {}),
    filePaths: part.files.map((file) => file.workspaceRelPath),
  }));
  const activePinned = parts.find(
    (part) => part.id === state.activePartId && part.pinned,
  );
  const activePartId = activePinned?.id ?? parts[0]?.id ?? '';
  return {
    ...state,
    presetMode: 'split',
    parts,
    activePartId,
    focusedPath: (activePinned ?? parts[0])?.filePaths[0],
    toast:
      packed.warnings.length > 0
        ? packed.warnings.join(' ')
        : `Auto-packed ${state.files.length} file(s) into ${parts.length} part(s) under ${state.targetPartMaxKB} KB.`,
  };
}
