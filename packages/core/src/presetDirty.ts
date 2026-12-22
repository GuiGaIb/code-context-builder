import { normalizeTrimmedText } from './fileInspector';
import { normalizeScrubReplacements } from './nameScrubber';
import { DEFAULT_PART_MAX_KB } from './partAutoPacker';
import { expandSpecTokens } from './rangeParser';
import type { BuiltInTaskTemplateId } from './taskTemplates';
import type { OutputFormat, OutputMode } from './types';
import type {
  ContextPreset,
  PresetMode,
  PresetPart,
  PresetSnapshot,
  SavedPresetFile,
  SavedPresetRange,
} from './protocol';

interface ComparableFile {
  path: string;
  mode: OutputMode;
  description: string;
  prependedFileText: string;
  sensitive: boolean;
  ranges: { spec: string; prependedText: string }[];
}

interface ComparablePart {
  id: string;
  title: string;
  preamble: string;
  pinned: boolean;
  files: ComparableFile[];
}

interface ComparablePreset {
  mode: PresetMode;
  outputFormat: OutputFormat;
  customRoot: string;
  documentTitle: string;
  documentPreamble: string;
  taskTemplateId: BuiltInTaskTemplateId;
  taskCustomText: string;
  scrubReplacements: [string, string][];
  files?: ComparableFile[];
  parts?: ComparablePart[];
  targetPartMaxKB?: number;
}

type PresetBody = ContextPreset | PresetSnapshot;

/**
 * True when the live snapshot differs from the preset that was applied.
 * Field normalization matches `applyPreset` plus `presetSnapshot`, and range anchors are ignored.
 */
export function isPresetDirty(
  applied: ContextPreset | undefined,
  current: PresetSnapshot,
  defaultFormat: OutputFormat = 'markdown',
): boolean {
  if (applied === undefined) {
    return false;
  }
  return (
    JSON.stringify(canonicalizePreset(applied, defaultFormat)) !==
    JSON.stringify(canonicalizePreset(current, defaultFormat))
  );
}

function canonicalizePreset(
  value: PresetBody,
  defaultFormat: OutputFormat,
): ComparablePreset {
  const mode: PresetMode =
    value.mode === 'split' &&
    value.parts !== undefined &&
    value.parts.length > 0
      ? 'split'
      : 'standalone';
  const taskTemplateId: BuiltInTaskTemplateId =
    value.taskTemplateId === undefined || value.taskTemplateId === 'none'
      ? 'none'
      : value.taskTemplateId;
  const comparable: ComparablePreset = {
    mode,
    outputFormat:
      value.outputFormat === 'xml' || value.outputFormat === 'markdown'
        ? value.outputFormat
        : defaultFormat,
    customRoot: (value.customRoot ?? '').trim(),
    documentTitle: value.documentTitle,
    documentPreamble: normalizeText(value.documentPreamble),
    taskTemplateId,
    taskCustomText: normalizeText(value.taskCustomText),
    scrubReplacements: canonicalizeScrub(value.scrubReplacements),
  };
  if (mode === 'split') {
    comparable.parts = canonicalizeParts(value.parts ?? []);
    comparable.targetPartMaxKB = canonicalizeBudget(value.targetPartMaxKB);
  } else {
    comparable.files = value.files.map(canonicalizeFile);
  }
  return comparable;
}

function canonicalizeParts(parts: readonly PresetPart[]): ComparablePart[] {
  const normalized = parts.map((part) => ({
    id: part.id,
    title: part.title.trim(),
    preamble: normalizeText(part.preamble),
    pinned: Boolean(part.pinned),
    files: part.files.map(canonicalizeFile),
  }));
  const nonEmpty = normalized.filter((part) => part.files.length > 0);
  return nonEmpty.length > 0 ? nonEmpty : normalized.slice(0, 1);
}

function canonicalizeFile(entry: SavedPresetFile): ComparableFile {
  const mode = entry.mode ?? 'full';
  return {
    path: entry.workspaceRelPath,
    mode,
    description: (entry.description ?? '').trim(),
    prependedFileText: (entry.prependedFileText ?? '').trim(),
    sensitive: entry.sensitive === true,
    ranges: canonicalizeRanges(mode, entry.ranges),
  };
}

function canonicalizeRanges(
  mode: OutputMode,
  ranges: readonly SavedPresetRange[] | undefined,
): { spec: string; prependedText: string }[] {
  if (mode !== 'ranges' || ranges === undefined) {
    return [];
  }
  const expanded: { spec: string; prependedText: string }[] = [];
  for (const range of ranges) {
    const spec = range.spec.trim();
    if (spec === '') {
      continue;
    }
    const note = (range.prependedText ?? '').trim();
    for (const token of expandSpecTokens(
      spec,
      note === '' ? undefined : note,
    )) {
      const tokenSpec = token.spec.trim();
      if (tokenSpec === '') {
        continue;
      }
      expanded.push({
        spec: tokenSpec,
        prependedText: (token.prependedText ?? '').trim(),
      });
    }
  }
  return expanded;
}

function canonicalizeScrub(
  value: Record<string, string> | undefined,
): [string, string][] {
  const normalized = normalizeScrubReplacements(value);
  if (normalized === undefined) {
    return [];
  }
  return Object.entries(normalized).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

function canonicalizeBudget(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value) && value > 0) {
    return value;
  }
  return DEFAULT_PART_MAX_KB;
}

function normalizeText(value: string | undefined): string {
  return normalizeTrimmedText(value);
}
