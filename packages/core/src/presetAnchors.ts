import { mapConcurrent } from './concurrency';
import {
  BINARY_SAMPLE_BYTES,
  isBinary,
  isBinaryPath,
  MAX_RANGED_FILE_BYTES,
  normalizeLineEndings,
  splitLines,
} from './fileInspector';
import { matchSensitiveFile } from './globResolver';
import { expandSpecTokens, parseRangeSpec } from './rangeParser';
import {
  computeRangeAnchor,
  evaluateRangeDrift,
  scanLines,
  spanFromSpec,
} from './rangeDrift';
import type { SavedPresetFile, SavedPresetRange } from './protocol';

/** Text for an anchor, or a reason not to hash the file. */
export type AnchorTextResult =
  | { status: 'text'; text: string }
  | { status: 'missing' }
  | { status: 'skip' };

/** The reads needed to fingerprint a range without pulling secrets or huge binaries. */
export interface AnchorFileAccess {
  fileSize(workspaceRelPath: string): Promise<number>;
  readFileSample(
    workspaceRelPath: string,
    maxBytes: number,
  ): Promise<Uint8Array>;
  readFileBytes(workspaceRelPath: string): Promise<Uint8Array>;
  /** Folder-relative path when `workspaceRelPath` is a multi-root composite path. */
  innerRelPath?(workspaceRelPath: string): string | undefined;
}

/**
 * File text for a range anchor.
 * Sensitive paths, known binaries, null-byte samples, and files over 25 MB are `skip` and are not fully read.
 * A missing path is `missing`.
 */
export async function readAnchorText(
  access: AnchorFileAccess,
  workspaceRelPath: string,
  sensitiveFiles: Readonly<Record<string, string>>,
): Promise<AnchorTextResult> {
  if (
    matchSensitiveFile(
      workspaceRelPath,
      sensitiveFiles,
      access.innerRelPath?.(workspaceRelPath),
    ) !== undefined ||
    isBinaryPath(workspaceRelPath)
  ) {
    return { status: 'skip' };
  }
  let size: number;
  try {
    size = await access.fileSize(workspaceRelPath);
  } catch {
    return { status: 'missing' };
  }
  if (size > MAX_RANGED_FILE_BYTES) {
    return { status: 'skip' };
  }
  try {
    const sample = await access.readFileSample(
      workspaceRelPath,
      BINARY_SAMPLE_BYTES,
    );
    if (isBinary(workspaceRelPath, sample)) {
      return { status: 'skip' };
    }
    const bytes =
      size <= sample.byteLength
        ? sample
        : await access.readFileBytes(workspaceRelPath);
    const HostTextDecoder = (
      globalThis as {
        TextDecoder?: new (
          label?: string,
          options?: { fatal?: boolean },
        ) => { decode(input?: Uint8Array): string };
      }
    ).TextDecoder;
    if (HostTextDecoder === undefined) {
      return { status: 'skip' };
    }
    const decoder = new HostTextDecoder('utf-8', { fatal: false });
    return {
      status: 'text',
      text: normalizeLineEndings(decoder.decode(bytes)),
    };
  } catch {
    return { status: 'missing' };
  }
}

/**
 * Missing files and ranges whose saved anchor no longer matches.
 * A legacy range with no anchor stays quiet while it still fits the file.
 */
export async function collectPresetDriftWarnings(
  files: readonly SavedPresetFile[],
  missingPaths: readonly string[],
  readText: (workspaceRelPath: string) => Promise<AnchorTextResult>,
): Promise<string[]> {
  const warnings = missingPaths.map(
    (path) => `${path} no longer exists on disk`,
  );
  const missing = new Set(missingPaths);
  const perFile = await mapConcurrent(files, 8, async (file) => {
    const found: string[] = [];
    if (
      missing.has(file.workspaceRelPath) ||
      file.ranges === undefined ||
      file.ranges.length === 0
    ) {
      return found;
    }
    let result: AnchorTextResult;
    try {
      result = await readText(file.workspaceRelPath);
    } catch {
      result = { status: 'missing' };
    }
    if (result.status === 'skip') {
      return found;
    }
    if (result.status === 'missing') {
      found.push(`${file.workspaceRelPath} no longer exists on disk`);
      return found;
    }
    const lines = splitLines(result.text);
    const ranges = file.ranges.flatMap((range) =>
      expandSpecTokens(range.spec, range.prependedText, range.anchor),
    );
    for (const range of ranges) {
      const span = spanFromSpec(range.spec);
      if (span === undefined) {
        found.push(
          `${file.workspaceRelPath} ${range.spec} drifted and could not be relocated`,
        );
        continue;
      }
      const drift = evaluateRangeDrift(lines, span, range.anchor);
      if (drift.status === 'ok') {
        continue;
      }
      const suggested =
        'suggestedSpec' in drift ? drift.suggestedSpec : undefined;
      if (suggested !== undefined) {
        found.push(
          `${file.workspaceRelPath} ${range.spec} drifted; suggested ${suggested}`,
        );
      } else {
        found.push(
          `${file.workspaceRelPath} ${range.spec} drifted and could not be relocated`,
        );
      }
    }
    return found;
  });
  warnings.push(...perFile.flat());
  return warnings;
}

/**
 * Attach a fresh anchor to every single valid range, using the file's current lines.
 * A failed read leaves that file's ranges unchanged. An invalid spec drops a stale anchor.
 */
export async function attachRangeAnchors(
  files: readonly SavedPresetFile[],
  readText: (workspaceRelPath: string) => Promise<AnchorTextResult>,
  options?: { preserveExistingAnchors?: boolean },
): Promise<SavedPresetFile[]> {
  const preserveExisting = options?.preserveExistingAnchors === true;
  return mapConcurrent(files, 8, async (file) => {
    if (file.ranges === undefined || file.ranges.length === 0) {
      return file;
    }
    let result: AnchorTextResult;
    try {
      result = await readText(file.workspaceRelPath);
    } catch {
      result = { status: 'missing' };
    }
    if (result.status !== 'text') {
      return file;
    }
    const lines = splitLines(result.text);
    return {
      ...file,
      ranges: file.ranges.flatMap((range) =>
        expandSpecTokens(range.spec, range.prependedText, range.anchor).map(
          (item) =>
            preserveExisting && item.anchor !== undefined
              ? item
              : withAnchor(item, lines),
        ),
      ),
    };
  });
}

/**
 * Move drifted range specs onto the lines `evaluateRangeDrift` finds before a headless render.
 * Unmatched or unreadable files keep their saved specs so drift detection still has the original anchor.
 */
export async function relocatePresetFiles(
  files: readonly SavedPresetFile[],
  readText: (workspaceRelPath: string) => Promise<AnchorTextResult>,
): Promise<{ files: SavedPresetFile[]; warnings: string[] }> {
  const relocated = await mapConcurrent(files, 8, async (file) => {
    const warnings: string[] = [];
    if (
      file.mode !== 'ranges' ||
      file.ranges === undefined ||
      file.ranges.length === 0
    ) {
      return { file, warnings };
    }
    let result: AnchorTextResult;
    try {
      result = await readText(file.workspaceRelPath);
    } catch {
      result = { status: 'missing' };
    }
    if (result.status === 'missing') {
      warnings.push(`${file.workspaceRelPath} no longer exists on disk`);
      return { file, warnings };
    }
    if (result.status === 'skip') {
      return { file, warnings };
    }
    const lines = splitLines(result.text);
    const scan = scanLines(lines);
    const expanded = file.ranges.flatMap((range) =>
      expandSpecTokens(range.spec, range.prependedText, range.anchor),
    );
    const relocatedRanges: SavedPresetRange[] = [];

    for (const range of expanded) {
      const span = spanFromSpec(range.spec);
      if (span === undefined) {
        warnings.push(
          `${file.workspaceRelPath} ${range.spec} drifted and could not be relocated`,
        );
        relocatedRanges.push(range);
        continue;
      }
      const drift = evaluateRangeDrift(lines, span, range.anchor, scan);
      if (
        drift.status === 'drifted_relocatable' ||
        (drift.status === 'out_of_bounds' && drift.suggestedSpec !== undefined)
      ) {
        const suggested = drift.suggestedSpec!;
        warnings.push(
          `${file.workspaceRelPath} ${range.spec} drifted; relocated to ${suggested}`,
        );
        const nextSpan = spanFromSpec(suggested);
        const anchor = nextSpan
          ? computeRangeAnchor(lines, nextSpan.start, nextSpan.end)
          : range.anchor;
        relocatedRanges.push({
          spec: suggested,
          ...(range.prependedText !== undefined
            ? { prependedText: range.prependedText }
            : {}),
          ...(anchor !== undefined ? { anchor } : {}),
        });
      } else if (
        drift.status === 'drifted_unmatched' ||
        drift.status === 'out_of_bounds'
      ) {
        warnings.push(
          `${file.workspaceRelPath} ${range.spec} drifted and could not be relocated`,
        );
        relocatedRanges.push(range);
      } else {
        relocatedRanges.push(range);
      }
    }
    return { file: { ...file, ranges: relocatedRanges }, warnings };
  });
  return {
    files: relocated.map((item) => item.file),
    warnings: relocated.flatMap((item) => item.warnings),
  };
}

/**
 * Move each range spec to the relocation `evaluateRangeDrift` suggests.
 * Rows that still match, or that cannot be relocated, stay put.
 */
export function relocateSavedRanges(
  file: SavedPresetFile,
  lines: readonly string[],
): SavedPresetFile {
  if (file.ranges === undefined) {
    return file;
  }
  return {
    ...file,
    ranges: file.ranges.map((range) => relocateRange(range, lines)),
  };
}

export { expandSpecTokens } from './rangeParser';

function withAnchor(
  range: SavedPresetRange,
  lines: readonly string[],
): SavedPresetRange {
  const parsed = parseRangeSpec(range.spec, Math.max(lines.length, 1));
  const span = parsed.ranges.length === 1 ? parsed.ranges[0] : undefined;
  if (!parsed.ok || span === undefined) {
    return omitAnchor(range);
  }
  const anchor = computeRangeAnchor(lines, span.start, span.end);
  if (anchor === undefined) {
    return omitAnchor(range);
  }
  return { ...range, anchor };
}

function relocateRange(
  range: SavedPresetRange,
  lines: readonly string[],
): SavedPresetRange {
  const span = spanFromSpec(range.spec);
  if (span === undefined) {
    return range;
  }
  const drift = evaluateRangeDrift(lines, span, range.anchor);
  const suggested =
    drift.status === 'drifted_relocatable' || drift.status === 'out_of_bounds'
      ? drift.suggestedSpec
      : undefined;
  if (suggested === undefined) {
    return range;
  }
  const relocated = spanFromSpec(suggested);
  const anchor =
    relocated === undefined
      ? undefined
      : computeRangeAnchor(lines, relocated.start, relocated.end);
  if (anchor === undefined) {
    return { ...omitAnchor(range), spec: suggested };
  }
  return { ...range, spec: suggested, anchor };
}

function omitAnchor(range: SavedPresetRange): SavedPresetRange {
  if (range.anchor === undefined) {
    return range;
  }
  const next: SavedPresetRange = { spec: range.spec };
  if (range.prependedText !== undefined) {
    next.prependedText = range.prependedText;
  }
  return next;
}
