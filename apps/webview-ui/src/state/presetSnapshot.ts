import { normalizeTrimmedText } from '@ccb/core/fileInspector';
import { reconcilePartFilePaths } from '@ccb/core/partPaths';
import { normalizeScrubReplacements } from '@ccb/core/nameScrubber';
import type { FileDraft } from '@ccb/core/outputState';
import { expandSpecTokens } from '@ccb/core/rangeParser';
import type { BuiltInTaskTemplateId } from '@ccb/core/taskTemplates';
import type { OutputFormat } from '@ccb/core/types';
import type {
  PresetMode,
  PresetPart,
  PresetScope,
  PresetSnapshot,
  SavedPresetFile,
  SessionSyncPayload,
  SessionTelemetry,
} from '@ccb/core/protocol';

export interface SnapshotPartInput {
  id: string;
  title: string;
  preamble?: string;
  pinned?: boolean;
  filePaths: readonly string[];
}

/** Preset body the host can store. Blank range rows are omitted so one empty spec cannot reject the save. */
export function presetSnapshot(input: {
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  files: readonly FileDraft[];
  parts?: readonly SnapshotPartInput[];
  targetPartMaxKB?: number;
  outputFormat?: OutputFormat | null;
}): PresetSnapshot {
  const mode: PresetMode = input.mode === 'split' ? 'split' : 'standalone';
  const savedByPath = new Map<string, SavedPresetFile>();
  const allSaved = input.files.map((draft) => {
    const saved = savedPresetFile(draft);
    savedByPath.set(draft.workspaceRelPath, saved);
    return saved;
  });

  const snapshot: PresetSnapshot = {
    documentTitle: input.documentTitle,
    customRoot: input.customRoot,
    files: allSaved,
  };

  if (mode === 'split' && input.parts !== undefined && input.parts.length > 0) {
    const parts: PresetPart[] = [];
    const orderedFiles: SavedPresetFile[] = [];
    const seen = new Set<string>();
    for (const part of input.parts) {
      const partFiles: SavedPresetFile[] = [];
      for (const path of part.filePaths) {
        if (seen.has(path)) {
          continue;
        }
        const saved = savedByPath.get(path);
        if (saved === undefined) {
          continue;
        }
        seen.add(path);
        partFiles.push(saved);
        orderedFiles.push(saved);
      }
      const partPreamble =
        part.preamble === undefined
          ? undefined
          : normalizeTrimmedText(part.preamble);
      const nextPart: PresetPart = {
        id: part.id,
        title: part.title,
        ...(part.pinned ? { pinned: true } : {}),
        files: partFiles,
      };
      if (partPreamble !== undefined && partPreamble.length > 0) {
        nextPart.preamble = partPreamble;
      }
      parts.push(nextPart);
    }
    if (parts.length > 0) {
      for (const [path, saved] of savedByPath) {
        if (!seen.has(path)) {
          seen.add(path);
          parts[0]!.files.push(saved);
          orderedFiles.push(saved);
        }
      }
    }
    const nonEmptyParts = parts.filter((part) => part.files.length > 0);
    snapshot.mode = 'split';
    snapshot.parts =
      nonEmptyParts.length > 0 ? nonEmptyParts : parts.slice(0, 1);
    snapshot.files = orderedFiles;
    if (
      input.targetPartMaxKB !== undefined &&
      Number.isFinite(input.targetPartMaxKB) &&
      input.targetPartMaxKB > 0
    ) {
      snapshot.targetPartMaxKB = input.targetPartMaxKB;
    }
  }

  const preamble = normalizeTrimmedText(input.documentPreamble);
  if (preamble.length > 0) {
    snapshot.documentPreamble = preamble;
  }
  if (input.taskTemplateId !== undefined && input.taskTemplateId !== 'none') {
    snapshot.taskTemplateId = input.taskTemplateId;
  }
  const taskCustom = normalizeTrimmedText(input.taskCustomText);
  if (taskCustom.length > 0) {
    snapshot.taskCustomText = taskCustom;
  }
  const scrubReplacements = normalizeScrubReplacements(input.scrubReplacements);
  if (scrubReplacements !== undefined) {
    snapshot.scrubReplacements = scrubReplacements;
  }
  if (input.outputFormat === 'markdown' || input.outputFormat === 'xml') {
    snapshot.outputFormat = input.outputFormat;
  }
  return snapshot;
}

/** Selection mirror sent to the host. File bodies stay on the webview. */
export function sessionSyncPayload(input: {
  mode?: PresetMode;
  documentTitle: string;
  documentPreamble: string;
  taskTemplateId?: BuiltInTaskTemplateId;
  taskCustomText?: string;
  scrubReplacements?: Record<string, string>;
  customRoot: string;
  totalSizeAck: boolean;
  gitDiffBaseRef?: string;
  activePresetName?: string;
  activePresetScope?: PresetScope;
  activePresetFilePath?: string;
  outputFormat?: OutputFormat | null;
  telemetry?: SessionTelemetry;
  files: readonly FileDraft[];
  parts?: readonly SnapshotPartInput[];
  targetPartMaxKB?: number;
}): SessionSyncPayload {
  const snapshot = presetSnapshot(input);
  const savedByPath = new Map(
    snapshot.files.map((file) => [file.workspaceRelPath, file]),
  );
  const files = input.files.map((draft) => {
    const saved =
      savedByPath.get(draft.workspaceRelPath) ?? savedPresetFile(draft);
    return {
      workspaceRelPath: saved.workspaceRelPath,
      mode: saved.mode,
      sizeWarningAck: draft.sizeWarningAck,
      gitignoreAck: draft.gitignoreAck,
      ...(draft.driftAck ? { driftAck: true as const } : {}),
      ...(draft.sensitive
        ? { sensitive: true as const }
        : draft.sensitiveManual
          ? { sensitive: false as const }
          : {}),
      ...(saved.description !== undefined
        ? { description: saved.description }
        : {}),
      ...(saved.prependedFileText !== undefined
        ? { prependedFileText: saved.prependedFileText }
        : {}),
      ...(saved.ranges !== undefined ? { ranges: saved.ranges } : {}),
    };
  });
  const payload: SessionSyncPayload = {
    documentTitle: snapshot.documentTitle,
    customRoot: snapshot.customRoot,
    totalSizeAck: input.totalSizeAck,
    files,
  };
  if (
    input.mode === 'split' &&
    input.parts !== undefined &&
    input.parts.length > 0
  ) {
    const syncParts = reconcilePartFilePaths(
      input.parts.map((part) => {
        const partPreamble =
          part.preamble === undefined
            ? undefined
            : normalizeTrimmedText(part.preamble);
        return {
          id: part.id,
          title: part.title,
          ...(partPreamble !== undefined && partPreamble.length > 0
            ? { preamble: partPreamble }
            : {}),
          ...(part.pinned ? { pinned: true } : {}),
          filePaths: part.filePaths,
        };
      }),
      files.map((file) => file.workspaceRelPath),
    );
    if (syncParts.length > 0) {
      payload.mode = 'split';
      payload.parts = syncParts;
    }
  } else if (input.mode === 'standalone') {
    payload.mode = 'standalone';
  }
  if (
    input.targetPartMaxKB !== undefined &&
    Number.isFinite(input.targetPartMaxKB) &&
    input.targetPartMaxKB > 0
  ) {
    payload.targetPartMaxKB = input.targetPartMaxKB;
  }
  if (snapshot.documentPreamble !== undefined) {
    payload.documentPreamble = snapshot.documentPreamble;
  }
  if (input.taskTemplateId !== undefined) {
    payload.taskTemplateId = input.taskTemplateId;
  }
  if (input.taskCustomText !== undefined) {
    payload.taskCustomText = input.taskCustomText;
  }
  payload.scrubReplacements =
    input.scrubReplacements !== undefined
      ? { ...input.scrubReplacements }
      : null;
  if (
    input.gitDiffBaseRef !== undefined &&
    input.gitDiffBaseRef.trim() !== ''
  ) {
    payload.gitDiffBaseRef = input.gitDiffBaseRef;
  }
  if (input.activePresetName !== undefined) {
    payload.activePresetName = input.activePresetName;
  }
  payload.activePresetScope = input.activePresetScope ?? null;
  payload.activePresetFilePath = input.activePresetFilePath ?? null;
  if (input.telemetry !== undefined) {
    payload.telemetry = input.telemetry;
  }
  if (input.outputFormat !== undefined) {
    payload.outputFormat = input.outputFormat;
  }
  return payload;
}

function savedPresetFile(draft: FileDraft): SavedPresetFile {
  const file: SavedPresetFile = {
    workspaceRelPath: draft.workspaceRelPath,
    mode: draft.mode,
  };
  if (draft.sensitive) {
    file.sensitive = true;
  }
  if (draft.mode === 'description' || draft.descriptionEdited) {
    file.description = draft.description;
  }
  if (draft.prependedFileText !== '') {
    file.prependedFileText = draft.prependedFileText;
  }
  if (draft.mode === 'ranges') {
    const ranges = draft.rangeRows.flatMap((row) => {
      const spec = row.spec.trim();
      if (spec === '') {
        return [];
      }
      return expandSpecTokens(spec, row.prependedText, row.anchor);
    });
    if (ranges.length > 0) {
      file.ranges = ranges;
    }
  }
  return file;
}
