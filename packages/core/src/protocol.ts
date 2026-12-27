import type { RangeAnchor, RangeDrift } from './rangeDrift';
import type { BuiltInTaskTemplateId } from './taskTemplates';
import type { PathAliasScope } from './tsconfigAliases';
import type {
  OutputFormat,
  OutputMode,
  RedactionOccurrence,
  TreeStyle,
} from './types';

/** Why the webview is reading file text. Diff may exceed the per-file hard limit, up to 25 MB. */
export type ContentReadPurpose = 'full' | 'diff' | 'peek';

/** How MCP disk writes (presets, snapshots, and Knowledge Bases) are confirmed after `allowPresetMutation` is on. */
export type PresetMutationPolicy = 'prompt' | 'always' | 'never';

/** Built-in secret rules. `strict` adds generic credential-assignment masking. */
export type RedactStrictness = 'standard' | 'strict';

/** Loopback MCP gates. Defaults stay on until a setting says otherwise. */
export interface McpSettings {
  enabled: boolean;
  allowUiMutation: boolean;
  /** Governs MCP workspace disk writes across Presets, Snapshots, and Knowledge Bases. */
  allowPresetMutation: boolean;
  /**
   * Applies only when `allowPresetMutation` is true.
   * Governs MCP workspace disk writes across Presets, Snapshots, and Knowledge Bases.
   * `prompt` asks once per denial until the workspace is approved.
   */
  presetMutationPolicy: PresetMutationPolicy;
  /** Sanitized `mcp.shortName`. Always matches `^[a-z0-9_-]{2,16}$`. */
  shortName: string;
}

/** Workspace-private audit of bundles that leave the builder or are read over MCP. */
export interface EgressLogSettings {
  enabled: boolean;
}

/** Native status bar visibility. */
export interface StatusBarSettings {
  enabled: boolean;
}

/** Workspace-relative directories for file-based YAML presets. */
export interface PresetSettings {
  directories: string[];
}

/** Workspace-relative directory for crystallized context snapshots. */
export interface SnapshotSettings {
  directory: string;
}

/** Workspace-relative directory globs searched for Knowledge Bases (`manifest.kb.yaml`). */
export interface KnowledgeBaseSettings {
  globs: string[];
}

/** Automatic IDE slash-command and skill provisioning. */
export interface SkillsSettings {
  autoInstallUserSlashCommands: boolean;
}

/** Settings that both the extension host and the webview may read. */
export interface ExtensionConfig {
  documentTitle: string;
  treeStyle: TreeStyle;
  respectGitignore: boolean;
  fileSoftLimitKB: number;
  fileHardLimitKB: number;
  totalSoftLimitKB: number;
  totalHardLimitKB: number;
  /** Insertion order is the first-match order for workspace-root globs. */
  sensitiveFiles: Record<string, string>;
  /** Insertion order is the first-match order for workspace-root globs. */
  languageOverrides: Record<string, string>;
  outputFormat: OutputFormat;
  statusBar: StatusBarSettings;
  enableInlineRedaction: boolean;
  builtInRedactPatterns: boolean;
  /** `strict` also masks generic credential assignments and AWS secret access keys. */
  redactStrictness: RedactStrictness;
  /** Custom JavaScript regular expression source strings. Invalid entries are ignored. */
  redactPatterns: string[];
  /** Client/name scrubbing pairs (`needle -> replacement`) applied across rendered output. */
  scrubReplacements: Record<string, string>;
  mcp: McpSettings;
  egressLog: EgressLogSettings;
  presets: PresetSettings;
  snapshots: SnapshotSettings;
  knowledgeBases: KnowledgeBaseSettings;
  skills: SkillsSettings;
}

/**
 * Scanned workspace tree. Paths are workspace-relative.
 * Structurally the same as the scanner's `WorkspaceNode`.
 */
export interface WorkspaceTreeNode {
  name: string;
  workspaceRelPath: string;
  kind: 'file' | 'directory';
  ignored: boolean;
  children?: WorkspaceTreeNode[];
}

/** Incremental workspace tree edit posted instead of the full tree. */
export interface WorkspaceTreePatch {
  /** Directory subtrees replaced or inserted (keyed by parent workspaceRelPath). */
  upsertedNodes?: { parentRelDir: string; node: WorkspaceTreeNode }[];
  /** Leaf or directory workspaceRelPaths removed. */
  deletedPaths?: string[];
}

/** Facts about one file. Output mode and size warnings are applied by the webview. */
export interface FileMetadata {
  workspaceRelPath: string;
  /** Omitted when the file is outside the active custom root. */
  displayRelPath?: string;
  /** On-disk size in bytes (`stat.size`), not the effective payload of a mode. */
  byteSize: number;
  isBinary: boolean;
  totalLines: number;
  /**
   * The file was too large to count lines during inspection.
   * `totalLines` is then `0` until a ranged read reports the real count.
   * Ranges stay available until that count is `1`.
   */
  linesDeferred?: boolean;
  languageId: string;
  /** Glob match only. Absent when no `sensitiveFiles` pattern matches. */
  sensitiveMessage?: string;
  ignored: boolean;
  /**
   * Webview file epoch that requested this metadata.
   * Absent on hosts that do not echo `LOAD_FILE_METADATA.epochs`.
   */
  epoch?: number;
}

export interface LineRange {
  start: number;
  end: number;
}

export interface FileSlice {
  start: number;
  end: number;
  content: string;
  /** Host classification of this span, including relocation when the full file was read. */
  drift?: RangeDrift;
  /**
   * Present when a host-sliced range straddled a multi-line secret boundary
   * and was pre-masked on the host.
   */
  redacted?: {
    matchCount: number;
    occurrences: readonly RedactionOccurrence[];
  };
}

/** Anchor sent with a ranged read so the host can classify drift against the full file. */
export interface SliceAnchorRequest {
  start: number;
  end: number;
  anchor: RangeAnchor;
}

/** One file inside a batched content read. `token` is echoed so a stale result can be dropped. */
export interface FileContentSliceRequestItem {
  workspaceRelPath: string;
  ranges?: LineRange[];
  anchors?: SliceAnchorRequest[];
  purpose?: ContentReadPurpose;
  includeSensitive?: boolean;
  token: string;
}

/** One file from a batched content read. `error` is set instead of a per-file host error. */
export interface FileContentSliceResultItem {
  workspaceRelPath: string;
  content?: string;
  slices?: FileSlice[];
  totalLines?: number;
  error?: string;
  token: string;
}

/** One file inside a batched diff-base read. */
export interface FileDiffBaseRequestItem {
  workspaceRelPath: string;
  ref?: string;
  includeSensitive?: boolean;
  token: string;
}

/** One file from a batched diff-base read. */
export interface FileDiffBaseResultItem {
  workspaceRelPath: string;
  ref: string;
  baseText?: string;
  error?: string;
  token: string;
}

/** One file inside a batched outline extraction request. */
export interface FileOutlineRequestItem {
  workspaceRelPath: string;
  includeSensitive?: boolean;
  token: string;
}

/** One file from a batched outline extraction request. */
export interface FileOutlineResultItem {
  workspaceRelPath: string;
  outlineText?: string;
  error?: string;
  token: string;
}

export interface FsChanges {
  created: string[];
  changed: string[];
  deleted: string[];
}

export interface CopyStats {
  bytes: number;
  tokens: number;
  fileCount: number;
  /** Present when the webview already counted inline redactions. */
  redactedMatchCount?: number;
}

export type PresetScope = 'local' | 'shared';
export type PresetMode = 'standalone' | 'split';

/** One saved line span. `anchor` is omitted on presets written before v0.2.2. */
export interface SavedPresetRange {
  spec: string;
  prependedText?: string;
  anchor?: RangeAnchor;
}

/** One checked file stored in a context preset. Paths stay workspace-relative. */
export interface SavedPresetFile {
  workspaceRelPath: string;
  mode: OutputMode;
  sensitive?: boolean;
  description?: string;
  prependedFileText?: string;
  ranges?: SavedPresetRange[];
}

/** One logical slice of a split context preset. */
export interface PresetPart {
  id: string;
  title: string;
  preamble?: string;
  /** When true, Auto-Pack keeps this part and its files instead of repacking them. */
  pinned?: boolean;
  files: SavedPresetFile[];
}

/**
 * One row in the Workspace Scope selector.
 * Present only when two or more workspace folders are open.
 */
export interface WorkspaceScopeOption {
  /** `'all'` for unified multi-root mode, or the folder key for a single folder. */
  id: string;
  /** Display label, e.g. 'All Workspaces (2)' or 'api'. */
  label: string;
  /** Mounted top-level alias when this row is an individual folder. */
  alias?: string;
}

/**
 * A named context configuration.
 * `local` lives in workspace state. `shared` lives in `*.ctx.yaml` files.
 */
export interface ContextPreset {
  name: string;
  scope: PresetScope;
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble?: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  files: SavedPresetFile[];
  parts?: PresetPart[];
  targetPartMaxKB?: number;
  filePath?: string;
  updatedAt: string;
  /** Omitted presets render with the current `outputFormat` setting. */
  outputFormat?: OutputFormat;
  /**
   * When true, file and customRoot paths are prefixed with workspace folder aliases.
   * Omitted for portable single-folder presets.
   */
  multiRoot?: boolean;
  /** Runtime owner of a shared preset or a portable local preset. Never written to `*.ctx.yaml`. */
  ownerFolderKey?: string;
  /** Runtime alias of {@link ownerFolderKey}. Never written to `*.ctx.yaml`. */
  ownerAlias?: string;
}

/** Preset body collected from the webview before the host asks for a name and scope. */
export interface PresetSnapshot {
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble?: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  files: SavedPresetFile[];
  parts?: PresetPart[];
  targetPartMaxKB?: number;
  outputFormat?: OutputFormat;
  /** Host-only. True when the saved preset keeps `<alias>/...` paths. */
  multiRoot?: boolean;
  /** Host-only. Portable single-root saves remember which folder they belong to. */
  ownerAlias?: string;
  /** Host-only. Folder key that should receive an update without prompting again. */
  ownerFolderKey?: string;
}

/** One checked file plus the warning acknowledgements the webview is showing. */
export interface SessionSyncFile extends SavedPresetFile {
  sizeWarningAck: boolean;
  gitignoreAck: boolean;
  driftAck?: boolean;
}

/** Lightweight split part mirror referencing workspace-relative paths in `files`. */
export interface SessionSyncPart {
  id: string;
  title: string;
  preamble?: string;
  /** When true, Auto-Pack keeps this part and its files instead of repacking them. */
  pinned?: boolean;
  filePaths: string[];
}

/**
 * Live selection mirror. File bodies are not part of this payload.
 * The host bundler re-reads the workspace when it renders Markdown.
 */
export interface SessionSyncPayload {
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble?: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string> | null;
  customRoot: string;
  totalSizeAck: boolean;
  files: SessionSyncFile[];
  parts?: SessionSyncPart[];
  targetPartMaxKB?: number;
  /** Comparison ref for `diff` mode. Omitted means uncommitted changes against `HEAD`. */
  gitDiffBaseRef?: string;
  /**
   * Session format override. `null` clears it and the setting applies.
   * Omitted leaves the host's current override in place.
   */
  outputFormat?: OutputFormat | null;
  /** Preset name shown in the status bar. An empty string clears it. Omitted leaves the current name. */
  activePresetName?: string;
  /** Scope of the applied preset. `null` clears it. Omitted leaves the current scope. */
  activePresetScope?: PresetScope | null;
  /**
   * Shared `*.ctx.yaml` path of the applied preset. `null` or `""` clears it.
   * Omitted leaves the current path. Local presets do not set this.
   */
  activePresetFilePath?: string | null;
  /**
   * Webview size and blocker summary. Present while the panel is open so the status bar
   * does not rebuild the bundle from disk on every keystroke.
   */
  telemetry?: SessionTelemetry;
}

/** Live document stats already computed in the webview. */
export interface SessionTelemetry {
  totalDocBytes: number;
  estimatedTokens: number;
  redactedMatchCount: number;
  /** First hard blocker. Soft warnings are reported separately. */
  blocker?: string;
  hasSoftWarning: boolean;
}

/** Host mirror. `documentPreamble` is `""` when the user has not written one. */
export interface ActiveSessionSnapshot {
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  totalSizeAck: boolean;
  files: SessionSyncFile[];
  parts?: SessionSyncPart[];
  targetPartMaxKB?: number;
  isPanelOpen: boolean;
  updatedAt: string;
  /** Comparison ref for `diff` mode. Omitted means uncommitted changes against `HEAD`. */
  gitDiffBaseRef?: string;
  /** Session override. Omitted means the `outputFormat` setting. */
  outputFormat?: OutputFormat;
  /** Set when the selection was loaded or saved as a named preset. */
  activePresetName?: string;
  /** Scope of {@link activePresetName}. Needed to overwrite that preset. */
  activePresetScope?: PresetScope;
  /** Shared `*.ctx.yaml` path when two presets can share {@link activePresetName}. */
  activePresetFilePath?: string;
  /** Latest webview summary. Absent until the panel syncs, and ignored once the panel is closed. */
  telemetry?: SessionTelemetry;
}

export interface CuratedRange {
  spec: string;
  prependedText?: string;
  /** Kept so closing the panel does not drop a saved range fingerprint. */
  anchor?: RangeAnchor;
}

/** One file or folder an agent (or the host) wants in the builder UI. */
export interface CuratedEntry {
  path: string;
  mode?: OutputMode;
  prependedFileText?: string;
  ranges?: CuratedRange[];
  description?: string;
  /**
   * Explicit sensitive flag from the live session.
   * `false` means the user unchecked Sensitive and the panel must not force the glob default back on.
   */
  sensitive?: boolean;
}

export interface CuratedSelectionPayload {
  action: 'replace' | 'append';
  entries: CuratedEntry[];
  mode?: PresetMode;
  parts?: SessionSyncPart[];
  targetPartMaxKB?: number;
  customRoot?: string;
  documentTitle?: string;
  documentPreamble?: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string> | null;
  /** `null` clears the session format override. */
  outputFormat?: OutputFormat | null;
  /** `null` clears the status-bar preset name. */
  activePresetName?: string | null;
  /** `null` clears the scope stored with the preset name. */
  activePresetScope?: PresetScope | null;
  /** `null` clears the shared preset file path. Omitted leaves the current path. */
  activePresetFilePath?: string | null;
  /** `null` compares against uncommitted `HEAD`. Omitted leaves the current ref. */
  gitDiffBaseRef?: string | null;
}

export interface RenderedSplitPartPayload {
  id: string;
  title: string;
  partIndex: number;
  preamble?: string;
  includedFiles?: { displayRelPath: string; mode: OutputMode }[];
  content: string;
  fileCount: number;
  bytes: number;
  tokens: number;
  /** Secret matches already applied to `content`. Omitted counts as zero. */
  redactedMatchCount?: number;
}

/**
 * Task and scrub fields sent with crystallize and batch export so the host does not
 * wait for the debounced `SYNC_SESSION_STATE` mirror.
 */
export interface ExportRenderMeta {
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  /**
   * Session scrub rules, using the same representation as `SYNC_SESSION_STATE`:
   * - `Record<string, string>`: explicit session map (`{}` clears workspace rules)
   * - `null`: no session override; workspace scrub rules apply
   * - `undefined`: fall back to the host session snapshot
   */
  scrubReplacements?: Record<string, string> | null;
}

export type CrystallizeSnapshotPayload = (
  | {
      kind: 'standalone';
      content: string;
      format: OutputFormat;
      title: string;
      presetName?: string;
      /** Secret matches already applied to `content`. Omitted counts as zero. */
      redactedMatchCount?: number;
    }
  | {
      kind: 'split';
      parentTitle: string;
      sharedPreamble?: string;
      treeStyle?: TreeStyle;
      format: OutputFormat;
      presetName?: string;
      /** Workspace-relative root captured by the webview. Omitted uses the host's current root. */
      customRoot?: string;
      parts: RenderedSplitPartPayload[];
    }
) &
  ExportRenderMeta;

export interface BatchExportSplitPayload extends ExportRenderMeta {
  parentTitle: string;
  sharedPreamble?: string;
  treeStyle?: TreeStyle;
  format: OutputFormat;
  /** Workspace-relative root captured by the webview. Omitted uses the host's current root. */
  customRoot?: string;
  parts: RenderedSplitPartPayload[];
}

export type KbEntryStatus = 'fresh' | 'stale' | 'missing_target';

export interface KbEntrySummary {
  targetPath: string;
  workspaceRelPath: string;
  artifactRelPath: string;
  description: string;
  status: KbEntryStatus;
  sourceBytes?: number;
  currentBytes?: number;
  updatedAt?: string;
}

export interface KnowledgeBaseSummary {
  id: string;
  slug: string;
  kbDir: string;
  anchorRoot: string;
  name: string;
  description?: string;
  entryCount: number;
  staleCount: number;
  missingCount: number;
  entries: KbEntrySummary[];
  malformed?: boolean;
}

export interface SaveDescriptionsToKbEntry {
  workspaceRelPath: string;
  description: string;
}

export type SaveDescriptionsToKbPayload = (
  | {
      createNew?: false;
      kbDir: string;
    }
  | {
      createNew: true;
      name: string;
      slug?: string;
      kbDir?: string;
      description?: string;
    }
) & {
  entries: SaveDescriptionsToKbEntry[];
};

export type WebviewToHostMessage =
  | { type: 'READY' }
  | { type: 'SET_CUSTOM_ROOT'; workspaceRelDir: string }
  | { type: 'PICK_CUSTOM_ROOT' }
  | {
      type: 'LOAD_FILE_METADATA';
      workspaceRelPaths: string[];
      epochs?: Record<string, number>;
    }
  | {
      type: 'GET_FILE_CONTENT_SLICE';
      workspaceRelPath: string;
      ranges?: LineRange[];
      /** Present when a saved anchor should be checked against the full file. */
      anchors?: SliceAnchorRequest[];
      /** Omitted requests keep the historical peek/full size checks. */
      purpose?: ContentReadPurpose;
      /**
       * True when the webview has Sensitive unchecked for this file.
       * The host still blocks a peek of a file the webview says is sensitive.
       */
      includeSensitive?: boolean;
      /** Echoed on the reply so stale single-file reads can be dropped. */
      token: string;
      /** Webview file epoch for this request, echoed on per-file errors. */
      epoch?: number;
    }
  | { type: 'GET_FILE_CONTENT_SLICES'; items: FileContentSliceRequestItem[] }
  | { type: 'OPEN_FILE_IN_EDITOR'; workspaceRelPath: string }
  | { type: 'COPY_TO_CLIPBOARD'; markdown: string; stats: CopyStats }
  | {
      type: 'SAVE_TO_FILE';
      markdown: string;
      suggestedName: string;
      stats: CopyStats;
      /** Omitted uses the session override, then the `outputFormat` setting. */
      outputFormat?: OutputFormat;
    }
  | { type: 'SELECT_OPEN_TABS' }
  | { type: 'SELECT_GIT_CHANGES' }
  | { type: 'PICK_GIT_REF_SELECTION' }
  | { type: 'GET_FILE_DIFF_BASES'; items: FileDiffBaseRequestItem[] }
  | { type: 'GET_FILE_OUTLINES'; items: FileOutlineRequestItem[] }
  | { type: 'PICK_RELATED_FILES'; workspaceRelPath: string }
  | { type: 'PROMPT_SAVE_PRESET'; snapshot: PresetSnapshot }
  | {
      type: 'UPDATE_PRESET';
      name: string;
      scope: PresetScope;
      snapshot: PresetSnapshot;
      filePath?: string;
    }
  | {
      type: 'DELETE_PRESET';
      name: string;
      scope: PresetScope;
      filePath?: string;
    }
  | { type: 'SYNC_SESSION_STATE'; snapshot: SessionSyncPayload }
  | { type: 'COPY_MCP_CONFIG' }
  | { type: 'CRYSTALLIZE_SNAPSHOT'; payload: CrystallizeSnapshotPayload }
  | { type: 'BATCH_EXPORT_SPLIT'; payload: BatchExportSplitPayload }
  | { type: 'MIGRATE_LEGACY_PRESETS' }
  | { type: 'SET_WORKSPACE_SCOPE'; scopeId: string }
  | { type: 'OPEN_SETTINGS_UI' }
  | { type: 'REQUEST_KNOWLEDGE_BASES' }
  | {
      type: 'SAVE_DESCRIPTIONS_TO_KB';
      payload: SaveDescriptionsToKbPayload;
    };

export type HostToWebviewMessage =
  | {
      type: 'INIT_STATE';
      config: ExtensionConfig;
      workspaceTree: WorkspaceTreeNode;
      /** Workspace-relative file paths. `""` is never a file. */
      initialSelectedPaths: string[];
      /** `""` means the workspace root. */
      customRoot: string;
      presets: ContextPreset[];
      /** False when this folder has no Git repository. Omitted means Git is available. */
      gitAvailable?: boolean;
      /** Scope choices. Omitted or a single entry hides the Workspace Scope selector. */
      workspaceScopes?: WorkspaceScopeOption[];
      /** `'all'` or a folder key. Omitted when the workspace has one folder. */
      activeWorkspaceScopeId?: string;
      /** tsconfig path aliases used by feature auto-pack. */
      pathAliasScopes?: PathAliasScope[];
      /** False when Knowledge Bases are unavailable (e.g. multi-root workspaces). */
      kbSupported?: boolean;
      /** Discovered Knowledge Bases for the active single-folder workspace. */
      knowledgeBases?: KnowledgeBaseSummary[];
    }
  | { type: 'CONFIG_UPDATED'; config: ExtensionConfig }
  | {
      type: 'FS_UPDATED';
      changes: FsChanges;
      workspaceTree?: WorkspaceTreeNode;
      treePatch?: WorkspaceTreePatch;
      /** Present when tsconfig/jsconfig aliases were recomputed. */
      pathAliasScopes?: PathAliasScope[];
    }
  | { type: 'FILE_DATA_RESULT'; payload: FileMetadata[] }
  | {
      type: 'FILE_SLICE_RESULT';
      workspaceRelPath: string;
      /** Selectable lines joined with `\n` when the request omitted `ranges`. */
      content?: string;
      slices?: FileSlice[];
      /** Line count from the read that produced `content` or `slices`. */
      totalLines?: number;
      purpose?: ContentReadPurpose;
      /** Request token echoed so stale single-file replies are dropped. */
      token: string;
    }
  | { type: 'FILE_SLICE_RESULTS'; items: FileContentSliceResultItem[] }
  | { type: 'CUSTOM_ROOT_UPDATED'; customRoot: string }
  | { type: 'COPY_SUCCESS' }
  | { type: 'SAVE_SUCCESS'; savedPath: string }
  | {
      type: 'HOST_ERROR';
      message: string;
      /** Set when a file read failed, so the webview can retry that path. */
      workspaceRelPath?: string;
      /** File epoch of the failed request when `workspaceRelPath` is set. */
      epoch?: number;
      /** Request token of the failed request when `workspaceRelPath` is set. */
      token?: string;
    }
  | {
      type: 'ADD_SELECTED_PATHS';
      workspaceRelPaths: string[];
      toast?: string;
      /** `null` clears the ref back to uncommitted. Omitted leaves the current ref alone. */
      gitDiffBaseRef?: string | null;
    }
  | { type: 'FILE_DIFF_BASE_RESULTS'; items: FileDiffBaseResultItem[] }
  | { type: 'FILE_OUTLINE_RESULTS'; items: FileOutlineResultItem[] }
  | {
      type: 'UPSERT_FILE_RANGES';
      workspaceRelPath: string;
      rangeSpecs: string[];
    }
  | { type: 'PRESETS_UPDATED'; presets: ContextPreset[] }
  | { type: 'TOAST_INFO'; message: string }
  | { type: 'APPLY_CURATED_SELECTION'; payload: CuratedSelectionPayload }
  | { type: 'MCP_STATUS'; active: boolean }
  | { type: 'FOCUS_ISSUES' }
  | {
      type: 'SESSION_META';
      activePresetName?: string;
      /** `null` clears the scope. */
      activePresetScope?: PresetScope | null;
      /** `null` clears the shared preset file path. */
      activePresetFilePath?: string | null;
      outputFormat?: OutputFormat | null;
      /** Present when Git repositories open or close after the panel has booted. */
      gitAvailable?: boolean;
      /** Replaces the scope list when workspace folders are added or removed. */
      workspaceScopes?: WorkspaceScopeOption[];
      activeWorkspaceScopeId?: string;
      /** False when Knowledge Bases are unavailable (e.g. multi-root workspaces). */
      kbSupported?: boolean;
      /** Updated Knowledge Bases when workspace scope changes. */
      knowledgeBases?: KnowledgeBaseSummary[];
    }
  | {
      type: 'KNOWLEDGE_BASES_UPDATED';
      kbSupported: boolean;
      knowledgeBases: KnowledgeBaseSummary[];
    }
  | { type: 'PRESET_OVERWRITTEN' }
  | { type: 'GIT_STATE_CHANGED' };
