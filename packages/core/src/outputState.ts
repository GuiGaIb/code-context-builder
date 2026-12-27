import {
  BYTES_PER_KB,
  classifyFileLimit,
  normalizeOptionalText,
  sliceLines,
  splitLines,
  utf8ByteLength,
} from './fileInspector';
import { formatByteSize } from './format';
import { normalizeRelativePath } from './paths';
import {
  canonicalRangeSpec,
  formatRangeSpec,
  parseRangeSpec,
} from './rangeParser';
import {
  computeRangeAnchor,
  evaluateRangeDrift,
  evaluateSliceDrift,
  scanLines,
  spanFromSpec,
  type RangeAnchor,
  type RangeDrift,
} from './rangeDrift';
import { estimateTokens } from './tokenEstimator';
import { toDisplayRelPath, treeOrder } from './treeRenderer';
import type {
  LimitLevel,
  MarkdownDocument,
  OutputFormat,
  OutputMode,
  ParsedRange,
  RedactionOccurrence,
  SelectedFile,
  SizeLimits,
  SplitPartMeta,
  TreeStyle,
} from './types';
import { diffPayload } from './unifiedDiff';

export const BINARY_DESCRIPTION = '_Binary file omitted_';
export const SENSITIVE_MANUAL_MESSAGE =
  'This file has been marked as sensitive';

/** Host facts for one file. Paths used for globs stay workspace-relative and are not stored here. */
export interface FileFacts {
  byteSize: number;
  isBinary: boolean;
  totalLines: number;
  /** True when `totalLines` was not counted because the file is too large. */
  linesDeferred?: boolean;
  languageId: string;
  sensitiveMessage?: string;
  ignored: boolean;
}

/** One span returned by a ranged read. */
export interface LoadedRangeSlice {
  start: number;
  end: number;
  content: string;
  /** Host classification, when the slice was read with an anchor. */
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

export interface RangeRow {
  id: string;
  spec: string;
  prependedText: string;
  /** Present when the row was saved with a v0.2.2 anchor. */
  anchor?: RangeAnchor;
  /** Set once file text is loaded. */
  drift?: RangeDrift;
}

/**
 * One checked file. `workspaceRelPath` is the identity.
 * Display paths are derived from the active custom root at render time.
 */
export interface FileDraft {
  workspaceRelPath: string;
  ignoredHint: boolean;
  mode: OutputMode;
  sensitive: boolean;
  sensitiveManual: boolean;
  description: string;
  descriptionEdited: boolean;
  prependedFileText: string;
  rangeRows: RangeRow[];
  sizeWarningAck: boolean;
  gitignoreAck: boolean;
  driftAck: boolean;
  /** The user chose a mode. Automatic sensitive defaults no longer replace it. */
  modeTouched: boolean;
  metadata?: FileFacts;
  /** Host-normalized LF text. Absent until a non-binary full/ranges file has been read. */
  content?: string;
  /**
   * Full LF-normalized text loaded strictly for Inline Code Peek when the file
   * exceeds `fileHardLimitKB` (up to `maxInspectTextBytes`). Never used as
   * `mode: 'full'` output payload.
   */
  peekContent?: string;
  /** Spans loaded instead of `content` when the file is over the hard limit. */
  rangeSlices?: readonly LoadedRangeSlice[];
  /** Structural symbol outline extracted by the host when `mode === 'outline'`. */
  outlineText?: string;
  /** Blob at `diffBaseRef`. Absent until the host answers `GET_FILE_DIFF_BASES`. */
  diffBaseText?: string;
  /** `HEAD` means uncommitted. Omitted until a diff base arrives. */
  diffBaseRef?: string;
  /**
   * Unified diff or the no-changes sentence, using the workspace-relative path.
   * Rendering recomputes with the display path.
   */
  diffText?: string;
  /** Whether {@link diffText} contains hunks. Absent when `diffText` is absent. */
  diffHasHunks?: boolean;
  /**
   * Terminal host read failure for file text.
   * Cleared when content arrives, or when mode, sensitive, ranges, or the Git ref changes.
   */
  readError?: string;
  /** Terminal host failure while reading the Git diff base. Independent of {@link readError}. */
  diffReadError?: string;
  /** Terminal host failure while extracting the symbol outline. Independent of {@link readError}. */
  outlineReadError?: string;
}

interface DraftMetricTag {
  mode: OutputMode;
  content: string | undefined;
  outlineText: string | undefined;
  description: string;
  diffText: string | undefined;
  rangeRows: readonly RangeRow[];
  rangeSlices: readonly LoadedRangeSlice[] | undefined;
  byteSize: number | undefined;
}

interface CachedDraftMetrics {
  tag: DraftMetricTag;
  bytes: number;
  chars: number;
  tokens: number;
}

export interface FileLimitView {
  effectiveBytes: number;
  level: LimitLevel;
}

export interface CopyBlocker {
  message: string;
}

export interface TotalLimitView {
  level: LimitLevel;
  acknowledged: boolean;
}

let rangeCounter = 0;

export function createRangeRow(
  spec = '',
  prependedText = '',
  anchor?: RangeAnchor,
): RangeRow {
  rangeCounter += 1;
  const row: RangeRow = { id: `range-${rangeCounter}`, spec, prependedText };
  if (anchor !== undefined) {
    row.anchor = anchor;
  }
  return row;
}

export function createDraft(
  workspaceRelPath: string,
  ignored: boolean,
): FileDraft {
  return {
    workspaceRelPath,
    ignoredHint: ignored,
    mode: 'full',
    sensitive: false,
    sensitiveManual: false,
    description: '',
    descriptionEdited: false,
    prependedFileText: '',
    rangeRows: [],
    sizeWarningAck: false,
    gitignoreAck: false,
    driftAck: false,
    modeTouched: false,
  };
}

/**
 * Apply host metadata.
 * Binary forces description mode. A sensitive glob forces description mode unless the
 * user explicitly unchecked Sensitive. A manual Sensitive check stays in description
 * mode. Edited description text is left alone.
 */
export function applyMetadata(draft: FileDraft, facts: FileFacts): FileDraft {
  const next: FileDraft = {
    ...draft,
    metadata: facts,
    ignoredHint: facts.ignored,
  };
  if (facts.isBinary) {
    next.mode = 'description';
    if (!draft.descriptionEdited) {
      next.description = BINARY_DESCRIPTION;
    }
    return releaseReadError(draft, next);
  }
  const optedOutOfSensitive = draft.sensitiveManual && !draft.sensitive;
  if (facts.sensitiveMessage !== undefined && !optedOutOfSensitive) {
    next.sensitive = true;
    next.mode = 'description';
    next.rangeRows = [];
    if (!draft.descriptionEdited) {
      next.description = facts.sensitiveMessage;
    }
    return releaseReadError(draft, next);
  }
  if (draft.sensitiveManual && draft.sensitive) {
    next.sensitive = true;
    next.mode = 'description';
    return releaseReadError(draft, next);
  }
  if (draft.modeTouched) {
    next.sensitive = false;
    return releaseReadError(draft, next);
  }
  next.sensitive = false;
  next.mode = 'full';
  return releaseReadError(draft, next);
}

export function setContent(
  draft: FileDraft,
  content: string,
  customRoot = '',
): FileDraft {
  return refreshDiffText(
    annotateRangeDrift(clearContentReadError({ ...draft, content })),
    customRoot,
  );
}

export function setDiffBase(
  draft: FileDraft,
  diffBaseText: string,
  diffBaseRef: string | undefined,
  customRoot = '',
): FileDraft {
  const next: FileDraft = clearDiffReadError({ ...draft, diffBaseText });
  if (diffBaseRef !== undefined) {
    next.diffBaseRef = diffBaseRef;
  }
  return refreshDiffText(next, customRoot);
}

export function setOutlineText(
  draft: FileDraft,
  outlineText: string,
): FileDraft {
  return clearOutlineReadError({ ...draft, outlineText });
}

/** Recompute a cached diff header when the custom root changes. */
export function alignDiffDisplay(
  draft: FileDraft,
  customRoot: string,
): FileDraft {
  return refreshDiffText(draft, customRoot);
}

export function setMode(
  draft: FileDraft,
  mode: OutputMode,
  customRoot = '',
  gitAvailable = true,
): FileDraft {
  if (!modeAllowed(draft, mode, gitAvailable) || mode === draft.mode) {
    return draft;
  }
  return refreshDiffText(
    clearReadError({ ...draft, mode, modeTouched: true }),
    customRoot,
  );
}

/** Sensitive toggle. Binary files stay in description mode and keep their text. */
export function setSensitive(draft: FileDraft, sensitive: boolean): FileDraft {
  if (draft.metadata?.isBinary) {
    return clearReadError({
      ...draft,
      sensitive,
      sensitiveManual: true,
      mode: 'description',
    });
  }
  if (sensitive) {
    return clearReadError({
      ...draft,
      sensitive: true,
      sensitiveManual: true,
      mode: 'description',
      modeTouched: true,
      description: draft.metadata?.sensitiveMessage ?? SENSITIVE_MANUAL_MESSAGE,
      descriptionEdited: false,
    });
  }
  return clearReadError({
    ...draft,
    sensitive: false,
    sensitiveManual: true,
    mode: 'full',
    modeTouched: true,
  });
}

export function setDescription(
  draft: FileDraft,
  description: string,
): FileDraft {
  return { ...draft, description, descriptionEdited: true };
}

export function setPrependedFileText(
  draft: FileDraft,
  prependedFileText: string,
): FileDraft {
  return { ...draft, prependedFileText };
}

/** Join two range notes with `\n`, avoiding duplicates and never dropping a non-empty note. */
export function joinRangeNotes(a?: string, b?: string): string {
  const left = a?.trim() ?? '';
  const right = b?.trim() ?? '';
  if (left && right) {
    return left === right ? left : `${left}\n${right}`;
  }
  return left || right;
}

export function setRangeRows(
  draft: FileDraft,
  rangeRows: RangeRow[],
): FileDraft {
  const deduped: RangeRow[] = [];
  const bySpec = new Map<string, RangeRow>();
  for (const row of rangeRows) {
    const spec = canonicalRangeSpec(row.spec);
    if (spec === '') {
      deduped.push({ ...row, spec: '' });
      continue;
    }
    const existing = bySpec.get(spec);
    if (existing !== undefined) {
      existing.prependedText = joinRangeNotes(
        existing.prependedText,
        row.prependedText,
      );
      continue;
    }
    const next: RangeRow = { ...row, spec };
    deduped.push(next);
    bySpec.set(spec, next);
  }
  return clearReadError(
    annotateRangeDrift({ ...draft, rangeRows: deduped, driftAck: false }),
  );
}

/**
 * Returns true if at least two valid range rows overlap or are directly adjacent (`next.start <= prev.end + 1`).
 */
export function canMergeAdjacentRanges(
  rows: readonly RangeRow[],
  totalLines: number,
): boolean {
  if (rows.length < 2 || totalLines <= 0) {
    return false;
  }
  const parsed: { start: number; end: number }[] = [];
  for (const row of rows) {
    const res = parseRangeSpec(row.spec, totalLines);
    if (res.ok && res.ranges.length === 1) {
      const span = res.ranges[0];
      if (span !== undefined) {
        parsed.push({ start: span.start, end: span.end });
      }
    }
  }
  if (parsed.length < 2) {
    return false;
  }
  parsed.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < parsed.length; i += 1) {
    const next = parsed[i];
    const prev = parsed[i - 1];
    if (
      next !== undefined &&
      prev !== undefined &&
      next.start <= prev.end + 1
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Sorts valid single-span range rows by start line and merges overlapping or adjacent spans
 * (`next.start <= current.end + 1`). Concatenates non-empty `prependedText` notes with `\n`,
 * clears stale drift `anchor`s on merged spans, and preserves unparseable/empty rows at the end.
 */
export function mergeAdjacentRangeRows(
  rows: readonly RangeRow[],
  totalLines: number,
): RangeRow[] {
  if (rows.length < 2 || totalLines <= 0) {
    return [...rows];
  }

  interface ValidEntry {
    row: RangeRow;
    start: number;
    end: number;
  }

  const valid: ValidEntry[] = [];
  const passthrough: RangeRow[] = [];

  for (const row of rows) {
    const res = parseRangeSpec(row.spec, totalLines);
    const span = res.ok && res.ranges.length === 1 ? res.ranges[0] : undefined;
    if (span !== undefined) {
      valid.push({ row, start: span.start, end: span.end });
    } else {
      passthrough.push(row);
    }
  }

  if (valid.length < 2) {
    return [...rows];
  }

  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: RangeRow[] = [];
  const first = valid[0];
  if (first === undefined) {
    return [...rows];
  }
  let current = first;

  const collectNote = (a?: string, b?: string): string | undefined => {
    const combined = joinRangeNotes(a, b);
    return combined === '' ? undefined : combined;
  };

  for (let i = 1; i < valid.length; i += 1) {
    const next = valid[i];
    if (next === undefined) {
      continue;
    }
    if (next.start <= current.end + 1) {
      const combinedNote = collectNote(
        current.row.prependedText,
        next.row.prependedText,
      );
      const newEnd = Math.max(current.end, next.end);
      current = {
        start: current.start,
        end: newEnd,
        row: {
          id: current.row.id,
          spec: formatRangeSpec(current.start, newEnd),
          prependedText: combinedNote ?? '',
        },
      };
    } else {
      merged.push(current.row);
      current = next;
    }
  }
  merged.push(current.row);

  return [...merged, ...passthrough];
}

export function acknowledgeSizeWarning(
  draft: FileDraft,
  limits: SizeLimits,
): FileDraft {
  if (fileLimitState(draft, limits).level !== 'soft') {
    return draft;
  }
  return { ...draft, sizeWarningAck: true };
}

export function acknowledgeGitignore(draft: FileDraft): FileDraft {
  if (!isIgnored(draft)) {
    return draft;
  }
  return { ...draft, gitignoreAck: true };
}

export function acknowledgeDriftWarning(draft: FileDraft): FileDraft {
  if (!hasUnmatchedRangeDrift(draft)) {
    return draft;
  }
  return { ...draft, driftAck: true };
}

/** Drop a soft acknowledgement after the payload crosses the hard limit. */
export function syncSizeAck(draft: FileDraft, limits: SizeLimits): FileDraft {
  if (fileLimitState(draft, limits).level === 'hard' && draft.sizeWarningAck) {
    return { ...draft, sizeWarningAck: false };
  }
  return draft;
}

export function useSkipMessage(
  draft: FileDraft,
  limits: SizeLimits,
): FileDraft {
  const bytes = rawFileBytes(draft);
  const level = classifyFileLimit(
    bytes,
    limits.fileSoftLimitKB,
    limits.fileHardLimitKB,
  );
  return clearReadError({
    ...draft,
    mode: 'description',
    modeTouched: true,
    description:
      level === 'hard' ? hardSkipMessage(bytes) : softSkipMessage(bytes),
    descriptionEdited: false,
  });
}

export function resetSensitiveDescription(draft: FileDraft): FileDraft {
  if (draft.metadata?.isBinary) {
    return clearReadError({
      ...draft,
      mode: 'description',
      description: draft.descriptionEdited
        ? draft.description
        : BINARY_DESCRIPTION,
    });
  }
  return clearReadError({
    ...draft,
    mode: 'description',
    modeTouched: true,
    sensitive: true,
    sensitiveManual: true,
    description: draft.metadata?.sensitiveMessage ?? SENSITIVE_MANUAL_MESSAGE,
    descriptionEdited: false,
  });
}

/** Split a range spec into one row per valid range. Invalid input is kept as a single row. */
export function hydrateRangeRows(
  spec: string,
  totalLines: number,
): { rows: RangeRow[]; errors: string[] } {
  const result = parseRangeSpec(spec, totalLines);
  const errors = result.errors.map((error) => error.message);
  if (!result.ok) {
    return { rows: [createRangeRow(spec)], errors };
  }
  const seen = new Set<string>();
  const rows: RangeRow[] = [];
  for (const range of result.ranges) {
    if (seen.has(range.header)) {
      continue;
    }
    seen.add(range.header);
    rows.push(createRangeRow(range.header));
  }
  return {
    rows,
    errors: [],
  };
}

export function fileLimitState(
  draft: FileDraft,
  limits: SizeLimits,
): FileLimitView {
  const effectiveBytes = draftMetricCache(draft).bytes;
  return {
    effectiveBytes,
    level: classifyFileLimit(
      effectiveBytes,
      limits.fileSoftLimitKB,
      limits.fileHardLimitKB,
    ),
  };
}

export interface ContentRequest {
  /** Omitted when the host should return the whole file. */
  ranges?: { start: number; end: number }[];
}

/**
 * Full, range, and diff modes need file text. Description and binary files do not.
 * Full mode over the hard limit does not: the size error uses `byteSize` alone.
 * Range mode over the hard limit needs only the requested spans.
 * Diff mode also waits for the Git base blob, and still reads a file that is over the hard limit.
 */
export function needsFileText(draft: FileDraft, limits: SizeLimits): boolean {
  if (activeReadError(draft) !== undefined) {
    return false;
  }
  if (draft.mode === 'outline') {
    return false;
  }
  if (draft.mode === 'diff') {
    if (draft.metadata === undefined || draft.metadata.isBinary) {
      return false;
    }
    return draft.content === undefined || draft.diffBaseText === undefined;
  }
  if (
    draft.metadata === undefined ||
    draft.metadata.isBinary ||
    draft.mode === 'description' ||
    draft.content !== undefined
  ) {
    return false;
  }
  if (draft.mode === 'full' && exceedsFileHardLimit(draft, limits)) {
    return false;
  }
  if (draft.mode === 'ranges' && exceedsFileHardLimit(draft, limits)) {
    const parsed = rangeValidation(draft);
    return parsed.ok && !rangesCovered(draft, parsed.ranges);
  }
  return true;
}

/** What the webview should ask the host for, or nothing when no read is required. */
export function pendingContentRequest(
  draft: FileDraft,
  limits: SizeLimits,
): ContentRequest | undefined {
  if (draft.readError !== undefined || draft.mode === 'outline') {
    return undefined;
  }
  if (draft.mode === 'diff') {
    if (
      draft.metadata === undefined ||
      draft.metadata.isBinary ||
      draft.content !== undefined
    ) {
      return undefined;
    }
    return {};
  }
  if (!needsFileText(draft, limits)) {
    return undefined;
  }
  if (draft.mode === 'ranges' && exceedsFileHardLimit(draft, limits)) {
    const parsed = rangeValidation(draft);
    if (!parsed.ok) {
      return undefined;
    }
    return {
      ranges: parsed.ranges.map((range) => ({
        start: range.start,
        end: range.end,
      })),
    };
  }
  return {};
}

/** True when outline mode still needs the host symbol outline. */
export function needsOutline(draft: FileDraft): boolean {
  return (
    activeReadError(draft) === undefined &&
    draft.mode === 'outline' &&
    draft.metadata !== undefined &&
    !draft.metadata.isBinary &&
    !draft.sensitive &&
    draft.outlineText === undefined
  );
}

/** True when diff mode still needs the Git blob for the active ref. */
export function needsDiffBase(draft: FileDraft): boolean {
  return (
    activeReadError(draft) === undefined &&
    draft.mode === 'diff' &&
    draft.metadata !== undefined &&
    !draft.metadata.isBinary &&
    draft.diffBaseText === undefined
  );
}

/** Classify each saved range from full text, or from loaded slices when the file is over the hard limit. */
export function annotateRangeDrift(draft: FileDraft): FileDraft {
  if (draft.content !== undefined) {
    const lines = splitLines(draft.content);
    const scan = scanLines(lines);
    return {
      ...draft,
      rangeRows: draft.rangeRows.map((row) =>
        driftRowFromLines(row, lines, scan),
      ),
    };
  }
  if (draft.rangeSlices === undefined) {
    return draft;
  }
  const totalLines = draft.metadata?.totalLines ?? 0;
  return {
    ...draft,
    rangeRows: draft.rangeRows.map((row) => {
      const span = spanFromSpec(row.spec);
      if (span === undefined) {
        return row.drift === undefined ? row : withoutDrift(row);
      }
      const slice = sliceForRange(draft, span.start, span.end);
      if (slice === undefined) {
        return row.drift === undefined ? row : withoutDrift(row);
      }
      const drift =
        slice.drift ??
        evaluateSliceDrift(slice.content, totalLines, span, row.anchor);
      return { ...row, drift };
    }),
  };
}

function driftRowFromLines(
  row: RangeRow,
  lines: readonly string[],
  scan: ReturnType<typeof scanLines>,
): RangeRow {
  const span = spanFromSpec(row.spec);
  if (span === undefined) {
    return row.drift === undefined ? row : withoutDrift(row);
  }
  return { ...row, drift: evaluateRangeDrift(lines, span, row.anchor, scan) };
}

/** Replace one drifted row with its suggested relocation and recompute the anchor. */
export function relinkDriftedRange(draft: FileDraft, rowId: string): FileDraft {
  return relinkRows(draft, (row) => row.id === rowId);
}

/** Relocate every row that has a suggested spec. */
export function relinkAllDrifted(draft: FileDraft): FileDraft {
  return relinkRows(draft, () => true);
}

export function gitignoreBlocks(
  draft: FileDraft,
  respectGitignore: boolean,
): boolean {
  return respectGitignore && isIgnored(draft) && !draft.gitignoreAck;
}

export function hasUnmatchedRangeDrift(draft: FileDraft): boolean {
  if (draft.mode !== 'ranges') {
    return false;
  }
  return draft.rangeRows.some(
    (row) => row.drift?.status === 'drifted_unmatched',
  );
}

export function unmatchedDriftBlocks(draft: FileDraft): boolean {
  return hasUnmatchedRangeDrift(draft) && !draft.driftAck;
}

export function descriptionError(draft: FileDraft): string | undefined {
  if (draft.mode !== 'description') {
    return undefined;
  }
  if (draft.description.trim().length === 0) {
    return 'Enter a custom description.';
  }
  return undefined;
}

export function rangeValidation(draft: FileDraft): {
  ok: boolean;
  ranges: ParsedRange[];
  errors: string[];
} {
  if (draft.mode !== 'ranges') {
    return { ok: true, ranges: [], errors: [] };
  }
  if (draft.metadata?.isBinary) {
    return {
      ok: false,
      ranges: [],
      errors: ['Binary files cannot be rendered as text or line ranges.'],
    };
  }
  const bounds = lineBounds(draft.metadata);
  if (draft.metadata !== undefined && bounds.known && bounds.totalLines <= 1) {
    return {
      ok: false,
      ranges: [],
      errors: ['Single-line files do not support line range selection.'],
    };
  }
  if (draft.rangeRows.length === 0) {
    return { ok: false, ranges: [], errors: ['Add at least one line range.'] };
  }
  const ranges: ParsedRange[] = [];
  const errors: string[] = [];
  const totalForParse = bounds.known
    ? bounds.totalLines
    : Number.MAX_SAFE_INTEGER;
  for (const row of draft.rangeRows) {
    const parsed = parseRangeSpec(row.spec, totalForParse);
    if (!parsed.ok) {
      for (const error of parsed.errors) {
        errors.push(error.message);
      }
      continue;
    }
    for (const range of parsed.ranges) {
      const loaded =
        draft.content === undefined
          ? sliceForRange(draft, range.start, range.end)
          : undefined;
      ranges.push({
        ...range,
        prependedText: row.prependedText,
        ...(loaded !== undefined ? { content: loaded.content } : {}),
        ...(loaded?.redacted !== undefined
          ? { redacted: loaded.redacted }
          : {}),
      });
    }
  }
  return { ok: errors.length === 0, ranges, errors };
}

export function draftHasIssue(
  draft: FileDraft,
  limits: SizeLimits,
  respectGitignore: boolean,
): boolean {
  const limit = fileLimitState(draft, limits);
  if (
    limit.level === 'hard' ||
    (limit.level === 'soft' && !draft.sizeWarningAck)
  ) {
    return true;
  }
  if (gitignoreBlocks(draft, respectGitignore)) {
    return true;
  }
  if (unmatchedDriftBlocks(draft)) {
    return true;
  }
  if (
    draft.mode === 'ranges' &&
    draft.metadata !== undefined &&
    !rangeValidation(draft).ok
  ) {
    return true;
  }
  if (activeReadError(draft) !== undefined) {
    return true;
  }
  return descriptionError(draft) !== undefined;
}

export function copyBlockers(
  drafts: readonly FileDraft[],
  limits: SizeLimits,
  respectGitignore: boolean,
  total: TotalLimitView,
): CopyBlocker[] {
  if (drafts.length === 0) {
    return [{ message: 'Select at least one file.' }];
  }
  const blockers: CopyBlocker[] = [];
  if (
    drafts.some(
      (draft) =>
        activeReadError(draft) === undefined &&
        (draft.metadata === undefined ||
          needsFileText(draft, limits) ||
          needsOutline(draft)),
    )
  ) {
    blockers.push({ message: 'File contents are still loading.' });
  }
  for (const draft of drafts) {
    const failure = activeReadError(draft);
    if (failure !== undefined) {
      blockers.push({ message: failure });
    }
    const label = draft.workspaceRelPath;
    const limit = fileLimitState(draft, limits);
    if (limit.level === 'hard') {
      blockers.push({ message: `Resolve the hard size limit on ${label}.` });
    }
    if (
      draft.mode === 'ranges' &&
      draft.metadata !== undefined &&
      !draft.metadata.isBinary &&
      !rangeValidation(draft).ok
    ) {
      blockers.push({ message: `Fix the line range on ${label}.` });
    }
    const description = descriptionError(draft);
    if (description !== undefined) {
      blockers.push({
        message: `${description.replace(/\.$/, '')} (${label}).`,
      });
    }
    if (limit.level === 'soft' && !draft.sizeWarningAck) {
      blockers.push({
        message: `Acknowledge the size warning on ${label}, or suppress all warnings.`,
      });
    }
    if (gitignoreBlocks(draft, respectGitignore)) {
      blockers.push({
        message: `Acknowledge the .gitignore warning on ${label}, or skip the file.`,
      });
    }
    if (unmatchedDriftBlocks(draft)) {
      blockers.push({
        message: `Acknowledge or relocate the drifted line range on ${label}.`,
      });
    }
  }
  if (total.level === 'hard') {
    blockers.push({ message: 'The document exceeds the hard size limit.' });
  }
  if (total.level === 'soft' && !total.acknowledged) {
    blockers.push({ message: 'Acknowledge the total size warning.' });
  }
  return blockers;
}

export function unackedWarningCount(
  drafts: readonly FileDraft[],
  limits: SizeLimits,
  respectGitignore: boolean,
  total: TotalLimitView,
): number {
  let count = 0;
  for (const draft of drafts) {
    const limit = fileLimitState(draft, limits);
    if (limit.level === 'soft' && !draft.sizeWarningAck) {
      count += 1;
    }
    if (gitignoreBlocks(draft, respectGitignore)) {
      count += 1;
    }
    if (unmatchedDriftBlocks(draft)) {
      count += 1;
    }
  }
  if (total.level === 'soft' && !total.acknowledged) {
    count += 1;
  }
  return count;
}

/**
 * Acknowledge every current soft warning. Hard errors stay in place and lose
 * any stale size acknowledgement.
 */
export function suppressWarnings(
  drafts: readonly FileDraft[],
  limits: SizeLimits,
  respectGitignore: boolean,
  totalLevel: LimitLevel,
): { drafts: FileDraft[]; acknowledgeTotal: boolean } {
  return {
    drafts: drafts.map((draft) => {
      const level = fileLimitState(draft, limits).level;
      const next: FileDraft = { ...draft };
      if (level === 'soft') {
        next.sizeWarningAck = true;
      }
      if (level === 'hard') {
        next.sizeWarningAck = false;
      }
      if (respectGitignore && isIgnored(draft)) {
        next.gitignoreAck = true;
      }
      if (hasUnmatchedRangeDrift(draft)) {
        next.driftAck = true;
      }
      return next;
    }),
    acknowledgeTotal: totalLevel === 'soft',
  };
}

export function toMarkdownDocument(
  drafts: readonly FileDraft[],
  options: {
    customRoot: string;
    documentTitle: string;
    treeStyle: TreeStyle;
    documentPreamble?: string;
    taskInstructions?: string;
    taskTemplateId?: string;
    outputFormat?: OutputFormat;
    splitPartMeta?: SplitPartMeta;
  },
): MarkdownDocument {
  const files: SelectedFile[] = [];
  for (const draft of drafts) {
    const selected = toSelectedFile(draft, options.customRoot);
    if (selected !== undefined) {
      files.push(selected);
    }
  }
  const document: MarkdownDocument = {
    documentTitle: options.documentTitle,
    customRootRelToWorkspace: options.customRoot,
    treeStyle: options.treeStyle,
    files,
  };
  const preamble = normalizeOptionalText(options.documentPreamble);
  if (preamble !== undefined && preamble.length > 0) {
    document.documentPreamble = preamble;
  }
  const taskInstructions = normalizeOptionalText(options.taskInstructions);
  if (taskInstructions !== undefined && taskInstructions.length > 0) {
    document.taskInstructions = taskInstructions;
    if (
      options.taskTemplateId !== undefined &&
      options.taskTemplateId !== 'none'
    ) {
      document.taskTemplateId = options.taskTemplateId;
    }
  }
  if (options.outputFormat !== undefined) {
    document.outputFormat = options.outputFormat;
  }
  if (options.splitPartMeta !== undefined) {
    document.splitPartMeta = options.splitPartMeta;
  }
  return document;
}

/** Character length of the payload counted by the file size limit. Unloaded text counts as 0. */
export function effectiveCharCount(draft: FileDraft): number {
  return draftMetricCache(draft).chars;
}

/** Syntax-aware token estimate of the active payload for this draft. */
export function draftTokens(draft: FileDraft): number {
  return draftMetricCache(draft).tokens;
}

export type InspectorSort = 'tree' | 'size-desc';

/**
 * Card order for the Configure tab.
 * `tree` follows the same depth-first order as the generated file tree.
 * `size-desc` is largest effective payload first. Ties stay on the workspace path.
 */
export function orderInspectorDrafts(
  drafts: readonly FileDraft[],
  customRoot: string,
  sort: InspectorSort,
  limits: SizeLimits,
): FileDraft[] {
  if (sort === 'size-desc') {
    const scored = drafts.map((draft) => ({
      draft,
      bytes: fileLimitState(draft, limits).effectiveBytes,
    }));
    scored.sort((left, right) => {
      const bySize = right.bytes - left.bytes;
      if (bySize !== 0) {
        return bySize;
      }
      return comparePath(
        left.draft.workspaceRelPath,
        right.draft.workspaceRelPath,
      );
    });
    return scored.map((entry) => entry.draft);
  }
  const keyed = drafts.map((draft) => ({
    draft,
    path: normalizeRelativePath(
      toDisplayRelPath(draft.workspaceRelPath, customRoot) ??
        draft.workspaceRelPath,
    ),
  }));
  const groups = new Map<string, FileDraft[]>();
  for (const entry of keyed) {
    const group = groups.get(entry.path);
    if (group !== undefined) {
      group.push(entry.draft);
    } else {
      groups.set(entry.path, [entry.draft]);
    }
  }
  const ordered: FileDraft[] = [];
  const seen = new Set<FileDraft>();
  for (const path of treeOrder(keyed.map((entry) => entry.path))) {
    const group = groups.get(path);
    if (group === undefined) {
      continue;
    }
    for (const draft of group) {
      if (seen.has(draft)) {
        continue;
      }
      seen.add(draft);
      ordered.push(draft);
    }
  }
  for (const draft of drafts) {
    if (!seen.has(draft)) {
      ordered.push(draft);
    }
  }
  return ordered;
}

export interface RangeDriftAnchorPreview {
  headLine: string;
  tailLine: string;
  spanLength: number;
}

export interface RangeDriftNotice {
  status: RangeDrift['status'];
  label: string;
  canRelocate: boolean;
  action: string;
  suggestedSpec?: string;
  deltaLines?: number;
  anchorPreview?: RangeDriftAnchorPreview;
}

export function describeRangeDrift(
  row: RangeRow,
): RangeDriftNotice | undefined {
  const drift = row.drift;
  if (drift === undefined || drift.status === 'ok') {
    return undefined;
  }
  const anchorPreview =
    row.anchor !== undefined
      ? {
          headLine: row.anchor.headLine,
          tailLine: row.anchor.tailLine,
          spanLength: row.anchor.spanLength,
        }
      : undefined;

  const relocation = rangeRelocation(drift);
  if (relocation !== undefined) {
    if (relocation.deltaLines === 0 && relocation.suggestedSpec === row.spec) {
      return {
        status: drift.status,
        label: `Content changed at ${relocation.suggestedSpec}`,
        canRelocate: true,
        action: 'Update Anchor',
        suggestedSpec: relocation.suggestedSpec,
        deltaLines: relocation.deltaLines,
        ...(anchorPreview !== undefined ? { anchorPreview } : {}),
      };
    }
    if (relocation.deltaLines === undefined) {
      return {
        status: drift.status,
        label: relocation.suggestedSpec,
        canRelocate: true,
        action: 'Relocate',
        suggestedSpec: relocation.suggestedSpec,
        ...(anchorPreview !== undefined ? { anchorPreview } : {}),
      };
    }
    const sign = relocation.deltaLines >= 0 ? '+' : '';
    return {
      status: drift.status,
      label: `Shifted ${sign}${relocation.deltaLines} lines -> ${relocation.suggestedSpec}`,
      canRelocate: true,
      action: 'Relocate',
      suggestedSpec: relocation.suggestedSpec,
      deltaLines: relocation.deltaLines,
      ...(anchorPreview !== undefined ? { anchorPreview } : {}),
    };
  }
  if (drift.status === 'drifted_unmatched') {
    return {
      status: drift.status,
      label: 'Range drifted and could not be relocated',
      canRelocate: false,
      action: 'Relocate',
      ...(anchorPreview !== undefined ? { anchorPreview } : {}),
    };
  }
  return {
    status: drift.status,
    label: 'Range is outside the file',
    canRelocate: false,
    action: 'Relocate',
    ...(anchorPreview !== undefined ? { anchorPreview } : {}),
  };
}

/** Suggested replacement for a drifted or out-of-bounds range, when one exists. */
export function rangeRelocation(
  drift: RangeDrift | undefined,
): { suggestedSpec: string; deltaLines?: number } | undefined {
  const nextSpec = suggestedSpec(drift);
  if (nextSpec === undefined || drift === undefined) {
    return undefined;
  }
  if (drift.status === 'drifted_relocatable') {
    return { suggestedSpec: nextSpec, deltaLines: drift.deltaLines };
  }
  if (drift.status === 'out_of_bounds' && drift.deltaLines !== undefined) {
    return { suggestedSpec: nextSpec, deltaLines: drift.deltaLines };
  }
  return { suggestedSpec: nextSpec };
}

export function modeAllowed(
  draft: FileDraft,
  mode: OutputMode,
  gitAvailable = true,
): boolean {
  if (draft.metadata?.isBinary) {
    return mode === 'description';
  }
  if (draft.sensitive) {
    return mode === 'description';
  }
  if (mode === 'diff' && !gitAvailable) {
    return false;
  }
  if (mode === 'ranges' && draft.metadata !== undefined) {
    const bounds = lineBounds(draft.metadata);
    if (bounds.known && bounds.totalLines <= 1) {
      return false;
    }
  }
  return true;
}

export function rawFileBytes(draft: FileDraft): number {
  if (draft.content !== undefined) {
    return utf8ByteLength(draft.content);
  }
  return draft.metadata?.byteSize ?? 0;
}

/** Content-channel failure, or the diff-base/outline failure while the file is in that mode. */
export function activeReadError(draft: FileDraft): string | undefined {
  if (draft.mode === 'description') {
    return undefined;
  }
  return (
    draft.readError ??
    (draft.mode === 'diff'
      ? draft.diffReadError
      : draft.mode === 'outline'
        ? draft.outlineReadError
        : undefined)
  );
}

/** Drop a terminal read error so a changed mode, range, or ref can try again. */
export function clearReadError(draft: FileDraft): FileDraft {
  if (
    draft.readError === undefined &&
    draft.diffReadError === undefined &&
    draft.outlineReadError === undefined
  ) {
    return draft;
  }
  const next: FileDraft = { ...draft };
  delete next.readError;
  delete next.diffReadError;
  delete next.outlineReadError;
  return next;
}

export function clearContentReadError(draft: FileDraft): FileDraft {
  if (draft.readError === undefined) {
    return draft;
  }
  const next: FileDraft = { ...draft };
  delete next.readError;
  return next;
}

function clearDiffReadError(draft: FileDraft): FileDraft {
  if (draft.diffReadError === undefined) {
    return draft;
  }
  const next: FileDraft = { ...draft };
  delete next.diffReadError;
  return next;
}

function clearOutlineReadError(draft: FileDraft): FileDraft {
  if (draft.outlineReadError === undefined) {
    return draft;
  }
  const next: FileDraft = { ...draft };
  delete next.outlineReadError;
  return next;
}

function releaseReadError(before: FileDraft, after: FileDraft): FileDraft {
  if (
    before.mode === after.mode &&
    before.sensitive === after.sensitive &&
    before.rangeRows === after.rangeRows
  ) {
    return after;
  }
  return clearReadError(after);
}

export function hardSkipMessage(bytes: number): string {
  return `_Skipped: File size (${formatByteSize(bytes)}) exceeds hard limit_`;
}

export function softSkipMessage(bytes: number): string {
  return `_Skipped: File size (${formatByteSize(bytes)}) exceeds warning threshold_`;
}

function toSelectedFile(
  draft: FileDraft,
  customRoot: string,
): SelectedFile | undefined {
  const displayRelPath = toDisplayRelPath(draft.workspaceRelPath, customRoot);
  if (displayRelPath === undefined) {
    return undefined;
  }
  const languageId = draft.metadata?.languageId ?? '';
  const prependedFileText = draft.prependedFileText;
  if (draft.mode === 'description') {
    return {
      workspaceRelPath: draft.workspaceRelPath,
      displayRelPath,
      mode: 'description',
      content: '',
      languageId,
      description: draft.description,
      prependedFileText,
      ...(draft.sensitive ? { redacted: true } : {}),
    };
  }
  if (draft.mode === 'ranges') {
    return {
      workspaceRelPath: draft.workspaceRelPath,
      displayRelPath,
      mode: 'ranges',
      content: draft.content ?? '',
      languageId,
      ranges: rangeValidation(draft).ranges,
      prependedFileText,
    };
  }
  if (draft.mode === 'diff') {
    const payload =
      draft.diffText !== undefined
        ? undefined
        : draft.content === undefined || draft.diffBaseText === undefined
          ? undefined
          : diffPayload(
              draft.diffBaseText,
              draft.content,
              displayRelPath,
              draft.diffBaseRef,
            );
    const text = draft.diffText ?? payload?.text ?? '';
    const hunks =
      draft.diffText !== undefined
        ? draft.diffHasHunks === true
        : payload?.hunks === true;
    const ref =
      draft.diffText !== undefined
        ? (draft.diffBaseRef ?? 'HEAD')
        : (payload?.ref ?? draft.diffBaseRef ?? 'HEAD');
    return {
      workspaceRelPath: draft.workspaceRelPath,
      displayRelPath,
      mode: 'diff',
      content: text,
      languageId: hunks ? 'diff' : '',
      diffBaseRef: ref,
      prependedFileText,
    };
  }
  if (draft.mode === 'outline') {
    return {
      workspaceRelPath: draft.workspaceRelPath,
      displayRelPath,
      mode: 'outline',
      content: draft.outlineText ?? '',
      languageId,
      prependedFileText,
    };
  }
  return {
    workspaceRelPath: draft.workspaceRelPath,
    displayRelPath,
    mode: 'full',
    content: draft.content ?? '',
    languageId,
    prependedFileText,
  };
}

function draftMetricTag(draft: FileDraft): DraftMetricTag {
  return {
    mode: draft.mode,
    content: draft.content,
    outlineText: draft.outlineText,
    description: draft.description,
    diffText: draft.diffText,
    rangeRows: draft.rangeRows,
    rangeSlices: draft.rangeSlices,
    byteSize: draft.metadata?.byteSize,
  };
}

function sameMetricTag(left: DraftMetricTag, right: DraftMetricTag): boolean {
  return (
    left.mode === right.mode &&
    left.content === right.content &&
    left.outlineText === right.outlineText &&
    left.description === right.description &&
    left.diffText === right.diffText &&
    left.rangeRows === right.rangeRows &&
    left.rangeSlices === right.rangeSlices &&
    left.byteSize === right.byteSize
  );
}

const draftMetrics = new WeakMap<FileDraft, CachedDraftMetrics>();

function draftMetricCache(draft: FileDraft): CachedDraftMetrics {
  const tag = draftMetricTag(draft);
  const cached = draftMetrics.get(draft);
  if (cached !== undefined && sameMetricTag(cached.tag, tag)) {
    return cached;
  }
  const measured = computeDraftMetrics(draft);
  const next = {
    tag,
    bytes: measured.bytes,
    chars: measured.chars,
    tokens: measured.tokens,
  };
  draftMetrics.set(draft, next);
  return next;
}

function computeDraftMetrics(draft: FileDraft): {
  bytes: number;
  chars: number;
  tokens: number;
} {
  if (draft.mode === 'description') {
    return {
      bytes: utf8ByteLength(draft.description),
      chars: draft.description.length,
      tokens: estimateTokens(draft.description),
    };
  }
  if (draft.mode === 'outline') {
    const body = draft.outlineText ?? '';
    return {
      bytes: utf8ByteLength(body),
      chars: body.length,
      tokens: estimateTokens(body),
    };
  }
  if (draft.mode === 'diff') {
    const body = draft.diffText ?? '';
    return {
      bytes: utf8ByteLength(body),
      chars: body.length,
      tokens: estimateTokens(body),
    };
  }
  if (draft.mode === 'ranges') {
    const ranges = rangeValidation(draft).ranges;
    if (draft.content !== undefined) {
      const lines = splitLines(draft.content);
      let bytes = 0;
      let chars = 0;
      let tokens = 0;
      for (const range of ranges) {
        const slice =
          range.content ?? sliceLines(lines, range.start, range.end);
        bytes += utf8ByteLength(slice);
        chars += slice.length;
        tokens += estimateTokens(slice);
      }
      return { bytes, chars, tokens };
    }
    if (
      ranges.length > 0 &&
      ranges.every((range) => range.content !== undefined)
    ) {
      let bytes = 0;
      let chars = 0;
      let tokens = 0;
      for (const range of ranges) {
        const slice = range.content ?? '';
        bytes += utf8ByteLength(slice);
        chars += slice.length;
        tokens += estimateTokens(slice);
      }
      return { bytes, chars, tokens };
    }
    return { bytes: 0, chars: 0, tokens: 0 };
  }
  if (draft.content !== undefined) {
    return {
      bytes: utf8ByteLength(draft.content),
      chars: draft.content.length,
      tokens: estimateTokens(draft.content),
    };
  }
  const bytes = draft.metadata?.byteSize ?? 0;
  return { bytes, chars: 0, tokens: bytes > 0 ? Math.ceil(bytes / 3.6) : 0 };
}

function isIgnored(draft: FileDraft): boolean {
  return draft.metadata?.ignored ?? draft.ignoredHint;
}

function exceedsFileHardLimit(draft: FileDraft, limits: SizeLimits): boolean {
  return (
    (draft.metadata?.byteSize ?? 0) > limits.fileHardLimitKB * BYTES_PER_KB
  );
}

/**
 * A deferred count (`totalLines === 0`) is not yet known, so ranges stay unlocked.
 * After a read, `totalLines === 1` locks the mode.
 */
function lineBounds(facts: FileFacts | undefined): {
  known: boolean;
  totalLines: number;
} {
  if (facts === undefined) {
    return { known: false, totalLines: 0 };
  }
  if (facts.linesDeferred === true && facts.totalLines === 0) {
    return { known: false, totalLines: 0 };
  }
  return { known: true, totalLines: facts.totalLines };
}

function sliceForRange(
  draft: FileDraft,
  start: number,
  end: number,
): LoadedRangeSlice | undefined {
  return draft.rangeSlices?.find(
    (slice) => slice.start === start && slice.end === end,
  );
}

function rangesCovered(
  draft: FileDraft,
  ranges: readonly ParsedRange[],
): boolean {
  return ranges.every(
    (range) => sliceForRange(draft, range.start, range.end) !== undefined,
  );
}

function refreshDiffText(draft: FileDraft, customRoot = ''): FileDraft {
  if (
    draft.mode !== 'diff' ||
    draft.content === undefined ||
    draft.diffBaseText === undefined
  ) {
    return draft.diffText === undefined && draft.diffHasHunks === undefined
      ? draft
      : { ...draft, diffText: undefined, diffHasHunks: undefined };
  }
  const displayRelPath =
    toDisplayRelPath(draft.workspaceRelPath, customRoot) ??
    draft.workspaceRelPath;
  const payload = diffPayload(
    draft.diffBaseText,
    draft.content,
    displayRelPath,
    draft.diffBaseRef,
  );
  return {
    ...draft,
    diffText: payload.text,
    diffHasHunks: payload.hunks,
    diffBaseRef: payload.ref,
  };
}

/** Anchors for ranged reads. A comma-separated row does not contribute its single anchor. */
export function contentSliceAnchors(
  draft: FileDraft,
): { start: number; end: number; anchor: RangeAnchor }[] {
  const anchors: { start: number; end: number; anchor: RangeAnchor }[] = [];
  for (const row of draft.rangeRows) {
    const anchor = row.anchor;
    if (anchor === undefined) {
      continue;
    }
    const parsed = parseRangeSpec(row.spec, Number.MAX_SAFE_INTEGER);
    const span =
      parsed.ok && parsed.ranges.length === 1 ? parsed.ranges[0] : undefined;
    if (span === undefined) {
      continue;
    }
    anchors.push({ start: span.start, end: span.end, anchor });
  }
  return anchors;
}

function relinkRows(
  draft: FileDraft,
  include: (row: RangeRow) => boolean,
): FileDraft {
  if (draft.content === undefined) {
    let changed = false;
    const rangeRows = draft.rangeRows.map((row) => {
      if (!include(row)) {
        return row;
      }
      const suggested = suggestedSpec(row.drift);
      if (suggested === undefined) {
        return row;
      }
      changed = true;
      return { id: row.id, spec: suggested, prependedText: row.prependedText };
    });
    if (!changed) {
      return draft;
    }
    return annotateRangeDrift({
      ...draft,
      rangeRows,
      rangeSlices: undefined,
      driftAck: false,
    });
  }
  const lines = splitLines(draft.content);
  const rangeRows = draft.rangeRows.map((row) => {
    if (!include(row)) {
      return row;
    }
    const suggested = suggestedSpec(row.drift);
    if (suggested === undefined) {
      return row;
    }
    const span = spanFromSpec(suggested);
    const anchor =
      span === undefined
        ? undefined
        : computeRangeAnchor(lines, span.start, span.end);
    const next = withoutDrift({ ...row, spec: suggested });
    if (anchor !== undefined) {
      next.anchor = anchor;
    }
    return next;
  });
  return annotateRangeDrift({ ...draft, rangeRows, driftAck: false });
}

function comparePath(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function suggestedSpec(drift: RangeDrift | undefined): string | undefined {
  if (drift === undefined) {
    return undefined;
  }
  if (drift.status === 'drifted_relocatable') {
    return drift.suggestedSpec;
  }
  if (drift.status === 'out_of_bounds' && drift.suggestedSpec !== undefined) {
    return drift.suggestedSpec;
  }
  return undefined;
}

function withoutDrift(row: RangeRow): RangeRow {
  const next: RangeRow = {
    id: row.id,
    spec: row.spec,
    prependedText: row.prependedText,
  };
  if (row.anchor !== undefined) {
    next.anchor = row.anchor;
  }
  return next;
}
