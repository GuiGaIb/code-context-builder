import {
  normalizeLineEndings,
  normalizeTrimmedText,
  sliceLines,
  splitLines,
} from './fileInspector';
import type { CompiledScrubber } from './nameScrubber';
import { normalizeRelativePath } from './paths';
import { cachedRedact, cachedWrapped } from './renderCache';
import { appendOccurrences, type CompiledRedactor } from './secretRedactor';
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
  const scrubText = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubText(value).text : value;
  const scrubPath = (value: string): string =>
    scrubber !== undefined ? scrubber.scrubPath(value) : value;

  const rawTitle =
    document.documentTitle.trim().length > 0
      ? document.documentTitle.trim()
      : 'Code Context';
  const title = scrubText(rawTitle);
  const sharedPreamble = scrubText(
    normalizeTrimmedText(document.splitPartMeta?.sharedPreamble),
  );
  const preamble = scrubText(normalizeTrimmedText(document.documentPreamble));
  const taskInstructions = scrubText(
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
  const redactedMatchCount = rendered.reduce(
    (sum, file) => sum + file.redactedMatchCount,
    0,
  );
  const rootAttr = showRoot ? ` root="${escapeXml(customRoot)}"` : '';
  const splitAttrs = renderXmlSplitAttributes(document.splitPartMeta, scrubber);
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
    redactedMatchesByFile: rendered.map((file) => ({
      displayRelPath: file.displayRelPath,
      redactedMatchCount: file.redactedMatchCount,
      ...(file.occurrences.length > 0 ? { occurrences: file.occurrences } : {}),
    })),
  };
}

function renderXmlSplitAttributes(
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
      const code = redactCode(file.content, redactor, scrubber);
      const note = renderNote(scrubOptional(file.prependedFileText, scrubber));
      const occurrences: RedactionOccurrence[] = [];
      appendOccurrences(occurrences, code.occurrences);
      return {
        displayRelPath,
        redactedMatchCount: code.matchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${note}${wrapXmlCode(code.text)}\n</file>\n`,
      };
    }
    case 'ranges': {
      let lines: string[] | undefined;
      let redactedMatchCount = 0;
      const occurrences: RedactionOccurrence[] = [];
      const ranges = (file.ranges ?? []).map((range) => {
        const body =
          range.content ??
          sliceLines(
            (lines ??= splitLines(file.content)),
            range.start,
            range.end,
          );
        const code = redactCode(body, redactor, scrubber);
        redactedMatchCount += code.matchCount;
        appendOccurrences(occurrences, code.occurrences, range.start - 1);
        const note = renderNote(scrubOptional(range.prependedText, scrubber));
        return `<range lines="${escapeXml(range.header)}">\n${note}${wrapXmlCode(code.text)}\n</range>\n`;
      });
      const note = renderNote(scrubOptional(file.prependedFileText, scrubber));
      return {
        displayRelPath,
        redactedMatchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${note}${ranges.join('')}</file>\n`,
      };
    }
    case 'description': {
      const rawText =
        file.description === undefined
          ? ''
          : normalizeLineEndings(file.description).replace(/\n+$/g, '');
      const text =
        scrubber !== undefined ? scrubber.scrubText(rawText).text : rawText;
      const body = text.length > 0 ? `${escapeXml(text)}\n` : '';
      return {
        displayRelPath,
        redactedMatchCount: 0,
        occurrences: [],
        text: `<file ${fileAttributes(file, scrubber)}>\n${body}</file>\n`,
      };
    }
    case 'diff': {
      const code = redactCode(file.content, redactor, scrubber);
      const note = renderNote(scrubOptional(file.prependedFileText, scrubber));
      const occurrences: RedactionOccurrence[] = [];
      appendOccurrences(occurrences, code.occurrences);
      return {
        displayRelPath,
        redactedMatchCount: code.matchCount,
        occurrences,
        text: `<file ${fileAttributes(file, scrubber)}>\n${note}${wrapXmlCode(code.text)}\n</file>\n`,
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

function scrubOptional(
  value: string | undefined,
  scrubber: CompiledScrubber | undefined,
): string | undefined {
  if (value === undefined || scrubber === undefined) {
    return value;
  }
  return scrubber.scrubText(value).text;
}

function renderNote(note: string | undefined): string {
  if (note === undefined) {
    return '';
  }
  const normalized = normalizeLineEndings(note).replace(/\s+$/g, '');
  if (normalized.trim().length === 0) {
    return '';
  }
  return `<note>\n${escapeXml(normalized)}\n</note>\n`;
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
