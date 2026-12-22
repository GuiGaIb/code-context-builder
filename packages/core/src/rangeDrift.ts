import { splitLines } from './fileInspector';
import { formatRangeSpec, spanFromSpec } from './rangeParser';

export { spanFromSpec };

/** Fingerprint of one saved line span. Optional on presets written before v0.2.2. */
export interface RangeAnchor {
  /** FNV-1a 32-bit hex hash of trimmed LF-joined lines in the slice. */
  sliceHash: string;
  /** First non-empty trimmed line in the slice, at most 160 characters. */
  headLine: string;
  /** Last non-empty trimmed line in the slice, at most 160 characters. */
  tailLine: string;
  /** Original line count of the slice (`end - start + 1`). */
  spanLength: number;
}

export interface RangeSpan {
  start: number;
  end: number;
}

export interface RangeRelocation {
  suggestedStart: number;
  suggestedEnd: number;
  suggestedSpec: string;
  deltaLines: number;
}

export type RangeDrift =
  | { status: 'ok' }
  | ({ status: 'out_of_bounds' } & Partial<RangeRelocation>)
  | ({ status: 'drifted_relocatable' } & RangeRelocation)
  | { status: 'drifted_unmatched' };

/** Trimmed lines and their 160-character edge keys, computed once per file. */
export interface DriftScan {
  trimmed: readonly string[];
  keys: readonly string[];
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const EDGE_LIMIT = 160;
const HostTextEncoder = (
  globalThis as {
    TextEncoder?: new () => { encode(input?: string): Uint8Array };
  }
).TextEncoder;
if (HostTextEncoder === undefined) {
  throw new Error('TextEncoder is unavailable');
}
const textEncoder = new HostTextEncoder();

/** Anchor for a 1-based inclusive span, or `undefined` when that span is outside `lines`. */
export function computeRangeAnchor(
  lines: readonly string[],
  start: number,
  end: number,
): RangeAnchor | undefined {
  const prepared = scanLines(lines);
  const canonical = canonicalFromTrimmed(prepared.trimmed, start, end);
  if (canonical === undefined) {
    return undefined;
  }
  return {
    sliceHash: fnv1a32(canonical),
    headLine: firstEdge(prepared.keys, start, end),
    tailLine: lastEdge(prepared.keys, start, end),
    spanLength: end - start + 1,
  };
}

/** One trim of `lines`, reused when several ranges in the same file are classified. */
export function scanLines(lines: readonly string[]): DriftScan {
  const trimmed = lines.map((line) => line.trim());
  return { trimmed, keys: trimmed.map((line) => line.slice(0, EDGE_LIMIT)) };
}

/**
 * Classify a saved range against the file's current lines.
 * Legacy presets without an anchor are `ok` while the span still fits.
 * Pass {@link scanLines} when classifying more than one range in the same file.
 */
export function evaluateRangeDrift(
  lines: readonly string[],
  range: RangeSpan,
  anchor?: RangeAnchor,
  scan?: DriftScan,
): RangeDrift {
  const { start, end } = range;
  const prepared = scan ?? scanLines(lines);
  const trimmed = prepared.trimmed;
  if (anchor === undefined) {
    return spanFitsLength(trimmed.length, start, end)
      ? { status: 'ok' }
      : { status: 'out_of_bounds' };
  }
  if (spanFitsLength(trimmed.length, start, end)) {
    const canonical = canonicalFromTrimmed(trimmed, start, end);
    if (canonical !== undefined && fnv1a32(canonical) === anchor.sliceHash) {
      return { status: 'ok' };
    }
  } else {
    return outOfBounds(prepared, start, anchor);
  }
  const relocation = relocate(prepared, start, anchor);
  if (relocation === undefined) {
    return { status: 'drifted_unmatched' };
  }
  return { status: 'drifted_relocatable', ...relocation };
}

/**
 * Classify a saved span using only the slice text and the file's line count.
 * This cannot suggest a relocation; the host does that from the full file.
 */
export function evaluateSliceDrift(
  sliceContent: string,
  totalLines: number,
  span: RangeSpan,
  anchor?: RangeAnchor,
): RangeDrift {
  if (anchor === undefined) {
    return spanFitsLength(totalLines, span.start, span.end)
      ? { status: 'ok' }
      : { status: 'out_of_bounds' };
  }
  if (!spanFitsLength(totalLines, span.start, span.end)) {
    return { status: 'out_of_bounds' };
  }
  const canonical = splitLines(sliceContent)
    .map((line) => line.trim())
    .join('\n');
  return fnv1a32(canonical) === anchor.sliceHash
    ? { status: 'ok' }
    : { status: 'drifted_unmatched' };
}

function outOfBounds(
  scan: DriftScan,
  start: number,
  anchor: RangeAnchor,
): RangeDrift {
  const relocation = relocate(scan, start, anchor);
  if (relocation === undefined) {
    return { status: 'out_of_bounds' };
  }
  return { status: 'out_of_bounds', ...relocation };
}

function relocate(
  scan: DriftScan,
  originStart: number,
  anchor: RangeAnchor,
): RangeRelocation | undefined {
  const found =
    findExactWindow(scan.trimmed, scan.keys, originStart, anchor) ??
    findBoundary(scan.keys, originStart, anchor);
  if (found === undefined) {
    return undefined;
  }
  return {
    suggestedStart: found.start,
    suggestedEnd: found.end,
    suggestedSpec: formatRangeSpec(found.start, found.end),
    deltaLines: found.start - originStart,
  };
}

interface Candidate {
  start: number;
  end: number;
  distance: number;
  /** How far the candidate length sits from the saved span. Exact windows are always 0. */
  spanDelta: number;
}

function findExactWindow(
  trimmed: readonly string[],
  keys: readonly string[],
  originStart: number,
  anchor: RangeAnchor,
): Candidate | undefined {
  if (anchor.spanLength < 1 || trimmed.length < anchor.spanLength) {
    return undefined;
  }
  let best: Candidate | undefined;
  const lastStart = trimmed.length - anchor.spanLength + 1;
  for (let start = 1; start <= lastStart; start++) {
    const end = start + anchor.spanLength - 1;
    if (
      anchor.headLine.length > 0 &&
      firstEdge(keys, start, end) !== anchor.headLine
    ) {
      continue;
    }
    if (
      anchor.tailLine.length > 0 &&
      lastEdge(keys, start, end) !== anchor.tailLine
    ) {
      continue;
    }
    const canonical = canonicalFromTrimmed(trimmed, start, end);
    if (canonical === undefined || fnv1a32(canonical) !== anchor.sliceHash) {
      continue;
    }
    best = prefer(best, {
      start,
      end,
      distance: Math.abs(start - originStart),
      spanDelta: 0,
    });
  }
  return best;
}

function findBoundary(
  keys: readonly string[],
  originStart: number,
  anchor: RangeAnchor,
): Candidate | undefined {
  if (anchor.headLine.length === 0 || anchor.tailLine.length === 0) {
    return undefined;
  }
  const tolerance = Math.max(5, Math.ceil(anchor.spanLength * 0.25));
  const minLength = Math.max(1, anchor.spanLength - tolerance);
  const maxLength = anchor.spanLength + tolerance;
  let best: Candidate | undefined;
  for (let headIndex = 0; headIndex < keys.length; headIndex++) {
    if (keys[headIndex] !== anchor.headLine) {
      continue;
    }
    const tailFrom = headIndex + minLength - 1;
    const tailTo = Math.min(keys.length - 1, headIndex + maxLength - 1);
    for (let tailIndex = tailFrom; tailIndex <= tailTo; tailIndex++) {
      if (keys[tailIndex] !== anchor.tailLine) {
        continue;
      }
      const start = headIndex + 1;
      const end = tailIndex + 1;
      best = prefer(best, {
        start,
        end,
        distance: Math.abs(start - originStart),
        spanDelta: Math.abs(end - start + 1 - anchor.spanLength),
      });
    }
  }
  return best;
}

function firstEdge(
  keys: readonly string[],
  start: number,
  end: number,
): string {
  for (let line = start; line <= end; line++) {
    const key = keys[line - 1] ?? '';
    if (key.length > 0) {
      return key;
    }
  }
  return '';
}

function lastEdge(keys: readonly string[], start: number, end: number): string {
  for (let line = end; line >= start; line--) {
    const key = keys[line - 1] ?? '';
    if (key.length > 0) {
      return key;
    }
  }
  return '';
}

function prefer(current: Candidate | undefined, next: Candidate): Candidate {
  if (current === undefined) {
    return next;
  }
  if (next.distance !== current.distance) {
    return next.distance < current.distance ? next : current;
  }
  if (next.spanDelta !== current.spanDelta) {
    return next.spanDelta < current.spanDelta ? next : current;
  }
  if (next.start < current.start) {
    return next;
  }
  return current;
}

function spanFitsLength(length: number, start: number, end: number): boolean {
  return start >= 1 && start <= end && end <= length;
}

function canonicalFromTrimmed(
  trimmed: readonly string[],
  start: number,
  end: number,
): string | undefined {
  if (!spanFitsLength(trimmed.length, start, end)) {
    return undefined;
  }
  return trimmed.slice(start - 1, end).join('\n');
}

function fnv1a32(value: string): string {
  let hash = FNV_OFFSET;
  for (const byte of textEncoder.encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, FNV_PRIME);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
