import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  DEFAULT_PRESETS_DIRECTORY,
  LEGACY_PRESETS_DIRECTORY,
  redactorFor,
} from '@ccb/core/config';
import {
  BINARY_SAMPLE_BYTES,
  isBinary,
  isBinaryPath,
  MAX_RANGED_FILE_BYTES,
} from '@ccb/core/fileInspector';
import { formatTokenEstimate } from '@ccb/core/format';
import { matchSensitiveFile } from '@ccb/core/globResolver';
import { normalizePartMaxKB } from '@ccb/core/guards';
import {
  KB_MULTI_ROOT_MESSAGE,
  kbSlug,
  matchesKbDiscoveryGlobs,
} from '@ccb/core/knowledgeBase';
import { presetSlug } from '@ccb/core/yamlPreset';
import { MULTI_ROOT_SCOPE_ID } from '@ccb/core/multiRootPaths';
import {
  mergeRelatedCandidates,
  scanImports,
  type RelatedFileCandidate,
} from '@ccb/core/importScanner';
import {
  compileScrubber,
  effectiveScrubReplacements,
  normalizeScrubReplacements,
  type CompiledScrubber,
} from '@ccb/core/nameScrubber';
import { BINARY_DESCRIPTION } from '@ccb/core/outputState';
import { attachRangeAnchors, readAnchorText } from '@ccb/core/presetAnchors';
import type { SnapshotMetadata } from '@ccb/core/snapshotFormat';
import { buildSplitBundle, type SplitBundleResult } from '../splitBundler';
import {
  resolveTaskInstructions,
  type BuiltInTaskTemplateId,
} from '@ccb/core/taskTemplates';
import type { OutputFormat } from '@ccb/core/types';
import {
  fileDirname,
  isGitInternalPath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import { expandSelection, findWorkspaceNode } from '@ccb/core/selection';
import {
  findReverseImporters,
  invalidateRelatedFilesCache,
  MAX_INDEXED_FILE_BYTES,
  type ReverseImportSource,
} from '@ccb/core/reverseImportIndex';
import {
  aliasRulesForSource,
  clearWorkspaceAliasCache,
  readBoundedUtf8Text,
} from '@ccb/core/tsconfigAliases';
import { isInsideCustomRoot } from '@ccb/core/visibleTree';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';
import type { BuilderSession } from '../BuilderSession';
import { MCP_HTTP_SERVER_VERSION } from './ideRegistration';
import type {
  ContextPreset,
  CuratedEntry,
  KbEntryStatus,
  PresetMode,
  PresetPart,
  PresetScope,
  PresetSnapshot,
  SavedPresetFile,
  SessionSyncFile,
  SessionSyncPart,
  SessionSyncPayload,
} from '@ccb/core/protocol';
import {
  savedPresetFileToBundleRequest,
  type BundleFileRequest,
  type BundleRequest,
  type BundleResult,
  type NormalizedEntry,
} from '../headlessBundler';
import type { KnowledgeBaseStore } from '../knowledgeBaseStore';
import type { EgressRecordInput } from '../egressLog';

const ACTIVE_RESOURCE_URI = 'context://active';
const PRESET_MUTATION_DISABLED =
  'Preset creation and modification via MCP is disabled in settings (codeContextBuilder.mcp.allowPresetMutation).';
const PRESET_MUTATION_NEVER =
  'Preset creation and modification via MCP is disabled by codeContextBuilder.mcp.presetMutationPolicy (never).';
const PRESET_MUTATION_DENIED =
  'The MCP agent was not allowed to write presets, snapshots, and Knowledge Bases in this workspace.';
const KB_MULTI_ROOT_ERROR = KB_MULTI_ROOT_MESSAGE;
const KB_STORE_UNAVAILABLE =
  'Knowledge Base storage is not available in this host.';
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const UI_MUTATION_DISABLED =
  'UI mutation via MCP is disabled in settings (codeContextBuilder.mcp.allowUiMutation).';
const NARROW_PATHS = 'Narrow paths or specify rangesByFile.';

/** One workspace folder the tools can read. The host owns how folders are discovered. */
export interface McpWorkspace {
  name: string;
  session: BuilderSession;
}

export type McpCrystallizeInput =
  | {
      kind: 'standalone';
      content: string;
      format: OutputFormat;
      title: string;
      presetName?: string;
      snapshotsDir?: string;
      scrubber?: CompiledScrubber;
      /** Secret matches already applied to `content`. Omitted counts as zero. */
      redactedMatchCount?: number;
      /** Runtime folder owner when crystallizing a single-folder preset from unified mode. */
      ownerFolderKey?: string;
      /** Composite file paths used to infer the target folder when ownerFolderKey is absent. */
      sourcePaths?: readonly string[];
    }
  | {
      kind: 'split';
      bundle: SplitBundleResult;
      presetName?: string;
      snapshotsDir?: string;
      scrubber?: CompiledScrubber;
      ownerFolderKey?: string;
      sourcePaths?: readonly string[];
    };

export interface McpCrystallizeFile {
  path: string;
  bytes: number;
  estimatedTokens: number;
}

export interface McpCrystallizeResult {
  writtenFiles: McpCrystallizeFile[];
  metadata: SnapshotMetadata;
}

export type McpWriteActionType = 'preset' | 'snapshot' | 'knowledgeBase';

export interface McpWriteApprovalRequest {
  workspaceName: string;
  actionType: McpWriteActionType;
  actionLabel: string;
  targetPath: string;
  itemCount: number;
  itemUnit: 'file' | 'entry';
}

/**
 * UI and host side effects for MCP tools.
 * Implementations must not open sockets or spawn a process.
 */
export interface McpToolHost {
  workspaces(): readonly McpWorkspace[];
  /** Folder of the open Code Context Builder panel, when one is open. */
  activeFolderName(): string | undefined;
  /** Focus the panel for `name`. The tool has already updated that folder's snapshot. */
  revealCurated(name: string): void;
  notify(message: string): void;
  presetsChanged(name: string, presets: ContextPreset[]): void;
  crystallizeSnapshot(
    name: string,
    input: McpCrystallizeInput,
  ): Promise<McpCrystallizeResult>;
  /**
   * Confirm a preset, snapshot, or Knowledge Base write when `presetMutationPolicy` is `prompt`.
   * `Allow for Workspace` is stored per action type by the host. `Allow Once` returns true for this call only.
   */
  confirmDiskMutation(
    workspaceName: string,
    actionLabel: string,
    details?: McpWriteApprovalRequest,
  ): Promise<boolean>;
  /** Record a bundle that left the builder or was read by an MCP client. No-ops when logging is off. */
  recordEgress(event: EgressRecordInput): void;
  /** Discover workspace-internal imports and LSP definitions/references for a file. */
  findRelatedFiles?(
    workspaceName: string,
    workspaceRelPath: string,
    customRoot?: string,
  ): Promise<RelatedFileCandidate[]>;
  /** Notify the host that a workspace's Knowledge Bases were created, updated, or deleted. */
  knowledgeBasesChanged?(workspaceName: string): void;
  /** Return the disk-backed Knowledge Base store for `workspaceName`, if supported by the host. */
  kbStoreFor?(workspaceName: string): KnowledgeBaseStore | undefined;
}

const rangeInput = z.object({
  spec: z.string(),
  prependedText: z.string().optional(),
});

/** Shared by `save_context_preset` and `curate_ui_selection`. */
const presetEntryInput = z.object({
  path: z.string(),
  mode: z.enum(['full', 'ranges', 'outline', 'diff', 'description']).optional(),
  prependedFileText: z.string().optional(),
  ranges: z.array(rangeInput).optional(),
  description: z.string().optional(),
});

const kbEntryInput = z.object({
  path: z.string().describe('Workspace-relative POSIX file path.'),
  description: z
    .string()
    .describe('Markdown architectural summary for the target file.'),
});

const taskTemplateField = z.enum([
  'none',
  'review',
  'explain-bug',
  'write-tests',
  'refactor',
  'architecture',
  'custom',
]);
const scrubReplacementsField = z.record(z.string(), z.string());

const splitPartInput = z.object({
  id: z.string(),
  title: z.string(),
  preamble: z.string().optional(),
  entries: z.array(presetEntryInput).min(1),
});

const workspaceField = {
  workspaceFolder: z.string().optional(),
};

const outputFormatField = {
  outputFormat: z.enum(['markdown', 'xml']).optional(),
};

type WorkspaceHit =
  | { ok: true; workspace: McpWorkspace }
  | { ok: false; message: string };

/**
 * Register the Code Context Builder resource, three prompts, and ten tools.
 * A new server is created per HTTP request; session state lives on {@link McpToolHost}.
 */
export function createContextMcpServer(host: McpToolHost): McpServer {
  const server = new McpServer(
    { name: 'code-context-builder', version: MCP_HTTP_SERVER_VERSION },
    { capabilities: { tools: {}, prompts: {}, resources: {} } },
  );

  server.registerResource(
    'Active Code Context Bundle',
    ACTIVE_RESOURCE_URI,
    {
      description:
        'The bundle for the files currently checked in Code Context Builder.',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      const mimeType = activeResourceMimeType(activeOutputFormat(host));
      return {
        contents: [
          { uri: uri.href, mimeType, text: await activeResourceText(host) },
        ],
      };
    },
  );

  server.registerPrompt(
    'curate',
    {
      title: 'Curate Active Context',
      description:
        'Trace a feature, bugfix, or architectural slice and populate the active Code Context Builder selection',
      argsSchema: z.object({
        focus: z
          .string()
          .optional()
          .describe('Feature, bugfix, or architectural slice to curate.'),
        action: z
          .enum(['replace', 'append'])
          .optional()
          .describe(
            'Whether to replace or append to the current UI selection. Defaults to replace.',
          ),
      }),
    },
    (args) => ({
      messages: [
        {
          role: 'user' as const,
          content: { type: 'text' as const, text: curatePrompt(args) },
        },
      ],
    }),
  );

  server.registerPrompt(
    'preset',
    {
      title: 'Preset',
      description:
        'Curate and save a reusable *.ctx.yaml Code Context Builder preset (standalone or split) highlighting a feature, bugfix, or recent change',
      argsSchema: z.object({
        presetName: z.string().describe('Desired name for the preset.'),
        focus: z
          .string()
          .optional()
          .describe('Feature, PR, or architectural slice to capture.'),
        scope: z
          .enum(['local', 'shared'])
          .optional()
          .describe('Where to save the preset. Defaults to shared.'),
      }),
    },
    (args) => ({
      messages: [
        {
          role: 'user' as const,
          content: { type: 'text' as const, text: featurePresetPrompt(args) },
        },
      ],
    }),
  );

  server.registerPrompt(
    'curate-kb',
    {
      title: 'Curate Knowledge Base',
      description:
        'Trace a domain or refresh stale Knowledge Base entries and draft compact 4-bullet file summaries (mode: description)',
      argsSchema: z.object({
        focus: z
          .string()
          .optional()
          .describe(
            'Domain, subsystem, or lens to summarize into a Knowledge Base.',
          ),
        kbDir: z
          .string()
          .optional()
          .describe(
            'Optional workspace-relative KB directory (e.g. .ccb/kb/auth) to inspect or refresh.',
          ),
        persist: z
          .boolean()
          .optional()
          .describe(
            'When true, persist directly via upsert_knowledge_base. Defaults to staging in the UI for review.',
          ),
      }),
    },
    (args) => ({
      messages: [
        {
          role: 'user' as const,
          content: { type: 'text' as const, text: curateKbPrompt(args) },
        },
      ],
    }),
  );

  server.registerTool(
    'get_active_context',
    {
      title: 'Get Active Context',
      description:
        'Retrieve the Markdown or XML context document currently curated in Code Context Builder, plus file count, size, token estimate, and warnings.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        ...workspaceField,
        ...outputFormatField,
        includeBlocked: z
          .boolean()
          .optional()
          .describe(
            'When false, an unresolved hard limit or invalid range is an error. Defaults to false.',
          ),
        partId: z
          .string()
          .optional()
          .describe(
            'When the active context is in split mode, return only the matching part id.',
          ),
      }),
    },
    (args) => getActiveContext(host, args),
  );

  server.registerTool(
    'generate_context_bundle',
    {
      title: 'Generate Context Bundle',
      description:
        'Generate a Markdown or XML bundle for workspace files or directories. Sensitive files, binaries, gitignore rules, and size limits are always enforced.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        ...workspaceField,
        paths: z
          .array(z.string())
          .min(1)
          .describe('Workspace-root-relative POSIX file or directory paths.'),
        rangesByFile: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Map of workspaceRelPath to a range spec such as "L1:60, L210:260".',
          ),
        notesByFile: z
          .record(z.string(), z.string())
          .optional()
          .describe('Map of workspaceRelPath to a Markdown note.'),
        customRoot: z.string().optional(),
        documentTitle: z.string().optional(),
        documentPreamble: z.string().optional(),
        taskTemplateId: taskTemplateField.optional(),
        taskCustomText: z.string().optional(),
        scrubReplacements: scrubReplacementsField.optional(),
        ...outputFormatField,
      }),
    },
    (args) => generateContextBundle(host, args),
  );

  server.registerTool(
    'find_related_files',
    {
      title: 'Find Related Files',
      description:
        'Discover workspace files related to a given file via static imports/exports and IDE language-server definitions and references.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        ...workspaceField,
        path: z
          .string()
          .describe('Workspace-root-relative POSIX path to inspect.'),
        customRoot: z.string().optional(),
      }),
    },
    (args) => findRelatedFilesTool(host, args),
  );

  server.registerTool(
    'list_context_presets',
    {
      title: 'List Context Presets',
      description:
        'List saved Code Context Builder presets from workspace state and *.ctx.yaml files.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object(workspaceField),
    },
    (args) => listContextPresets(host, args.workspaceFolder),
  );

  server.registerTool(
    'get_preset_context',
    {
      title: 'Get Preset Context',
      description:
        'Render the Markdown or XML bundle for a named standalone or split preset. Sensitive files are redacted even when the saved preset asks for full contents.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        ...workspaceField,
        name: z.string(),
        scope: z.enum(['local', 'shared']).optional(),
        filePath: z
          .string()
          .optional()
          .describe(
            'Workspace-relative *.ctx.yaml path when several shared presets share a name.',
          ),
        partId: z
          .string()
          .optional()
          .describe('For split presets, return only the matching part id.'),
        ...outputFormatField,
      }),
    },
    (args) => getPresetContext(host, args),
  );

  server.registerTool(
    'save_context_preset',
    {
      title: 'Save Context Preset',
      description:
        'Create or update a named standalone or split context preset (*.ctx.yaml when shared) with file modes, line ranges, notes, and a preamble. Sensitive files are stored as descriptions.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        ...workspaceField,
        name: z.string(),
        scope: z.enum(['local', 'shared']).optional(),
        filePath: z
          .string()
          .optional()
          .describe(
            'Workspace-relative *.ctx.yaml path when several shared presets share a name.',
          ),
        overwrite: z.boolean().optional(),
        mode: z.enum(['standalone', 'split']).optional(),
        documentTitle: z.string().optional(),
        documentPreamble: z.string().optional(),
        taskTemplateId: taskTemplateField.optional(),
        taskCustomText: z.string().optional(),
        scrubReplacements: scrubReplacementsField.optional(),
        customRoot: z.string().optional(),
        targetPartMaxKB: z.number().int().min(1).optional(),
        targetDirectory: z
          .string()
          .optional()
          .describe(
            'Workspace-relative directory for new shared *.ctx.yaml presets.',
          ),
        ...outputFormatField,
        entries: z.array(presetEntryInput).min(1).optional(),
        parts: z.array(splitPartInput).min(1).optional(),
        openInUi: z.boolean().optional(),
      }),
    },
    (args) => saveContextPreset(host, args),
  );

  server.registerTool(
    'crystallize_context_snapshot',
    {
      title: 'Crystallize Context Snapshot',
      description:
        'Write an immutable, Git-SHA-stamped snapshot (.md or .xml) of the active context or a saved preset into .ccb/snapshots/.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: z.object({
        ...workspaceField,
        source: z
          .enum(['active', 'preset'])
          .optional()
          .describe(
            'Whether to snapshot the active selection or a named preset. Defaults to active.',
          ),
        presetName: z
          .string()
          .optional()
          .describe('Preset name when source is "preset".'),
        scope: z.enum(['local', 'shared']).optional(),
        filePath: z
          .string()
          .optional()
          .describe(
            'Workspace-relative *.ctx.yaml path when several shared presets share a name.',
          ),
        ...outputFormatField,
        snapshotsDir: z
          .string()
          .optional()
          .describe('Optional workspace-relative snapshot directory override.'),
      }),
    },
    (args) => crystallizeContextSnapshot(host, args),
  );

  server.registerTool(
    'curate_ui_selection',
    {
      title: 'Curate UI Selection',
      description:
        'Open or update the Code Context Builder selection without saving a preset. Pass mode "split" and parts to stage a multi-part bundle in the UI. Sensitive files stay in description mode.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        ...workspaceField,
        action: z.enum(['replace', 'append']).optional(),
        mode: z
          .enum(['standalone', 'split'])
          .optional()
          .describe(
            'split stages parts in the UI without writing a preset. Defaults to standalone on replace.',
          ),
        entries: z.array(presetEntryInput).min(1).optional(),
        parts: z
          .array(splitPartInput)
          .min(1)
          .optional()
          .describe(
            'Required when mode is split. Each file belongs to only one part.',
          ),
        targetPartMaxKB: z.number().int().min(1).optional(),
        customRoot: z.string().optional(),
        documentTitle: z.string().optional(),
        documentPreamble: z.string().optional(),
        taskTemplateId: taskTemplateField.optional(),
        taskCustomText: z.string().optional(),
        scrubReplacements: scrubReplacementsField.optional(),
        revealPanel: z.boolean().optional(),
        ...outputFormatField,
      }),
    },
    (args) => curateUiSelection(host, args),
  );

  server.registerTool(
    'list_knowledge_bases',
    {
      title: 'List Knowledge Bases',
      description: `Discover .ccb/kb/* Knowledge Bases (manifest.kb.yaml + *.kb.md) with deterministic SHA-256 staleness status (fresh, stale, missing_target). ${KB_MULTI_ROOT_MESSAGE}`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: z.object({
        ...workspaceField,
        kbDir: z
          .string()
          .optional()
          .describe(
            'Optional workspace-relative KB directory (for example ".ccb/kb/auth").',
          ),
        statusFilter: z
          .enum(['all', 'stale', 'fresh', 'missing_target'])
          .optional()
          .describe(
            'Filter returned entries by staleness status. Defaults to "all".',
          ),
        includeDescriptions: z
          .boolean()
          .optional()
          .describe(
            'Include Markdown summary bodies on each entry. Defaults to true; set false for fast metadata/staleness checks.',
          ),
      }),
    },
    (args) => listKnowledgeBasesTool(host, args),
  );

  server.registerTool(
    'upsert_knowledge_base',
    {
      title: 'Upsert Knowledge Base',
      description: `Create or update a Knowledge Base manifest.kb.yaml and *.kb.md entries with freshly computed sourceSha256 and sourceBytes. Protected by mcp.allowPresetMutation and mcp.presetMutationPolicy. ${KB_MULTI_ROOT_MESSAGE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        ...workspaceField,
        kbDir: z
          .string()
          .optional()
          .describe(
            'Target workspace-relative KB directory (defaults to ".ccb/kb/<slug>").',
          ),
        slug: z
          .string()
          .optional()
          .describe('Slug used when kbDir is omitted.'),
        name: z
          .string()
          .optional()
          .describe('Human-readable Knowledge Base name in manifest.kb.yaml.'),
        description: z
          .string()
          .optional()
          .describe('Optional Knowledge Base description in manifest.kb.yaml.'),
        entries: z
          .array(kbEntryInput)
          .optional()
          .describe('Entries to create or update with fresh SHA-256 hashes.'),
        deletePaths: z
          .array(z.string())
          .optional()
          .describe(
            'Optional workspace-relative target paths to remove from the KB.',
          ),
        openInUi: z
          .boolean()
          .optional()
          .describe(
            'When true and mcp.allowUiMutation is enabled, stage the updated descriptions in the Builder panel.',
          ),
      }),
    },
    (args) => upsertKnowledgeBaseTool(host, args),
  );

  return server;
}

function curatePrompt(args: {
  focus?: string;
  action?: 'replace' | 'append';
}): string {
  const focus =
    args.focus !== undefined && args.focus.trim() !== ''
      ? args.focus.trim()
      : 'the current feature or bugfix';
  const action = args.action ?? 'replace';
  return [
    `Curate the active Code Context Builder selection for: ${focus}.`,
    `Selection action: ${action}.`,
    '',
    '1. Trace the relevant schemas, controllers, callers, and tests across the codebase before selecting files.',
    '2. Prefer tight line ranges such as L15:60 with prependedText explanations on large files rather than dumping entire boilerplate files.',
    '3. Draft a concise architectural documentPreamble explaining how the pieces connect.',
    `4. When the curated context would exceed ~190 KB, call curate_ui_selection with mode: "split", targetPartMaxKB: 190, parts, action: "${action}", and revealPanel: true. Each file belongs to only one part. This stages the bundle in the UI without writing a preset.`,
    `5. Otherwise call curate_ui_selection with action: "${action}" and revealPanel: true so the context is ready in the IDE.`,
  ].join('\n');
}

function featurePresetPrompt(args: {
  presetName: string;
  focus?: string;
  scope?: 'local' | 'shared';
}): string {
  const name = args.presetName.trim();
  const focus =
    args.focus !== undefined && args.focus.trim() !== ''
      ? args.focus.trim()
      : 'recent session or git changes';
  const scope = args.scope ?? 'shared';
  return [
    `Curate and save a reusable Code Context Builder preset named "${name}".`,
    `Focus: ${focus}.`,
    `Save scope: ${scope}.`,
    '',
    '1. Identify the minimal, highest-signal set of files for this focus. Prefer tight ranges such as L15:60 with prependedText explanations on large files rather than dumping entire boilerplate files.',
    '2. Draft a concise architectural documentPreamble summarizing how the feature works and where entry points live.',
    '3. Add helpful per-file prependedFileText or per-range prependedText annotations so a reviewer or future LLM immediately understands why each slice is included.',
    '4. When the curated context would exceed ~190 KB, organize it with mode: "split", targetPartMaxKB: 190, and logical parts (keeping each file in a single part).',
    `5. Call save_context_preset with openInUi: true so the preset is persisted (*.ctx.yaml when shared) and displayed in Code Context Builder for immediate review. Use scope "${scope}".`,
  ].join('\n');
}

function curateKbPrompt(args: {
  focus?: string;
  kbDir?: string;
  persist?: boolean;
}): string {
  const focus =
    args.focus !== undefined && args.focus.trim() !== ''
      ? args.focus.trim()
      : 'the requested subsystem or stale Knowledge Base entries';
  const kbDir = args.kbDir?.trim();
  const persist = args.persist === true;
  return [
    `Curate high-density Knowledge Base summaries for: ${focus}.`,
    ...(kbDir !== undefined && kbDir !== ''
      ? [`Target Knowledge Base directory: ${kbDir}.`]
      : []),
    '',
    '1. Call list_knowledge_bases first when inspecting or refreshing an existing Knowledge Base (pay attention to staleCount > 0).',
    '2. Trace schemas, entry points, callers, and tests across the domain (use find_related_files when helpful).',
    '3. Draft every file entry in mode: "description" using the strict 4-bullet rubric:',
    '   - **Role:** 1-sentence architectural purpose in this lens.',
    '   - **Key Exports & Contracts:** Primary functions, classes, types, or endpoints.',
    '   - **Dependencies & Side Effects:** Upstream/downstream collaborators, I/O, state mutations.',
    '   - **Invariants & Gotchas:** Edge cases, auth/validation rules, ordering constraints.',
    '4. Set documentTitle to the proposed KB Name and documentPreamble to the proposed KB Description.',
    persist
      ? '5. Call upsert_knowledge_base to persist the manifest.kb.yaml and *.kb.md files with fresh SHA-256 hashes.'
      : '5. Call curate_ui_selection with action: "replace", all entries in mode: "description", and revealPanel: true so the developer can review and click KB -> Save Descriptions to KB... (only call upsert_knowledge_base directly if asked to persist).',
  ].join('\n');
}

/** MIME for `context://active`. XML sessions are not labeled as Markdown. */
export function activeResourceMimeType(
  format: OutputFormat | undefined,
): string {
  return format === 'xml' ? 'application/xml' : 'text/markdown';
}

function activeOutputFormat(host: McpToolHost): OutputFormat | undefined {
  const resolved = resolveWorkspace(host, undefined);
  if (!resolved.ok) {
    return undefined;
  }
  const session = resolved.workspace.session;
  return session.snapshot.outputFormat ?? session.config.outputFormat;
}

async function prepareSessionTree(session: BuilderSession): Promise<void> {
  await session.ensureTreeScanned();
  await session.refreshClosedTree();
}

function isSplitSession(session: BuilderSession): boolean {
  return (
    session.snapshot.mode === 'split' &&
    (session.snapshot.parts?.length ?? 0) > 0
  );
}

async function activeSplitResourceText(
  host: McpToolHost,
  workspace: string,
  session: BuilderSession,
): Promise<string> {
  const split = await session.bundleActiveSplit();
  if (splitBlocked(split)) {
    const detail = splitFailureText(split);
    return `Code Context Builder could not render the active selection.\n\n${detail}\n`;
  }
  const blocks = [
    ...(split.indexContent !== undefined && split.indexContent !== ''
      ? [split.indexContent]
      : []),
    ...split.parts.map((part) => part.markdown ?? ''),
  ].filter((text) => text !== '');
  const text = `${blocks.join('\n\n')}\n`;
  auditRead(host, workspace, 'mcp-active', split.outputFormat, text, {
    files: split.totalFileCount,
    bytes: split.totalDocBytes,
    estimatedTokens: split.totalEstimatedTokens,
    redactedMatchCount: split.totalRedactedMatchCount,
  });
  return text;
}

async function activeSplitToolResult(
  host: McpToolHost,
  workspace: string,
  session: BuilderSession,
  args: {
    includeBlocked?: boolean;
    outputFormat?: OutputFormat;
    partId?: string;
  },
): Promise<CallToolResult> {
  let split = await session.bundleActiveSplit(args.outputFormat);
  if (splitBlocked(split) && args.includeBlocked === true) {
    split = await session.bundleSplit('stateless', args.outputFormat);
  }
  if (splitBlocked(split)) {
    return toolError(splitFailureText(split));
  }
  const requestedPartId = args.partId?.trim();
  if (requestedPartId !== undefined && requestedPartId !== '') {
    const matched = split.parts.find((part) => part.id === requestedPartId);
    if (matched === undefined) {
      return toolError(
        `Part "${requestedPartId}" was not found in the active split context.`,
      );
    }
    if (
      matched.markdown === undefined ||
      (!matched.ok && args.includeBlocked !== true)
    ) {
      return toolError(
        [...matched.copyBlockers, ...matched.errors].join('\n') ||
          `Could not render part "${requestedPartId}".`,
      );
    }
    auditRead(
      host,
      workspace,
      'mcp-active',
      split.outputFormat,
      matched.markdown,
      {
        files: matched.fileCount,
        bytes: matched.totalDocBytes,
        estimatedTokens: matched.estimatedTokens,
        redactedMatchCount: matched.redactedMatchCount,
      },
    );
    return toolBundle(matched.markdown, matched, {
      mode: 'split',
      partId: matched.id,
      partTitle: matched.title,
      partIndex: matched.partIndex,
      totalParts: matched.totalParts,
    });
  }
  const joined = [
    ...(split.indexContent !== undefined && split.indexContent !== ''
      ? [split.indexContent]
      : []),
    ...split.parts.map((part) => part.markdown ?? ''),
  ]
    .filter((text) => text !== '')
    .join('\n\n');
  auditRead(host, workspace, 'mcp-active', split.outputFormat, joined, {
    files: split.totalFileCount,
    bytes: split.totalDocBytes,
    estimatedTokens: split.totalEstimatedTokens,
    redactedMatchCount: split.totalRedactedMatchCount,
  });
  return {
    content: [
      ...(split.indexContent !== undefined && split.indexContent !== ''
        ? [{ type: 'text' as const, text: split.indexContent }]
        : []),
      ...split.parts.map((part) => ({
        type: 'text' as const,
        text: part.markdown ?? '',
      })),
      {
        type: 'text' as const,
        text: JSON.stringify({
          ok: split.ok,
          mode: 'split',
          partCount: split.parts.length,
          totalFileCount: split.totalFileCount,
          totalDocBytes: split.totalDocBytes,
          estimatedTokens: split.totalEstimatedTokens,
          customRoot: split.customRoot,
          warnings: split.warnings,
          parts: split.parts.map((part) => ({
            id: part.id,
            title: part.title,
            partIndex: part.partIndex,
            fileCount: part.fileCount,
            totalDocBytes: part.totalDocBytes,
            estimatedTokens: part.estimatedTokens,
            warnings: part.warnings,
          })),
        }),
      },
    ],
  };
}

function splitBlocked(split: SplitBundleResult): boolean {
  return (
    !split.ok ||
    split.copyBlockers.length > 0 ||
    split.errors.length > 0 ||
    split.parts.some(
      (part) =>
        !part.ok || part.copyBlockers.length > 0 || part.errors.length > 0,
    )
  );
}

function splitFailureText(split: SplitBundleResult): string {
  const lines = [
    ...split.copyBlockers,
    ...split.errors,
    ...split.parts.flatMap((part) => [...part.copyBlockers, ...part.errors]),
  ];
  return lines.join('\n') || 'Could not render the active split context.';
}

async function activeResourceText(host: McpToolHost): Promise<string> {
  const resolved = resolveWorkspace(host, undefined);
  if (!resolved.ok) {
    return `${resolved.message}\n`;
  }
  const session = resolved.workspace.session;
  await prepareSessionTree(session);
  if (isSplitSession(session)) {
    return activeSplitResourceText(host, resolved.workspace.name, session);
  }
  const result = await bundleSnapshot(session, 'active');
  if (result.ok && result.markdown !== undefined) {
    auditRead(
      host,
      resolved.workspace.name,
      'mcp-active',
      resultFormat(session, undefined),
      result.markdown,
      {
        files: result.fileCount,
        bytes: result.totalDocBytes,
        estimatedTokens: result.estimatedTokens,
        redactedMatchCount: result.redactedMatchCount,
      },
    );
    return result.markdown;
  }
  const detail = [...result.errors, ...result.copyBlockers].join('\n');
  return `Code Context Builder could not render the active selection.\n\n${detail}\n`;
}

async function getActiveContext(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    includeBlocked?: boolean;
    outputFormat?: OutputFormat;
    partId?: string;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  await prepareSessionTree(session);
  if (isSplitSession(session)) {
    return activeSplitToolResult(host, resolved.workspace.name, session, args);
  }
  const active = await bundleSnapshot(session, 'active', args.outputFormat);
  const blocked = active.copyBlockers.length > 0 || active.errors.length > 0;
  if (blocked && args.includeBlocked !== true) {
    return toolError([...active.copyBlockers, ...active.errors].join('\n'));
  }
  if (blocked) {
    const rendered = await bundleSnapshot(
      session,
      'stateless',
      args.outputFormat,
    );
    if (!rendered.ok || rendered.markdown === undefined) {
      return toolError(
        [...rendered.errors, ...rendered.copyBlockers].join('\n'),
      );
    }
    auditBundle(
      host,
      resolved.workspace.name,
      'mcp-active',
      resultFormat(session, args.outputFormat),
      rendered,
    );
    return toolBundle(rendered.markdown, rendered);
  }
  if (!active.ok || active.markdown === undefined) {
    return toolError(
      [...active.errors, ...active.copyBlockers].join('\n') ||
        'Could not render the active context.',
    );
  }
  auditBundle(
    host,
    resolved.workspace.name,
    'mcp-active',
    resultFormat(session, args.outputFormat),
    active,
  );
  return toolBundle(active.markdown, active);
}

async function generateContextBundle(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    paths: string[];
    rangesByFile?: Record<string, string>;
    notesByFile?: Record<string, string>;
    customRoot?: string;
    documentTitle?: string;
    documentPreamble?: string;
    taskTemplateId?: BuiltInTaskTemplateId;
    taskCustomText?: string;
    scrubReplacements?: Record<string, string>;
    outputFormat?: OutputFormat;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  await prepareSessionTree(session);
  await session.ensurePathsInTree(args.paths);
  const concrete = concretePaths(session, args.paths);
  if (concrete.errors.length > 0) {
    return toolError(concrete.errors.join('\n'));
  }
  if (concrete.paths.length === 0) {
    return toolError('No files matched the request.');
  }
  const taskInstructions = resolveTaskInstructions(
    args.taskTemplateId,
    args.taskCustomText,
  );
  const result = await session.bundle({
    policy: 'stateless',
    customRoot: args.customRoot,
    documentTitle: args.documentTitle,
    documentPreamble: args.documentPreamble,
    ...(taskInstructions !== undefined
      ? { taskInstructions, taskTemplateId: args.taskTemplateId }
      : {}),
    files: concrete.paths.map((workspaceRelPath) =>
      overlayFile(workspaceRelPath, args.rangesByFile, args.notesByFile),
    ),
    ...renderOptions(
      session,
      args.outputFormat ?? session.config.outputFormat,
      args.scrubReplacements,
    ),
  });
  if (!result.ok || result.markdown === undefined) {
    const hardTotal = result.copyBlockers.some((blocker) =>
      blocker.includes('hard size limit'),
    );
    const lines = [...result.errors, ...result.copyBlockers];
    if (hardTotal) {
      lines.push(NARROW_PATHS);
    }
    return toolError(lines.join('\n'));
  }
  const format = args.outputFormat ?? session.config.outputFormat;
  auditBundle(host, resolved.workspace.name, 'mcp-bundle', format, result);
  return toolBundle(result.markdown, result);
}

let headlessRelatedCacheSeq = 0;
const headlessRelatedCaches = new WeakMap<
  BuilderSession,
  { cacheKey: string; tree: WorkspaceNode }
>();

function headlessRelatedCacheKey(
  session: BuilderSession,
  workspaceName: string,
): string {
  const existing = headlessRelatedCaches.get(session);
  if (existing !== undefined) {
    if (session.tree !== existing.tree) {
      clearWorkspaceAliasCache(existing.cacheKey);
      invalidateRelatedFilesCache(existing.cacheKey);
      existing.tree = session.tree;
    }
    return existing.cacheKey;
  }
  const cacheKey = `headless:${++headlessRelatedCacheSeq}:${workspaceName}`;
  headlessRelatedCaches.set(session, { cacheKey, tree: session.tree });
  return cacheKey;
}

async function findRelatedFilesTool(
  host: McpToolHost,
  args: { workspaceFolder?: string; path: string; customRoot?: string },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  await prepareSessionTree(session);
  await session.ensurePathsInTree([args.path]);
  const relPath = toWorkspaceRelative(args.path);
  if (relPath === undefined || relPath === '' || isGitInternalPath(relPath)) {
    return toolError(`Not a workspace file: ${args.path}`);
  }
  const node = findWorkspaceNode(session.tree, relPath);
  if (node === undefined || node.kind !== 'file') {
    return toolError(`Path was not found in the workspace: ${relPath}`);
  }
  if (
    isBinaryPath(node.workspaceRelPath) ||
    matchSensitiveFile(
      node.workspaceRelPath,
      session.config.sensitiveFiles,
      session.access.innerRelPath?.(node.workspaceRelPath),
    ) !== undefined
  ) {
    return toolJson({ sourcePath: node.workspaceRelPath, relatedFiles: [] });
  }
  const customRoot = toWorkspaceRelative(args.customRoot ?? '') ?? '';
  let candidates: RelatedFileCandidate[];
  if (host.findRelatedFiles !== undefined) {
    candidates = await host.findRelatedFiles(
      resolved.workspace.name,
      node.workspaceRelPath,
      customRoot,
    );
  } else {
    let text = '';
    try {
      const size = await session.access.fileSize(node.workspaceRelPath);
      if (size <= MAX_RANGED_FILE_BYTES) {
        const sample = await session.access.readFileSample(
          node.workspaceRelPath,
          BINARY_SAMPLE_BYTES,
        );
        if (!isBinary(node.workspaceRelPath, sample)) {
          const bytes =
            size <= sample.byteLength
              ? sample
              : await session.access.readFileBytes(node.workspaceRelPath);
          text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        }
      }
    } catch {
      text = '';
    }
    const cacheKey = headlessRelatedCacheKey(session, resolved.workspace.name);
    const aliasRules = await aliasRulesForSource(
      cacheKey,
      session.tree,
      session.access,
      node.workspaceRelPath,
    );
    const imports = scanImports(
      session.tree,
      node.workspaceRelPath,
      text,
      aliasRules,
    );
    const reverseSource: ReverseImportSource = {
      tree: session.tree,
      readText: (relPath) =>
        readBoundedUtf8Text(session.access, relPath, MAX_INDEXED_FILE_BYTES),
      fileByteLength: async (relPath) => {
        try {
          return await session.access.fileSize(relPath);
        } catch {
          return undefined;
        }
      },
      aliasRulesForFile: (relPath) =>
        aliasRulesForSource(cacheKey, session.tree, session.access, relPath),
      acceptFile: (relPath) =>
        matchSensitiveFile(
          relPath,
          session.config.sensitiveFiles,
          session.access.innerRelPath?.(relPath),
        ) === undefined && !isBinaryPath(relPath),
    };
    const importedBy = await findReverseImporters(
      cacheKey,
      reverseSource,
      node.workspaceRelPath,
    );
    candidates = mergeRelatedCandidates(
      session.tree,
      node.workspaceRelPath,
      [...imports, ...importedBy],
      customRoot,
    );
  }
  return toolJson({
    sourcePath: node.workspaceRelPath,
    relatedFiles: candidates,
  });
}

async function listContextPresets(
  host: McpToolHost,
  workspaceFolder: string | undefined,
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  await prepareSessionTree(resolved.workspace.session);
  const loaded = await resolved.workspace.session.presetStore.load();
  return toolJson(
    loaded.presets.map((preset) => ({
      name: preset.name,
      scope: preset.scope,
      mode: preset.mode ?? 'standalone',
      ...(preset.filePath !== undefined ? { filePath: preset.filePath } : {}),
      ...(preset.targetPartMaxKB !== undefined
        ? { targetPartMaxKB: preset.targetPartMaxKB }
        : {}),
      ...(preset.mode === 'split' && preset.parts !== undefined
        ? {
            parts: preset.parts.map((part) => ({
              id: part.id,
              title: part.title,
              fileCount: part.files.length,
            })),
          }
        : {}),
      customRoot: preset.customRoot,
      documentTitle: preset.documentTitle,
      hasPreamble:
        preset.documentPreamble !== undefined &&
        preset.documentPreamble.trim() !== '',
      fileCount: preset.files.length,
      files: preset.files.map((file) => file.workspaceRelPath),
      updatedAt: preset.updatedAt,
    })),
  );
}

async function getPresetContext(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    name: string;
    scope?: PresetScope;
    filePath?: string;
    partId?: string;
    outputFormat?: OutputFormat;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  await prepareSessionTree(session);
  const loaded = await session.presetStore.load();
  const picked = pickPreset(
    loaded.presets,
    args.name,
    args.scope,
    args.filePath,
  );
  if (!picked.ok) {
    return toolError(picked.message);
  }

  const format =
    args.outputFormat ??
    picked.preset.outputFormat ??
    session.config.outputFormat;

  if (picked.preset.mode === 'split') {
    const rawParts = picked.preset.parts ?? [];
    const requestedPartId = args.partId?.trim();
    if (requestedPartId !== undefined && requestedPartId !== '') {
      if (!rawParts.some((part) => part.id === requestedPartId)) {
        return toolError(
          `Part "${requestedPartId}" was not found in split preset "${picked.preset.name}".`,
        );
      }
    }

    const allSavedPaths = rawParts.flatMap((part) =>
      part.files.map((file) => file.workspaceRelPath),
    );
    await session.ensurePathsInTree(allSavedPaths);
    const missing: string[] = [];
    const presentParts = rawParts.map((part) => {
      const partPresent: SavedPresetFile[] = [];
      for (const file of part.files) {
        const node = findWorkspaceNode(session.tree, file.workspaceRelPath);
        if (node === undefined || node.kind !== 'file') {
          missing.push(file.workspaceRelPath);
          continue;
        }
        partPresent.push(file);
      }
      return {
        id: part.id,
        title: part.title,
        ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
        files: partPresent,
      };
    });

    const notes = picked.note === undefined ? [] : [picked.note];
    if (missing.length > 0) {
      notes.push(`Skipped missing files: ${missing.join(', ')}.`);
    }
    const driftWarnings = missing.map(
      (path) => `${path} no longer exists on disk`,
    );
    const presetMeta = {
      name: picked.preset.name,
      scope: picked.preset.scope,
      mode: 'split' as const,
      missing,
      notes,
      driftWarnings,
    };

    if (allSavedPaths.length === missing.length) {
      auditRead(
        host,
        resolved.workspace.name,
        'mcp-preset',
        format,
        'No preset files remain in the workspace.\n',
        {
          files: 0,
          bytes: 0,
          estimatedTokens: 0,
          redactedMatchCount: 0,
        },
      );
      return toolBundle(
        'No preset files remain in the workspace.\n',
        {
          ok: true,
          markdown: 'No preset files remain in the workspace.\n',
          fileCount: 0,
          totalDocBytes: 0,
          estimatedTokens: 0,
          customRoot: picked.preset.customRoot,
          warnings: [],
          copyBlockers: [],
          errors: [],
          redactedMatchCount: 0,
        },
        presetMeta,
      );
    }

    const splitResult = await session.bundleSavedSplitPreset(
      { ...picked.preset, parts: presentParts },
      {
        outputFormat: format,
        onDriftWarnings: (warnings) => {
          driftWarnings.push(...warnings);
        },
      },
    );

    if (requestedPartId !== undefined && requestedPartId !== '') {
      const matched = splitResult.parts.find(
        (part) => part.id === requestedPartId,
      );
      if (
        matched === undefined ||
        !matched.ok ||
        matched.markdown === undefined
      ) {
        const errs =
          matched !== undefined
            ? [...matched.errors, ...matched.copyBlockers]
            : splitResult.errors;
        return toolError(
          errs.join('\n') || `Could not render part "${requestedPartId}".`,
        );
      }
      auditBundle(host, resolved.workspace.name, 'mcp-preset', format, matched);
      return toolBundle(matched.markdown, matched, {
        ...presetMeta,
        partId: matched.id,
        partTitle: matched.title,
        partIndex: matched.partIndex,
        totalParts: matched.totalParts,
        exceedsTargetMaxKB: matched.exceedsTargetMaxKB,
      });
    }

    if (!splitResult.ok) {
      return toolError(
        [...splitResult.errors, ...splitResult.copyBlockers].join('\n'),
      );
    }

    const joined = [
      ...(splitResult.indexContent !== undefined &&
      splitResult.indexContent !== ''
        ? [splitResult.indexContent]
        : []),
      ...splitResult.parts.map((part) => part.markdown ?? ''),
    ]
      .filter((text) => text !== '')
      .join('\n\n');
    auditRead(host, resolved.workspace.name, 'mcp-preset', format, joined, {
      files: splitResult.totalFileCount,
      bytes: splitResult.totalDocBytes,
      estimatedTokens: splitResult.totalEstimatedTokens,
      redactedMatchCount: splitResult.totalRedactedMatchCount,
    });
    return {
      content: [
        ...(splitResult.indexContent !== undefined &&
        splitResult.indexContent !== ''
          ? [{ type: 'text' as const, text: splitResult.indexContent }]
          : []),
        ...splitResult.parts.map((part) => ({
          type: 'text' as const,
          text: part.markdown ?? '',
        })),
        {
          type: 'text' as const,
          text: JSON.stringify({
            ...presetMeta,
            totalParts: splitResult.parts.length,
            totalFileCount: splitResult.totalFileCount,
            totalDocBytes: splitResult.totalDocBytes,
            estimatedTokens: splitResult.totalEstimatedTokens,
            customRoot: splitResult.customRoot,
            warnings: splitResult.warnings,
            parts: splitResult.parts.map((part) => ({
              id: part.id,
              title: part.title,
              partIndex: part.partIndex,
              suggestedFileName: part.suggestedFileName,
              fileCount: part.fileCount,
              totalDocBytes: part.totalDocBytes,
              estimatedTokens: part.estimatedTokens,
              exceedsTargetMaxKB: part.exceedsTargetMaxKB,
              warnings: part.warnings,
            })),
          }),
        },
      ],
    };
  }

  await session.ensurePathsInTree(
    picked.preset.files.map((file) => file.workspaceRelPath),
  );
  const missing: string[] = [];
  const present: SavedPresetFile[] = [];
  for (const file of picked.preset.files) {
    const node = findWorkspaceNode(session.tree, file.workspaceRelPath);
    if (node === undefined || node.kind !== 'file') {
      missing.push(file.workspaceRelPath);
      continue;
    }
    present.push(file);
  }
  const notes = picked.note === undefined ? [] : [picked.note];
  if (missing.length > 0) {
    notes.push(`Skipped missing files: ${missing.join(', ')}.`);
  }
  const driftWarnings = missing.map(
    (path) => `${path} no longer exists on disk`,
  );
  const presetMeta = {
    name: picked.preset.name,
    scope: picked.preset.scope,
    missing,
    notes,
    driftWarnings,
  };
  if (present.length === 0) {
    auditRead(
      host,
      resolved.workspace.name,
      'mcp-preset',
      format,
      'No preset files remain in the workspace.\n',
      {
        files: 0,
        bytes: 0,
        estimatedTokens: 0,
        redactedMatchCount: 0,
      },
    );
    return toolBundle(
      'No preset files remain in the workspace.\n',
      {
        ok: true,
        markdown: 'No preset files remain in the workspace.\n',
        fileCount: 0,
        totalDocBytes: 0,
        estimatedTokens: 0,
        customRoot: picked.preset.customRoot,
        warnings: [],
        copyBlockers: [],
        errors: [],
        redactedMatchCount: 0,
      },
      presetMeta,
    );
  }
  const result = await session.bundleSavedPreset(
    { ...picked.preset, files: present },
    {
      outputFormat: format,
      onDriftWarnings: (warnings) => {
        driftWarnings.push(...warnings);
      },
    },
  );
  if (!result.ok || result.markdown === undefined) {
    return toolError([...result.errors, ...result.copyBlockers].join('\n'));
  }
  auditBundle(host, resolved.workspace.name, 'mcp-preset', format, result);
  return toolBundle(result.markdown, result, presetMeta);
}

async function saveContextPreset(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    name: string;
    scope?: PresetScope;
    filePath?: string;
    overwrite?: boolean;
    mode?: 'standalone' | 'split';
    documentTitle?: string;
    documentPreamble?: string;
    taskTemplateId?: BuiltInTaskTemplateId;
    taskCustomText?: string;
    scrubReplacements?: Record<string, string>;
    customRoot?: string;
    targetPartMaxKB?: number;
    targetDirectory?: string;
    outputFormat?: OutputFormat;
    entries?: z.infer<typeof presetEntryInput>[];
    parts?: z.infer<typeof splitPartInput>[];
    openInUi?: boolean;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  const name = args.name.trim();
  if (name === '' || name.length > 80) {
    return toolError(
      'Preset name must be a non-empty string of at most 80 characters.',
    );
  }
  const scope = args.scope ?? 'local';

  let targetDirectory: string | undefined;
  if (args.targetDirectory !== undefined) {
    const normalizedDir = toWorkspaceRelative(args.targetDirectory);
    if (
      normalizedDir === undefined ||
      normalizedDir === '' ||
      isGitInternalPath(normalizedDir)
    ) {
      return toolError(
        `Invalid targetDirectory "${args.targetDirectory}". Must be a workspace-relative path outside .git.`,
      );
    }
    targetDirectory = normalizedDir;
  }

  let targetPartMaxKB: number | undefined;
  if (args.targetPartMaxKB !== undefined) {
    const normalizedBudget = normalizePartMaxKB(args.targetPartMaxKB);
    if (normalizedBudget === undefined) {
      return toolError('targetPartMaxKB must be an integer >= 1.');
    }
    targetPartMaxKB = normalizedBudget;
  }

  const mode =
    args.mode ??
    (args.parts !== undefined && args.entries === undefined
      ? 'split'
      : 'standalone');
  if (mode === 'split') {
    if (args.parts === undefined || args.parts.length === 0) {
      return toolError('Split presets require at least one part in "parts".');
    }
  } else if (args.entries === undefined || args.entries.length === 0) {
    return toolError(
      'Standalone presets require at least one entry in "entries".',
    );
  }

  if (session.presetStore === undefined) {
    return toolError('Preset storage is not available in this host.');
  }
  const policyRefused = refusePresetMutationPolicy(session);
  if (policyRefused !== undefined) {
    return policyRefused;
  }

  await prepareSessionTree(session);
  const documentTitle = titled(
    args.documentTitle,
    name,
    session.config.documentTitle,
  );
  const format = args.outputFormat ?? session.config.outputFormat;
  const savedScrub = normalizeScrubReplacements(args.scrubReplacements);
  const savedTaskInstructions = resolveTaskInstructions(
    args.taskTemplateId,
    args.taskCustomText,
  );
  const approvalTargetPath =
    scope === 'shared'
      ? (args.filePath ??
        `${targetDirectory ?? session.config.presets.directories[0] ?? DEFAULT_PRESETS_DIRECTORY}/${presetSlug(name)}.ctx.yaml`)
      : `local preset "${name}"`;

  if (mode === 'split') {
    const splitParts = args.parts;
    if (splitParts === undefined || splitParts.length === 0) {
      return toolError('Split presets require at least one part in "parts".');
    }
    const loaded = await loadAnchoredSplitParts(
      session,
      splitParts,
      args.customRoot,
    );
    if (!loaded.ok) {
      return toolError(loaded.message);
    }
    const anchoredParts = loaded.parts;
    const resolvedCustomRoot = loaded.customRoot;
    const fileCount = anchoredParts.reduce(
      (sum, part) => sum + part.files.length,
      0,
    );
    const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
      workspaceName: resolved.workspace.name,
      actionType: 'preset',
      actionLabel: 'save_context_preset',
      targetPath: approvalTargetPath,
      itemCount: fileCount,
      itemUnit: 'file',
    });
    if (approvalRefused !== undefined) {
      return approvalRefused;
    }

    const preview = await buildSplitBundle(
      session.access,
      session.tree,
      session.config,
      {
        policy: 'stateless',
        documentTitle,
        documentPreamble: args.documentPreamble,
        ...(savedTaskInstructions !== undefined
          ? {
              taskInstructions: savedTaskInstructions,
              taskTemplateId: args.taskTemplateId,
            }
          : {}),
        customRoot: resolvedCustomRoot,
        parts: anchoredParts.map((part) => ({
          id: part.id,
          title: part.title,
          preamble: part.preamble,
          files: part.files.map(savedPresetFileToBundleRequest),
        })),
        targetPartMaxKB,
        ...renderOptions(session, format, savedScrub),
      },
    );

    let presets: ContextPreset[];
    try {
      const snapshot: PresetSnapshot = {
        mode: 'split',
        documentTitle,
        documentPreamble: args.documentPreamble,
        ...(args.taskTemplateId !== undefined && args.taskTemplateId !== 'none'
          ? { taskTemplateId: args.taskTemplateId }
          : {}),
        ...(args.taskCustomText !== undefined
          ? { taskCustomText: args.taskCustomText }
          : {}),
        ...(savedScrub !== undefined ? { scrubReplacements: savedScrub } : {}),
        customRoot: resolvedCustomRoot,
        files: anchoredParts.flatMap((part) => part.files),
        parts: anchoredParts,
        ...(targetPartMaxKB !== undefined ? { targetPartMaxKB } : {}),
        ...(args.outputFormat !== undefined
          ? { outputFormat: args.outputFormat }
          : {}),
      };
      presets = await session.presetStore.save(scope, name, snapshot, {
        overwrite: args.overwrite === true,
        ...(args.filePath !== undefined ? { filePath: args.filePath } : {}),
        ...(targetDirectory !== undefined ? { targetDirectory } : {}),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Could not save the preset.';
      if (message.includes('already exists')) {
        return toolError(
          `A ${scope} preset named "${name}" already exists. Confirm overwriting with the user or choose a distinct name, then call save_context_preset with overwrite: true.`,
        );
      }
      return toolError(message);
    }

    const tokens = preview.ok ? preview.totalEstimatedTokens : 0;
    host.notify(
      `Saved split context preset '${name}' (${scope}, ${anchoredParts.length} parts, ${fileCount} files, ~${formatTokenEstimate(tokens)} est. tokens)`,
    );
    host.presetsChanged(resolved.workspace.name, presets);
    const openInUi = args.openInUi !== false;
    if (openInUi && session.config.mcp.allowUiMutation) {
      const syncParts: SessionSyncPart[] = anchoredParts.map((part) => ({
        id: part.id,
        title: part.title,
        ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
        ...(part.pinned === true ? { pinned: true } : {}),
        filePaths: part.files.map((file) => file.workspaceRelPath),
      }));
      writeSelection(session, {
        action: 'replace',
        mode: 'split',
        parts: syncParts,
        ...(targetPartMaxKB !== undefined ? { targetPartMaxKB } : {}),
        files: anchoredParts.flatMap((part) => part.files),
        customRoot: resolvedCustomRoot,
        customRootProvided: true,
        documentTitle,
        documentPreamble: args.documentPreamble ?? '',
        taskTemplateId: args.taskTemplateId ?? 'none',
        taskCustomText: args.taskCustomText ?? '',
        scrubReplacements: savedScrub ?? null,
        outputFormat: args.outputFormat ?? null,
        activePresetName: name,
        activePresetScope: scope,
        activePresetFilePath: savedPresetFilePath(
          presets,
          name,
          scope,
          args.filePath,
        ),
      });
      host.revealCurated(resolved.workspace.name);
    }
    const savedPreset = findSavedPreset(presets, name, scope, args.filePath);
    const summary: Record<string, unknown> = {
      name,
      scope,
      mode: 'split',
      partCount: anchoredParts.length,
      fileCount,
      totalDocBytes: preview.ok ? preview.totalDocBytes : 0,
      estimatedTokens: tokens,
      sizeWarnings: [
        ...preview.warnings,
        ...preview.copyBlockers,
        ...preview.errors,
      ],
      parts: preview.parts.map((part) => ({
        id: part.id,
        title: part.title,
        fileCount: part.fileCount,
        totalDocBytes: part.totalDocBytes,
        estimatedTokens: part.estimatedTokens,
        exceedsTargetMaxKB: part.exceedsTargetMaxKB,
      })),
    };
    if (scope === 'shared' && savedPreset?.filePath !== undefined) {
      summary.filePath = savedPreset.filePath;
    }
    return toolJson(summary);
  }

  const standaloneEntries = args.entries;
  if (standaloneEntries === undefined || standaloneEntries.length === 0) {
    return toolError(
      'Standalone presets require at least one entry in "entries".',
    );
  }
  await session.ensurePathsInTree(standaloneEntries.map((entry) => entry.path));
  const validated = await session.validateEntries({
    customRoot: args.customRoot,
    entries: standaloneEntries.map(asCurated),
  });
  if (!validated.ok) {
    return toolError(validated.errors.join('\n'));
  }
  const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
    workspaceName: resolved.workspace.name,
    actionType: 'preset',
    actionLabel: 'save_context_preset',
    targetPath: approvalTargetPath,
    itemCount: validated.files.length,
    itemUnit: 'file',
  });
  if (approvalRefused !== undefined) {
    return approvalRefused;
  }
  const preview = await session.bundle({
    policy: 'stateless',
    documentTitle,
    documentPreamble: args.documentPreamble,
    ...(savedTaskInstructions !== undefined
      ? {
          taskInstructions: savedTaskInstructions,
          taskTemplateId: args.taskTemplateId,
        }
      : {}),
    customRoot: validated.customRoot,
    files: normalizedRequests(validated.files),
    ...renderOptions(session, format, savedScrub),
  });
  let presets: ContextPreset[];
  let anchoredFiles: SavedPresetFile[];
  try {
    anchoredFiles = await attachRangeAnchors(
      validated.files.map(toSavedFile),
      (workspaceRelPath) =>
        readAnchorText(
          session.access,
          workspaceRelPath,
          session.config.sensitiveFiles,
        ),
    );
    const snapshot: PresetSnapshot = {
      mode: 'standalone',
      documentTitle,
      documentPreamble: args.documentPreamble,
      ...(args.taskTemplateId !== undefined && args.taskTemplateId !== 'none'
        ? { taskTemplateId: args.taskTemplateId }
        : {}),
      ...(args.taskCustomText !== undefined
        ? { taskCustomText: args.taskCustomText }
        : {}),
      ...(savedScrub !== undefined ? { scrubReplacements: savedScrub } : {}),
      customRoot: validated.customRoot,
      files: anchoredFiles,
      ...(args.outputFormat !== undefined
        ? { outputFormat: args.outputFormat }
        : {}),
    };
    presets = await session.presetStore.save(scope, name, snapshot, {
      overwrite: args.overwrite === true,
      ...(args.filePath !== undefined ? { filePath: args.filePath } : {}),
      ...(targetDirectory !== undefined ? { targetDirectory } : {}),
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Could not save the preset.';
    if (message.includes('already exists')) {
      return toolError(
        `A ${scope} preset named "${name}" already exists. Confirm overwriting with the user or choose a distinct name, then call save_context_preset with overwrite: true.`,
      );
    }
    return toolError(message);
  }
  const tokens = preview.ok ? preview.estimatedTokens : 0;
  const fileCount = validated.files.length;
  host.notify(
    `Saved context preset '${name}' (${scope}, ${fileCount} files, ~${formatTokenEstimate(tokens)} est. tokens)`,
  );
  host.presetsChanged(resolved.workspace.name, presets);
  const openInUi = args.openInUi !== false;
  if (openInUi && session.config.mcp.allowUiMutation) {
    writeSelection(session, {
      action: 'replace',
      mode: 'standalone',
      files: anchoredFiles,
      customRoot: validated.customRoot,
      customRootProvided: true,
      documentTitle,
      documentPreamble: args.documentPreamble ?? '',
      taskTemplateId: args.taskTemplateId ?? 'none',
      taskCustomText: args.taskCustomText ?? '',
      scrubReplacements: savedScrub ?? null,
      outputFormat: args.outputFormat ?? null,
      activePresetName: name,
      activePresetScope: scope,
      activePresetFilePath: savedPresetFilePath(
        presets,
        name,
        scope,
        args.filePath,
      ),
    });
    host.revealCurated(resolved.workspace.name);
  }
  const savedPreset = findSavedPreset(presets, name, scope, args.filePath);
  const summary: Record<string, unknown> = {
    name,
    scope,
    mode: 'standalone',
    fileCount,
    totalDocBytes: preview.ok ? preview.totalDocBytes : 0,
    estimatedTokens: tokens,
    sizeWarnings: previewWarnings(preview),
  };
  if (scope === 'shared' && savedPreset?.filePath !== undefined) {
    summary.filePath = savedPreset.filePath;
  }
  return toolJson(summary);
}

async function crystallizeContextSnapshot(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    source?: 'active' | 'preset';
    presetName?: string;
    scope?: PresetScope;
    filePath?: string;
    outputFormat?: OutputFormat;
    snapshotsDir?: string;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;

  let snapshotsDir: string | undefined;
  if (args.snapshotsDir !== undefined) {
    const normalizedDir = toWorkspaceRelative(args.snapshotsDir);
    if (
      normalizedDir === undefined ||
      normalizedDir === '' ||
      isGitInternalPath(normalizedDir)
    ) {
      return toolError(
        `Invalid snapshotsDir "${args.snapshotsDir}". Must be a workspace-relative path outside .git.`,
      );
    }
    snapshotsDir = normalizedDir;
  }

  const source = args.source ?? 'active';
  const presetName = source === 'preset' ? (args.presetName?.trim() ?? '') : '';
  if (source === 'preset' && presetName === '') {
    return toolError('Pass presetName when source is "preset".');
  }

  if (typeof host.crystallizeSnapshot !== 'function') {
    return toolError('Snapshot storage is not available in this host.');
  }

  const policyRefused = refusePresetMutationPolicy(session);
  if (policyRefused !== undefined) {
    return policyRefused;
  }

  const targetDir = snapshotsDir ?? session.config.snapshots.directory;
  await prepareSessionTree(session);

  if (source === 'preset') {
    const loaded = await session.presetStore.load();
    const picked = pickPreset(
      loaded.presets,
      presetName,
      args.scope,
      args.filePath,
    );
    if (!picked.ok) {
      return toolError(picked.message);
    }
    const format =
      args.outputFormat ??
      picked.preset.outputFormat ??
      session.config.outputFormat;

    const presetOwnerKey =
      picked.preset.multiRoot === true
        ? undefined
        : picked.preset.ownerFolderKey;
    const presetPaths =
      picked.preset.mode === 'split'
        ? (picked.preset.parts ?? []).flatMap((part) =>
            part.files.map((file) => file.workspaceRelPath),
          )
        : picked.preset.files.map((file) => file.workspaceRelPath);
    const presetRouting = {
      ...(presetOwnerKey !== undefined
        ? { ownerFolderKey: presetOwnerKey }
        : {}),
      sourcePaths: presetPaths,
    };

    if (picked.preset.mode === 'split') {
      const splitResult = await session.bundleSavedSplitPreset(picked.preset, {
        outputFormat: format,
      });
      if (!splitResult.ok) {
        return toolError(
          [...splitResult.errors, ...splitResult.copyBlockers].join('\n'),
        );
      }
      const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
        workspaceName: resolved.workspace.name,
        actionType: 'snapshot',
        actionLabel: 'crystallize_context_snapshot',
        targetPath: targetDir,
        itemCount: splitResult.parts.length + 1,
        itemUnit: 'file',
      });
      if (approvalRefused !== undefined) {
        return approvalRefused;
      }
      const crystallized = await host.crystallizeSnapshot(
        resolved.workspace.name,
        {
          kind: 'split',
          bundle: splitResult,
          presetName: picked.preset.name,
          snapshotsDir: targetDir,
          ...crystallizeScrubField(session, picked.preset.scrubReplacements),
          ...presetRouting,
        },
      );
      host.notify(
        `Crystallized ${crystallized.writtenFiles.length} snapshot file(s) for preset '${picked.preset.name}'.`,
      );
      return toolJson({
        source: 'preset',
        mode: 'split',
        presetName: picked.preset.name,
        scope: picked.preset.scope,
        metadata: crystallized.metadata,
        writtenFiles: crystallized.writtenFiles,
      });
    }

    const result = await session.bundleSavedPreset(picked.preset, {
      outputFormat: format,
    });
    if (!result.ok || result.markdown === undefined) {
      return toolError([...result.errors, ...result.copyBlockers].join('\n'));
    }
    const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
      workspaceName: resolved.workspace.name,
      actionType: 'snapshot',
      actionLabel: 'crystallize_context_snapshot',
      targetPath: targetDir,
      itemCount: 1,
      itemUnit: 'file',
    });
    if (approvalRefused !== undefined) {
      return approvalRefused;
    }
    const crystallized = await host.crystallizeSnapshot(
      resolved.workspace.name,
      {
        kind: 'standalone',
        content: result.markdown,
        format,
        title: picked.preset.documentTitle,
        presetName: picked.preset.name,
        snapshotsDir: targetDir,
        redactedMatchCount: result.redactedMatchCount,
        ...crystallizeScrubField(session, picked.preset.scrubReplacements),
        ...presetRouting,
      },
    );
    host.notify(`Crystallized snapshot for preset '${picked.preset.name}'.`);
    return toolJson({
      source: 'preset',
      mode: 'standalone',
      presetName: picked.preset.name,
      scope: picked.preset.scope,
      metadata: crystallized.metadata,
      writtenFiles: crystallized.writtenFiles,
    });
  }

  if (session.snapshot.files.length === 0) {
    return toolError('No files are currently checked in Code Context Builder.');
  }
  if (
    session.snapshot.mode === 'split' &&
    (session.snapshot.parts?.length ?? 0) > 0
  ) {
    const split = await session.bundleActiveSplit(args.outputFormat);
    if (!split.ok || split.copyBlockers.length > 0 || split.errors.length > 0) {
      return toolError(
        [...split.copyBlockers, ...split.errors].join('\n') ||
          'Could not render the active split context.',
      );
    }
    const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
      workspaceName: resolved.workspace.name,
      actionType: 'snapshot',
      actionLabel: 'crystallize_context_snapshot',
      targetPath: targetDir,
      itemCount: split.parts.length + 1,
      itemUnit: 'file',
    });
    if (approvalRefused !== undefined) {
      return approvalRefused;
    }
    const crystallized = await host.crystallizeSnapshot(
      resolved.workspace.name,
      {
        kind: 'split',
        bundle: split,
        presetName: session.snapshot.activePresetName,
        snapshotsDir: targetDir,
        ...crystallizeScrubField(session, session.snapshot.scrubReplacements),
        sourcePaths: session.snapshot.files.map(
          (file) => file.workspaceRelPath,
        ),
      },
    );
    host.notify(
      `Crystallized active split context snapshot (${split.parts.length} part(s) + index).`,
    );
    return toolJson({
      source: 'active',
      mode: 'split',
      ...(session.snapshot.activePresetName !== undefined
        ? { presetName: session.snapshot.activePresetName }
        : {}),
      metadata: crystallized.metadata,
      writtenFiles: crystallized.writtenFiles,
    });
  }
  const active = await bundleSnapshot(session, 'active', args.outputFormat);
  if (
    !active.ok ||
    active.markdown === undefined ||
    active.copyBlockers.length > 0 ||
    active.errors.length > 0
  ) {
    return toolError(
      [...active.copyBlockers, ...active.errors].join('\n') ||
        'Could not render the active context.',
    );
  }
  const approvalRefused = await confirmDiskMutationOrRefuse(host, session, {
    workspaceName: resolved.workspace.name,
    actionType: 'snapshot',
    actionLabel: 'crystallize_context_snapshot',
    targetPath: targetDir,
    itemCount: 1,
    itemUnit: 'file',
  });
  if (approvalRefused !== undefined) {
    return approvalRefused;
  }
  const format =
    args.outputFormat ??
    session.snapshot.outputFormat ??
    session.config.outputFormat;
  const crystallized = await host.crystallizeSnapshot(resolved.workspace.name, {
    kind: 'standalone',
    content: active.markdown,
    format,
    title: session.snapshot.documentTitle,
    presetName: session.snapshot.activePresetName,
    snapshotsDir: targetDir,
    redactedMatchCount: active.redactedMatchCount,
    ...crystallizeScrubField(session, session.snapshot.scrubReplacements),
    sourcePaths: session.snapshot.files.map((file) => file.workspaceRelPath),
  });
  host.notify(
    `Crystallized active context snapshot (${crystallized.writtenFiles[0]?.path ?? 'snapshot'}).`,
  );
  return toolJson({
    source: 'active',
    mode: 'standalone',
    ...(session.snapshot.activePresetName !== undefined
      ? { presetName: session.snapshot.activePresetName }
      : {}),
    metadata: crystallized.metadata,
    writtenFiles: crystallized.writtenFiles,
  });
}

async function loadAnchoredSplitParts(
  session: BuilderSession,
  parts: readonly z.infer<typeof splitPartInput>[],
  customRoot: string | undefined,
): Promise<
  | { ok: true; customRoot: string; parts: PresetPart[] }
  | { ok: false; message: string }
> {
  const seenPartIds = new Set<string>();
  for (const part of parts) {
    const id = part.id.trim();
    if (id === '') {
      return {
        ok: false,
        message: 'Every split part must have a non-empty id.',
      };
    }
    if (seenPartIds.has(id)) {
      return { ok: false, message: `Duplicate split part id: ${id}` };
    }
    seenPartIds.add(id);
  }
  await session.ensurePathsInTree(
    parts.flatMap((part) => part.entries.map((entry) => entry.path)),
  );
  const validatedParts: {
    id: string;
    title: string;
    preamble?: string;
    files: NormalizedEntry[];
  }[] = [];
  const seenFiles = new Set<string>();
  let resolvedCustomRoot = toWorkspaceRelative(customRoot ?? '') ?? '';
  for (const part of parts) {
    const validated = await session.validateEntries({
      customRoot,
      entries: part.entries.map(asCurated),
    });
    if (!validated.ok) {
      return { ok: false, message: validated.errors.join('\n') };
    }
    resolvedCustomRoot = validated.customRoot;
    for (const file of validated.files) {
      if (seenFiles.has(file.workspaceRelPath)) {
        return {
          ok: false,
          message: `File "${file.workspaceRelPath}" appears in multiple parts. Each file can only belong to one part.`,
        };
      }
      seenFiles.add(file.workspaceRelPath);
    }
    const partTitle =
      part.title.trim() !== '' ? part.title.trim() : part.id.trim();
    validatedParts.push({
      id: part.id.trim(),
      title: partTitle,
      ...(part.preamble !== undefined && part.preamble.trim() !== ''
        ? { preamble: part.preamble }
        : {}),
      files: validated.files,
    });
  }
  const anchoredParts: PresetPart[] = [];
  for (const part of validatedParts) {
    const anchoredFiles = await attachRangeAnchors(
      part.files.map(toSavedFile),
      (workspaceRelPath) =>
        readAnchorText(
          session.access,
          workspaceRelPath,
          session.config.sensitiveFiles,
        ),
    );
    anchoredParts.push({
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      files: anchoredFiles,
    });
  }
  return { ok: true, customRoot: resolvedCustomRoot, parts: anchoredParts };
}

function mergeCuratedParts(
  currentParts: readonly SessionSyncPart[] | undefined,
  currentFiles: readonly SavedPresetFile[],
  incoming: readonly PresetPart[],
): { parts: SessionSyncPart[]; files: SavedPresetFile[] } {
  const incomingPaths = new Set(
    incoming.flatMap((part) => part.files.map((file) => file.workspaceRelPath)),
  );
  const parts: SessionSyncPart[] = (currentParts ?? []).map((part) => ({
    ...part,
    filePaths: part.filePaths.filter((path) => !incomingPaths.has(path)),
  }));
  const files = currentFiles.map((file) => ({ ...file }));
  const partIndexById = new Map(parts.map((part, index) => [part.id, index]));
  const fileIndexByPath = new Map(
    files.map((file, index) => [file.workspaceRelPath, index]),
  );
  for (const part of incoming) {
    const filePaths = part.files.map((file) => file.workspaceRelPath);
    const next: SessionSyncPart = {
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      ...(part.pinned === true ? { pinned: true } : {}),
      filePaths,
    };
    const index = partIndexById.get(part.id);
    if (index === undefined) {
      partIndexById.set(part.id, parts.length);
      parts.push(next);
    } else {
      const mergedPaths = [...(parts[index]?.filePaths ?? [])];
      const seenPaths = new Set(mergedPaths);
      for (const path of filePaths) {
        if (!seenPaths.has(path)) {
          seenPaths.add(path);
          mergedPaths.push(path);
        }
      }
      const previous = parts[index];
      parts[index] = {
        ...next,
        filePaths: mergedPaths,
        ...(previous?.pinned === true ? { pinned: true } : {}),
      };
    }
    for (const file of part.files) {
      const fileIndex = fileIndexByPath.get(file.workspaceRelPath);
      if (fileIndex === undefined) {
        fileIndexByPath.set(file.workspaceRelPath, files.length);
        files.push({ ...file });
      } else {
        files[fileIndex] = { ...file };
      }
    }
  }
  return {
    parts: parts.filter((part) => part.filePaths.length > 0),
    files,
  };
}

async function curateUiSelection(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    action?: 'replace' | 'append';
    mode?: 'standalone' | 'split';
    entries?: z.infer<typeof presetEntryInput>[];
    parts?: z.infer<typeof splitPartInput>[];
    targetPartMaxKB?: number;
    customRoot?: string;
    documentTitle?: string;
    documentPreamble?: string;
    taskTemplateId?: BuiltInTaskTemplateId;
    taskCustomText?: string;
    scrubReplacements?: Record<string, string>;
    revealPanel?: boolean;
    outputFormat?: OutputFormat;
  },
): Promise<CallToolResult> {
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  if (!session.config.mcp.allowUiMutation) {
    return toolError(UI_MUTATION_DISABLED);
  }
  await prepareSessionTree(session);
  const action = args.action ?? 'replace';
  if (
    args.mode === 'split' &&
    (args.parts === undefined || args.parts.length === 0)
  ) {
    return toolError('Split curation requires at least one part in "parts".');
  }
  if (
    args.parts !== undefined &&
    args.parts.length > 0 &&
    args.mode !== 'standalone'
  ) {
    return curateSplitSelection(
      host,
      resolved.workspace.name,
      session,
      action,
      args,
    );
  }
  if (args.entries === undefined || args.entries.length === 0) {
    return toolError(
      'Add at least one entry, or pass parts to stage a split selection.',
    );
  }
  const customRootProvided = args.customRoot !== undefined;
  await session.ensurePathsInTree(args.entries.map((entry) => entry.path));
  const validated = await session.validateEntries({
    customRoot: customRootProvided
      ? args.customRoot
      : action === 'append'
        ? session.snapshot.customRoot
        : undefined,
    entries: args.entries.map(asCurated),
  });
  if (!validated.ok) {
    return toolError(validated.errors.join('\n'));
  }
  const normalizedScrub = normalizeScrubReplacements(args.scrubReplacements);
  writeSelection(session, {
    action,
    mode: action === 'replace' ? 'standalone' : session.snapshot.mode,
    ...(action === 'append' &&
    session.snapshot.mode === 'split' &&
    session.snapshot.parts !== undefined
      ? {
          parts: session.snapshot.parts,
          targetPartMaxKB: session.snapshot.targetPartMaxKB,
        }
      : {}),
    files: validated.files.map(toSavedFile),
    customRoot: validated.customRoot,
    customRootProvided,
    documentTitle: args.documentTitle,
    documentPreamble: args.documentPreamble,
    ...(args.taskTemplateId !== undefined
      ? { taskTemplateId: args.taskTemplateId }
      : {}),
    ...(args.taskCustomText !== undefined
      ? { taskCustomText: args.taskCustomText }
      : {}),
    ...(args.scrubReplacements !== undefined
      ? { scrubReplacements: normalizedScrub ?? null }
      : {}),
    ...(args.outputFormat !== undefined
      ? { outputFormat: args.outputFormat }
      : {}),
    ...(action === 'replace'
      ? {
          activePresetName: '',
          activePresetScope: null,
          activePresetFilePath: null,
        }
      : {}),
  });
  if (args.revealPanel !== false) {
    host.revealCurated(resolved.workspace.name);
  }
  if (isSplitSession(session)) {
    const preview = await session.bundleSplit('stateless', args.outputFormat);
    return toolJson({
      fileCount: session.snapshot.files.length,
      totalDocBytes: preview.totalDocBytes,
      estimatedTokens: preview.totalEstimatedTokens,
      customRoot: session.snapshot.customRoot,
      warnings: [
        ...preview.warnings,
        ...preview.copyBlockers,
        ...preview.errors,
      ],
      mode: 'split',
      partCount: preview.parts.length,
    });
  }
  const preview = await bundleSnapshot(session, 'stateless', args.outputFormat);
  return toolJson({
    fileCount: session.snapshot.files.length,
    totalDocBytes: preview.ok ? preview.totalDocBytes : 0,
    estimatedTokens: preview.ok ? preview.estimatedTokens : 0,
    customRoot: session.snapshot.customRoot,
    warnings: previewWarnings(preview),
  });
}

async function curateSplitSelection(
  host: McpToolHost,
  workspaceName: string,
  session: BuilderSession,
  action: 'replace' | 'append',
  args: {
    parts?: z.infer<typeof splitPartInput>[];
    targetPartMaxKB?: number;
    customRoot?: string;
    documentTitle?: string;
    documentPreamble?: string;
    taskTemplateId?: BuiltInTaskTemplateId;
    taskCustomText?: string;
    scrubReplacements?: Record<string, string>;
    revealPanel?: boolean;
    outputFormat?: OutputFormat;
  },
): Promise<CallToolResult> {
  const parts = args.parts ?? [];
  const customRootProvided = args.customRoot !== undefined;
  const rootForValidation = customRootProvided
    ? args.customRoot
    : action === 'append'
      ? session.snapshot.customRoot
      : undefined;
  const loaded = await loadAnchoredSplitParts(
    session,
    parts,
    rootForValidation,
  );
  if (!loaded.ok) {
    return toolError(loaded.message);
  }
  const merged =
    action === 'append'
      ? mergeCuratedParts(
          session.snapshot.parts,
          session.snapshot.files,
          loaded.parts,
        )
      : {
          parts: loaded.parts.map((part) => ({
            id: part.id,
            title: part.title,
            ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
            ...(part.pinned === true ? { pinned: true } : {}),
            filePaths: part.files.map((file) => file.workspaceRelPath),
          })),
          files: loaded.parts.flatMap((part) => part.files),
        };
  if (merged.parts.length === 0 || merged.files.length === 0) {
    return toolError('Split curation requires at least one file.');
  }
  const normalizedScrub = normalizeScrubReplacements(args.scrubReplacements);
  const targetPartMaxKB =
    args.targetPartMaxKB ?? session.snapshot.targetPartMaxKB;
  writeSelection(session, {
    action,
    mode: 'split',
    parts: merged.parts,
    ...(targetPartMaxKB !== undefined ? { targetPartMaxKB } : {}),
    files:
      action === 'append'
        ? loaded.parts.flatMap((part) => part.files)
        : merged.files,
    customRoot: loaded.customRoot,
    customRootProvided,
    documentTitle: args.documentTitle,
    documentPreamble: args.documentPreamble,
    ...(args.taskTemplateId !== undefined
      ? { taskTemplateId: args.taskTemplateId }
      : {}),
    ...(args.taskCustomText !== undefined
      ? { taskCustomText: args.taskCustomText }
      : {}),
    ...(args.scrubReplacements !== undefined
      ? { scrubReplacements: normalizedScrub ?? null }
      : {}),
    ...(args.outputFormat !== undefined
      ? { outputFormat: args.outputFormat }
      : {}),
    ...(action === 'replace'
      ? {
          activePresetName: '',
          activePresetScope: null,
          activePresetFilePath: null,
        }
      : {}),
  });
  if (args.revealPanel !== false) {
    host.revealCurated(workspaceName);
  }
  const preview = await session.bundleSplit('stateless', args.outputFormat);
  return toolJson({
    fileCount: session.snapshot.files.length,
    totalDocBytes: preview.totalDocBytes,
    estimatedTokens: preview.totalEstimatedTokens,
    customRoot: session.snapshot.customRoot,
    warnings: [...preview.warnings, ...preview.copyBlockers, ...preview.errors],
    mode: 'split',
    partCount: preview.parts.length,
  });
}

async function listKnowledgeBasesTool(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    kbDir?: string;
    statusFilter?: 'all' | KbEntryStatus;
    includeDescriptions?: boolean;
  },
): Promise<CallToolResult> {
  if (host.workspaces().length > 1) {
    return toolError(KB_MULTI_ROOT_ERROR);
  }
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  if (session.isMultiRoot === true) {
    return toolError(KB_MULTI_ROOT_ERROR);
  }
  const store = host.kbStoreFor?.(resolved.workspace.name);
  if (store === undefined) {
    return toolError(KB_STORE_UNAVAILABLE);
  }

  let requestedKbDir: string | undefined;
  if (args.kbDir !== undefined && args.kbDir.trim() !== '') {
    const normalized = toWorkspaceRelative(args.kbDir);
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      return toolError(
        `Invalid kbDir "${args.kbDir}". Must be a workspace-relative path outside .git.`,
      );
    }
    requestedKbDir = normalized;
  }

  const rawKbs =
    requestedKbDir !== undefined
      ? (() =>
          store
            .get(requestedKbDir)
            .then((kb) => (kb === undefined ? [] : [kb])))()
      : store.discover(session.config.knowledgeBases.globs);

  const statusFilter = args.statusFilter ?? 'all';
  const includeDescriptions = args.includeDescriptions !== false;
  const discovered = await rawKbs;
  const knowledgeBases = discovered
    .map((kb) => {
      const filteredEntries =
        statusFilter === 'all'
          ? kb.entries
          : kb.entries.filter((entry) => entry.status === statusFilter);
      const entries = includeDescriptions
        ? filteredEntries
        : filteredEntries.map((entry) => ({
            targetPath: entry.targetPath,
            workspaceRelPath: entry.workspaceRelPath,
            artifactRelPath: entry.artifactRelPath,
            status: entry.status,
            ...(entry.sourceBytes !== undefined
              ? { sourceBytes: entry.sourceBytes }
              : {}),
            ...(entry.currentBytes !== undefined
              ? { currentBytes: entry.currentBytes }
              : {}),
            ...(entry.updatedAt !== undefined
              ? { updatedAt: entry.updatedAt }
              : {}),
          }));
      return {
        ...kb,
        entries,
      };
    })
    .filter(
      (kb) =>
        requestedKbDir !== undefined ||
        statusFilter === 'all' ||
        kb.entries.length > 0,
    );

  return toolJson({
    count: knowledgeBases.length,
    knowledgeBases,
  });
}

async function upsertKnowledgeBaseTool(
  host: McpToolHost,
  args: {
    workspaceFolder?: string;
    kbDir?: string;
    slug?: string;
    name?: string;
    description?: string;
    entries?: z.infer<typeof kbEntryInput>[];
    deletePaths?: string[];
    openInUi?: boolean;
  },
): Promise<CallToolResult> {
  if (host.workspaces().length > 1) {
    return toolError(KB_MULTI_ROOT_ERROR);
  }
  const resolved = resolveWorkspace(host, args.workspaceFolder);
  if (!resolved.ok) {
    return toolError(resolved.message);
  }
  const session = resolved.workspace.session;
  if (session.isMultiRoot === true) {
    return toolError(KB_MULTI_ROOT_ERROR);
  }

  let kbDir: string;
  if (args.kbDir !== undefined && args.kbDir.trim() !== '') {
    const normalized = toWorkspaceRelative(args.kbDir);
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      return toolError(
        `Invalid kbDir "${args.kbDir}". Must be a workspace-relative path outside .git.`,
      );
    }
    kbDir = normalized;
  } else {
    kbDir = `.ccb/kb/${kbSlug(args.slug ?? args.name ?? 'default')}`;
  }

  const entries = (args.entries ?? []).map((entry) => ({
    workspaceRelPath: entry.path,
    description: entry.description,
  }));
  const deletePaths = args.deletePaths ?? [];

  if (
    entries.length === 0 &&
    deletePaths.length === 0 &&
    args.name === undefined &&
    args.description === undefined
  ) {
    return toolError(
      'Provide at least one entry, deletePaths item, name, or description.',
    );
  }

  for (const entry of entries) {
    const rel = toWorkspaceRelative(entry.workspaceRelPath);
    if (rel === undefined || rel === '' || isGitInternalPath(rel)) {
      return toolError(
        `Invalid target file path "${entry.workspaceRelPath}". Must be a workspace-relative file outside .git.`,
      );
    }
    if (matchSensitiveFile(rel, session.config.sensitiveFiles) !== undefined) {
      return toolError(
        `Refusing to add sensitive file "${rel}" to Knowledge Base: sensitive files are never read or hashed.`,
      );
    }
    if (entry.description.trim() === '') {
      return toolError(`Description for "${rel}" must be non-empty.`);
    }
  }
  for (const rawDeletePath of deletePaths) {
    const rel = toWorkspaceRelative(rawDeletePath);
    if (rel === undefined || rel === '' || isGitInternalPath(rel)) {
      return toolError(
        `Invalid delete path "${rawDeletePath}". Must be a workspace-relative path outside .git.`,
      );
    }
  }

  const store = host.kbStoreFor?.(resolved.workspace.name);
  if (store === undefined) {
    return toolError(KB_STORE_UNAVAILABLE);
  }

  const refused = await refusePresetMutation(host, session, {
    workspaceName: resolved.workspace.name,
    actionType: 'knowledgeBase',
    actionLabel: 'upsert_knowledge_base',
    targetPath: kbDir,
    itemCount: entries.length + deletePaths.length,
    itemUnit: 'entry',
  });
  if (refused !== undefined) {
    return refused;
  }

  let result;
  try {
    result = await store.upsert({
      kbDir,
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.description !== undefined
        ? { description: args.description }
        : {}),
      entries,
      deletePaths,
      sensitiveFiles: session.config.sensitiveFiles,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Could not upsert the Knowledge Base.';
    return toolError(message);
  }

  host.knowledgeBasesChanged?.(resolved.workspace.name);
  host.notify(
    `Updated Knowledge Base '${result.knowledgeBase.name}' (${result.kbDir}, ${result.writtenArtifacts.length} written, ${result.deletedArtifacts.length} deleted)`,
  );

  if (args.openInUi === true && session.config.mcp.allowUiMutation) {
    const writtenPathSet = new Set(
      entries
        .map((entry) => toWorkspaceRelative(entry.workspaceRelPath))
        .filter((p): p is string => p !== undefined && p !== ''),
    );
    const uiEntries =
      writtenPathSet.size > 0
        ? result.knowledgeBase.entries.filter((entry) =>
            writtenPathSet.has(entry.workspaceRelPath),
          )
        : result.knowledgeBase.entries.filter(
            (entry) => entry.status !== 'missing_target',
          );
    if (uiEntries.length > 0) {
      await prepareSessionTree(session);
      await session.ensurePathsInTree(
        uiEntries.map((entry) => entry.workspaceRelPath),
      );
      const validated = await session.validateEntries({
        entries: uiEntries.map((entry) => ({
          path: entry.workspaceRelPath,
          mode: 'description' as const,
          description: entry.description,
        })),
      });
      if (validated.ok) {
        writeSelection(session, {
          action: 'replace',
          mode: 'standalone',
          files: validated.files.map(toSavedFile),
          customRoot: validated.customRoot,
          customRootProvided: true,
          documentTitle: result.knowledgeBase.name,
          documentPreamble: result.knowledgeBase.description ?? '',
          activePresetName: '',
          activePresetScope: null,
          activePresetFilePath: null,
        });
        host.revealCurated(resolved.workspace.name);
      }
    }
  }

  const matchesGlobs = matchesKbDiscoveryGlobs(
    result.kbDir,
    session.config.knowledgeBases.globs,
  );
  const warning = matchesGlobs
    ? undefined
    : `Knowledge Base directory "${result.kbDir}" is outside codeContextBuilder.knowledgeBases.globs, so list_knowledge_bases will not auto-discover it unless kbDir is passed explicitly or globs are updated.`;

  return toolJson({
    kbDir: result.kbDir,
    anchorRoot: result.anchorRoot,
    name: result.knowledgeBase.name,
    writtenArtifacts: result.writtenArtifacts,
    deletedArtifacts: result.deletedArtifacts,
    entryCount: result.knowledgeBase.entryCount,
    staleCount: result.knowledgeBase.staleCount,
    missingCount: result.knowledgeBase.missingCount,
    ...(warning !== undefined ? { warning } : {}),
  });
}

function bundleSnapshot(
  session: BuilderSession,
  policy: 'active' | 'stateless',
  requested?: OutputFormat,
): Promise<BundleResult> {
  const format =
    requested ?? session.snapshot.outputFormat ?? session.config.outputFormat;
  if (policy === 'active') {
    return session.bundleActive(requested);
  }
  const snapshot = session.snapshot;
  const taskInstructions = resolveTaskInstructions(
    snapshot.taskTemplateId,
    snapshot.taskCustomText,
  );
  return session.bundle({
    policy: 'stateless',
    documentTitle: snapshot.documentTitle,
    documentPreamble: snapshot.documentPreamble,
    ...(taskInstructions !== undefined
      ? { taskInstructions, taskTemplateId: snapshot.taskTemplateId }
      : {}),
    customRoot: snapshot.customRoot,
    totalSizeAck: false,
    gitDiffBaseRef: snapshot.gitDiffBaseRef,
    files: snapshot.files.map((file) => {
      const request: BundleFileRequest = {
        workspaceRelPath: file.workspaceRelPath,
        mode: file.mode,
        description: file.description,
        prependedFileText: file.prependedFileText,
        ranges: file.ranges,
      };
      if (file.sensitive !== undefined) {
        request.sensitive = file.sensitive;
      }
      return request;
    }),
    ...renderOptions(session, format, snapshot.scrubReplacements),
  });
}

function crystallizeScrubField(
  session: BuilderSession,
  scrubOverride?: Record<string, string>,
): { scrubber?: CompiledScrubber } {
  const scrubber = compileScrubber(
    effectiveScrubReplacements(scrubOverride, session.config.scrubReplacements),
  );
  return scrubber === undefined ? {} : { scrubber };
}

function renderOptions(
  session: BuilderSession,
  outputFormat: OutputFormat,
  scrubOverride?: Record<string, string>,
): Pick<BundleRequest, 'outputFormat' | 'redactor' | 'scrubber'> {
  const scrubber = compileScrubber(
    effectiveScrubReplacements(scrubOverride, session.config.scrubReplacements),
  );
  return {
    outputFormat,
    redactor: redactorFor(session.config),
    ...(scrubber !== undefined ? { scrubber } : {}),
  };
}

function concretePaths(
  session: BuilderSession,
  paths: readonly string[],
): { paths: string[]; errors: string[] } {
  const found: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const add = (workspaceRelPath: string): void => {
    if (seen.has(workspaceRelPath)) {
      return;
    }
    seen.add(workspaceRelPath);
    found.push(workspaceRelPath);
  };
  for (const raw of paths) {
    const path = toWorkspaceRelative(raw);
    if (path === undefined) {
      errors.push(`Path escapes the workspace: ${raw}`);
      continue;
    }
    if (path === '' || isGitInternalPath(path)) {
      errors.push(
        path === ''
          ? `Path is not a file: ${raw}`
          : `Refusing .git path: ${raw}`,
      );
      continue;
    }
    const node = findWorkspaceNode(session.tree, path);
    if (node === undefined) {
      errors.push(`Path was not found in the workspace: ${path}`);
      continue;
    }
    if (node.kind === 'directory') {
      for (const child of expandSelection(
        session.tree,
        [path],
        session.config.respectGitignore,
      )) {
        add(child);
      }
      continue;
    }
    add(path);
  }
  return { paths: found, errors };
}

function overlayFile(
  workspaceRelPath: string,
  rangesByFile: Readonly<Record<string, string>> | undefined,
  notesByFile: Readonly<Record<string, string>> | undefined,
): BundleFileRequest {
  const file: BundleFileRequest = { workspaceRelPath };
  const ranges = rangesByFile?.[workspaceRelPath];
  const note = notesByFile?.[workspaceRelPath];
  if (ranges !== undefined && ranges.trim() !== '') {
    file.mode = 'ranges';
    file.ranges = [{ spec: ranges }];
  }
  if (note !== undefined && note.trim() !== '') {
    file.prependedFileText = note;
  }
  return file;
}

function resolveWorkspace(
  host: McpToolHost,
  requested: string | undefined,
): WorkspaceHit {
  const all = host.workspaces();
  if (all.length === 0) {
    return {
      ok: false,
      message: 'Open a workspace folder before using Code Context Builder.',
    };
  }
  const named = requested?.trim() ?? '';
  if (named === '' || named === MULTI_ROOT_SCOPE_ID) {
    const unified = all.filter((workspace) => workspace.session.isMultiRoot);
    const unifiedWorkspace = unified[0];
    if (
      unified.length === 1 &&
      unifiedWorkspace !== undefined &&
      (named === MULTI_ROOT_SCOPE_ID || all.length > 1)
    ) {
      return { ok: true, workspace: unifiedWorkspace };
    }
    if (named === MULTI_ROOT_SCOPE_ID) {
      return uniqueByName(
        all,
        named,
        `No workspace folder named "${named}". Available: ${folderNames(all)}.`,
      );
    }
  }
  if (named !== '') {
    return uniqueByName(
      all,
      named,
      `No workspace folder named "${named}". Available: ${folderNames(all)}.`,
    );
  }
  const only = all[0];
  if (all.length === 1 && only !== undefined) {
    return { ok: true, workspace: only };
  }
  const activeName = host.activeFolderName();
  if (activeName !== undefined) {
    const active = all.filter((workspace) => workspace.name === activeName);
    const match = active[0];
    if (active.length === 1 && match !== undefined) {
      return { ok: true, workspace: match };
    }
    if (active.length > 1) {
      return {
        ok: false,
        message: `More than one workspace folder is named "${activeName}".`,
      };
    }
  }
  return {
    ok: false,
    message: `Multiple workspace folders are open. Pass workspaceFolder. Available: ${folderNames(all)}.`,
  };
}

function uniqueByName(
  all: readonly McpWorkspace[],
  name: string,
  missing: string,
): WorkspaceHit {
  const matches = all.filter((workspace) => workspace.name === name);
  const match = matches[0];
  if (matches.length === 1 && match !== undefined) {
    return { ok: true, workspace: match };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      message: `More than one workspace folder is named "${name}".`,
    };
  }
  return { ok: false, message: missing };
}

function folderNames(all: readonly McpWorkspace[]): string {
  return all.map((workspace) => workspace.name).join(', ');
}

function findSavedPreset(
  presets: readonly ContextPreset[],
  name: string,
  scope: PresetScope,
  filePath: string | undefined,
): ContextPreset | undefined {
  const relative =
    filePath !== undefined ? toWorkspaceRelative(filePath) : undefined;
  if (relative !== undefined) {
    return presets.find((preset) => preset.filePath === relative);
  }
  const named = presets.filter(
    (preset) => preset.name === name && preset.scope === scope,
  );
  return named.length === 1
    ? named[0]
    : (named.find(
        (preset) => fileDirname(preset.filePath) === DEFAULT_PRESETS_DIRECTORY,
      ) ??
        named.find(
          (preset) => fileDirname(preset.filePath) === LEGACY_PRESETS_DIRECTORY,
        ));
}

function savedPresetFilePath(
  presets: readonly ContextPreset[],
  name: string,
  scope: PresetScope,
  filePath: string | undefined,
): string | null {
  if (scope !== 'shared') {
    return null;
  }
  return findSavedPreset(presets, name, scope, filePath)?.filePath ?? null;
}

function pickPreset(
  presets: readonly ContextPreset[],
  rawName: string,
  scope: PresetScope | undefined,
  filePath?: string,
):
  | { ok: true; preset: ContextPreset; note?: string }
  | { ok: false; message: string } {
  const name = rawName.trim();
  if (name === '') {
    return { ok: false, message: 'Enter a preset name.' };
  }
  const requestedPath = filePath?.trim();
  if (requestedPath !== undefined && requestedPath !== '') {
    const relative = toWorkspaceRelative(requestedPath);
    const preset = presets.find((entry) => entry.filePath === relative);
    if (preset === undefined || relative === undefined) {
      return { ok: false, message: `No preset file at "${requestedPath}".` };
    }
    if (preset.name !== name) {
      return {
        ok: false,
        message: `Preset file "${relative}" is named "${preset.name}", not "${name}".`,
      };
    }
    if (scope !== undefined && preset.scope !== scope) {
      return {
        ok: false,
        message: `Preset file "${relative}" is ${preset.scope}, not ${scope}.`,
      };
    }
    return { ok: true, preset };
  }
  const named = presets.filter((preset) => preset.name === name);
  const shared = named.filter((entry) => entry.scope === 'shared');
  if ((scope === 'shared' || scope === undefined) && shared.length > 1) {
    const local = named.find((entry) => entry.scope === 'local');
    if (scope === undefined && local !== undefined) {
      return {
        ok: true,
        preset: local,
        note: `Using the local preset "${name}" because several shared presets have the same name.`,
      };
    }
    const paths = shared
      .map((entry) => entry.filePath)
      .filter((path): path is string => path !== undefined);
    return {
      ok: false,
      message: `Several shared presets are named "${name}": ${paths.join(', ')}. Pass filePath to choose one.`,
    };
  }
  if (scope !== undefined) {
    const preset = named.find((entry) => entry.scope === scope);
    if (preset === undefined) {
      return { ok: false, message: `No ${scope} preset named "${name}".` };
    }
    return { ok: true, preset };
  }
  const local = named.find((entry) => entry.scope === 'local');
  const sharedPreset = shared[0];
  if (local !== undefined && sharedPreset !== undefined) {
    return {
      ok: true,
      preset: local,
      note: `Using the local preset "${name}" because a shared preset has the same name.`,
    };
  }
  const preset = local ?? sharedPreset;
  if (preset === undefined) {
    return { ok: false, message: `No preset named "${name}".` };
  }
  return { ok: true, preset };
}

function writeSelection(
  session: BuilderSession,
  update: {
    action: 'replace' | 'append';
    mode?: PresetMode;
    parts?: readonly SessionSyncPart[];
    targetPartMaxKB?: number;
    files: readonly SavedPresetFile[];
    customRoot: string;
    customRootProvided: boolean;
    documentTitle?: string;
    documentPreamble?: string;
    taskTemplateId?: BuiltInTaskTemplateId;
    taskCustomText?: string;
    scrubReplacements?: Record<string, string> | null;
    outputFormat?: OutputFormat | null;
    activePresetName?: string | null;
    activePresetScope?: PresetScope | null;
    activePresetFilePath?: string | null;
  },
): void {
  const current = session.snapshot;
  const customRoot =
    update.action === 'append' && !update.customRootProvided
      ? current.customRoot
      : update.customRoot;
  const previous = new Map(
    current.files.map((file) => [file.workspaceRelPath, file]),
  );
  const incoming = update.files.map((entry) =>
    toSyncFile(entry, previous.get(entry.workspaceRelPath)),
  );
  const files = update.action === 'append' ? [...current.files] : [];
  const indexByPath = new Map(
    files.map((file, index) => [file.workspaceRelPath, index]),
  );
  for (const file of incoming) {
    const index = indexByPath.get(file.workspaceRelPath);
    if (index === undefined) {
      indexByPath.set(file.workspaceRelPath, files.length);
      files.push(file);
      continue;
    }
    files[index] = file;
  }
  const filteredFiles = files.filter((file) =>
    isInsideCustomRoot(file.workspaceRelPath, customRoot),
  );
  const synced: SessionSyncPayload = {
    documentTitle: update.documentTitle ?? current.documentTitle,
    documentPreamble: update.documentPreamble ?? current.documentPreamble,
    ...(update.taskTemplateId !== undefined
      ? { taskTemplateId: update.taskTemplateId }
      : {}),
    ...(update.taskCustomText !== undefined
      ? { taskCustomText: update.taskCustomText }
      : {}),
    ...(update.scrubReplacements !== undefined
      ? { scrubReplacements: update.scrubReplacements }
      : {}),
    customRoot,
    totalSizeAck: false,
    files: filteredFiles,
  };
  if (
    update.mode === 'split' &&
    update.parts !== undefined &&
    update.parts.length > 0
  ) {
    synced.mode = 'split';
    synced.parts = update.parts.map((part) => ({
      id: part.id,
      title: part.title,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      ...(part.pinned === true ? { pinned: true } : {}),
      filePaths: part.filePaths.filter((path) =>
        isInsideCustomRoot(path, customRoot),
      ),
    }));
  } else if (update.mode === 'standalone') {
    synced.mode = 'standalone';
  }
  if (update.targetPartMaxKB !== undefined) {
    synced.targetPartMaxKB = update.targetPartMaxKB;
  }
  if (current.gitDiffBaseRef !== undefined) {
    synced.gitDiffBaseRef = current.gitDiffBaseRef;
  }
  if (update.outputFormat !== undefined) {
    synced.outputFormat = update.outputFormat;
  }
  if (typeof update.activePresetName === 'string') {
    synced.activePresetName = update.activePresetName;
  }
  if (update.activePresetScope !== undefined) {
    synced.activePresetScope = update.activePresetScope;
  }
  if (update.activePresetFilePath !== undefined) {
    synced.activePresetFilePath = update.activePresetFilePath;
  }
  session.applySync(synced);
}

function asCurated(entry: z.infer<typeof presetEntryInput>): CuratedEntry {
  const curated: CuratedEntry = { path: entry.path };
  if (entry.mode !== undefined) {
    curated.mode = entry.mode;
  }
  if (entry.prependedFileText !== undefined) {
    curated.prependedFileText = entry.prependedFileText;
  }
  if (entry.ranges !== undefined) {
    curated.ranges = entry.ranges.map((range) => ({ ...range }));
  }
  if (entry.description !== undefined) {
    curated.description = entry.description;
  }
  return curated;
}

function normalizedRequests(
  files: readonly NormalizedEntry[],
): BundleFileRequest[] {
  return files.map((entry) => {
    const saved = toSavedFile(entry);
    return {
      workspaceRelPath: saved.workspaceRelPath,
      mode: saved.mode,
      description: saved.description,
      prependedFileText: saved.prependedFileText,
      ranges: saved.ranges,
    };
  });
}

function toSavedFile(entry: NormalizedEntry): SavedPresetFile {
  const forced = entry.sensitive || entry.description === BINARY_DESCRIPTION;
  const file: SavedPresetFile = {
    workspaceRelPath: entry.workspaceRelPath,
    mode: forced ? 'description' : entry.mode,
  };
  if (forced) {
    file.sensitive = true;
  }
  if (entry.description !== undefined) {
    file.description = entry.description;
  }
  if (entry.prependedFileText !== undefined) {
    file.prependedFileText = entry.prependedFileText;
  }
  if (
    file.mode === 'ranges' &&
    entry.ranges !== undefined &&
    entry.ranges.length > 0
  ) {
    file.ranges = entry.ranges.map((range) => ({ ...range }));
  }
  return file;
}

function toSyncFile(
  file: SavedPresetFile,
  previous: SessionSyncFile | undefined,
): SessionSyncFile {
  return {
    ...file,
    sizeWarningAck: previous?.sizeWarningAck ?? false,
    gitignoreAck: previous?.gitignoreAck ?? false,
  };
}

function titled(
  requested: string | undefined,
  name: string,
  fallback: string,
): string {
  if (requested !== undefined && requested.trim() !== '') {
    return requested;
  }
  return name !== '' ? name : fallback;
}

function previewWarnings(result: BundleResult): string[] {
  return [...result.warnings, ...result.copyBlockers, ...result.errors];
}

function refusePresetMutationPolicy(
  session: BuilderSession,
): CallToolResult | undefined {
  if (!session.config.mcp.allowPresetMutation) {
    return toolError(PRESET_MUTATION_DISABLED);
  }
  if (session.config.mcp.presetMutationPolicy === 'never') {
    return toolError(PRESET_MUTATION_NEVER);
  }
  return undefined;
}

async function confirmDiskMutationOrRefuse(
  host: McpToolHost,
  session: BuilderSession,
  details: McpWriteApprovalRequest,
): Promise<CallToolResult | undefined> {
  if (session.config.mcp.presetMutationPolicy === 'always') {
    return undefined;
  }
  const allowed = await host.confirmDiskMutation(
    details.workspaceName,
    details.actionLabel,
    details,
  );
  if (!allowed) {
    return toolError(PRESET_MUTATION_DENIED);
  }
  return undefined;
}

async function refusePresetMutation(
  host: McpToolHost,
  session: BuilderSession,
  details: McpWriteApprovalRequest,
): Promise<CallToolResult | undefined> {
  const policyRefused = refusePresetMutationPolicy(session);
  if (policyRefused !== undefined) {
    return policyRefused;
  }
  return confirmDiskMutationOrRefuse(host, session, details);
}

function resultFormat(
  session: BuilderSession,
  requested: OutputFormat | undefined,
): OutputFormat {
  return (
    requested ?? session.snapshot.outputFormat ?? session.config.outputFormat
  );
}

function auditBundle(
  host: McpToolHost,
  workspace: string,
  action: EgressRecordInput['action'],
  format: string,
  result: BundleResult,
): void {
  auditRead(host, workspace, action, format, result.markdown ?? '', {
    files: result.fileCount,
    bytes: result.totalDocBytes,
    estimatedTokens: result.estimatedTokens,
    redactedMatchCount: result.redactedMatchCount,
  });
}

function auditRead(
  host: McpToolHost,
  workspace: string,
  action: EgressRecordInput['action'],
  format: string,
  content: string,
  stats: {
    files: number;
    bytes: number;
    estimatedTokens: number;
    redactedMatchCount: number;
  },
): void {
  host.recordEgress({
    workspace,
    action,
    format,
    files: stats.files,
    bytes: stats.bytes,
    estimatedTokens: stats.estimatedTokens,
    content,
    redactedMatchCount: stats.redactedMatchCount,
  });
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function toolJson(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function toolBundle(
  markdown: string,
  result: BundleResult,
  extra?: Record<string, unknown>,
): CallToolResult {
  return {
    content: [
      { type: 'text', text: markdown },
      {
        type: 'text',
        text: JSON.stringify({
          fileCount: result.fileCount,
          totalDocBytes: result.totalDocBytes,
          estimatedTokens: result.estimatedTokens,
          customRoot: result.customRoot,
          warnings: result.warnings,
          ...extra,
        }),
      },
    ],
  };
}
