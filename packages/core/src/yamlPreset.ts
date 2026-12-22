import * as YAML from 'yaml';
import { normalizeOptionalText } from './fileInspector';
import { isOutputMode, isRecord, parseRangeAnchor } from './guards';
import { normalizeScrubReplacements } from './nameScrubber';
import { isGitInternalPath, toWorkspaceRelative } from './paths';
import {
  parseTaskTemplateId,
  type BuiltInTaskTemplateId,
} from './taskTemplates';
import type { OutputFormat, OutputMode } from './types';
import type {
  ContextPreset,
  PresetMode,
  PresetPart,
  PresetScope,
  SavedPresetFile,
  SavedPresetRange,
} from './protocol';

export const YAML_PRESET_VERSION = 1;
export const YAML_PRESET_EXTENSION = '.ctx.yaml';

export interface YamlPresetSourceMeta {
  scope: PresetScope;
  filePath?: string;
  fallbackName?: string;
  updatedAt?: string;
}

export interface YamlPresetParseResult {
  preset?: ContextPreset;
  malformed: boolean;
}

interface YamlAnchorDoc {
  sliceHash: string;
  headLine: string;
  tailLine: string;
  spanLength: number;
}

interface YamlRangeDoc {
  spec: string;
  note?: string;
  anchor?: YamlAnchorDoc;
}

interface YamlFileDoc {
  path: string;
  mode: OutputMode;
  note?: string;
  sensitive?: boolean;
  description?: string;
  ranges?: YamlRangeDoc[];
}

interface YamlPartDoc {
  id: string;
  title: string;
  preamble?: string;
  pinned?: boolean;
  files: YamlFileDoc[];
}

interface YamlPresetDoc {
  version: number;
  name: string;
  multiRoot?: boolean;
  mode: PresetMode;
  customRoot: string;
  outputFormat?: OutputFormat;
  targetPartMaxKB?: number;
  documentTitle: string;
  documentPreamble?: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  files?: YamlFileDoc[];
  parts?: YamlPartDoc[];
}

/** Convert a preset name into a safe filename stem (without `.ctx.yaml`). */
export function presetSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'preset' : slug;
}

/** Derive a human fallback preset name from a `.ctx.yaml` path. */
export function presetNameFromFilePath(filePath: string): string {
  const normalized = toWorkspaceRelative(filePath) ?? filePath;
  const slash = normalized.lastIndexOf('/');
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  const stem = base.endsWith(YAML_PRESET_EXTENSION)
    ? base.slice(0, -YAML_PRESET_EXTENSION.length)
    : base;
  return stem.trim() === '' ? 'preset' : stem.trim();
}

export function parseYamlPreset(
  rawYaml: string,
  sourceMeta: YamlPresetSourceMeta,
): YamlPresetParseResult {
  let raw: unknown;
  try {
    raw = YAML.parse(rawYaml);
  } catch {
    return { malformed: true };
  }
  if (!isRecord(raw)) {
    return { malformed: true };
  }
  if (raw.version !== undefined && raw.version !== YAML_PRESET_VERSION) {
    return { malformed: true };
  }

  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const fallbackName = sourceMeta.fallbackName?.trim() ?? '';
  const name = rawName !== '' ? rawName : fallbackName;
  if (name === '' || (raw.name !== undefined && typeof raw.name !== 'string')) {
    return { malformed: true };
  }

  let malformed = false;
  let mode: PresetMode = 'standalone';
  if (raw.mode !== undefined) {
    if (raw.mode !== 'standalone' && raw.mode !== 'split') {
      return { malformed: true };
    }
    mode = raw.mode;
  }

  if (raw.multiRoot !== undefined && typeof raw.multiRoot !== 'boolean') {
    return { malformed: true };
  }
  const multiRoot = raw.multiRoot === true;

  let customRoot = '';
  if (raw.customRoot !== undefined) {
    if (typeof raw.customRoot !== 'string') {
      return { malformed: true };
    }
    const sanitizedRoot = toWorkspaceRelative(raw.customRoot);
    if (sanitizedRoot === undefined) {
      return { malformed: true };
    }
    customRoot = sanitizedRoot;
  }

  let documentTitle = name;
  if (raw.documentTitle !== undefined) {
    if (typeof raw.documentTitle !== 'string') {
      malformed = true;
    } else {
      documentTitle = raw.documentTitle;
    }
  }

  let documentPreamble: string | undefined;
  if (raw.documentPreamble !== undefined) {
    if (typeof raw.documentPreamble !== 'string') {
      malformed = true;
    } else {
      documentPreamble = normalizeOptionalText(raw.documentPreamble);
    }
  }

  let taskTemplateId: BuiltInTaskTemplateId | undefined;
  if (raw.taskTemplateId !== undefined) {
    const parsedTaskId = parseTaskTemplateId(raw.taskTemplateId);
    if (parsedTaskId === undefined) {
      malformed = true;
    } else if (parsedTaskId !== 'none') {
      taskTemplateId = parsedTaskId;
    }
  }

  let taskCustomText: string | undefined;
  if (raw.taskCustomText !== undefined) {
    if (typeof raw.taskCustomText !== 'string') {
      malformed = true;
    } else {
      taskCustomText = normalizeOptionalText(raw.taskCustomText);
    }
  }

  let scrubReplacements: Record<string, string> | undefined;
  if (raw.scrubReplacements !== undefined) {
    if (!isRecord(raw.scrubReplacements)) {
      malformed = true;
    } else {
      const normalized = normalizeScrubReplacements(raw.scrubReplacements);
      if (normalized !== undefined) {
        scrubReplacements = normalized;
      } else if (Object.keys(raw.scrubReplacements).length > 0) {
        malformed = true;
      }
    }
  }

  let outputFormat: OutputFormat | undefined;
  if (raw.outputFormat !== undefined) {
    if (raw.outputFormat === 'markdown' || raw.outputFormat === 'xml') {
      outputFormat = raw.outputFormat;
    } else {
      malformed = true;
    }
  }

  let targetPartMaxKB: number | undefined;
  if (raw.targetPartMaxKB !== undefined) {
    if (
      typeof raw.targetPartMaxKB === 'number' &&
      Number.isFinite(raw.targetPartMaxKB) &&
      raw.targetPartMaxKB > 0
    ) {
      targetPartMaxKB = raw.targetPartMaxKB;
    } else {
      malformed = true;
    }
  }

  const seenPaths = new Set<string>();
  let files: SavedPresetFile[] = [];
  let parts: PresetPart[] | undefined;

  if (mode === 'split') {
    if (!Array.isArray(raw.parts)) {
      return { malformed: true };
    }
    const parsedParts: PresetPart[] = [];
    const seenPartIds = new Set<string>();
    for (const rawPart of raw.parts) {
      if (
        !isRecord(rawPart) ||
        typeof rawPart.id !== 'string' ||
        rawPart.id.trim() === '' ||
        !Array.isArray(rawPart.files)
      ) {
        malformed = true;
        continue;
      }
      const id = rawPart.id.trim();
      if (seenPartIds.has(id)) {
        malformed = true;
        continue;
      }
      seenPartIds.add(id);
      let title = id;
      if (rawPart.title !== undefined) {
        if (typeof rawPart.title !== 'string') {
          malformed = true;
        } else if (rawPart.title.trim() !== '') {
          title = rawPart.title.trim();
        }
      }
      let preamble: string | undefined;
      if (rawPart.preamble !== undefined) {
        if (typeof rawPart.preamble !== 'string') {
          malformed = true;
        } else {
          preamble = normalizeOptionalText(rawPart.preamble);
        }
      }
      if (rawPart.pinned !== undefined && typeof rawPart.pinned !== 'boolean') {
        malformed = true;
      }
      const partFiles = parseFileEntries(rawPart.files, seenPaths);
      if (partFiles.malformed) {
        malformed = true;
      }
      const part: PresetPart = {
        id,
        title,
        files: partFiles.files,
        ...(rawPart.pinned === true ? { pinned: true } : {}),
      };
      if (preamble !== undefined) {
        part.preamble = preamble;
      }
      parsedParts.push(part);
      files.push(...partFiles.files);
    }
    parts = parsedParts;
  } else {
    if (raw.files !== undefined && !Array.isArray(raw.files)) {
      return { malformed: true };
    }
    const parsedFiles = parseFileEntries(raw.files ?? [], seenPaths);
    if (parsedFiles.malformed) {
      malformed = true;
    }
    files = parsedFiles.files;
  }

  const preset: ContextPreset = {
    name,
    scope: sourceMeta.scope,
    mode,
    documentTitle,
    customRoot,
    files,
    updatedAt:
      sourceMeta.updatedAt ??
      (typeof raw.updatedAt === 'string' ? raw.updatedAt : ''),
  };
  if (documentPreamble !== undefined) {
    preset.documentPreamble = documentPreamble;
  }
  if (taskTemplateId !== undefined) {
    preset.taskTemplateId = taskTemplateId;
  }
  if (taskCustomText !== undefined) {
    preset.taskCustomText = taskCustomText;
  }
  if (scrubReplacements !== undefined) {
    preset.scrubReplacements = scrubReplacements;
  }
  if (outputFormat !== undefined) {
    preset.outputFormat = outputFormat;
  }
  if (targetPartMaxKB !== undefined) {
    preset.targetPartMaxKB = targetPartMaxKB;
  }
  if (parts !== undefined) {
    preset.parts = parts;
  }
  if (sourceMeta.filePath !== undefined) {
    const relPath = toWorkspaceRelative(sourceMeta.filePath);
    if (relPath !== undefined && relPath !== '') {
      preset.filePath = relPath;
    }
  }
  if (multiRoot) {
    preset.multiRoot = true;
  }
  return { preset, malformed };
}

export function serializeYamlPreset(preset: ContextPreset): string {
  const mode: PresetMode = preset.mode === 'split' ? 'split' : 'standalone';
  const customRoot = toWorkspaceRelative(preset.customRoot) ?? '';
  const doc: YamlPresetDoc = {
    version: YAML_PRESET_VERSION,
    name: preset.name.trim(),
    ...(preset.multiRoot ? { multiRoot: true } : {}),
    mode,
    customRoot,
    ...(preset.outputFormat !== undefined
      ? { outputFormat: preset.outputFormat }
      : {}),
    ...(preset.targetPartMaxKB !== undefined &&
    Number.isFinite(preset.targetPartMaxKB) &&
    preset.targetPartMaxKB > 0
      ? { targetPartMaxKB: preset.targetPartMaxKB }
      : {}),
    documentTitle: preset.documentTitle,
  };
  const preamble =
    preset.documentPreamble === undefined
      ? undefined
      : normalizeOptionalText(preset.documentPreamble);
  if (preamble !== undefined) {
    doc.documentPreamble = preamble;
  }
  if (preset.taskTemplateId !== undefined && preset.taskTemplateId !== 'none') {
    doc.taskTemplateId = preset.taskTemplateId;
  }
  const taskCustomText =
    preset.taskCustomText === undefined
      ? undefined
      : normalizeOptionalText(preset.taskCustomText);
  if (taskCustomText !== undefined) {
    doc.taskCustomText = taskCustomText;
  }
  const scrubReplacements = normalizeScrubReplacements(
    preset.scrubReplacements,
  );
  if (scrubReplacements !== undefined) {
    doc.scrubReplacements = scrubReplacements;
  }
  if (mode === 'split') {
    doc.parts = (preset.parts ?? []).map((part) => {
      const partPreamble =
        part.preamble === undefined
          ? undefined
          : normalizeOptionalText(part.preamble);
      const serializedPart: YamlPartDoc = {
        id: part.id.trim(),
        title: part.title,
        ...(partPreamble !== undefined ? { preamble: partPreamble } : {}),
        ...(part.pinned ? { pinned: true } : {}),
        files: part.files.map(serializeFileEntry),
      };
      return serializedPart;
    });
  } else {
    doc.files = preset.files.map(serializeFileEntry);
  }
  const rendered = YAML.stringify(doc, { lineWidth: 0 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

function serializeFileEntry(file: SavedPresetFile): YamlFileDoc {
  const entry: YamlFileDoc = {
    path: toWorkspaceRelative(file.workspaceRelPath) ?? file.workspaceRelPath,
    mode: file.mode,
  };
  if (file.prependedFileText !== undefined && file.prependedFileText !== '') {
    entry.note = file.prependedFileText;
  }
  if (file.sensitive === true) {
    entry.sensitive = true;
  }
  if (file.description !== undefined) {
    entry.description = file.description;
  }
  if (file.ranges !== undefined && file.ranges.length > 0) {
    entry.ranges = file.ranges.map((range) => {
      const serialized: YamlRangeDoc = { spec: range.spec };
      if (range.prependedText !== undefined && range.prependedText !== '') {
        serialized.note = range.prependedText;
      }
      if (range.anchor !== undefined) {
        serialized.anchor = {
          sliceHash: range.anchor.sliceHash,
          headLine: range.anchor.headLine,
          tailLine: range.anchor.tailLine,
          spanLength: range.anchor.spanLength,
        };
      }
      return serialized;
    });
  }
  return entry;
}

function parseFileEntries(
  rawList: readonly unknown[],
  seenPaths: Set<string>,
): { files: SavedPresetFile[]; malformed: boolean } {
  const files: SavedPresetFile[] = [];
  let malformed = false;
  for (const entry of rawList) {
    const parsed = parseYamlFileEntry(entry);
    if (parsed.file === undefined) {
      malformed = true;
      continue;
    }
    if (parsed.malformed) {
      malformed = true;
    }
    if (seenPaths.has(parsed.file.workspaceRelPath)) {
      malformed = true;
      continue;
    }
    seenPaths.add(parsed.file.workspaceRelPath);
    files.push(parsed.file);
  }
  return { files, malformed };
}

function parseYamlFileEntry(value: unknown): {
  file?: SavedPresetFile;
  malformed: boolean;
} {
  if (!isRecord(value)) {
    return { malformed: true };
  }
  const rawPath =
    typeof value.path === 'string'
      ? value.path
      : typeof value.workspaceRelPath === 'string'
        ? value.workspaceRelPath
        : undefined;
  if (rawPath === undefined || !isOutputMode(value.mode)) {
    return { malformed: true };
  }
  const workspaceRelPath = toWorkspaceRelative(rawPath);
  if (
    workspaceRelPath === undefined ||
    workspaceRelPath === '' ||
    isGitInternalPath(workspaceRelPath)
  ) {
    return { malformed: true };
  }

  let malformed = false;
  const file: SavedPresetFile = { workspaceRelPath, mode: value.mode };
  if (value.sensitive !== undefined) {
    if (typeof value.sensitive !== 'boolean') {
      malformed = true;
    } else if (value.sensitive) {
      file.sensitive = true;
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== 'string') {
      malformed = true;
    } else {
      file.description = value.description;
    }
  }
  const rawNote =
    value.note !== undefined ? value.note : value.prependedFileText;
  if (rawNote !== undefined) {
    if (typeof rawNote !== 'string') {
      malformed = true;
    } else if (rawNote !== '') {
      file.prependedFileText = rawNote;
    }
  }
  if (value.ranges !== undefined) {
    const parsedRanges = parseYamlRanges(value.ranges);
    if (parsedRanges === undefined) {
      malformed = true;
    } else if (parsedRanges.ranges.length > 0) {
      file.ranges = parsedRanges.ranges;
      if (parsedRanges.malformed) {
        malformed = true;
      }
    }
  }
  return { file, malformed };
}

function parseYamlRanges(
  value: unknown,
): { ranges: SavedPresetRange[]; malformed: boolean } | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ranges: SavedPresetRange[] = [];
  let malformed = false;
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.spec !== 'string' ||
      entry.spec.trim() === ''
    ) {
      malformed = true;
      continue;
    }
    const range: SavedPresetRange = { spec: entry.spec.trim() };
    const rawNote = entry.note !== undefined ? entry.note : entry.prependedText;
    if (rawNote !== undefined) {
      if (typeof rawNote !== 'string') {
        malformed = true;
      } else if (rawNote !== '') {
        range.prependedText = rawNote;
      }
    }
    const anchor = parseRangeAnchor(entry.anchor);
    if (entry.anchor !== undefined && anchor === undefined) {
      malformed = true;
    }
    if (anchor !== undefined) {
      range.anchor = anchor;
    }
    ranges.push(range);
  }
  return { ranges, malformed };
}
