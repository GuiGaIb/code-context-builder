import {
  classifyByteLimit,
  normalizeLineEndings,
  normalizeTrimmedText,
  utf8ByteLength,
} from './fileInspector';
import type { CompiledScrubber } from './nameScrubber';
import { normalizeRelativePath } from './paths';
import { cachedRedact, cachedWrapped } from './renderCache';
import {
  appendOccurrences,
  redactSelectedRange,
  scanFileForRangeRedaction,
  type CompiledRedactor,
  type FileRangeScan,
} from './secretRedactor';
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

/** Collapse all whitespace (including newlines) to single spaces so titles stay single-line. */
export function sanitizeMarkdownTitle(
  value: string,
  fallback = 'Code Context',
): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : fallback;
}

const MD_STRUCTURE_LINE = /^([ \t]*)(#|(?:-{3,}|\*{3,})[ \t]*$)/;

/**
 * Neutralize Markdown structure injections in untrusted prose fields:
 * - Escapes lines starting with `#` or consisting only of `---` / `***` by prefixing `\`.
 * - Wraps text containing 3+ backticks inside a fence one backtick longer via `fenceFor`.
 */
export function sanitizeMarkdownProse(value: string): string {
  const normalized = normalizeLineEndings(value);
  const escaped = normalized
    .split('\n')
    .map((line) =>
      MD_STRUCTURE_LINE.test(line)
        ? line.replace(MD_STRUCTURE_LINE, '$1\\$2')
        : line,
    )
    .join('\n');
  if (/`{3,}/.test(escaped)) {
    const fence = fenceFor(escaped, '');
    const body = escaped.endsWith('\n') ? escaped : `${escaped}\n`;
    return `${fence.open}\n${body}${fence.close}`;
  }
  return escaped;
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
  const scrubPath = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubPath(value) : value;

  let docRedactedMatchCount = 0;
  const docOccurrences: RedactionOccurrence[] = [];
  const takeDocProse = (value: string): string => {
    if (value.length === 0) {
      return '';
    }
    const processed = takeCode(value, redactor, scrubber);
    docRedactedMatchCount += processed.matchCount;
    appendOccurrences(docOccurrences, processed.occurrences);
    return processed.text;
  };

  const rawTitle = sanitizeMarkdownTitle(
    document.documentTitle,
    'Code Context',
  );
  const title = sanitizeMarkdownTitle(takeDocProse(rawTitle), 'Code Context');
  const splitBannerBlock = renderSplitBanner(
    document.splitPartMeta,
    takeDocProse,
  );
  const rawSharedPreamble = normalizeTrimmedText(
    document.splitPartMeta?.sharedPreamble,
  );
  const sharedPreamble =
    rawSharedPreamble.length > 0
      ? sanitizeMarkdownProse(takeDocProse(rawSharedPreamble))
      : '';
  const sharedPreambleBlock =
    sharedPreamble.length > 0 ? `${sharedPreamble}\n\n` : '';
  const rawPreamble = normalizeTrimmedText(document.documentPreamble);
  const preamble =
    rawPreamble.length > 0
      ? sanitizeMarkdownProse(takeDocProse(rawPreamble))
      : '';
  const preambleBlock = preamble.length > 0 ? `${preamble}\n\n` : '';
  const rawTaskInstructions = normalizeTrimmedText(document.taskInstructions);
  const taskInstructions =
    rawTaskInstructions.length > 0
      ? sanitizeMarkdownProse(takeDocProse(rawTaskInstructions))
      : '';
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
  const redactedMatchesByFile: FileRedactionCount[] = [];
  if (docRedactedMatchCount > 0) {
    redactedMatchesByFile.push({
      displayRelPath: '(document)',
      redactedMatchCount: docRedactedMatchCount,
      ...(docOccurrences.length > 0 ? { occurrences: docOccurrences } : {}),
    });
  }
  for (const section of sections) {
    redactedMatchesByFile.push(fileRedaction(section));
  }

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
  takeDocProse: (value: string) => string,
): string {
  if (meta === undefined) {
    return '';
  }
  const rawParentTitle = sanitizeMarkdownTitle(
    meta.parentTitle,
    'Code Context',
  );
  const parentTitle = sanitizeMarkdownTitle(
    takeDocProse(rawParentTitle),
    'Code Context',
  );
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
      return renderDescription(file, redactor, scrubber);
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
  const occurrences: RedactionOccurrence[] = [];
  const note = takeNote(file.prependedFileText, redactor, scrubber);
  appendOccurrences(occurrences, note.occurrences);
  const code = takeCode(file.content, redactor, scrubber);
  appendOccurrences(occurrences, code.occurrences);
  const block = wrapCodeBlock(code.text, file.languageId);
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount: note.matchCount + code.matchCount,
    occurrences,
    text: `### \`${normalizeRelativePath(file.displayRelPath)}\`\n\n${note.text}${block}\n\n---\n\n`,
  };
}

function renderOutline(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const displayRelPath = normalizeRelativePath(file.displayRelPath);
  const occurrences: RedactionOccurrence[] = [];
  const note = takeNote(file.prependedFileText, redactor, scrubber);
  appendOccurrences(occurrences, note.occurrences);
  const code = takeCode(file.content, redactor, scrubber);
  appendOccurrences(occurrences, code.occurrences);
  const block = wrapCodeBlock(code.text, file.languageId);
  return {
    displayRelPath,
    redactedMatchCount: note.matchCount + code.matchCount,
    occurrences,
    text: `### \`${displayRelPath}\` (outline)\n\n${note.text}${block}\n\n---\n\n`,
  };
}

function renderRanges(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const occurrences: RedactionOccurrence[] = [];
  const note = takeNote(file.prependedFileText, redactor, scrubber);
  let redactedMatchCount = note.matchCount;
  appendOccurrences(occurrences, note.occurrences);
  const scan = rangeScanFor(file, redactor);
  const sections = (file.ranges ?? []).map((range) => {
    const rangeNote = takeNote(range.prependedText, redactor, scrubber);
    redactedMatchCount += rangeNote.matchCount;
    appendOccurrences(occurrences, rangeNote.occurrences);
    const code = takeRangeCode(file, range, redactor, scrubber, scan);
    redactedMatchCount += code.matchCount;
    appendOccurrences(occurrences, code.occurrences);
    const block = wrapCodeBlock(code.text, file.languageId);
    return `#### \`${range.header}\`\n\n${rangeNote.text}${block}\n\n---\n\n`;
  });
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount,
    occurrences,
    text: `### \`${normalizeRelativePath(file.displayRelPath)}\`\n\n${note.text}${sections.join('')}`,
  };
}

function renderDescription(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedSection {
  const rawText =
    file.description === undefined
      ? ''
      : normalizeLineEndings(file.description).replace(/\n+$/g, '');
  const occurrences: RedactionOccurrence[] = [];
  let redactedMatchCount = 0;
  let body = '';
  if (rawText.length > 0) {
    const processed = takeCode(rawText, redactor, scrubber);
    redactedMatchCount = processed.matchCount;
    appendOccurrences(occurrences, processed.occurrences);
    const sanitized = sanitizeMarkdownProse(processed.text);
    body = sanitized.length > 0 ? `${sanitized}\n\n` : '';
  }
  return {
    displayRelPath: normalizeRelativePath(file.displayRelPath),
    redactedMatchCount,
    occurrences,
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
  const occurrences: RedactionOccurrence[] = [];
  const note = takeNote(file.prependedFileText, redactor, scrubber);
  appendOccurrences(occurrences, note.occurrences);
  const code = takeCode(file.content, redactor, scrubber);
  appendOccurrences(occurrences, code.occurrences);
  const body =
    file.languageId === 'diff'
      ? wrapCodeBlock(code.text, 'diff')
      : `${code.text}\n`;
  return {
    displayRelPath,
    redactedMatchCount: note.matchCount + code.matchCount,
    occurrences,
    text: `${heading}\n\n${note.text}${body}\n\n---\n\n`,
  };
}

function takeNote(
  note: string | undefined,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): {
  text: string;
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
} {
  if (note === undefined) {
    return { text: '', matchCount: 0, occurrences: [] };
  }
  const normalized = normalizeLineEndings(note).replace(/\s+$/g, '');
  if (normalized.trim().length === 0) {
    return { text: '', matchCount: 0, occurrences: [] };
  }
  const processed = takeCode(normalized, redactor, scrubber);
  const sanitized = sanitizeMarkdownProse(processed.text);
  return {
    text: `${sanitized}\n\n`,
    matchCount: processed.matchCount,
    occurrences: processed.occurrences,
  };
}

function rangeScanFor(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
): FileRangeScan | undefined {
  if (file.content.length === 0) {
    return undefined;
  }
  return scanFileForRangeRedaction(file.content, redactor);
}

function takeRangeCode(
  file: SelectedFile,
  range: NonNullable<SelectedFile['ranges']>[number],
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
  scan: FileRangeScan | undefined,
): {
  text: string;
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
} {
  const redacted = redactSelectedRange(file, range, redactor, scan);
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
