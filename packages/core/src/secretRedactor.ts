import { normalizeLineEndings, sliceLines, splitLines } from './fileInspector';
import type { RedactStrictness } from './protocol';
import {
  MAX_REDACTION_OCCURRENCES,
  type ParsedRange,
  type RedactionOccurrence,
  type SelectedFile,
} from './types';

export type { RedactStrictness };

export interface RedactOptions {
  enableInlineRedaction: boolean;
  builtInRedactPatterns: boolean;
  redactPatterns: readonly string[];
  /** Omitted means `standard`. `strict` adds generic assignment masking. */
  redactStrictness?: RedactStrictness;
}

export interface RedactResult {
  text: string;
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
}

/** Compiled patterns. `redact` is a no-op when inline redaction is disabled. */
export interface CompiledRedactor {
  readonly invalidPatterns: readonly string[];
  redact(text: string): RedactResult;
}

/** One multi-line secret located in original 1-based file coordinates. */
export interface MultilineSecretMatch {
  startLine: number;
  endLine: number;
  rule: string;
  maskedPreview: string;
}

/** Host- or renderer-supplied redaction already applied to a pre-sliced range. */
export interface RangeSliceRedaction {
  matchCount: number;
  occurrences: readonly RedactionOccurrence[];
}

export interface RangeRedactInput {
  /** Full LF-normalized file text when available (`undefined` only for > hard-limit pre-sliced files). */
  fullText?: string;
  /** Pre-sliced lines array for `fullText` (optional optimization so multi-range files split lines once). */
  fullLines?: readonly string[];
  /** Fallback pre-sliced content for `[start, end]` when `fullText` is unavailable. */
  sliceText?: string;
  /** 1-based inclusive start line in the original file. */
  start: number;
  /** 1-based inclusive end line in the original file. */
  end: number;
  /** Host metadata when a hard-limit slice already masked a straddling multi-line secret. */
  preRedacted?: RangeSliceRedaction;
}

/** File-level multi-line scan reused across every range of the same file. */
export interface FileRangeScan {
  fullText: string;
  fullLines: readonly string[];
  matches: readonly MultilineSecretMatch[];
}

interface RedactorInternals {
  enabled: boolean;
  steps: readonly PatternStep[];
  redact(text: string, skipMultiline: boolean): RedactResult;
  findMultilineMatches(text: string): readonly MultilineSecretMatch[];
}

const redactorInternals = new WeakMap<CompiledRedactor, RedactorInternals>();

interface PatternSource {
  regex: RegExp;
  rule: string;
  replace(match: RegExpExecArray): string;
}

interface PatternStep extends PatternSource {
  /** Separate from `regex` so preview replacement does not disturb the scan cursor. */
  previewRegex: RegExp;
}

/** Split in source so this file is not itself a PEM block when the redactor scans it. */
const PEM_REPLACEMENT = [
  '-----BE',
  'GIN PRIVATE KEY-----\n<REDACTED>\n-----END PRIVATE KEY-----',
].join('');

/** Bounded so a BEGIN marker without END cannot scan the rest of a large file. */
const PEM_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PREFIXED_KEY_PATTERN =
  /\b(?:sk-(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{20,}|rk_(?:live|test)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})\b/g;
const GITHUB_TOKEN_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g;
const AWS_ACCESS_KEY_PATTERN = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g;
const NPM_TOKEN_PATTERN = /\bnpm_[A-Za-z0-9]{36}\b/g;
const GITLAB_PAT_PATTERN = /\bglpat-[A-Za-z0-9_-]{20,}\b/g;
const CONNECTION_STRING_PATTERN =
  /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/'"?#]*:)(?!<REDACTED>)([^@\s/'"?#]+)(@)/g;
const AZURE_SECRET_PATTERN =
  /(\b(?:Password|Pwd|AccountKey|SharedAccessKey)\s*=\s*)(?!<REDACTED>)([^;\s'"]+)/g;
const BEARER_PATTERN = /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{20,}/gi;
const STRICT_ASSIGNMENT_PATTERN =
  /(\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"])(?!<REDACTED>)([^'"\r\n]{8,})(['"])/gi;
const AWS_SECRET_KEY_PATTERN =
  /(\baws_secret_access_key\s*[:=]\s*['"]?)(?!<REDACTED>)([A-Za-z0-9/+=]{40})/gi;

const BUILT_IN_PATTERNS: readonly PatternSource[] = [
  {
    regex: PEM_PATTERN,
    rule: 'PEM Private Key',
    replace: () => PEM_REPLACEMENT,
  },
  {
    regex: PREFIXED_KEY_PATTERN,
    rule: 'OpenAI/Stripe Key',
    replace: () => '<REDACTED>',
  },
  {
    regex: GITHUB_TOKEN_PATTERN,
    rule: 'GitHub Token',
    replace: () => '<REDACTED>',
  },
  {
    regex: AWS_ACCESS_KEY_PATTERN,
    rule: 'AWS Access Key',
    replace: () => '<REDACTED>',
  },
  {
    regex: GOOGLE_API_KEY_PATTERN,
    rule: 'Google API Key',
    replace: () => '<REDACTED>',
  },
  { regex: JWT_PATTERN, rule: 'JWT', replace: () => '<REDACTED>' },
  { regex: NPM_TOKEN_PATTERN, rule: 'npm Token', replace: () => '<REDACTED>' },
  {
    regex: GITLAB_PAT_PATTERN,
    rule: 'GitLab PAT',
    replace: () => '<REDACTED>',
  },
  {
    regex: CONNECTION_STRING_PATTERN,
    rule: 'Connection String',
    replace: (match) => `${match[1] ?? ''}<REDACTED>${match[3] ?? ''}`,
  },
  {
    regex: AZURE_SECRET_PATTERN,
    rule: 'Azure/SQL Secret',
    replace: (match) => `${match[1] ?? ''}<REDACTED>`,
  },
  {
    regex: BEARER_PATTERN,
    rule: 'Bearer Token',
    replace: (match) => `${match[1] ?? ''}<REDACTED>`,
  },
];

const STRICT_PATTERNS: readonly PatternSource[] = [
  {
    regex: STRICT_ASSIGNMENT_PATTERN,
    rule: 'Credential Assignment',
    replace: (match) => `${match[1] ?? ''}<REDACTED>${match[3] ?? ''}`,
  },
  {
    regex: AWS_SECRET_KEY_PATTERN,
    rule: 'AWS Secret Access Key',
    replace: (match) => `${match[1] ?? ''}<REDACTED>`,
  },
];

const EMPTY_RESULT = (text: string): RedactResult => ({
  text,
  matchCount: 0,
  occurrences: [],
});

/** Stop scanning custom patterns once a file has spent this long. One `exec` still cannot be interrupted. */
const CUSTOM_PATTERN_BUDGET_MS = 100;

/**
 * Reject custom patterns that can catastrophically backtrack.
 * Star-height above 1 (`(a+)+`), quantified alternations (`(a|a)+`),
 * backreferences (`\1`, `\k<name>`), and adjacent overlapping quantifiers
 * (`.*.*`, `\d+\d+`) are unsafe. A literal backslash plus a digit (`\\1`) stays valid.
 * Patterns longer than 512 characters are rejected before compilation.
 * An unquantified alternation such as `(FOO|BAR)_[0-9]+` stays valid.
 */
export function isSafeCustomRegex(source: string): boolean {
  if (source.length > 512) {
    return false;
  }
  const groupHasQuantifier: boolean[] = [false];
  const groupHasAlternation: boolean[] = [false];
  let escaped = false;
  let inCharClass = false;
  let atom: 'none' | 'literal' | 'wide' = 'none';
  let prevQuantified = false;
  let prevWide = false;

  const beginAtom = (kind: 'literal' | 'wide'): void => {
    if (atom !== 'none') {
      prevQuantified = false;
      prevWide = false;
    }
    atom = kind;
  };

  const quantify = (): boolean => {
    if (atom === 'none') {
      return true;
    }
    const wide = atom === 'wide';
    if (prevQuantified && (prevWide || wide)) {
      return false;
    }
    prevQuantified = true;
    prevWide = wide;
    atom = 'none';
    const top = groupHasQuantifier.length - 1;
    if (top >= 0) {
      groupHasQuantifier[top] = true;
    }
    return true;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      if (!inCharClass) {
        const classEscape =
          ch === 'd' ||
          ch === 'D' ||
          ch === 's' ||
          ch === 'S' ||
          ch === 'w' ||
          ch === 'W';
        beginAtom(classEscape ? 'wide' : 'literal');
      }
      continue;
    }
    if (ch === '\\') {
      const next = source[i + 1];
      if (!inCharClass && next !== undefined && next >= '1' && next <= '9') {
        return false;
      }
      if (!inCharClass && next === 'k' && source[i + 2] === '<') {
        return false;
      }
      escaped = true;
      continue;
    }
    if (ch === '[') {
      if (!inCharClass) {
        beginAtom('wide');
        inCharClass = true;
      }
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) {
      continue;
    }
    if (ch === '(') {
      if (atom !== 'none') {
        prevQuantified = false;
        prevWide = false;
        atom = 'none';
      }
      groupHasQuantifier.push(false);
      groupHasAlternation.push(false);
      continue;
    }
    if (ch === '|') {
      atom = 'none';
      prevQuantified = false;
      prevWide = false;
      const top = groupHasAlternation.length - 1;
      if (top >= 0) {
        groupHasAlternation[top] = true;
      }
      continue;
    }
    if (ch === ')') {
      const innerQuantified = groupHasQuantifier.pop() ?? false;
      const innerAlternation = groupHasAlternation.pop() ?? false;
      const next = source[i + 1];
      const outerQuantified = next === '+' || next === '*' || next === '{';
      if (outerQuantified && (innerQuantified || innerAlternation)) {
        return false;
      }
      const parent = groupHasQuantifier.length - 1;
      if (parent >= 0) {
        if (innerQuantified) {
          groupHasQuantifier[parent] = true;
        }
        if (innerAlternation) {
          groupHasAlternation[parent] = true;
        }
      }
      beginAtom('wide');
      continue;
    }
    if (ch === '.') {
      beginAtom('wide');
      continue;
    }
    if (ch === '+' || ch === '*') {
      if (!quantify()) {
        return false;
      }
      continue;
    }
    if (ch === '{') {
      if (!quantify()) {
        return false;
      }
      const close = source.indexOf('}', i + 1);
      if (close !== -1) {
        i = close;
      }
      continue;
    }
    if (ch === '?' || ch === '^' || ch === '$') {
      if (ch === '?' && atom !== 'none') {
        atom = 'none';
        prevQuantified = false;
        prevWide = false;
      }
      continue;
    }
    beginAtom('literal');
  }
  return true;
}

/**
 * Compile built-in and custom secret patterns.
 * Invalid or unsafe custom expressions are reported and skipped. They do not throw.
 */
export function compileRedactor(options: RedactOptions): CompiledRedactor {
  const invalidPatterns: string[] = [];
  const custom: RegExp[] = [];
  for (const pattern of options.redactPatterns) {
    if (!isSafeCustomRegex(pattern)) {
      invalidPatterns.push(pattern);
      continue;
    }
    try {
      custom.push(new RegExp(pattern, 'g'));
    } catch {
      invalidPatterns.push(pattern);
    }
  }

  const enabled = options.enableInlineRedaction;
  const steps: PatternStep[] = [];
  if (enabled && options.builtInRedactPatterns) {
    for (const pattern of BUILT_IN_PATTERNS) {
      steps.push(cloneStep(pattern));
    }
    if (options.redactStrictness === 'strict') {
      for (const pattern of STRICT_PATTERNS) {
        steps.push(cloneStep(pattern));
      }
    }
  }
  if (enabled) {
    for (const regex of custom) {
      steps.push(
        cloneStep({
          regex,
          rule: 'Custom Pattern',
          replace: () => '<REDACTED>',
        }),
      );
    }
  }

  const redactInternal = (
    text: string,
    skipMultiline: boolean,
  ): RedactResult => {
    if (!enabled) {
      return EMPTY_RESULT(text);
    }
    let current = text;
    let matchCount = 0;
    const occurrences: RedactionOccurrence[] = [];
    let toOriginal = identityLine;
    const started = Date.now();
    for (const step of steps) {
      if (
        step.rule === 'Custom Pattern' &&
        Date.now() - started >= CUSTOM_PATTERN_BUDGET_MS
      ) {
        continue;
      }
      const applied = applyPattern(
        current,
        step,
        occurrences,
        steps,
        toOriginal,
        step.rule === 'Custom Pattern' ? started : undefined,
        skipMultiline,
      );
      current = applied.text;
      matchCount += applied.count;
      toOriginal = applied.toOriginal;
    }
    return { text: current, matchCount, occurrences };
  };

  const compiled: CompiledRedactor = {
    invalidPatterns,
    redact(text: string): RedactResult {
      return redactInternal(text, false);
    },
  };
  redactorInternals.set(compiled, {
    enabled,
    steps,
    redact: redactInternal,
    findMultilineMatches(text: string): readonly MultilineSecretMatch[] {
      if (!enabled) {
        return [];
      }
      return scanMultilineMatches(text, steps, compiled);
    },
  });
  return compiled;
}

/** Locate multi-line secret matches in original file coordinates. */
export function findMultilineMatches(
  text: string,
  redactor: CompiledRedactor | undefined,
): readonly MultilineSecretMatch[] {
  if (redactor === undefined) {
    return [];
  }
  return redactorInternals.get(redactor)?.findMultilineMatches(text) ?? [];
}

/** Precompute line splits and multi-line matches once per file. */
export function scanFileForRangeRedaction(
  fullText: string,
  redactor: CompiledRedactor | undefined,
): FileRangeScan {
  return {
    fullText,
    fullLines: splitLines(fullText),
    matches: findMultilineMatches(fullText, redactor),
  };
}

/**
 * Redact a 1-based inclusive line span without shifting later ranges.
 * Prefers `fullText` so multi-line secrets that straddle the span still match.
 */
export function redactRangeSpan(
  redactor: CompiledRedactor | undefined,
  input: RangeRedactInput,
  scan?: FileRangeScan,
): RedactResult {
  const start = input.start;
  const end = input.end;
  const fullText = scan?.fullText ?? input.fullText;
  if (redactor === undefined) {
    const text =
      fullText !== undefined && fullText.length > 0
        ? sliceLines(scan?.fullLines ?? splitLines(fullText), start, end)
        : (input.sliceText ?? '');
    return EMPTY_RESULT(normalizeLineEndings(text));
  }
  if (fullText !== undefined && fullText.length > 0) {
    const fileScan = scan ?? scanFileForRangeRedaction(fullText, redactor);
    return redactRangeFromFullText(redactor, fileScan, start, end);
  }
  const sliceText = normalizeLineEndings(input.sliceText ?? '');
  const redacted = redactor.redact(sliceText);
  return mergePreRedacted(redacted, input.preRedacted, start);
}

/**
 * Shared Markdown/XML range body: span-aware when full file text is present,
 * otherwise redact the pre-sliced range and merge any host straddling metadata.
 */
export function redactSelectedRange(
  file: SelectedFile,
  range: ParsedRange,
  redactor: CompiledRedactor | undefined,
  scan: FileRangeScan | undefined,
): RedactResult {
  const fullText = file.content;
  if (fullText.length > 0) {
    return redactRangeSpan(
      redactor,
      {
        fullText,
        fullLines: scan?.fullLines,
        start: range.start,
        end: range.end,
      },
      scan,
    );
  }
  return redactRangeSpan(redactor, {
    sliceText: range.content ?? '',
    start: range.start,
    end: range.end,
    ...(range.redacted !== undefined ? { preRedacted: range.redacted } : {}),
  });
}

/**
 * Mask multi-line secrets that straddle a host-sliced range.
 * Fully contained matches stay intact so the worker redactor can count them.
 */
export function maskStraddlingRangeSlice(
  fullText: string,
  start: number,
  end: number,
  redactor: CompiledRedactor,
  scan?: FileRangeScan,
): { content: string; redacted?: RangeSliceRedaction } {
  const fileScan = scan ?? scanFileForRangeRedaction(fullText, redactor);
  const slice = sliceLines(fileScan.fullLines, start, end);
  const straddling = fileScan.matches.filter(
    (match) =>
      match.startLine <= end &&
      match.endLine >= start &&
      (match.startLine < start || match.endLine > end),
  );
  if (straddling.length === 0) {
    return { content: slice };
  }
  const masked = applyMultilineMasks(
    fileScan.fullLines,
    start,
    end,
    straddling,
    true,
  );
  const occurrences: RedactionOccurrence[] = [];
  for (const match of straddling) {
    if (occurrences.length >= MAX_REDACTION_OCCURRENCES) {
      break;
    }
    occurrences.push({
      line: Math.max(start, match.startLine),
      rule: match.rule,
      maskedPreview: match.maskedPreview,
    });
  }
  return {
    content: masked.lines.join('\n'),
    redacted: {
      matchCount: straddling.length,
      occurrences,
    },
  };
}

/** Apply a compiled redactor. Match count is the number of replacements. */
export function redactText(
  text: string,
  redactor: CompiledRedactor,
): RedactResult {
  return redactor.redact(text);
}

/** Append previews, shifting range slices onto file line numbers, and stop at the cap. */
export function appendOccurrences(
  target: RedactionOccurrence[],
  source: readonly RedactionOccurrence[] | undefined,
  lineOffset = 0,
): void {
  if (source === undefined) {
    return;
  }
  for (const item of source) {
    if (target.length >= MAX_REDACTION_OCCURRENCES) {
      return;
    }
    target.push(
      lineOffset === 0 ? item : { ...item, line: item.line + lineOffset },
    );
  }
}

function cloneStep(pattern: PatternSource): PatternStep {
  return {
    regex: new RegExp(pattern.regex.source, pattern.regex.flags),
    previewRegex: new RegExp(pattern.regex.source, pattern.regex.flags),
    rule: pattern.rule,
    replace: pattern.replace,
  };
}

/** A line number in the text a rule is scanning, mapped back to the original file. */
type LineMapper = (line: number) => number;

const identityLine: LineMapper = (line) => line;

interface ReplacementSpan {
  /** 1-based line of the match start in the text this rule scanned. */
  startLine: number;
  matchBreaks: number;
  replBreaks: number;
}

/**
 * Replace non-empty matches.
 * A zero-length match advances `lastIndex` and is left in the text.
 * Occurrence lines stay in the original file even when an earlier rule removed line breaks.
 */
function applyPattern(
  text: string,
  step: PatternStep,
  occurrences: RedactionOccurrence[],
  steps: readonly PatternStep[],
  toOriginal: LineMapper,
  customStarted?: number,
  skipMultiline = false,
): { text: string; count: number; toOriginal: LineMapper } {
  const regex = step.regex;
  regex.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let count = 0;
  let line = 1;
  let scanned = 0;
  const spans: ReplacementSpan[] = [];
  while (regex.lastIndex <= text.length) {
    if (
      customStarted !== undefined &&
      Date.now() - customStarted >= CUSTOM_PATTERN_BUDGET_MS
    ) {
      break;
    }
    const match = regex.exec(text);
    if (match === null) {
      break;
    }
    const token = match[0];
    const index = match.index;
    if (token.length === 0) {
      const next = index + 1;
      if (next > text.length) {
        break;
      }
      regex.lastIndex = next;
      continue;
    }
    if (skipMultiline && token.includes('\n')) {
      if (regex.lastIndex <= index) {
        regex.lastIndex = index + token.length;
      }
      continue;
    }
    line = advanceLine(text, scanned, index, line);
    const matchLine = line;
    let previewStart = index;
    let previewLength = token.length;
    while (
      previewLength > 0 &&
      (text.charCodeAt(previewStart) === 10 ||
        text.charCodeAt(previewStart) === 13)
    ) {
      if (text.charCodeAt(previewStart) === 10) {
        line += 1;
      }
      previewStart += 1;
      previewLength -= 1;
    }
    scanned = previewStart;
    const replacement = step.replace(match);
    spans.push({
      startLine: matchLine,
      matchBreaks: countNewlines(token),
      replBreaks: countNewlines(replacement),
    });
    if (occurrences.length < MAX_REDACTION_OCCURRENCES) {
      occurrences.push({
        line: toOriginal(line),
        rule: step.rule,
        maskedPreview: maskedPreview(
          text,
          previewStart,
          previewLength,
          replacement,
          match,
          steps,
        ),
      });
    }
    out += text.slice(cursor, index);
    out += replacement;
    cursor = index + token.length;
    count += 1;
    if (regex.lastIndex <= index) {
      regex.lastIndex = cursor;
    }
  }
  out += text.slice(cursor);
  return { text: out, count, toOriginal: shiftLineMapper(toOriginal, spans) };
}

/**
 * Later rules scan the rewritten text. A shorter replacement pulls the following
 * lines upward; this maps those lines back to the file the previous mapper knew.
 */
function shiftLineMapper(
  previous: LineMapper,
  spans: readonly ReplacementSpan[],
): LineMapper {
  if (spans.length === 0) {
    return previous;
  }
  const ordered = [...spans].sort(
    (left, right) => left.startLine - right.startLine,
  );
  return (outputLine: number) => {
    let removed = 0;
    for (const span of ordered) {
      const outputStart = span.startLine - removed;
      const outputLast = outputStart + span.replBreaks;
      if (outputLine < outputStart) {
        return previous(outputLine + removed);
      }
      if (outputLine <= outputLast) {
        return previous(span.startLine);
      }
      removed += span.matchBreaks - span.replBreaks;
    }
    return previous(outputLine + removed);
  };
}

function countNewlines(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) === 10) {
      count += 1;
    }
  }
  return count;
}

function advanceLine(
  text: string,
  from: number,
  to: number,
  line: number,
): number {
  let next = line;
  const stop = Math.min(to, text.length);
  for (let i = from; i < stop; i += 1) {
    if (text.charCodeAt(i) === 10) {
      next += 1;
    }
  }
  return next;
}

/** Chars of same-line context kept around a preview so a neighbor token is fully visible to later steps. */
const PREVIEW_MARGIN = 600;

function maskedPreview(
  text: string,
  index: number,
  tokenLength: number,
  replacement: string,
  match: RegExpExecArray,
  steps: readonly PatternStep[],
): string {
  const lineStart = index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
  const lineEndIndex = text.indexOf('\n', index);
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  const lineLength = lineEnd - lineStart;
  const localStart = index - lineStart;
  const afterToken = Math.min(
    lineLength,
    Math.max(0, localStart) + tokenLength,
  );
  const marginStart = Math.max(0, localStart - PREVIEW_MARGIN);
  const marginEnd = Math.min(lineLength, afterToken + PREVIEW_MARGIN);
  const redactedLeft = applySteps(
    text.slice(lineStart + marginStart, lineStart + localStart),
    steps,
  );
  const redactedRight = applySteps(
    text.slice(lineStart + afterToken, lineStart + marginEnd),
    steps,
  );
  const redacted = `${redactedLeft}${replacement}${redactedRight}`;
  const focusInReplacement = replacement.indexOf('<REDACTED>');
  const center =
    redactedLeft.length + (focusInReplacement === -1 ? 0 : focusInReplacement);
  const windowStart = Math.max(0, center - 40);
  const windowEnd = Math.min(redacted.length, center + 56);
  let preview = redacted.slice(windowStart, windowEnd).replace(/\s+/g, ' ');
  if (windowStart > 0 || marginStart > 0) {
    preview = `…${preview}`;
  }
  if (windowEnd < redacted.length || marginEnd < lineLength) {
    preview = `${preview}…`;
  }
  return scrubSecrets(preview, secretFragments(match, replacement));
}

/** Apply every rule to a preview margin. Does not record occurrences or touch the live scanners. */
function applySteps(text: string, steps: readonly PatternStep[]): string {
  if (text.length === 0 || steps.length === 0) {
    return text;
  }
  let current = text;
  for (const step of steps) {
    current = replaceStep(current, step);
  }
  return current;
}

function replaceStep(text: string, step: PatternStep): string {
  const regex = step.previewRegex;
  regex.lastIndex = 0;
  let out = '';
  let cursor = 0;
  while (regex.lastIndex <= text.length) {
    const match = regex.exec(text);
    if (match === null) {
      break;
    }
    const token = match[0];
    const index = match.index;
    if (token.length === 0) {
      const next = index + 1;
      if (next > text.length) {
        break;
      }
      regex.lastIndex = next;
      continue;
    }
    out += text.slice(cursor, index);
    out += step.replace(match);
    cursor = index + token.length;
    if (regex.lastIndex <= index) {
      regex.lastIndex = cursor;
    }
  }
  out += text.slice(cursor);
  return out;
}

function secretFragments(
  match: RegExpExecArray,
  replacement: string,
): string[] {
  const fragments: string[] = [];
  const candidates = [match[0], ...match.slice(1)];
  for (const candidate of candidates) {
    if (
      typeof candidate !== 'string' ||
      candidate.length < 4 ||
      replacement.includes(candidate)
    ) {
      continue;
    }
    fragments.push(candidate);
  }
  fragments.sort((left, right) => right.length - left.length);
  return fragments;
}

function scrubSecrets(preview: string, fragments: readonly string[]): string {
  let out = preview;
  for (const fragment of fragments) {
    if (out.includes(fragment)) {
      out = out.split(fragment).join('<REDACTED>');
    }
  }
  return out;
}

function scanMultilineMatches(
  text: string,
  steps: readonly PatternStep[],
  redactor: CompiledRedactor,
): MultilineSecretMatch[] {
  const matches: MultilineSecretMatch[] = [];
  const started = Date.now();
  for (const step of steps) {
    if (
      step.rule === 'Custom Pattern' &&
      Date.now() - started >= CUSTOM_PATTERN_BUDGET_MS
    ) {
      continue;
    }
    const regex = step.previewRegex;
    regex.lastIndex = 0;
    while (regex.lastIndex <= text.length) {
      if (
        step.rule === 'Custom Pattern' &&
        Date.now() - started >= CUSTOM_PATTERN_BUDGET_MS
      ) {
        break;
      }
      const match = regex.exec(text);
      if (match === null) {
        break;
      }
      const token = match[0];
      const index = match.index;
      if (token.length === 0) {
        const next = index + 1;
        if (next > text.length) {
          break;
        }
        regex.lastIndex = next;
        continue;
      }
      if (!token.includes('\n')) {
        continue;
      }
      const startLine = lineNumberAt(text, index);
      const endLine = lineNumberAt(text, index + token.length - 1);
      if (endLine < startLine + 1) {
        continue;
      }
      const preview =
        redactor.redact(token).occurrences[0]?.maskedPreview ?? '<REDACTED>';
      matches.push({
        startLine,
        endLine,
        rule: step.rule,
        maskedPreview: preview,
      });
      if (regex.lastIndex <= index) {
        regex.lastIndex = index + token.length;
      }
    }
  }
  matches.sort(
    (left, right) =>
      left.startLine - right.startLine || left.endLine - right.endLine,
  );
  return mergeOverlappingMultilineMatches(matches);
}

/**
 * Coalesce overlapping or line-sharing multi-line matches so range masking
 * walks a single span and never rewinds the line cursor.
 */
function mergeOverlappingMultilineMatches(
  matches: readonly MultilineSecretMatch[],
): MultilineSecretMatch[] {
  if (matches.length === 0) {
    return [];
  }
  const merged: MultilineSecretMatch[] = [];
  let prev: MultilineSecretMatch = { ...matches[0]! };
  for (let i = 1; i < matches.length; i += 1) {
    const match = matches[i]!;
    if (match.startLine > prev.endLine) {
      merged.push(prev);
      prev = { ...match };
      continue;
    }
    if (match.endLine <= prev.endLine) {
      continue;
    }
    prev.endLine = match.endLine;
    prev.rule =
      prev.rule === 'PEM Private Key' && match.rule === 'PEM Private Key'
        ? 'PEM Private Key'
        : prev.rule !== 'PEM Private Key'
          ? prev.rule
          : match.rule;
  }
  merged.push(prev);
  return merged;
}

function redactRangeFromFullText(
  redactor: CompiledRedactor,
  scan: FileRangeScan,
  start: number,
  end: number,
): RedactResult {
  const intersecting = scan.matches.filter(
    (match) => match.startLine <= end && match.endLine >= start,
  );
  const preserved = applyMultilineMasks(
    scan.fullLines,
    start,
    end,
    intersecting,
    false,
  );
  const internals = redactorInternals.get(redactor);
  const local =
    internals === undefined
      ? redactor.redact(preserved.lines.join('\n'))
      : internals.redact(preserved.lines.join('\n'), true);
  const collapsed = collapseMultilineMasks(
    splitLines(local.text),
    start,
    end,
    intersecting,
  );
  const occurrences: RedactionOccurrence[] = [];
  let matchCount = 0;
  for (const match of intersecting) {
    matchCount += 1;
    if (occurrences.length < MAX_REDACTION_OCCURRENCES) {
      occurrences.push({
        line: Math.max(start, match.startLine),
        rule: match.rule,
        maskedPreview: match.maskedPreview,
      });
    }
  }
  matchCount += local.matchCount;
  appendOccurrences(
    occurrences,
    local.occurrences.map((item) => ({
      ...item,
      line: item.line + start - 1,
    })),
  );
  return {
    text: collapsed.join('\n'),
    matchCount,
    occurrences,
  };
}

function mergePreRedacted(
  redacted: RedactResult,
  preRedacted: RangeSliceRedaction | undefined,
  start: number,
): RedactResult {
  if (preRedacted === undefined || preRedacted.matchCount === 0) {
    return {
      text: redacted.text,
      matchCount: redacted.matchCount,
      occurrences: redacted.occurrences.map((item) => ({
        ...item,
        line: item.line + start - 1,
      })),
    };
  }
  const occurrences: RedactionOccurrence[] = [];
  appendOccurrences(occurrences, preRedacted.occurrences);
  appendOccurrences(
    occurrences,
    redacted.occurrences.map((item) => ({
      ...item,
      line: item.line + start - 1,
    })),
  );
  return {
    text: redacted.text,
    matchCount: preRedacted.matchCount + redacted.matchCount,
    occurrences,
  };
}

function applyMultilineMasks(
  fullLines: readonly string[],
  start: number,
  end: number,
  matches: readonly MultilineSecretMatch[],
  collapse: boolean,
): { lines: string[] } {
  const lines: string[] = [];
  let line = start;
  while (line <= end) {
    const match = matchCoveringLine(matches, line);
    if (match === undefined) {
      lines.push(fullLines[line - 1] ?? '');
      line += 1;
      continue;
    }
    const overlapStart = Math.max(line, match.startLine);
    const overlapEnd = Math.min(end, match.endLine);
    if (collapse) {
      lines.push(
        ...collapsedReplacement(fullLines, match, overlapStart, overlapEnd),
      );
    } else {
      lines.push(
        ...linePreservingReplacement(
          fullLines,
          match,
          overlapStart,
          overlapEnd,
        ),
      );
    }
    line = overlapEnd + 1;
  }
  return { lines };
}

function collapseMultilineMasks(
  redactedSliceLines: readonly string[],
  start: number,
  end: number,
  matches: readonly MultilineSecretMatch[],
): string[] {
  if (matches.length === 0) {
    return [...redactedSliceLines];
  }
  const lines: string[] = [];
  let line = start;
  while (line <= end) {
    const match = matchCoveringLine(matches, line);
    const sliceIndex = line - start;
    if (match === undefined) {
      lines.push(redactedSliceLines[sliceIndex] ?? '');
      line += 1;
      continue;
    }
    const overlapStart = Math.max(line, match.startLine);
    const overlapEnd = Math.min(end, match.endLine);
    lines.push(
      ...collapsedReplacement(
        redactedSliceLines,
        match,
        overlapStart,
        overlapEnd,
        start,
      ),
    );
    line = overlapEnd + 1;
  }
  return lines;
}

function matchCoveringLine(
  matches: readonly MultilineSecretMatch[],
  line: number,
): MultilineSecretMatch | undefined {
  return matches.find(
    (match) => match.startLine <= line && match.endLine >= line,
  );
}

function linePreservingReplacement(
  fullLines: readonly string[],
  match: MultilineSecretMatch,
  overlapStart: number,
  overlapEnd: number,
): string[] {
  const lines: string[] = [];
  for (let line = overlapStart; line <= overlapEnd; line += 1) {
    if (
      match.rule === 'PEM Private Key' &&
      (line === match.startLine || line === match.endLine)
    ) {
      lines.push(fullLines[line - 1] ?? '');
      continue;
    }
    lines.push('<REDACTED>');
  }
  return lines;
}

function collapsedReplacement(
  lines: readonly string[],
  match: MultilineSecretMatch,
  overlapStart: number,
  overlapEnd: number,
  lineOffset = 1,
): string[] {
  const lineAt = (fileLine: number): string =>
    lines[fileLine - lineOffset] ?? '';
  if (match.rule !== 'PEM Private Key') {
    return ['<REDACTED>'];
  }
  const fullCover =
    overlapStart === match.startLine && overlapEnd === match.endLine;
  if (fullCover) {
    return PEM_REPLACEMENT.split('\n');
  }
  const out: string[] = [];
  if (overlapStart === match.startLine) {
    out.push(lineAt(match.startLine));
  }
  const interiorStart =
    overlapStart === match.startLine ? overlapStart + 1 : overlapStart;
  const interiorEnd =
    overlapEnd === match.endLine ? overlapEnd - 1 : overlapEnd;
  if (interiorStart <= interiorEnd) {
    out.push('<REDACTED>');
  }
  if (overlapEnd === match.endLine) {
    out.push(lineAt(match.endLine));
  }
  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  const stop = Math.min(Math.max(index, 0), text.length);
  for (let i = 0; i < stop; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}
