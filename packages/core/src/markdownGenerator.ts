import {
  classifyByteLimit,
  normalizeLineEndings,
  normalizeTrimmedText,
  sliceLines,
  splitLines,
  utf8ByteLength,
} from './fileInspector';
import type { CompiledScrubber } from './nameScrubber';
import { normalizeRelativePath } from './paths';
import { cachedRedact, cachedWrapped } from './renderCache';
import { appendOccurrences, type CompiledRedactor } from './secretRedactor';
import { orderSelectedFiles, renderTree } from './treeRenderer';
import type {
  FileRedactionCount,
  GeneratedMarkdown,
  LimitLevel,
  MarkdownDocument,
  RedactionOccurrence,
  SelectedFile,
  SplitPartMeta,
} from './types';
import { comparisonRef } from './unifiedDiff';
import { estimateTokens } from './tokenEstimator';
import { renderXml } from './xmlRenderer';

export interface Fence {
  open: string;
  close: string;
}

/** Fence long enough that backtick runs inside `content` cannot close it. */
export function fenceFor(content: string, language = ''): Fence {
  const close = '`'.repeat(fenceLength(content));
  const open = language.length > 0 ? `${close}${language}` : close;
  return { open, close };
}

export function classifyTotalLimit(
  totalDocBytes: number,
  totalSoftLimitKB: number,
  totalHardLimitKB: number,
): LimitLevel {
  return classifyByteLimit(totalDocBytes, totalSoftLimitKB, totalHardLimitKB);
}

/**
 * Render a context document.
 * Omit `redactor` to keep historical Markdown byte-for-byte, including CRLF inside code.
 * When both `redactor` and `scrubber` are supplied, secret redaction always runs first.
 */
export function generateMarkdown(
  document: MarkdownDocument,
  redactor?: CompiledRedactor,
  scrubber?: CompiledScrubber,
): GeneratedMarkdown {
  const format = document.outputFormat ?? 'markdown';
  switch (format) {
    case 'markdown':
      return renderMarkdown(document, redactor, scrubber);
    case 'xml':
      return renderXmlDocument(document, redactor, scrubber);
    default: {
      const unreachable: never = format;
      return unreachable;
    }
  }
}

function renderXmlDocument(
  document: MarkdownDocument,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): GeneratedMarkdown {
  const rendered = renderXml(document, redactor, scrubber);
  return {
    markdown: rendered.xml,
    totalDocBytes: utf8ByteLength(rendered.xml),
    estimatedTokens: estimateTokens(rendered.xml),
    redactedMatchCount: rendered.redactedMatchCount,
    redactedMatchesByFile: rendered.redactedMatchesByFile,
  };
}

function renderMarkdown(
  document: MarkdownDocument,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): GeneratedMarkdown {
  const scrubText = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubText(value).text : value;
  const scrubPath = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubPath(value) : value;

  const rawTitle =
    document.documentTitle.trim().length > 0
      ? document.documentTitle.trim()
      : 'Code Context';
  const title = scrubText(rawTitle);
  const splitBannerBlock = renderSplitBanner(document.splitPartMeta, scrubber);
  const sharedPreamble = scrubText(
    normalizeTrimmedText(document.splitPartMeta?.sharedPreamble),
  );
  const sharedPreambleBlock =
    sharedPreamble.length > 0 ? `${sharedPreamble}\n\n` : '';
  const preamble = scrubText(normalizeTrimmedText(document.documentPreamble));
  const preambleBlock = preamble.length > 0 ? `${preamble}\n\n` : '';
  const taskInstructions = scrubText(
    normalizeTrimmedText(document.taskInstructions),
  );
  const taskBlock =
    taskInstructions.length > 0
      ? `## Task Instructions\n\n${taskInstructions}\n`
      : '';
  const customRoot = normalizeRelativePath(
    scrubPath(document.customRootRelToWorkspace),
  );
  const showRoot = customRoot !== '' && customRoot !== '.';

  const scrubbedFiles =
    scrubber === undefined
      ? document.files
      : document.files.map((file) => ({
          ...file,
          displayRelPath: scrubPath(file.displayRelPath),
        }));
  const files = orderSelectedFiles(scrubbedFiles);
  const tree = renderTree(
    files.map((file) => file.displayRelPath),
    document.treeStyle,
  );
  const treeBlock = wrapCodeBlock(tree, '');
  const rootLine = showRoot ? `**Root dir**: \`${customRoot}\`\n\n` : '';
  const sections = files.map((file) => renderFile(file, redactor, scrubber));
  const markdown =
    `# ${title}\n\n` +
    splitBannerBlock +
    sharedPreambleBlock +
    preambleBlock +
    `## File Tree\n\n` +
    rootLine +
    `${treeBlock}\n\n` +
    `## Files\n\n` +
    sections.map((section) => section.text).join('') +
    taskBlock;
  const redactedMatchesByFile: FileRedactionCount[] = sections.map((section) =>
    fileRedaction(section),
  );

  return {
    markdown,
    totalDocBytes: utf8ByteLength(markdown),
    estimatedTokens: estimateTokens(markdown),
    redactedMatchCount: redactedMatchesByFile.reduce(
      (sum, file) => sum + file.redactedMatchCount,
      0,
    ),
    redactedMatchesByFile,
  };
}

function renderSplitBanner(
  meta: SplitPartMeta | undefined,
  scrubber: CompiledScrubber | undefined,
): string {
  if (meta === undefined) {
    return '';
  }
  const rawParentTitle =
    meta.parentTitle.trim().length > 0
      ? meta.parentTitle.trim()
      : 'Code Context';
  const parentTitle =
    scrubber !== undefined
      ? scrubber.scrubText(rawParentTitle).text
      : rawParentTitle;
  const shared = normalizeTrimmedText(meta.sharedPreamble);
  const suffix = shared.length > 0 ? ' Shared Overview included below.' : '';
  return `> **Split Context Bundle — Part ${meta.partIndex} of ${meta.totalParts}** (Parent: ${parentTitle}).${suffix}\n\n`;
}

interface RenderedSection {
  text: string;
  displayRelPath: string;
  redactedMatchCount: number;
  occurrences: RedactionOccurrence[];
}

function fileRedaction(section: RenderedSection): FileRedactionCount {
  return {
    displayRelPath: section.displayRelPath,
    redactedMatchCount: section.redactedMatchCount,
    ...(section.occurrences.length > 0
      ? { occurrences: section.occurrences }
      : {}),
  };
}

function renderFile(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  switch (file.mode) {
    case 'full':
      return renderFull(file, redactor, scrubber);
    case 'outline':
      return renderOutline(file, redactor, scrubber);
    case 'ranges':
      return renderRanges(file, redactor, scrubber);
    case 'diff':
      return renderDiff(file, redactor, scrubber);
    case 'description':
      return renderDescription(file, scrubber);
    default: {
      const unreachable: never = file.mode;
      return unreachable;
    }
  }
}

function renderFull(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const note = formatNote(scrubOptional(file.prependedFileText, scrubber));
  const code = takeCode(file.content, redactor, scrubber);
  const block = wrapCodeBlock(code.text, file.languageId);
  const occurrences: RedactionOccurrence[] = [];
  appendOccurrences(occurrences, code.occurrences);
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount: code.matchCount,
    occurrences,
    text: `### \`${normalizeRelativePath(file.displayRelPath)}\`\n\n${note}${block}\n\n---\n\n`,
  };
}

function renderOutline(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const displayRelPath = normalizeRelativePath(file.displayRelPath);
  const note = formatNote(scrubOptional(file.prependedFileText, scrubber));
  const code = takeCode(file.content, redactor, scrubber);
  const block = wrapCodeBlock(code.text, file.languageId);
  const occurrences: RedactionOccurrence[] = [];
  appendOccurrences(occurrences, code.occurrences);
  return {
    displayRelPath,
    redactedMatchCount: code.matchCount,
    occurrences,
    text: `### \`${displayRelPath}\` (outline)\n\n${note}${block}\n\n---\n\n`,
  };
}

function renderRanges(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const note = formatNote(scrubOptional(file.prependedFileText, scrubber));
  let lines: string[] | undefined;
  let redactedMatchCount = 0;
  const occurrences: RedactionOccurrence[] = [];
  const sections = (file.ranges ?? []).map((range) => {
    const rangeNote = formatNote(scrubOptional(range.prependedText, scrubber));
    const body =
      range.content ??
      sliceLines((lines ??= splitLines(file.content)), range.start, range.end);
    const code = takeCode(body, redactor, scrubber);
    redactedMatchCount += code.matchCount;
    appendOccurrences(occurrences, code.occurrences, range.start - 1);
    const block = wrapCodeBlock(code.text, file.languageId);
    return `#### \`${range.header}\`\n\n${rangeNote}${block}\n\n---\n\n`;
  });
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount,
    occurrences,
    text: `### \`${normalizeRelativePath(file.displayRelPath)}\`\n\n${note}${sections.join('')}`,
  };
}

function renderDescription(
  file: SelectedFile,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const rawText =
    file.description === undefined
      ? ''
      : normalizeLineEndings(file.description).replace(/\n+$/g, '');
  const text =
    scrubber !== undefined ? scrubber.scrubText(rawText).text : rawText;
  const body = text.length > 0 ? `${text}\n\n` : '';
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount: 0,
    occurrences: [],
    text: `### \`${normalizeRelativePath(file.displayRelPath)}\`\n\n${body}---\n\n`,
  };
}

function renderDiff(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const displayRelPath = normalizeRelativePath(file.displayRelPath);
  const comparison = comparisonRef(file.diffBaseRef);
  const label =
    comparison.uncommitted || scrubber === undefined
      ? comparison.label
      : scrubber.scrubText(comparison.label).text;
  const heading = comparison.uncommitted
    ? `### \`${displayRelPath}\` (uncommitted diff)`
    : `### \`${displayRelPath}\` (diff vs. \`${label}\`)`;
  const note = formatNote(scrubOptional(file.prependedFileText, scrubber));
  const code = takeCode(file.content, redactor, scrubber);
  const occurrences: RedactionOccurrence[] = [];
  appendOccurrences(occurrences, code.occurrences);
  const body =
    file.languageId === 'diff'
      ? wrapCodeBlock(code.text, 'diff')
      : `${code.text}\n`;
  return {
    displayRelPath,
    redactedMatchCount: code.matchCount,
    occurrences,
    text: `${heading}\n\n${note}${body}\n\n---\n\n`,
  };
}

function scrubOptional(
  value: string | undefined,
  scrubber: CompiledScrubber | undefined,
): string | undefined {
  if (value === undefined || scrubber === undefined) {
    return value;
  }
  return scrubber.scrubText(value).text;
}

function formatNote(note: string | undefined): string {
  if (note === undefined) {
    return '';
  }
  const normalized = normalizeLineEndings(note).replace(/\s+$/g, '');
  if (normalized.trim().length === 0) {
    return '';
  }
  return `${normalized}\n\n`;
}

/** Leave `content` untouched when no redactor or scrubber was requested. */
function takeCode(
  content: string,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): {
  text: string;
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
} {
  const redacted = cachedRedact(content, redactor);
  if (scrubber === undefined) {
    return redacted;
  }
  const scrubbedText = scrubber.scrubText(redacted.text).text;
  const occurrences =
    redacted.occurrences.length === 0
      ? redacted.occurrences
      : redacted.occurrences.map((occ) => ({
          ...occ,
          maskedPreview: scrubber.scrubText(occ.maskedPreview).text,
        }));
  return {
    text: scrubbedText,
    matchCount: redacted.matchCount,
    occurrences,
  };
}

function wrapCodeBlock(content: string, language: string): string {
  const normalized = normalizeLineEndings(content);
  return cachedWrapped('fence', `${language}\0${normalized}`, () => {
    const fence = fenceFor(normalized, language);
    if (normalized.length === 0) {
      return `${fence.open}\n${fence.close}`;
    }
    const body = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
    return `${fence.open}\n${body}${fence.close}`;
  });
}

function fenceLength(content: string): number {
  let maxRun = 0;
  for (const run of content.matchAll(/`+/g)) {
    const ticks = run[0];
    if (ticks !== undefined && ticks.length > maxRun) {
      maxRun = ticks.length;
    }
  }
  return Math.max(3, maxRun + 1);
}
