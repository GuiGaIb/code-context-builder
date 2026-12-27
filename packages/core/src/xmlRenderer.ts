import { normalizeLineEndings, normalizeTrimmedText } from './fileInspector';
import type { CompiledScrubber } from './nameScrubber';
import { normalizeRelativePath } from './paths';
import { cachedRedact, cachedWrapped } from './renderCache';
import {
  appendOccurrences,
  redactSelectedRange,
  scanFileForRangeRedaction,
  type CompiledRedactor,
} from './secretRedactor';
import { comparisonRef } from './unifiedDiff';
import { orderSelectedFiles, renderTree } from './treeRenderer';
import type {
  FileRedactionCount,
  MarkdownDocument,
  RedactionOccurrence,
  SelectedFile,
  SplitPartMeta,
} from './types';

export interface XmlRenderResult {
  xml: string;
  redactedMatchCount: number;
  redactedMatchesByFile: readonly FileRedactionCount[];
}

/**
 * Structured XML document. Code bodies stay raw unless they contain a tag this renderer closes.
 * When both `redactor` and `scrubber` are supplied, secret redaction always runs first.
 */
export function renderXml(
  document: MarkdownDocument,
  redactor?: CompiledRedactor,
  scrubber?: CompiledScrubber,
): XmlRenderResult {
  const scrubPath = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubPath(value) : value;

  let docRedactedMatchCount = 0;
  const docOccurrences: RedactionOccurrence[] = [];
  const takeDocProse = (value: string): string => {
    if (value.length === 0) {
      return '';
    }
    const processed = redactCode(value, redactor, scrubber);
    docRedactedMatchCount += processed.matchCount;
    appendOccurrences(docOccurrences, processed.occurrences);
    return processed.text;
  };

  const rawTitle =
    document.documentTitle.trim().length > 0
      ? document.documentTitle.trim()
      : 'Code Context';
  const title = takeDocProse(rawTitle);
  const splitAttrs = renderXmlSplitAttributes(
    document.splitPartMeta,
    takeDocProse,
  );
  const sharedPreamble = takeDocProse(
    normalizeTrimmedText(document.splitPartMeta?.sharedPreamble),
  );
  const preamble = takeDocProse(
    normalizeTrimmedText(document.documentPreamble),
  );
  const taskInstructions = takeDocProse(
    normalizeTrimmedText(document.taskInstructions),
  );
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
  const rendered = files.map((file) => renderFile(file, redactor, scrubber));
  const redactedMatchesByFile: FileRedactionCount[] = [];
  if (docRedactedMatchCount > 0) {
    redactedMatchesByFile.push({
      displayRelPath: '(document)',
      redactedMatchCount: docRedactedMatchCount,
      ...(docOccurrences.length > 0 ? { occurrences: docOccurrences } : {}),
    });
  }
  for (const file of rendered) {
    redactedMatchesByFile.push({
      displayRelPath: file.displayRelPath,
      redactedMatchCount: file.redactedMatchCount,
      ...(file.occurrences.length > 0 ? { occurrences: file.occurrences } : {}),
    });
  }
  const redactedMatchCount = redactedMatchesByFile.reduce(
    (sum, file) => sum + file.redactedMatchCount,
    0,
  );
  const rootAttr = showRoot ? ` root="${escapeXml(customRoot)}"` : '';
  const sharedOverview =
    sharedPreamble.length > 0
      ? `<shared_overview>\n${escapeXml(sharedPreamble)}\n</shared_overview>\n`
      : '';
  const overview =
    preamble.length > 0
      ? `<overview>\n${escapeXml(preamble)}\n</overview>\n`
      : '';
  const templateAttr =
    document.taskTemplateId !== undefined &&
    document.taskTemplateId !== '' &&
    document.taskTemplateId !== 'none'
      ? ` template="${escapeXml(document.taskTemplateId)}"`
      : '';
  const taskBlock =
    taskInstructions.length > 0
      ? `<task_instructions${templateAttr}>\n${escapeXml(taskInstructions)}\n</task_instructions>\n`
      : '';
  const treeBody = tree.length > 0 ? `${escapeXml(tree)}\n` : '';
  const xml =
    `<context title="${escapeXml(title)}"${rootAttr}${splitAttrs}>\n` +
    sharedOverview +
    overview +
    `<file_tree>\n${treeBody}</file_tree>\n` +
    `<files>\n${rendered.map((file) => file.text).join('')}</files>\n` +
    taskBlock +
    `</context>\n`;

  return {
    xml,
    redactedMatchCount,
    redactedMatchesByFile,
  };
}

function renderXmlSplitAttributes(
  meta: SplitPartMeta | undefined,
  takeDocProse: (value: string) => string,
): string {
  if (meta === undefined) {
    return '';
  }
  const rawParentTitle =
    meta.parentTitle.trim().length > 0
      ? meta.parentTitle.trim()
      : 'Code Context';
  const parentTitle = takeDocProse(rawParentTitle);
  return ` part="${meta.partIndex}" total_parts="${meta.totalParts}" parent_title="${escapeXml(parentTitle)}"`;
}

/**
 * Wrap source in `<code>`.
 * A body that contains `<`, `&`, `</code>`, or `</file>` is emitted as CDATA, with `]]>` split apart.
 */
export function wrapXmlCode(source: string): string {
  return cachedWrapped('xml', source, () => {
    const normalized = normalizeLineEndings(sanitizeXmlChars(source));
    const body =
      normalized.length === 0 || normalized.endsWith('\n')
        ? normalized
        : `${normalized}\n`;
    if (
      normalized.includes('<') ||
      normalized.includes('&') ||
      normalized.includes(']]>')
    ) {
      return `<code>\n<![CDATA[${body.replace(/]]>/g, ']]]]><![CDATA[>')}]]>\n</code>`;
    }
    return `<code>\n${body}</code>`;
  });
}

interface RenderedFile {
  text: string;
  displayRelPath: string;
  redactedMatchCount: number;
  occurrences: RedactionOccurrence[];
}

function renderFile(
  file: SelectedFile,
  redactor: CompiledRedactor | undefined,
  scrubber: CompiledScrubber | undefined,
): RenderedFile {
  const displayRelPath = normalizeRelativePath(file.displayRelPath);
  switch (file.mode) {
    case 'full':
    case 'outline': {
      const occurrences: RedactionOccurrence[] = [];
      const note = renderNote(file.prependedFileText, redactor, scrubber);
      appendOccurrences(occurrences, note.occurrences);
      const code = redactCode(file.content, redactor, scrubber);
      appendOccurrences(occurrences, code.occurrences);
      return {
        displayRelPath,
        redactedMatchCount: note.matchCount + code.matchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${note.text}${wrapXmlCode(code.text)}\n</file>\n`,
      };
    }
    case 'ranges': {
      const scan =
        file.content.length === 0
          ? undefined
          : scanFileForRangeRedaction(file.content, redactor);
      const occurrences: RedactionOccurrence[] = [];
      const fileNote = renderNote(file.prependedFileText, redactor, scrubber);
      let redactedMatchCount = fileNote.matchCount;
      appendOccurrences(occurrences, fileNote.occurrences);
      const ranges = (file.ranges ?? []).map((range) => {
        const rangeNote = renderNote(range.prependedText, redactor, scrubber);
        redactedMatchCount += rangeNote.matchCount;
        appendOccurrences(occurrences, rangeNote.occurrences);
        const redacted = redactSelectedRange(file, range, redactor, scan);
        const code = scrubRange(redacted, scrubber);
        redactedMatchCount += code.matchCount;
        appendOccurrences(occurrences, code.occurrences);
        return `<range lines="${escapeXml(range.header)}">\n${rangeNote.text}${wrapXmlCode(code.text)}\n</range>\n`;
      });
      return {
        displayRelPath,
        redactedMatchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${fileNote.text}${ranges.join('')}</file>\n`,
      };
    }
    case 'description': {
      const rawText =
        file.description === undefined
          ? ''
          : normalizeLineEndings(file.description).replace(/\n+$/g, '');
      const occurrences: RedactionOccurrence[] = [];
      let redactedMatchCount = 0;
      let body = '';
      if (rawText.length > 0) {
        const processed = redactCode(rawText, redactor, scrubber);
        redactedMatchCount = processed.matchCount;
        appendOccurrences(occurrences, processed.occurrences);
        body = `${escapeXml(processed.text)}\n`;
      }
      return {
        displayRelPath,
        redactedMatchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${body}</file>\n`,
      };
    }
    case 'diff': {
      const occurrences: RedactionOccurrence[] = [];
      const note = renderNote(file.prependedFileText, redactor, scrubber);
      appendOccurrences(occurrences, note.occurrences);
      const code = redactCode(file.content, redactor, scrubber);
      appendOccurrences(occurrences, code.occurrences);
      return {
        displayRelPath,
        redactedMatchCount: note.matchCount + code.matchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${note.text}${wrapXmlCode(code.text)}\n</file>\n`,
      };
    }
    default: {
      const unreachable: never = file.mode;
      return unreachable;
    }
  }
}

function fileAttributes(
  file: SelectedFile,
  scrubber: CompiledScrubber | undefined,
): string {
  const parts = [
    `path="${escapeXml(normalizeRelativePath(file.displayRelPath))}"`,
    `mode="${file.mode}"`,
  ];
  if (file.redacted === true) {
    parts.push('redacted="true"');
  }
  switch (file.mode) {
    case 'full':
    case 'ranges':
    case 'outline':
      parts.push(`language="${escapeXml(file.languageId)}"`);
      break;
    case 'diff': {
      const comparison = comparisonRef(file.diffBaseRef);
      const label =
        comparison.uncommitted || scrubber === undefined
          ? comparison.label
          : scrubber.scrubText(comparison.label).text;
      parts.push(`base_ref="${escapeXml(label)}"`);
      if (file.languageId === 'diff') {
        parts.push(`language="${escapeXml(file.languageId)}"`);
      }
      break;
    }
    case 'description':
      break;
    default: {
      const unreachable: never = file.mode;
      return unreachable;
    }
  }
  return parts.join(' ');
}

function renderNote(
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
  const processed = redactCode(normalized, redactor, scrubber);
  return {
    text: `<note>\n${escapeXml(processed.text)}\n</note>\n`,
    matchCount: processed.matchCount,
    occurrences: processed.occurrences,
  };
}

function scrubRange(
  redacted: {
    text: string;
    matchCount: number;
    occurrences: readonly RedactionOccurrence[];
  },
  scrubber: CompiledScrubber | undefined,
): {
  text: string;
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
} {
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

function redactCode(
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

/** XML 1.0 rejects these controls, including inside CDATA. Tab, LF, and CR stay. */
// eslint-disable-next-line no-control-regex -- this class is the illegal XML 1.0 control set
const INVALID_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

export function sanitizeXmlChars(value: string): string {
  return value.replace(INVALID_XML_CHARS, '');
}

export function escapeXml(value: string): string {
  return sanitizeXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
