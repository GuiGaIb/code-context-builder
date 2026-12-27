import {
  BINARY_DESCRIPTION,
  SENSITIVE_MANUAL_MESSAGE,
  hardSkipMessage,
} from '@ccb/core/outputState';
import {
  BINARY_SAMPLE_BYTES,
  BYTES_PER_KB,
  MAX_RANGED_FILE_BYTES,
  classifyFileLimit,
  isBinary,
  isBinaryPath,
  normalizeLineEndings,
  sliceLines,
  splitLines,
  utf8ByteLength,
} from '@ccb/core/fileInspector';
import { mapConcurrent } from '@ccb/core/concurrency';
import {
  isKnownTextExtension,
  matchSensitiveFile,
  resolveLanguage,
} from '@ccb/core/globResolver';
import {
  classifyTotalLimit,
  generateMarkdown,
} from '@ccb/core/markdownGenerator';
import type { CompiledScrubber } from '@ccb/core/nameScrubber';
import {
  isGitInternalPath,
  normalizeRelativePath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import {
  evaluateRangeDrift,
  scanLines,
  spanFromSpec,
  type RangeAnchor,
} from '@ccb/core/rangeDrift';
import { parseRangeSpec } from '@ccb/core/rangeParser';
import type { CompiledRedactor } from '@ccb/core/secretRedactor';
import { expandSelection, findWorkspaceNode } from '@ccb/core/selection';
import { estimateTokens } from '@ccb/core/tokenEstimator';
import { orderSelectedFiles, toDisplayRelPath } from '@ccb/core/treeRenderer';
import { diffPayload } from '@ccb/core/unifiedDiff';
import type {
  ExtensionConfig,
  CuratedEntry,
  CuratedSelectionPayload,
  SavedPresetFile,
} from '@ccb/core/protocol';
import type {
  OutputFormat,
  OutputMode,
  ParsedRange,
  SelectedFile,
  SplitPartMeta,
} from '@ccb/core/types';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';

/**
 * Host-side Markdown generation.
 * Sensitive and binary files are always description-only. Their bytes are not read into the bundle.
 */
export interface BundleWorkspaceAccess {
  readFileBytes(workspaceRelPath: string): Promise<Uint8Array>;
  readFileSample(
    workspaceRelPath: string,
    maxBytes: number,
  ): Promise<Uint8Array>;
  fileSize(workspaceRelPath: string): Promise<number>;
  /**
   * Blob at `ref`. `available: false` means this workspace has no Git repository.
   * An available empty `text` means the file is new. Omitted when the caller has no Git access.
   */
  showAtRef?(ref: string, workspaceRelPath: string): Promise<DiffBaseResult>;
  /** Structural symbol outline when `mode === 'outline'`. Omitted when the caller has no LSP access. */
  readOutline?(
    workspaceRelPath: string,
    rawText?: string,
  ): Promise<string | undefined>;
  /**
   * Path inside one mounted folder when `workspaceRelPath` is `<alias>/<inner>`.
   * Sensitive and language globs match either form. Omitted for a single folder.
   */
  innerRelPath?(workspaceRelPath: string): string | undefined;
}

/** Git blob read. `available: false` disables diff mode for the whole request. */
export interface DiffBaseResult {
  available: boolean;
  text: string;
  /** Non-fatal multi-root notice, such as a ref that exists in only some repositories. */
  notice?: string;
}

export type BundlePolicy = 'stateless' | 'active';

export interface BundleFileRequest {
  workspaceRelPath: string;
  mode?: OutputMode;
  description?: string;
  prependedFileText?: string;
  ranges?: { spec: string; prependedText?: string; anchor?: RangeAnchor }[];
  sizeWarningAck?: boolean;
  gitignoreAck?: boolean;
  driftAck?: boolean;
  /**
   * Live session flag. `false` opts out of `sensitiveFiles` only under `policy: 'active'`.
   * `true` forces redaction even when no glob matches. Omitted follows the glob.
   */
  sensitive?: boolean;
}

export function savedPresetFileToBundleRequest(
  file: SavedPresetFile,
): BundleFileRequest {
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
      ...(range.anchor !== undefined ? { anchor: range.anchor } : {}),
    })),
  };
  if (file.sensitive !== undefined) {
    request.sensitive = file.sensitive;
  }
  return request;
}

export interface BundleRequest {
  policy: BundlePolicy;
  documentTitle?: string;
  documentPreamble?: string;
  taskInstructions?: string;
  taskTemplateId?: string;
  customRoot?: string;
  files: BundleFileRequest[];
  totalSizeAck?: boolean;
  /** Omitted means uncommitted changes against `HEAD`. */
  gitDiffBaseRef?: string;
  /** Applied to full, range, outline, and diff bodies. Omitted leaves historical output unredacted. */
  redactor?: CompiledRedactor;
  /** Applied after secret redaction across titles, trees, paths, notes, and code. */
  scrubber?: CompiledScrubber;
  /** Omitted renders Markdown. */
  outputFormat?: OutputFormat;
  /** `warning` omits paths that are not in the tree and records them. Default is `error`. */
  missingFiles?: 'error' | 'warning';
  /** Present when rendering one part of a split context bundle. */
  splitPartMeta?: SplitPartMeta;
}

export interface BundleResult {
  ok: boolean;
  markdown?: string;
  fileCount: number;
  includedFiles?: { displayRelPath: string; mode: OutputMode }[];
  totalDocBytes: number;
  estimatedTokens: number;
  customRoot: string;
  warnings: string[];
  copyBlockers: string[];
  errors: string[];
  redactedMatchCount: number;
}

export interface NormalizedEntry {
  workspaceRelPath: string;
  mode: OutputMode;
  sensitive: boolean;
  description?: string;
  prependedFileText?: string;
  ranges?: { spec: string; prependedText?: string }[];
}

export interface EntryValidationResult {
  ok: boolean;
  customRoot: string;
  files: NormalizedEntry[];
  errors: string[];
}

const ACTIVE_EMPTY_MARKDOWN =
  'No files are currently checked in Code Context Builder.\n';

interface ConcreteFile {
  workspaceRelPath: string;
  mode: OutputMode;
  description?: string;
  prependedFileText?: string;
  ranges?: { spec: string; prependedText?: string; anchor?: RangeAnchor }[];
  sizeWarningAck: boolean;
  gitignoreAck: boolean;
  driftAck: boolean;
  ignored: boolean;
  /** See {@link BundleFileRequest.sensitive}. */
  sensitive?: boolean;
  /** Folder-relative path when `workspaceRelPath` is a multi-root composite path. */
  innerRelPath?: string;
}

export async function buildBundle(
  access: BundleWorkspaceAccess,
  tree: WorkspaceNode,
  config: ExtensionConfig,
  request: BundleRequest,
): Promise<BundleResult> {
  const missingPolicy = request.missingFiles ?? 'error';
  const root = resolveCustomRoot(tree, request.customRoot, missingPolicy);
  if ('error' in root) {
    return failed(root.error, '');
  }

  if (request.files.length === 0) {
    if (request.policy === 'active') {
      return withRootWarning(emptyActive(root.root), root.warning);
    }
    return withRootWarning(
      failed('Select at least one file.', root.root),
      root.warning,
    );
  }

  const listed = listConcreteFiles(
    tree,
    config,
    root.root,
    request.files.map(fileRequest),
    missingPolicy,
  );
  const warnings: string[] =
    root.warning === undefined
      ? [...listed.warnings]
      : [root.warning, ...listed.warnings];
  if (listed.errors.length > 0) {
    return { ...failedMany(listed.errors, root.root), warnings };
  }
  if (listed.files.length === 0) {
    if (request.policy === 'active') {
      const empty = emptyActive(root.root);
      return { ...empty, warnings: [...empty.warnings, ...warnings] };
    }
    return { ...failed('No files matched the request.', root.root), warnings };
  }

  const blockers: string[] = [];
  const errors: string[] = [];
  const selected: SelectedFile[] = [];

  const preparedFiles = await mapConcurrent(listed.files, 8, (file) =>
    prepareFile(
      access,
      config,
      request.policy,
      root.root,
      file,
      request.gitDiffBaseRef,
    ),
  );
  for (const prepared of preparedFiles) {
    warnings.push(...prepared.warnings);
    if (prepared.error !== undefined) {
      errors.push(prepared.error);
      continue;
    }
    if (prepared.blocker !== undefined) {
      blockers.push(prepared.blocker);
      continue;
    }
    if (prepared.selected !== undefined) {
      selected.push(prepared.selected);
    }
  }

  if (errors.length > 0 || blockers.length > 0) {
    return {
      ok: false,
      fileCount: 0,
      totalDocBytes: 0,
      estimatedTokens: 0,
      customRoot: root.root,
      warnings,
      copyBlockers: blockers,
      errors,
      redactedMatchCount: 0,
    };
  }

  const title =
    request.documentTitle !== undefined && request.documentTitle.trim() !== ''
      ? request.documentTitle
      : config.documentTitle;
  const generated = generateMarkdown(
    {
      documentTitle: title,
      documentPreamble: request.documentPreamble,
      ...(request.taskInstructions !== undefined
        ? { taskInstructions: request.taskInstructions }
        : {}),
      ...(request.taskTemplateId !== undefined
        ? { taskTemplateId: request.taskTemplateId }
        : {}),
      customRootRelToWorkspace: root.root,
      treeStyle: config.treeStyle,
      files: selected,
      outputFormat: request.outputFormat,
      ...(request.splitPartMeta !== undefined
        ? { splitPartMeta: request.splitPartMeta }
        : {}),
    },
    request.redactor,
    request.scrubber,
  );
  const totalLevel = classifyTotalLimit(
    generated.totalDocBytes,
    config.totalSoftLimitKB,
    config.totalHardLimitKB,
  );
  if (totalLevel === 'hard') {
    return {
      ok: false,
      fileCount: 0,
      totalDocBytes: 0,
      estimatedTokens: 0,
      customRoot: root.root,
      warnings,
      copyBlockers: ['The document exceeds the hard size limit.'],
      errors: [],
      redactedMatchCount: 0,
    };
  }
  if (
    totalLevel === 'soft' &&
    !(request.policy === 'active' && request.totalSizeAck === true)
  ) {
    warnings.push('The document exceeds the soft size limit.');
  }
  const scrubbedSelected =
    request.scrubber === undefined
      ? selected
      : selected.map((item) => ({
          ...item,
          displayRelPath: request.scrubber!.scrubPath(item.displayRelPath),
        }));
  const includedFiles = orderSelectedFiles(scrubbedSelected).map((item) => ({
    displayRelPath: normalizeRelativePath(item.displayRelPath),
    mode: item.mode,
  }));
  return {
    ok: true,
    markdown: generated.markdown,
    fileCount: selected.length,
    includedFiles,
    totalDocBytes: generated.totalDocBytes,
    estimatedTokens: generated.estimatedTokens,
    customRoot: root.root,
    warnings,
    copyBlockers: [],
    errors: [],
    redactedMatchCount: generated.redactedMatchCount,
  };
}

export async function validateEntries(
  access: BundleWorkspaceAccess,
  tree: WorkspaceNode,
  config: ExtensionConfig,
  input: { customRoot?: string; entries: readonly CuratedEntry[] },
): Promise<EntryValidationResult> {
  const root = resolveCustomRoot(tree, input.customRoot);
  if ('error' in root) {
    return { ok: false, customRoot: '', files: [], errors: [root.error] };
  }
  const listed = listConcreteFiles(
    tree,
    config,
    root.root,
    input.entries.map(curatedRequest),
    'error',
  );
  if (listed.errors.length > 0) {
    return {
      ok: false,
      customRoot: root.root,
      files: [],
      errors: listed.errors,
    };
  }

  const checked = await mapConcurrent(listed.files, 8, (file) =>
    validateConcreteFile(access, config, file),
  );
  const files: NormalizedEntry[] = [];
  const errors: string[] = [];
  for (const item of checked) {
    files.push(...item.files);
    errors.push(...item.errors);
  }

  return { ok: errors.length === 0, customRoot: root.root, files, errors };
}

async function validateConcreteFile(
  access: BundleWorkspaceAccess,
  config: ExtensionConfig,
  file: ConcreteFile,
): Promise<{ files: NormalizedEntry[]; errors: string[] }> {
  const files: NormalizedEntry[] = [];
  const errors: string[] = [];
  const finish = (): { files: NormalizedEntry[]; errors: string[] } => ({
    files,
    errors,
  });
  rememberInner(access, file);
  const sensitiveMessage = matchSensitiveFile(
    file.workspaceRelPath,
    config.sensitiveFiles,
    file.innerRelPath,
  );
  if (sensitiveMessage !== undefined) {
    files.push(
      describedEntry(
        file,
        callerDescription(file.description, sensitiveMessage),
        true,
      ),
    );
    return finish();
  }
  if (isBinaryPath(file.workspaceRelPath)) {
    files.push(describedEntry(file, BINARY_DESCRIPTION, false));
    return finish();
  }
  if (file.mode !== 'ranges') {
    const sampled = await sampleBinary(access, file.workspaceRelPath);
    if ('error' in sampled) {
      errors.push(sampled.error);
      return finish();
    }
    if (sampled.binary) {
      files.push(describedEntry(file, BINARY_DESCRIPTION, false));
      return finish();
    }
    if (file.mode === 'description') {
      const description = file.description?.trim() ?? '';
      if (description === '') {
        errors.push(`Enter a custom description (${file.workspaceRelPath}).`);
        return finish();
      }
      files.push(describedEntry(file, description, false));
      return finish();
    }
    if (file.mode === 'diff') {
      files.push({
        workspaceRelPath: file.workspaceRelPath,
        mode: 'diff',
        sensitive: false,
        prependedFileText: file.prependedFileText,
      });
      return finish();
    }
    if (file.mode === 'outline') {
      files.push({
        workspaceRelPath: file.workspaceRelPath,
        mode: 'outline',
        sensitive: false,
        prependedFileText: file.prependedFileText,
      });
      return finish();
    }
    files.push({
      workspaceRelPath: file.workspaceRelPath,
      mode: 'full',
      sensitive: false,
      prependedFileText: file.prependedFileText,
    });
    return finish();
  }
  let byteSize: number;
  try {
    byteSize = await access.fileSize(file.workspaceRelPath);
  } catch (error) {
    errors.push(errorText(error, file.workspaceRelPath));
    return finish();
  }
  if (byteSize > MAX_RANGED_FILE_BYTES) {
    errors.push(
      `${file.workspaceRelPath} is larger than 25 MB, so line ranges were not loaded.`,
    );
    return finish();
  }
  const loaded = await loadText(access, file.workspaceRelPath, byteSize);
  if ('error' in loaded) {
    errors.push(loaded.error);
    return { files, errors };
  }
  if (loaded.binary) {
    files.push(describedEntry(file, BINARY_DESCRIPTION, false));
    return { files, errors };
  }
  const ranges = validateRanges(file, loaded.totalLines);
  if (ranges.errors.length > 0) {
    errors.push(...ranges.errors);
    return { files, errors };
  }
  files.push({
    workspaceRelPath: file.workspaceRelPath,
    mode: 'ranges',
    sensitive: false,
    prependedFileText: file.prependedFileText,
    ranges: ranges.ranges,
  });
  return finish();
}

export function curatedPayloadFromValidated(
  action: CuratedSelectionPayload['action'],
  validated: EntryValidationResult,
  extras: { documentTitle?: string; documentPreamble?: string },
): CuratedSelectionPayload | undefined {
  if (!validated.ok) {
    return undefined;
  }
  const payload: CuratedSelectionPayload = {
    action,
    customRoot: validated.customRoot,
    entries: validated.files.map((file) => {
      const entry: CuratedEntry = {
        path: file.workspaceRelPath,
        mode: file.mode,
      };
      if (file.prependedFileText !== undefined) {
        entry.prependedFileText = file.prependedFileText;
      }
      if (file.description !== undefined) {
        entry.description = file.description;
      }
      if (file.ranges !== undefined) {
        entry.ranges = file.ranges;
      }
      return entry;
    }),
  };
  if (extras.documentTitle !== undefined) {
    payload.documentTitle = extras.documentTitle;
  }
  if (extras.documentPreamble !== undefined) {
    payload.documentPreamble = extras.documentPreamble;
  }
  return payload;
}

type EntryWithAcks = Omit<CuratedEntry, 'ranges'> & {
  ranges?: { spec: string; prependedText?: string; anchor?: RangeAnchor }[];
  sizeWarningAck?: boolean;
  gitignoreAck?: boolean;
  driftAck?: boolean;
};

/**
 * True when a warning-mode split part would render as the sole
 * "No files matched the request." error and should be skipped before reading files.
 */
export function splitPartWouldRenderEmpty(
  tree: WorkspaceNode,
  config: ExtensionConfig,
  customRoot: string | undefined,
  files: readonly BundleFileRequest[],
  missingFiles: 'error' | 'warning',
  policy: BundlePolicy,
): boolean {
  if (missingFiles !== 'warning' || policy === 'active') {
    return false;
  }
  const root = resolveCustomRoot(tree, customRoot, missingFiles);
  if ('error' in root) {
    return false;
  }
  const listed = listConcreteFiles(
    tree,
    config,
    root.root,
    files.map(fileRequest),
    missingFiles,
  );
  return listed.files.length === 0 && listed.errors.length === 0;
}

function fileRequest(file: BundleFileRequest): EntryWithAcks {
  const entry: EntryWithAcks = {
    path: file.workspaceRelPath,
    mode: file.mode,
    description: file.description,
    prependedFileText: file.prependedFileText,
    ranges: file.ranges,
    sizeWarningAck: file.sizeWarningAck,
    gitignoreAck: file.gitignoreAck,
    driftAck: file.driftAck,
  };
  if (file.sensitive !== undefined) {
    entry.sensitive = file.sensitive;
  }
  return entry;
}

function curatedRequest(entry: CuratedEntry): EntryWithAcks {
  return entry;
}

function listConcreteFiles(
  tree: WorkspaceNode,
  config: ExtensionConfig,
  customRoot: string,
  entries: readonly EntryWithAcks[],
  missingFiles: 'error' | 'warning',
): { files: ConcreteFile[]; errors: string[]; warnings: string[] } {
  const files: ConcreteFile[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  const add = (file: ConcreteFile): void => {
    if (seen.has(file.workspaceRelPath)) {
      return;
    }
    seen.add(file.workspaceRelPath);
    files.push(file);
  };

  for (const entry of entries) {
    const safe = safePath(entry.path);
    if ('error' in safe) {
      errors.push(safe.error);
      continue;
    }
    if (!containsPath(customRoot, safe.path)) {
      errors.push(`Path is outside the custom root: ${safe.path}`);
      continue;
    }
    const node = findWorkspaceNode(tree, safe.path);
    if (node === undefined) {
      if (missingFiles === 'warning') {
        warnings.push(`${safe.path} no longer exists on disk`);
      } else {
        errors.push(`Path was not found in the workspace: ${safe.path}`);
      }
      continue;
    }
    if (node.kind === 'directory') {
      const mode = defaultMode(entry);
      if (mode !== 'full') {
        errors.push(`Directories expand only in full mode: ${safe.path}`);
        continue;
      }
      for (const child of expandSelection(
        tree,
        [safe.path],
        config.respectGitignore,
      )) {
        if (!containsPath(customRoot, child) || child === customRoot) {
          continue;
        }
        const childNode = findWorkspaceNode(tree, child);
        add({
          workspaceRelPath: child,
          mode: 'full',
          sizeWarningAck: entry.sizeWarningAck === true,
          gitignoreAck: entry.gitignoreAck === true,
          driftAck: entry.driftAck === true,
          ignored: childNode?.ignored ?? false,
        });
      }
      continue;
    }
    const concrete: ConcreteFile = {
      workspaceRelPath: safe.path,
      mode: defaultMode(entry),
      description: entry.description,
      prependedFileText: blankToUndefined(entry.prependedFileText),
      ranges: entry.ranges,
      sizeWarningAck: entry.sizeWarningAck === true,
      gitignoreAck: entry.gitignoreAck === true,
      driftAck: entry.driftAck === true,
      ignored: node.ignored,
    };
    if (entry.sensitive !== undefined) {
      concrete.sensitive = entry.sensitive;
    }
    add(concrete);
  }

  return { files, errors, warnings };
}

async function prepareFile(
  access: BundleWorkspaceAccess,
  config: ExtensionConfig,
  policy: BundlePolicy,
  customRoot: string,
  file: ConcreteFile,
  gitDiffBaseRef: string | undefined,
): Promise<{
  selected?: SelectedFile;
  warnings: string[];
  error?: string;
  blocker?: string;
}> {
  rememberInner(access, file);
  const warnings: string[] = [];
  const noteIgnored = (): void => {
    if (!config.respectGitignore || !file.ignored) {
      return;
    }
    if (policy === 'active' && file.gitignoreAck) {
      return;
    }
    warnings.push(`Gitignored file included: ${file.workspaceRelPath}.`);
  };

  const sensitiveMessage = matchSensitiveFile(
    file.workspaceRelPath,
    config.sensitiveFiles,
    file.innerRelPath,
  );
  const optedOut = policy === 'active' && file.sensitive === false;
  const manualSensitive = file.sensitive === true;
  if ((sensitiveMessage !== undefined && !optedOut) || manualSensitive) {
    noteIgnored();
    const fallback = sensitiveMessage ?? SENSITIVE_MANUAL_MESSAGE;
    return {
      warnings,
      selected: selectedDescription(
        file,
        customRoot,
        config,
        callerDescription(file.description, fallback),
        true,
      ),
    };
  }

  if (isBinaryPath(file.workspaceRelPath)) {
    noteIgnored();
    return {
      warnings,
      selected: selectedDescription(
        file,
        customRoot,
        config,
        BINARY_DESCRIPTION,
      ),
    };
  }

  if (file.mode === 'diff' && access.showAtRef === undefined) {
    noteIgnored();
    const message = `Diff mode is unavailable (${file.workspaceRelPath}).`;
    return policy === 'active'
      ? { warnings, blocker: message }
      : { warnings, error: message };
  }

  let byteSize: number;
  try {
    byteSize = await access.fileSize(file.workspaceRelPath);
  } catch (error) {
    return { warnings, error: errorText(error, file.workspaceRelPath) };
  }

  if (
    file.mode === 'full' &&
    byteSize > config.fileHardLimitKB * BYTES_PER_KB
  ) {
    noteIgnored();
    if (policy === 'stateless') {
      return {
        warnings,
        selected: selectedDescription(
          file,
          customRoot,
          config,
          hardSkipMessage(byteSize),
        ),
      };
    }
    return {
      warnings,
      blocker: `Resolve the hard size limit on ${file.workspaceRelPath}.`,
    };
  }

  if (
    (file.mode === 'ranges' ||
      file.mode === 'diff' ||
      file.mode === 'outline') &&
    byteSize > MAX_RANGED_FILE_BYTES
  ) {
    return {
      warnings,
      error: `${file.workspaceRelPath} is larger than 25 MB, so ${
        file.mode === 'diff'
          ? 'a diff was'
          : file.mode === 'outline'
            ? 'an outline was'
            : 'line ranges were'
      } not loaded.`,
    };
  }

  if (file.mode === 'description') {
    const sampled = await sampleBinary(access, file.workspaceRelPath);
    if ('error' in sampled) {
      return { warnings, error: sampled.error };
    }
    if (sampled.binary) {
      noteIgnored();
      return {
        warnings,
        selected: selectedDescription(
          file,
          customRoot,
          config,
          BINARY_DESCRIPTION,
        ),
      };
    }
    const description = file.description?.trim() ?? '';
    if (description === '') {
      const message = `Enter a custom description (${file.workspaceRelPath}).`;
      return policy === 'active'
        ? { warnings, blocker: message }
        : { warnings, error: message };
    }
    noteIgnored();
    noteSoft(warnings, policy, file, utf8ByteLength(description), config);
    return {
      warnings,
      selected: selectedDescription(file, customRoot, config, description),
    };
  }

  const loaded = await loadText(access, file.workspaceRelPath, byteSize);
  if ('error' in loaded) {
    return { warnings, error: loaded.error };
  }
  if (loaded.binary) {
    noteIgnored();
    return {
      warnings,
      selected: selectedDescription(
        file,
        customRoot,
        config,
        BINARY_DESCRIPTION,
      ),
    };
  }

  if (file.mode === 'diff') {
    return prepareDiff(
      access,
      config,
      policy,
      customRoot,
      file,
      loaded.text,
      gitDiffBaseRef,
      warnings,
      noteIgnored,
    );
  }

  if (file.mode === 'outline') {
    let outlineText: string | undefined;
    try {
      outlineText = await access.readOutline?.(
        file.workspaceRelPath,
        loaded.text,
      );
    } catch {
      outlineText = undefined;
    }
    const text =
      outlineText ?? '_No document symbols available for this file._';
    const payload = utf8ByteLength(text);
    if (payload > config.fileHardLimitKB * BYTES_PER_KB) {
      noteIgnored();
      if (policy === 'stateless') {
        return {
          warnings,
          selected: selectedDescription(
            file,
            customRoot,
            config,
            hardSkipMessage(payload),
          ),
        };
      }
      return {
        warnings,
        blocker: `Resolve the hard size limit on ${file.workspaceRelPath}.`,
      };
    }
    noteIgnored();
    noteSoft(warnings, policy, file, payload, config);
    return {
      warnings,
      selected: selectedText(file, customRoot, config, 'outline', text),
    };
  }

  if (file.mode === 'ranges') {
    const ranges = validateRanges(file, loaded.totalLines);
    if (ranges.errors.length > 0) {
      const message = ranges.errors.join(' ');
      return policy === 'active'
        ? { warnings, blocker: message }
        : { warnings, error: message };
    }
    if (policy === 'active' && !file.driftAck) {
      const driftBlocker = findUnmatchedRangeDrift(file, loaded.lines);
      if (driftBlocker !== undefined) {
        return { warnings, blocker: driftBlocker };
      }
    }
    const parsed = toParsedRanges(ranges.ranges, loaded.lines);
    const payload = parsed.reduce(
      (sum, range) => sum + utf8ByteLength(range.content ?? ''),
      0,
    );
    if (payload > config.fileHardLimitKB * BYTES_PER_KB) {
      noteIgnored();
      if (policy === 'stateless') {
        return {
          warnings,
          selected: selectedDescription(
            file,
            customRoot,
            config,
            hardSkipMessage(payload),
          ),
        };
      }
      return {
        warnings,
        blocker: `Resolve the hard size limit on ${file.workspaceRelPath}.`,
      };
    }
    noteIgnored();
    noteSoft(warnings, policy, file, payload, config);
    return {
      warnings,
      selected: selectedText(
        file,
        customRoot,
        config,
        'ranges',
        loaded.text,
        parsed,
      ),
    };
  }

  const payload = utf8ByteLength(loaded.text);
  if (payload > config.fileHardLimitKB * BYTES_PER_KB) {
    noteIgnored();
    if (policy === 'stateless') {
      return {
        warnings,
        selected: selectedDescription(
          file,
          customRoot,
          config,
          hardSkipMessage(payload),
        ),
      };
    }
    return {
      warnings,
      blocker: `Resolve the hard size limit on ${file.workspaceRelPath}.`,
    };
  }
  noteIgnored();
  noteSoft(warnings, policy, file, payload, config);
  return {
    warnings,
    selected: selectedText(file, customRoot, config, 'full', loaded.text),
  };
}

async function prepareDiff(
  access: BundleWorkspaceAccess,
  config: ExtensionConfig,
  policy: BundlePolicy,
  customRoot: string,
  file: ConcreteFile,
  headText: string,
  gitDiffBaseRef: string | undefined,
  warnings: string[],
  noteIgnored: () => void,
): Promise<{
  selected?: SelectedFile;
  warnings: string[];
  error?: string;
  blocker?: string;
}> {
  rememberInner(access, file);
  const showAtRef = access.showAtRef;
  if (showAtRef === undefined) {
    const message = `Diff mode is unavailable (${file.workspaceRelPath}).`;
    return policy === 'active'
      ? { warnings, blocker: message }
      : { warnings, error: message };
  }
  const ref = gitDiffBaseRef ?? 'HEAD';
  let base: DiffBaseResult;
  try {
    base = await showAtRef(ref, file.workspaceRelPath);
  } catch {
    base = { available: true, text: '' };
  }
  if (!base.available) {
    const message = `Diff mode is unavailable (${file.workspaceRelPath}).`;
    return policy === 'active'
      ? { warnings, blocker: message }
      : { warnings, error: message };
  }
  if (base.notice !== undefined && base.notice !== '') {
    warnings.push(base.notice);
  }
  const baseText = base.text;
  if (utf8ByteLength(baseText) > MAX_RANGED_FILE_BYTES) {
    return {
      warnings,
      error: `${file.workspaceRelPath} is larger than 25 MB at ${ref}, so a diff was not loaded.`,
    };
  }
  const displayRelPath = displayPath(file.workspaceRelPath, customRoot);
  const payload = diffPayload(baseText, headText, displayRelPath, ref);
  const bytes = utf8ByteLength(payload.text);
  if (bytes > config.fileHardLimitKB * BYTES_PER_KB) {
    noteIgnored();
    if (policy === 'stateless') {
      return {
        warnings,
        selected: selectedDescription(
          file,
          customRoot,
          config,
          hardSkipMessage(bytes),
        ),
      };
    }
    return {
      warnings,
      blocker: `Resolve the hard size limit on ${file.workspaceRelPath}.`,
    };
  }
  noteIgnored();
  noteSoft(warnings, policy, file, bytes, config);
  return {
    warnings,
    selected: {
      workspaceRelPath: file.workspaceRelPath,
      displayRelPath,
      mode: 'diff',
      content: payload.text,
      languageId: payload.hunks ? 'diff' : '',
      diffBaseRef: payload.ref,
      prependedFileText: file.prependedFileText,
    },
  };
}

function findUnmatchedRangeDrift(
  file: ConcreteFile,
  lines: readonly string[],
): string | undefined {
  const specs = file.ranges ?? [];
  if (!specs.some((range) => range.anchor !== undefined)) {
    return undefined;
  }
  const scan = scanLines(lines);
  for (const range of specs) {
    if (range.anchor === undefined) {
      continue;
    }
    const span = spanFromSpec(range.spec);
    if (span === undefined) {
      continue;
    }
    const drift = evaluateRangeDrift(lines, span, range.anchor, scan);
    if (drift.status === 'drifted_unmatched') {
      return `Acknowledge or relocate the drifted line range on ${file.workspaceRelPath}.`;
    }
  }
  return undefined;
}

function validateRanges(
  file: ConcreteFile,
  totalLines: number,
): { ranges: { spec: string; prependedText?: string }[]; errors: string[] } {
  const specs = file.ranges ?? [];
  if (specs.length === 0) {
    return {
      ranges: [],
      errors: [`Add at least one line range (${file.workspaceRelPath}).`],
    };
  }
  if (totalLines <= 1) {
    return {
      ranges: [],
      errors: [
        `Single-line files do not support line range selection (${file.workspaceRelPath}).`,
      ],
    };
  }
  const ranges: { spec: string; prependedText?: string }[] = [];
  const errors: string[] = [];
  for (const range of specs) {
    const parsed = parseRangeSpec(range.spec, totalLines);
    if (!parsed.ok) {
      for (const issue of parsed.errors) {
        errors.push(`${file.workspaceRelPath}: ${issue.message}`);
      }
      continue;
    }
    for (const span of parsed.ranges) {
      const next: { spec: string; prependedText?: string } = {
        spec: span.header,
      };
      const note = range.prependedText?.trim();
      if (note !== undefined && note !== '') {
        next.prependedText = note;
      }
      ranges.push(next);
    }
  }
  return { ranges, errors };
}

function toParsedRanges(
  ranges: readonly { spec: string; prependedText?: string }[],
  lines: readonly string[],
): ParsedRange[] {
  return ranges.map((range) => {
    const parsed = parseRangeSpec(range.spec, Math.max(lines.length, 1));
    const span = parsed.ranges[0];
    const start = span?.start ?? 1;
    const end = span?.end ?? start;
    const header = span?.header ?? range.spec;
    const next: ParsedRange = {
      start,
      end,
      header,
      content: sliceLines(lines, start, end),
    };
    if (range.prependedText !== undefined) {
      next.prependedText = range.prependedText;
    }
    return next;
  });
}

async function sampleBinary(
  access: BundleWorkspaceAccess,
  workspaceRelPath: string,
): Promise<{ binary: boolean } | { error: string }> {
  try {
    const sample = await access.readFileSample(
      workspaceRelPath,
      BINARY_SAMPLE_BYTES,
    );
    return { binary: isBinary(workspaceRelPath, sample) };
  } catch (error) {
    return { error: errorText(error, workspaceRelPath) };
  }
}

async function loadText(
  access: BundleWorkspaceAccess,
  workspaceRelPath: string,
  knownSize?: number,
): Promise<
  | { binary: true }
  | { binary: false; text: string; lines: string[]; totalLines: number }
  | { error: string }
> {
  try {
    if (isKnownTextExtension(workspaceRelPath)) {
      const bytes = await access.readFileBytes(workspaceRelPath);
      if (isBinary(workspaceRelPath, bytes)) {
        return { binary: true };
      }
      return textResult(bytes);
    }
    const size = knownSize ?? (await access.fileSize(workspaceRelPath));
    const sample = await access.readFileSample(
      workspaceRelPath,
      BINARY_SAMPLE_BYTES,
    );
    if (isBinary(workspaceRelPath, sample)) {
      return { binary: true };
    }
    const bytes =
      size <= sample.byteLength
        ? sample
        : await access.readFileBytes(workspaceRelPath);
    return textResult(bytes);
  } catch (error) {
    return { error: errorText(error, workspaceRelPath) };
  }
}

function rememberInner(
  access: BundleWorkspaceAccess,
  file: ConcreteFile,
): void {
  if (file.innerRelPath !== undefined) {
    return;
  }
  const inner = access.innerRelPath?.(file.workspaceRelPath);
  if (inner !== undefined && inner !== '') {
    file.innerRelPath = inner;
  }
}

function textResult(bytes: Uint8Array): {
  binary: false;
  text: string;
  lines: string[];
  totalLines: number;
} {
  const text = normalizeLineEndings(
    new TextDecoder('utf-8', { fatal: false }).decode(bytes),
  );
  const lines = splitLines(text);
  return { binary: false, text, lines, totalLines: lines.length };
}

function selectedDescription(
  file: ConcreteFile,
  customRoot: string,
  config: ExtensionConfig,
  description: string,
  redacted = false,
): SelectedFile {
  return {
    workspaceRelPath: file.workspaceRelPath,
    displayRelPath: displayPath(file.workspaceRelPath, customRoot),
    mode: 'description',
    content: '',
    languageId: resolveLanguage(
      file.workspaceRelPath,
      config.languageOverrides,
      file.innerRelPath,
    ),
    description,
    prependedFileText: file.prependedFileText,
    ...(redacted ? { redacted: true } : {}),
  };
}

function selectedText(
  file: ConcreteFile,
  customRoot: string,
  config: ExtensionConfig,
  mode: 'full' | 'ranges' | 'outline',
  text: string,
  ranges?: ParsedRange[],
): SelectedFile {
  return {
    workspaceRelPath: file.workspaceRelPath,
    displayRelPath: displayPath(file.workspaceRelPath, customRoot),
    mode,
    content: text,
    languageId: resolveLanguage(
      file.workspaceRelPath,
      config.languageOverrides,
      file.innerRelPath,
    ),
    ranges,
    prependedFileText: file.prependedFileText,
  };
}

function describedEntry(
  file: ConcreteFile,
  description: string,
  sensitive: boolean,
): NormalizedEntry {
  const entry: NormalizedEntry = {
    workspaceRelPath: file.workspaceRelPath,
    mode: 'description',
    sensitive,
    description,
  };
  if (file.prependedFileText !== undefined) {
    entry.prependedFileText = file.prependedFileText;
  }
  return entry;
}

function noteSoft(
  warnings: string[],
  policy: BundlePolicy,
  file: ConcreteFile,
  payload: number,
  config: ExtensionConfig,
): void {
  const level = classifyFileLimit(
    payload,
    config.fileSoftLimitKB,
    config.fileHardLimitKB,
  );
  if (level !== 'soft') {
    return;
  }
  if (policy === 'active' && file.sizeWarningAck) {
    return;
  }
  warnings.push(`Size warning on ${file.workspaceRelPath}.`);
}

function defaultMode(entry: EntryWithAcks): OutputMode {
  if (entry.mode !== undefined) {
    return entry.mode;
  }
  if (entry.ranges !== undefined && entry.ranges.length > 0) {
    return 'ranges';
  }
  if (entry.description !== undefined && entry.description.trim() !== '') {
    return 'description';
  }
  return 'full';
}

function callerDescription(
  provided: string | undefined,
  fallback: string,
): string {
  const trimmed = provided?.trim() ?? '';
  return trimmed === '' ? fallback : trimmed;
}

function displayPath(workspaceRelPath: string, customRoot: string): string {
  return toDisplayRelPath(workspaceRelPath, customRoot) ?? workspaceRelPath;
}

function resolveCustomRoot(
  tree: WorkspaceNode,
  raw: string | undefined,
  missingPolicy: 'error' | 'warning' = 'error',
): { root: string; warning?: string } | { error: string } {
  if (raw === undefined || raw.trim() === '' || raw.trim() === '.') {
    return { root: '' };
  }
  const path = toWorkspaceRelative(raw);
  if (path === undefined) {
    return { error: `Custom root escapes the workspace: ${raw}` };
  }
  if (path === '') {
    return { root: '' };
  }
  if (isGitInternalPath(path)) {
    return { error: `Refusing .git path: ${raw}` };
  }
  const node = findWorkspaceNode(tree, path);
  if (node === undefined || node.kind !== 'directory') {
    if (missingPolicy === 'warning') {
      return {
        root: '',
        warning: `Custom root "${path}" no longer exists; fell back to workspace root.`,
      };
    }
    return {
      error: `Custom root must be a directory inside the workspace: ${path}`,
    };
  }
  return { root: path };
}

function withRootWarning(
  result: BundleResult,
  warning: string | undefined,
): BundleResult {
  if (warning === undefined) {
    return result;
  }
  return { ...result, warnings: [warning, ...result.warnings] };
}

function safePath(raw: string): { path: string } | { error: string } {
  const path = toWorkspaceRelative(raw);
  if (path === undefined) {
    return { error: `Path escapes the workspace: ${raw}` };
  }
  if (path === '') {
    return { error: `Path is not a file: ${raw}` };
  }
  if (isGitInternalPath(path)) {
    return { error: `Refusing .git path: ${raw}` };
  }
  return { path };
}

function containsPath(customRoot: string, workspaceRelPath: string): boolean {
  if (customRoot === '') {
    return true;
  }
  return (
    workspaceRelPath === customRoot ||
    workspaceRelPath.startsWith(`${customRoot}/`)
  );
}

function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value === '' ? undefined : value;
}

function emptyActive(customRoot: string): BundleResult {
  return {
    ok: true,
    markdown: ACTIVE_EMPTY_MARKDOWN,
    fileCount: 0,
    totalDocBytes: utf8ByteLength(ACTIVE_EMPTY_MARKDOWN),
    estimatedTokens: estimateTokens(ACTIVE_EMPTY_MARKDOWN),
    customRoot,
    warnings: [],
    copyBlockers: [],
    errors: [],
    redactedMatchCount: 0,
  };
}

function failed(error: string, customRoot: string): BundleResult {
  return failedMany([error], customRoot);
}

function failedMany(errors: string[], customRoot: string): BundleResult {
  return {
    ok: false,
    fileCount: 0,
    totalDocBytes: 0,
    estimatedTokens: 0,
    customRoot,
    warnings: [],
    copyBlockers: [],
    errors,
    redactedMatchCount: 0,
  };
}

function errorText(error: unknown, workspaceRelPath: string): string {
  const message =
    error instanceof Error ? error.message : 'Could not read the file.';
  return `${workspaceRelPath}: ${message}`;
}

export {
  buildSplitBundle,
  renderSplitBundleIndex,
  splitPartSuggestedFileName,
  type SplitBundlePartRequest,
  type SplitBundlePartResult,
  type SplitBundleRequest,
  type SplitBundleResult,
  type SplitIndexFileEntry,
  type SplitIndexInput,
  type SplitIndexOutput,
  type SplitIndexPartInput,
} from './splitBundler';
