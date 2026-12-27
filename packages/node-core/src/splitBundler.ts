import { mapConcurrent } from '@ccb/core/concurrency';
import {
  BYTES_PER_KB,
  normalizeLineEndings,
  normalizeOptionalText,
  normalizeTrimmedText,
  utf8ByteLength,
} from '@ccb/core/fileInspector';
import { formatByteSize, formatTokenEstimate } from '@ccb/core/format';
import { normalizePartMaxKB } from '@ccb/core/guards';
import {
  buildBundle,
  splitPartWouldRenderEmpty,
  type BundleFileRequest,
  type BundlePolicy,
  type BundleResult,
  type BundleWorkspaceAccess,
} from './headlessBundler';
import {
  fenceFor,
  sanitizeMarkdownProse,
  sanitizeMarkdownTitle,
} from '@ccb/core/markdownGenerator';
import type { CompiledScrubber } from '@ccb/core/nameScrubber';
import { normalizeRelativePath } from '@ccb/core/paths';
import type { CompiledRedactor } from '@ccb/core/secretRedactor';
import { estimateTokens } from '@ccb/core/tokenEstimator';
import {
  batchExportIndexFileName,
  formatPartSuffix,
} from '@ccb/core/snapshotFormat';
import { orderSelectedFiles, renderTree } from '@ccb/core/treeRenderer';
import type { OutputFormat, OutputMode, TreeStyle } from '@ccb/core/types';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';
import { escapeXml } from '@ccb/core/xmlRenderer';
import { presetSlug } from '@ccb/core/yamlPreset';
import type { ExtensionConfig, PresetPart } from '@ccb/core/protocol';

export interface SplitIndexFileEntry {
  displayRelPath: string;
  mode: OutputMode;
}

export interface SplitIndexPartInput {
  id: string;
  title: string;
  partIndex: number;
  preamble?: string;
  bytes: number;
  estimatedTokens: number;
  files: readonly SplitIndexFileEntry[];
}

export interface SplitIndexInput {
  parentTitle: string;
  sharedPreamble?: string;
  taskInstructions?: string;
  taskTemplateId?: string;
  customRoot: string;
  treeStyle: TreeStyle;
  outputFormat: OutputFormat;
  fileNameForPart: (partIndex: number, partId: string) => string;
  parts: readonly SplitIndexPartInput[];
}

export interface SplitIndexOutput {
  content: string;
  bytes: number;
  estimatedTokens: number;
  redactedMatchCount?: number;
}

export interface SplitBundlePartRequest {
  id: string;
  title: string;
  preamble?: string;
  files: BundleFileRequest[];
}

export interface SplitBundleRequest {
  policy: BundlePolicy;
  documentTitle?: string;
  documentPreamble?: string;
  taskInstructions?: string;
  taskTemplateId?: string;
  customRoot?: string;
  parts: readonly (PresetPart | SplitBundlePartRequest)[];
  totalSizeAck?: boolean;
  gitDiffBaseRef?: string;
  redactor?: CompiledRedactor;
  scrubber?: CompiledScrubber;
  outputFormat?: OutputFormat;
  missingFiles?: 'error' | 'warning';
  targetPartMaxKB?: number;
}

export interface SplitBundlePartResult extends BundleResult {
  id: string;
  title: string;
  partIndex: number;
  totalParts: number;
  preamble?: string;
  includedFiles: SplitIndexFileEntry[];
  suggestedFileName: string;
  exceedsTargetMaxKB: boolean;
}

export interface SplitBundleResult {
  ok: boolean;
  outputFormat: OutputFormat;
  parentTitle: string;
  sharedPreamble?: string;
  taskInstructions?: string;
  taskTemplateId?: string;
  treeStyle: TreeStyle;
  customRoot: string;
  parts: SplitBundlePartResult[];
  indexContent?: string;
  indexSuggestedFileName: string;
  totalFileCount: number;
  totalDocBytes: number;
  totalEstimatedTokens: number;
  totalRedactedMatchCount: number;
  warnings: string[];
  copyBlockers: string[];
  errors: string[];
}

export function splitPartSuggestedFileName(
  parentTitle: string,
  partIndex: number,
  partId: string,
  format: OutputFormat,
  scrubber?: CompiledScrubber,
): string {
  const safeParent =
    scrubber !== undefined ? scrubber.scrubText(parentTitle).text : parentTitle;
  const safePartId =
    scrubber !== undefined ? scrubber.scrubText(partId).text : partId;
  const parentSlug = presetSlug(safeParent);
  const ext = format === 'xml' ? 'xml' : 'md';
  return `${parentSlug}-${formatPartSuffix(partIndex, safePartId)}.${ext}`;
}

export function renderIndexForSplitBundle(
  bundle: SplitBundleResult,
  fileNameForPart: (partIndex: number, partId: string) => string,
  scrubber?: CompiledScrubber,
  redactor?: CompiledRedactor,
): SplitIndexOutput {
  let redactedMatchCount = 0;
  const text = (value: string): string => {
    const redacted =
      redactor === undefined
        ? { text: value, matchCount: 0 }
        : redactor.redact(value);
    redactedMatchCount += redacted.matchCount;
    return scrubber === undefined
      ? redacted.text
      : scrubber.scrubText(redacted.text).text;
  };
  const parentTitle = text(bundle.parentTitle);
  const sharedPreamble =
    bundle.sharedPreamble === undefined
      ? undefined
      : text(bundle.sharedPreamble);
  const taskInstructions =
    bundle.taskInstructions === undefined
      ? undefined
      : text(bundle.taskInstructions);
  const customRoot =
    scrubber === undefined
      ? bundle.customRoot
      : scrubber.scrubPath(bundle.customRoot);
  const parts = bundle.parts.map((part) => ({
    source: part,
    id: text(part.id),
    title: text(part.title),
    preamble: part.preamble === undefined ? undefined : text(part.preamble),
  }));
  const rendered = renderSplitBundleIndex({
    parentTitle,
    ...(sharedPreamble !== undefined ? { sharedPreamble } : {}),
    ...(taskInstructions !== undefined ? { taskInstructions } : {}),
    ...(bundle.taskTemplateId !== undefined
      ? { taskTemplateId: bundle.taskTemplateId }
      : {}),
    customRoot,
    treeStyle: bundle.treeStyle,
    outputFormat: bundle.outputFormat,
    fileNameForPart: (partIndex, partId) => {
      const matched = parts.find(
        (part) => part.source.partIndex === partIndex && part.id === partId,
      );
      const suggested = matched?.source.suggestedFileName;
      if (suggested !== undefined && suggested !== '') {
        return suggested;
      }
      return fileNameForPart(partIndex, partId);
    },
    parts: parts.map((part) => ({
      id: part.id,
      title: part.title,
      partIndex: part.source.partIndex,
      ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
      bytes: part.source.totalDocBytes,
      estimatedTokens: part.source.estimatedTokens,
      files: part.source.includedFiles,
    })),
  });
  return {
    ...rendered,
    ...(redactedMatchCount > 0 ? { redactedMatchCount } : {}),
  };
}

export function renderSplitBundleIndex(
  input: SplitIndexInput,
  scrubber?: CompiledScrubber,
): SplitIndexOutput {
  const scrubbedInput =
    scrubber !== undefined ? scrubSplitIndexInput(input, scrubber) : input;
  const content =
    scrubbedInput.outputFormat === 'xml'
      ? renderXmlSplitBundleIndex(scrubbedInput)
      : renderMarkdownSplitBundleIndex(scrubbedInput);
  return {
    content,
    bytes: utf8ByteLength(content),
    estimatedTokens: estimateTokens(content),
  };
}

export async function buildSplitBundle(
  access: BundleWorkspaceAccess,
  tree: WorkspaceNode,
  config: ExtensionConfig,
  request: SplitBundleRequest,
): Promise<SplitBundleResult> {
  const format: OutputFormat = request.outputFormat ?? config.outputFormat;
  const parentTitle =
    request.documentTitle !== undefined && request.documentTitle.trim() !== ''
      ? request.documentTitle.trim()
      : config.documentTitle;
  const sharedPreamble = normalizeOptionalText(request.documentPreamble);
  const normalizedTargetPartMaxKB = normalizePartMaxKB(request.targetPartMaxKB);
  const targetMaxBytes =
    normalizedTargetPartMaxKB !== undefined
      ? normalizedTargetPartMaxKB * BYTES_PER_KB
      : undefined;

  if (request.parts.length === 0) {
    return emptySplitFailure(format, parentTitle, config.treeStyle, [
      'Add at least one part to build a split bundle.',
    ]);
  }

  const seenIds = new Set<string>();
  for (const part of request.parts) {
    const id = part.id.trim();
    if (id === '') {
      return emptySplitFailure(format, parentTitle, config.treeStyle, [
        'Every split part must have a non-empty id.',
      ]);
    }
    if (seenIds.has(id)) {
      return emptySplitFailure(format, parentTitle, config.treeStyle, [
        `Duplicate split part id: ${id}`,
      ]);
    }
    seenIds.add(id);
  }

  const activeRequests: {
    raw: PresetPart | SplitBundlePartRequest;
    originalIndex: number;
  }[] = [];
  const preWarnings: string[] = [];
  for (let i = 0; i < request.parts.length; i += 1) {
    const part = request.parts[i]!;
    if (part.files.length === 0 && request.missingFiles === 'warning') {
      preWarnings.push(
        `[Part ${i + 1}: ${part.id}] Skipped empty part "${part.title || part.id}" (no surviving files).`,
      );
      continue;
    }
    activeRequests.push({ raw: part, originalIndex: i + 1 });
  }

  const renderRequests =
    request.missingFiles === 'warning'
      ? activeRequests.filter((source) => {
          if (
            !splitPartWouldRenderEmpty(
              tree,
              config,
              request.customRoot,
              source.raw.files,
              'warning',
              request.policy,
            )
          ) {
            return true;
          }
          preWarnings.push(
            `[Part ${source.originalIndex}: ${source.raw.id}] Skipped empty part "${source.raw.title || source.raw.id}" (no surviving files).`,
          );
          return false;
        })
      : activeRequests;

  if (renderRequests.length === 0) {
    return emptySplitFailure(format, parentTitle, config.treeStyle, [
      request.missingFiles === 'warning'
        ? 'No preset files remain in any split part.'
        : 'Add at least one file to build a split bundle.',
    ]);
  }

  const built = await renderSplitParts(
    access,
    tree,
    config,
    request,
    format,
    parentTitle,
    sharedPreamble,
    targetMaxBytes,
    renderRequests,
  );
  const skippedEmpty = built.skipped;
  const partResults = built.parts.map((part) => part.result);
  if (partResults.length === 0) {
    return emptySplitFailure(format, parentTitle, config.treeStyle, [
      'No preset files remain in any split part.',
    ]);
  }

  const allWarnings = [
    ...preWarnings,
    ...skippedEmpty,
    ...partResults.flatMap((part) => prefixed(part, part.warnings)),
  ];
  const allBlockers = partResults.flatMap((part) =>
    prefixed(part, part.copyBlockers),
  );
  const allErrors = partResults.flatMap((part) => prefixed(part, part.errors));

  const ok = partResults.every((part) => part.ok);
  const customRoot = partResults[0]?.customRoot ?? '';
  const taskInstructions = normalizeOptionalText(request.taskInstructions);
  const scrubbedTitle =
    request.scrubber !== undefined
      ? request.scrubber.scrubText(parentTitle).text
      : parentTitle;
  const indexSuggestedFileName = batchExportIndexFileName(
    scrubbedTitle,
    format,
  );
  const bundle: SplitBundleResult = {
    ok,
    outputFormat: format,
    parentTitle,
    ...(sharedPreamble !== undefined && sharedPreamble !== ''
      ? { sharedPreamble }
      : {}),
    ...(taskInstructions !== undefined && taskInstructions !== ''
      ? { taskInstructions }
      : {}),
    ...(request.taskTemplateId !== undefined
      ? { taskTemplateId: request.taskTemplateId }
      : {}),
    treeStyle: config.treeStyle,
    customRoot,
    parts: partResults,
    indexSuggestedFileName,
    totalFileCount: partResults.reduce((sum, part) => sum + part.fileCount, 0),
    totalDocBytes: partResults.reduce(
      (sum, part) => sum + part.totalDocBytes,
      0,
    ),
    totalEstimatedTokens: partResults.reduce(
      (sum, part) => sum + part.estimatedTokens,
      0,
    ),
    totalRedactedMatchCount: partResults.reduce(
      (sum, part) => sum + part.redactedMatchCount,
      0,
    ),
    warnings: allWarnings,
    copyBlockers: allBlockers,
    errors: allErrors,
  };
  if (ok) {
    bundle.indexContent = renderIndexForSplitBundle(
      bundle,
      (partIndex, partId) =>
        splitPartSuggestedFileName(scrubbedTitle, partIndex, partId, format),
      request.scrubber,
      request.redactor,
    ).content;
  }
  return bundle;
}

interface SplitPartSource {
  raw: PresetPart | SplitBundlePartRequest;
  originalIndex: number;
}

interface RenderedSplitPart {
  source: SplitPartSource;
  result: SplitBundlePartResult;
}

async function renderSplitParts(
  access: BundleWorkspaceAccess,
  tree: WorkspaceNode,
  config: ExtensionConfig,
  request: SplitBundleRequest,
  format: OutputFormat,
  parentTitle: string,
  sharedPreamble: string | undefined,
  targetMaxBytes: number | undefined,
  sources: readonly SplitPartSource[],
): Promise<{ parts: RenderedSplitPart[]; skipped: string[] }> {
  const totalParts = sources.length;
  const built = await mapConcurrent(sources, 8, async (source, index) => {
    const part = source.raw;
    const partIndex = index + 1;
    const isFinalPart = partIndex === totalParts;
    const partTitle =
      part.title.trim() !== ''
        ? part.title.trim()
        : `${parentTitle} - Part ${partIndex}`;
    const result = await buildBundle(access, tree, config, {
      policy: request.policy,
      documentTitle: partTitle,
      documentPreamble: part.preamble,
      ...(isFinalPart && request.taskInstructions !== undefined
        ? { taskInstructions: request.taskInstructions }
        : {}),
      ...(isFinalPart && request.taskTemplateId !== undefined
        ? { taskTemplateId: request.taskTemplateId }
        : {}),
      customRoot: request.customRoot,
      files: part.files,
      totalSizeAck: request.totalSizeAck,
      gitDiffBaseRef: request.gitDiffBaseRef,
      redactor: request.redactor,
      scrubber: request.scrubber,
      outputFormat: format,
      missingFiles: request.missingFiles,
      splitPartMeta: {
        partIndex,
        totalParts,
        parentTitle,
        ...(sharedPreamble !== undefined && sharedPreamble !== ''
          ? { sharedPreamble }
          : {}),
      },
    });

    const emptied =
      request.missingFiles === 'warning' &&
      !result.ok &&
      result.copyBlockers.length === 0 &&
      result.errors.length === 1 &&
      result.errors[0] === 'No files matched the request.';
    if (emptied) {
      return {
        skipped: `[Part ${source.originalIndex}: ${part.id}] Skipped empty part "${part.title || part.id}" (no surviving files).`,
      };
    }

    const warnings = [...result.warnings];
    const exceedsTargetMaxKB =
      result.ok &&
      targetMaxBytes !== undefined &&
      result.totalDocBytes > targetMaxBytes;
    if (exceedsTargetMaxKB) {
      warnings.push(
        `Part ${partIndex} (${part.id}) is ${(result.totalDocBytes / BYTES_PER_KB).toFixed(1)} KB, exceeding targetPartMaxKB (${Math.round(targetMaxBytes / BYTES_PER_KB)} KB).`,
      );
    }

    const partPreamble = normalizeOptionalText(part.preamble);
    const partResult: SplitBundlePartResult = {
      ...result,
      warnings,
      id: part.id,
      title: partTitle,
      partIndex,
      totalParts,
      ...(partPreamble !== undefined && partPreamble !== ''
        ? { preamble: partPreamble }
        : {}),
      includedFiles: result.includedFiles ?? [],
      suggestedFileName: splitPartSuggestedFileName(
        parentTitle,
        partIndex,
        part.id,
        format,
        request.scrubber,
      ),
      exceedsTargetMaxKB,
    };
    return { part: { source, result: partResult } };
  });

  const parts: RenderedSplitPart[] = [];
  const skipped: string[] = [];
  for (const item of built) {
    if (item.skipped !== undefined) {
      skipped.push(item.skipped);
      continue;
    }
    if (item.part !== undefined) {
      parts.push(item.part);
    }
  }

  return { parts, skipped };
}

function prefixed(
  part: SplitBundlePartResult,
  messages: readonly string[],
): string[] {
  return messages.map(
    (message) => `[Part ${part.partIndex}: ${part.id}] ${message}`,
  );
}

function renderMarkdownSplitBundleIndex(input: SplitIndexInput): string {
  const title = sanitizeMarkdownTitle(input.parentTitle, 'Code Context');
  const rawSharedPreamble = normalizeTrimmedText(input.sharedPreamble);
  const sharedPreamble =
    rawSharedPreamble.length > 0
      ? sanitizeMarkdownProse(rawSharedPreamble)
      : '';
  const customRoot = normalizeRelativePath(input.customRoot);
  const showRoot = customRoot !== '' && customRoot !== '.';

  const totalParts = input.parts.length;
  const totalFiles = input.parts.reduce(
    (sum, part) => sum + part.files.length,
    0,
  );
  const totalBytes = input.parts.reduce((sum, part) => sum + part.bytes, 0);
  const totalTokens = input.parts.reduce(
    (sum, part) => sum + part.estimatedTokens,
    0,
  );

  const partsLabel = totalParts === 1 ? 'part' : 'parts';
  const filesLabel = totalFiles === 1 ? 'file' : 'files';

  const lines: string[] = [
    `# ${title} — Split Context Index`,
    '',
    `> **Split Context Bundle Manifest** — ${totalParts} ${partsLabel} · ${totalFiles} total ${filesLabel} · ${formatByteSize(totalBytes)} (~${formatTokenEstimate(totalTokens)} est. tokens).`,
    '',
  ];

  if (sharedPreamble.length > 0) {
    lines.push(sharedPreamble, '');
  }

  lines.push(
    '## Parts Summary',
    '',
    '| Part | Title | Suggested File | Files | Size | Est. Tokens |',
    '| --- | --- | --- | ---: | ---: | ---: |',
  );

  const partNotes: string[] = [];
  const allDisplayPaths: string[] = [];

  for (const part of input.parts) {
    const fileName = input.fileNameForPart(part.partIndex, part.id);
    const safeTitle = escapeMarkdownTableCell(part.title);
    lines.push(
      `| ${part.partIndex} | ${safeTitle} | \`${fileName}\` | ${part.files.length} | ${formatByteSize(part.bytes)} | ${formatTokenEstimate(part.estimatedTokens)} |`,
    );
    const rawNote = normalizeTrimmedText(part.preamble);
    if (rawNote.length > 0) {
      const safeNote = sanitizeMarkdownProse(rawNote);
      partNotes.push(
        `- **Part ${part.partIndex} (${safeTitle}):** ${safeNote.replace(/\n/g, '\n  ')}`,
      );
    }
    for (const file of part.files) {
      allDisplayPaths.push(normalizeRelativePath(file.displayRelPath));
    }
  }

  lines.push('');

  if (partNotes.length > 0) {
    lines.push(...partNotes, '');
  }

  const tree = renderTree(allDisplayPaths, input.treeStyle);
  const treeBlock = wrapCodeBlock(tree, '');

  lines.push('## Aggregated File Tree', '');
  if (showRoot) {
    lines.push(`**Root dir**: \`${customRoot}\``, '');
  }
  lines.push(treeBlock, '');

  lines.push('## File-to-Part Map', '');
  for (const part of input.parts) {
    const fileName = input.fileNameForPart(part.partIndex, part.id);
    const safeTitle = escapeMarkdownTableCell(part.title);
    lines.push(
      `### Part ${part.partIndex}: ${safeTitle} (\`${fileName}\`)`,
      '',
    );
    const orderedFiles = orderSelectedFiles(part.files);
    if (orderedFiles.length === 0) {
      lines.push('- *(no files)*', '');
    } else {
      for (const file of orderedFiles) {
        lines.push(
          `- \`${normalizeRelativePath(file.displayRelPath)}\` (${file.mode})`,
        );
      }
      lines.push('');
    }
  }

  const rawTaskInstructions = normalizeTrimmedText(input.taskInstructions);
  if (rawTaskInstructions.length > 0) {
    lines.push(
      '## Task Instructions',
      '',
      sanitizeMarkdownProse(rawTaskInstructions),
      '',
    );
  }

  return lines.join('\n');
}

function renderXmlSplitBundleIndex(input: SplitIndexInput): string {
  const title =
    input.parentTitle.trim().length > 0
      ? input.parentTitle.trim()
      : 'Code Context';
  const sharedPreamble = normalizeTrimmedText(input.sharedPreamble);
  const customRoot = normalizeRelativePath(input.customRoot);
  const showRoot = customRoot !== '' && customRoot !== '.';

  const totalParts = input.parts.length;
  const totalFiles = input.parts.reduce(
    (sum, part) => sum + part.files.length,
    0,
  );

  const rootAttr = showRoot ? ` root="${escapeXml(customRoot)}"` : '';
  const sharedOverview =
    sharedPreamble.length > 0
      ? `<shared_overview>\n${escapeXml(sharedPreamble)}\n</shared_overview>\n`
      : '';

  const allDisplayPaths: string[] = [];
  const partLines: string[] = [];

  for (const part of input.parts) {
    const fileName = input.fileNameForPart(part.partIndex, part.id);
    const orderedFiles = orderSelectedFiles(part.files);
    for (const file of orderedFiles) {
      allDisplayPaths.push(normalizeRelativePath(file.displayRelPath));
    }
    const note = normalizeTrimmedText(part.preamble);
    const attrs =
      `index="${part.partIndex}" id="${escapeXml(part.id)}" title="${escapeXml(part.title)}" ` +
      `file="${escapeXml(fileName)}" files="${part.files.length}" ` +
      `bytes="${part.bytes}" estimated_tokens="${part.estimatedTokens}"`;
    if (note.length === 0 && orderedFiles.length === 0) {
      partLines.push(`  <part ${attrs} />`);
    } else {
      partLines.push(`  <part ${attrs}>`);
      if (note.length > 0) {
        partLines.push(`    <overview>${escapeXml(note)}</overview>`);
      }
      for (const file of orderedFiles) {
        partLines.push(
          `    <file path="${escapeXml(normalizeRelativePath(file.displayRelPath))}" mode="${file.mode}" />`,
        );
      }
      partLines.push('  </part>');
    }
  }

  const tree = renderTree(allDisplayPaths, input.treeStyle);
  const treeBody = tree.length > 0 ? `${escapeXml(tree)}\n` : '';
  const partsBody = partLines.length > 0 ? `${partLines.join('\n')}\n` : '';
  const taskInstructions = normalizeTrimmedText(input.taskInstructions);
  const templateAttr =
    input.taskTemplateId !== undefined &&
    input.taskTemplateId !== '' &&
    input.taskTemplateId !== 'none'
      ? ` template="${escapeXml(input.taskTemplateId)}"`
      : '';
  const taskBlock =
    taskInstructions.length > 0
      ? `<task_instructions${templateAttr}>\n${escapeXml(taskInstructions)}\n</task_instructions>\n`
      : '';

  return (
    `<context_index title="${escapeXml(title)}"${rootAttr} total_parts="${totalParts}" total_files="${totalFiles}">\n` +
    sharedOverview +
    `<parts>\n${partsBody}</parts>\n` +
    `<aggregated_file_tree>\n${treeBody}</aggregated_file_tree>\n` +
    taskBlock +
    `</context_index>\n`
  );
}

function scrubSplitIndexInput(
  input: SplitIndexInput,
  scrubber: CompiledScrubber,
): SplitIndexInput {
  const fileNameByIndex = new Map<number, string>();
  for (const part of input.parts) {
    fileNameByIndex.set(
      part.partIndex,
      scrubber.scrubText(input.fileNameForPart(part.partIndex, part.id)).text,
    );
  }
  return {
    ...input,
    parentTitle: scrubber.scrubText(input.parentTitle).text,
    ...(input.sharedPreamble !== undefined
      ? { sharedPreamble: scrubber.scrubText(input.sharedPreamble).text }
      : {}),
    ...(input.taskInstructions !== undefined
      ? { taskInstructions: scrubber.scrubText(input.taskInstructions).text }
      : {}),
    customRoot: scrubber.scrubPath(input.customRoot),
    fileNameForPart: (partIndex, partId) =>
      fileNameByIndex.get(partIndex) ??
      scrubber.scrubText(input.fileNameForPart(partIndex, partId)).text,
    parts: input.parts.map((part) => ({
      ...part,
      id: scrubber.scrubText(part.id).text,
      title: scrubber.scrubText(part.title).text,
      ...(part.preamble !== undefined
        ? { preamble: scrubber.scrubText(part.preamble).text }
        : {}),
      files: part.files.map((file) => ({
        ...file,
        displayRelPath: scrubber.scrubPath(file.displayRelPath),
      })),
    })),
  };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function wrapCodeBlock(content: string, language: string): string {
  const normalized = normalizeLineEndings(content);
  const fence = fenceFor(normalized, language);
  if (normalized.length === 0) {
    return `${fence.open}\n${fence.close}`;
  }
  const body = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  return `${fence.open}\n${body}${fence.close}`;
}

function emptySplitFailure(
  outputFormat: OutputFormat,
  parentTitle: string,
  treeStyle: TreeStyle,
  errors: string[],
): SplitBundleResult {
  return {
    ok: false,
    outputFormat,
    parentTitle,
    treeStyle,
    customRoot: '',
    parts: [],
    indexSuggestedFileName: batchExportIndexFileName(parentTitle, outputFormat),
    totalFileCount: 0,
    totalDocBytes: 0,
    totalEstimatedTokens: 0,
    totalRedactedMatchCount: 0,
    warnings: [],
    copyBlockers: [],
    errors,
  };
}
