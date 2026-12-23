import type { RangeAnchor } from './rangeDrift';
import type { SavedPresetRange } from './protocol';
import type { ParsedRange } from './types';

export interface RangeParseIssue {
  token: string;
  message: string;
}

export interface RangeParseResult {
  ok: boolean;
  ranges: ParsedRange[];
  errors: RangeParseIssue[];
}

const SINGLE_LINE = /^[Ll]?(\d+)$/;
const LINE_RANGE = /^[Ll]?(\d+):[Ll]?(\d+)$/;

/** Normalized header: `L15` when the span is one line, otherwise `L1:4`. */
export function formatRangeSpec(start: number, end: number): string {
  return start === end ? `L${start}` : `L${start}:${end}`;
}

/**
 * Canonicalize a single- or multi-span range spec (`"1:3"` -> `"L1:3"`,
 * `"L1:L3"` -> `"L1:3"`, `"1:2,5"` -> `"L1:2, L5"`). Unparseable specs stay trimmed.
 */
export function canonicalRangeSpec(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed === '') {
    return '';
  }
  const parsed = parseRangeSpec(trimmed, Number.MAX_SAFE_INTEGER);
  if (parsed.ok && parsed.ranges.length > 0) {
    return parsed.ranges.map((range) => range.header).join(', ');
  }
  return trimmed;
}

/** Line ranges require at least two lines. Single-line files disable the mode. */
export function rangesAllowed(totalLines: number): boolean {
  return totalLines > 1;
}

/**
 * Parse a comma-separated range list such as `L1:4, L15`.
 * Headers are normalized to `L15` or `L1:4`. `start === end` collapses to `L<start>`.
 */
export function parseRangeSpec(
  input: string,
  totalLines: number,
): RangeParseResult {
  if (input.trim() === '') {
    return {
      ok: false,
      ranges: [],
      errors: [{ token: input, message: 'Range input is empty.' }],
    };
  }

  const ranges: ParsedRange[] = [];
  const errors: RangeParseIssue[] = [];

  for (const rawToken of input.split(',')) {
    const token = rawToken.trim();
    if (token === '') {
      errors.push({ token, message: 'Invalid range syntax: empty entry.' });
      continue;
    }

    const parsed = parseToken(token, totalLines);
    if (parsed.range) {
      ranges.push(parsed.range);
    }
    if (parsed.error) {
      errors.push(parsed.error);
    }
  }

  return { ok: errors.length === 0, ranges, errors };
}

function parseToken(
  token: string,
  totalLines: number,
): { range?: ParsedRange; error?: RangeParseIssue } {
  const single = SINGLE_LINE.exec(token);
  if (single) {
    const lineText = single[1];
    if (lineText === undefined) {
      return { error: syntaxError(token) };
    }
    const line = Number(lineText);
    if (!isInsideFile(line, totalLines)) {
      return { error: outsideFileError(token, totalLines) };
    }
    return { range: singleRange(line) };
  }

  const span = LINE_RANGE.exec(token);
  if (!span) {
    return { error: syntaxError(token) };
  }

  const startText = span[1];
  const endText = span[2];
  if (startText === undefined || endText === undefined) {
    return { error: syntaxError(token) };
  }

  const start = Number(startText);
  const end = Number(endText);
  if (start < 1 || end < 1) {
    return { error: outsideFileError(token, totalLines) };
  }
  if (start > end) {
    return {
      error: {
        token,
        message: `Range start ${start} is after end ${end}.`,
      },
    };
  }
  if (start > totalLines || end > totalLines) {
    return { error: outsideFileError(token, totalLines) };
  }
  if (start === end) {
    return { range: singleRange(start) };
  }
  return {
    range: { start, end, header: `L${start}:${end}` },
  };
}

function singleRange(line: number): ParsedRange {
  return { start: line, end: line, header: `L${line}` };
}

function isInsideFile(line: number, totalLines: number): boolean {
  return line >= 1 && line <= totalLines;
}

function syntaxError(token: string): RangeParseIssue {
  return { token, message: `Invalid range syntax: "${token}".` };
}

function outsideFileError(token: string, totalLines: number): RangeParseIssue {
  const bounds = totalLines < 1 ? 'the file has no lines' : `1-${totalLines}`;
  return { token, message: `Range "${token}" is outside ${bounds}.` };
}

/**
 * Split a comma-separated spec into one saved range per span.
 * Notes stay on the first span. A single anchor is dropped so each span can be hashed on its own.
 * Specs that do not parse stay as one entry.
 */
export function expandSpecTokens(
  spec: string,
  prependedText?: string,
  anchor?: RangeAnchor,
): SavedPresetRange[] {
  const note =
    prependedText !== undefined && prependedText !== ''
      ? prependedText
      : undefined;
  if (!spec.includes(',')) {
    return [savedRange(spec, note, anchor)];
  }
  const parsed = parseRangeSpec(spec, Number.MAX_SAFE_INTEGER);
  if (!parsed.ok || parsed.ranges.length <= 1) {
    return [savedRange(spec, note, anchor)];
  }
  return parsed.ranges.map((range, index) =>
    savedRange(range.header, index === 0 ? note : undefined),
  );
}

/**
 * 1-based span from a single range token, including spans past the end of a real file.
 * Comma-separated lists and reversed spans return `undefined`.
 */
export function spanFromSpec(
  spec: string,
): { start: number; end: number } | undefined {
  const parsed = parseRangeSpec(spec, Number.MAX_SAFE_INTEGER);
  if (!parsed.ok || parsed.ranges.length !== 1) {
    return undefined;
  }
  const range = parsed.ranges[0];
  if (range === undefined) {
    return undefined;
  }
  return { start: range.start, end: range.end };
}

function savedRange(
  spec: string,
  prependedText?: string,
  anchor?: RangeAnchor,
): SavedPresetRange {
  const range: SavedPresetRange = { spec };
  if (prependedText !== undefined) {
    range.prependedText = prependedText;
  }
  if (anchor !== undefined) {
    range.anchor = anchor;
  }
  return range;
}
