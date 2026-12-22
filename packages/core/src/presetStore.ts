import { mapConcurrent } from './concurrency';
import { DEFAULT_PRESETS_DIRECTORY } from './config';
import { normalizeOptionalText } from './fileInspector';
import { isOutputMode, isRecord, parseRangeAnchor } from './guards';
import { normalizeScrubReplacements } from './nameScrubber';
import {
  comparePathSegments,
  fileDirname,
  isGitInternalPath,
  toWorkspaceRelative,
} from './paths';
import {
  parseTaskTemplateId,
  type BuiltInTaskTemplateId,
} from './taskTemplates';
import type { OutputFormat } from './types';
import {
  YAML_PRESET_EXTENSION,
  parseYamlPreset,
  presetNameFromFilePath,
  presetSlug,
  serializeYamlPreset,
} from './yamlPreset';
import type {
  ContextPreset,
  PresetMode,
  PresetPart,
  PresetScope,
  PresetSnapshot,
  SavedPresetFile,
  SavedPresetRange,
  SessionSyncFile,
  SessionSyncPart,
  SessionSyncPayload,
  SessionTelemetry,
} from './protocol';

/** `ExtensionContext.workspaceState` key for private presets. */
export const PRESET_STATE_KEY = 'codeContextBuilder.presets';

/** Workspace-relative path of the legacy v0.2.x shared preset JSON file. */
export const SHARED_PRESETS_PATH = '.vscode/code-context-presets.json';

export const SHARED_PRESET_READ_ERROR =
  'Some *.ctx.yaml preset files could not be read cleanly. Invalid entries were skipped.';

export const SHARED_PRESET_WRITE_ERROR =
  'Could not update the shared *.ctx.yaml preset file.';

export interface PresetRead {
  presets: ContextPreset[];
  /** True when stored data was dropped or repaired. A missing store is not malformed. */
  malformed: boolean;
}

/** Promise-like result so a VS Code `Thenable` can satisfy this contract without importing `vscode`. */
export interface Thenable<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?:
      | ((value: T) => TResult1 | PromiseLike<TResult1>)
      | undefined
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | undefined
      | null,
  ): PromiseLike<TResult1 | TResult2>;
}

/** Private preset storage. `get` returns `undefined` when the key has never been written. */
export interface PresetMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

/** Shared `*.ctx.yaml` preset storage in the workspace. */
export interface SharedPresetFiles {
  listFiles(): Promise<readonly string[]>;
  readText(workspaceRelPath: string): Promise<string | undefined>;
  writeText(workspaceRelPath: string, text: string): Promise<void>;
  deleteFile(workspaceRelPath: string): Promise<void>;
  invalidate?(): void;
}

export interface PresetStoreOptions {
  defaultDir?: () => string;
  now?: () => string;
}

/**
 * Local presets in workspace state and shared presets in `*.ctx.yaml` files.
 * Parsing never throws. Concurrent writes are serialized.
 */
export class PresetStore {
  private queue: Promise<void> = Promise.resolve();
  private readonly defaultDir: () => string;
  private readonly now: () => string;

  constructor(
    private readonly memento: PresetMemento,
    private readonly files: SharedPresetFiles,
    optionsOrNow?: PresetStoreOptions | (() => string),
  ) {
    if (typeof optionsOrNow === 'function') {
      this.now = optionsOrNow;
      this.defaultDir = () => DEFAULT_PRESETS_DIRECTORY;
    } else {
      this.now = optionsOrNow?.now ?? (() => new Date().toISOString());
      this.defaultDir =
        optionsOrNow?.defaultDir ?? (() => DEFAULT_PRESETS_DIRECTORY);
    }
  }

  /** Run preset writes one at a time so concurrent saves cannot drop each other. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  invalidate(): void {
    this.files.invalidate?.();
  }

  async load(): Promise<PresetRead> {
    const local = readPresetRecords(
      this.memento.get(PRESET_STATE_KEY),
      'local',
    );
    const shared = await this.readShared();
    return {
      presets: mergePresets(local.presets, shared.presets),
      malformed: shared.malformed,
    };
  }

  async save(
    scope: PresetScope,
    name: string,
    snapshot: PresetSnapshot,
    options?: {
      overwrite?: boolean;
      targetDirectory?: string;
      filePath?: string;
      ownerFolderKey?: string;
    },
  ): Promise<ContextPreset[]> {
    return this.serialize(async () => {
      const trimmed = name.trim();
      if (trimmed === '') {
        throw new Error('Enter a preset name.');
      }
      if (scope === 'local') {
        const current = readPresetRecords(
          this.memento.get(PRESET_STATE_KEY),
          'local',
        ).presets;
        if (
          options?.overwrite === false &&
          current.some((preset) => preset.name === trimmed)
        ) {
          throw new Error(`A local preset named "${trimmed}" already exists.`);
        }
        const preset = buildPreset(scope, trimmed, snapshot, this.now());
        await this.memento.update(
          PRESET_STATE_KEY,
          sortByName(upsertPreset(current, preset)),
        );
        return (await this.load()).presets;
      }

      const currentShared = await this.readShared();
      const existingPaths = await this.files.listFiles();
      const targetPath = await this.resolveSharedTarget(
        trimmed,
        currentShared.presets,
        existingPaths,
        options,
      );
      const preset = buildPreset(
        scope,
        trimmed,
        snapshot,
        this.now(),
        targetPath,
      );
      await this.files.writeText(targetPath, serializeYamlPreset(preset));
      return (await this.load()).presets;
    });
  }

  async delete(
    scope: PresetScope,
    name: string,
    filePath?: string,
  ): Promise<ContextPreset[]> {
    return this.serialize(async () => {
      const trimmed = name.trim();
      if (scope === 'local') {
        const current = readPresetRecords(
          this.memento.get(PRESET_STATE_KEY),
          'local',
        ).presets;
        await this.memento.update(
          PRESET_STATE_KEY,
          current.filter((preset) => preset.name !== trimmed),
        );
      } else {
        const requested = requestedYamlPath(filePath);
        if (filePath !== undefined && requested === undefined) {
          throw new Error(`Invalid preset file path "${filePath}".`);
        }
        if (requested !== undefined) {
          const target = await this.readExplicitPreset(trimmed, requested);
          if (target.kind === 'mismatch') {
            throw new Error(target.message);
          }
          if (target.kind === 'match') {
            await this.files.deleteFile(requested);
          }
        } else {
          const currentShared = await this.readShared();
          const matches = currentShared.presets.filter(
            (preset) =>
              preset.name === trimmed && preset.filePath !== undefined,
          );
          if (matches.length > 1) {
            throw new Error(ambiguousSharedPresetMessage(trimmed, matches));
          }
          const only = matches[0]?.filePath;
          if (only !== undefined) {
            await this.files.deleteFile(only);
          }
        }
      }
      return (await this.load()).presets;
    });
  }

  private async readShared(): Promise<PresetRead> {
    const rawPaths = await this.files.listFiles();
    const yamlPaths = [
      ...new Set(
        rawPaths
          .map((p) => toWorkspaceRelative(p))
          .filter((p): p is string => isYamlPresetPath(p)),
      ),
    ].sort((left, right) => comparePathSegments(left, right));

    const loaded = await mapConcurrent(yamlPaths, 8, async (filePath) => {
      let text: string | undefined;
      try {
        text = await this.files.readText(filePath);
      } catch {
        return { preset: undefined, malformed: true };
      }
      if (text === undefined) {
        return { preset: undefined, malformed: false };
      }
      const parsed = parseYamlPreset(text, {
        scope: 'shared' as const,
        filePath,
        fallbackName: presetNameFromFilePath(filePath),
      });
      if (parsed.preset === undefined) {
        return { preset: undefined, malformed: true };
      }
      return { preset: parsed.preset, malformed: parsed.malformed };
    });
    const presets = loaded.flatMap((item) =>
      item.preset === undefined ? [] : [item.preset],
    );
    const malformed = loaded.some((item) => item.malformed);

    return { presets, malformed };
  }

  /**
   * A caller-supplied path is not trusted from the directory listing: a `*.ctx.yaml`
   * outside the preset folders is still writable. Read it and require the preset
   * name inside the file. A mismatch is not an "already exists" error, so a client
   * is not told to retry with `overwrite: true`.
   */
  private async readExplicitPreset(
    trimmed: string,
    requested: string,
  ): Promise<
    | { kind: 'missing' }
    | { kind: 'match' }
    | { kind: 'mismatch'; message: string }
  > {
    const text = await this.files.readText(requested);
    if (text === undefined) {
      return { kind: 'missing' };
    }
    const parsed = parseYamlPreset(text, {
      scope: 'shared',
      filePath: requested,
    });
    const existingName = parsed.preset?.name;
    if (existingName === undefined || existingName !== trimmed) {
      const label =
        existingName === undefined
          ? 'is not a preset'
          : `is named "${existingName}"`;
      return {
        kind: 'mismatch',
        message: `Preset file "${requested}" ${label}, not "${trimmed}".`,
      };
    }
    return { kind: 'match' };
  }

  private async resolveSharedTarget(
    trimmed: string,
    presets: readonly ContextPreset[],
    existingPaths: readonly string[],
    options:
      | { overwrite?: boolean; targetDirectory?: string; filePath?: string }
      | undefined,
  ): Promise<string> {
    const requested = requestedYamlPath(options?.filePath);
    if (options?.filePath !== undefined && requested === undefined) {
      throw new Error(`Invalid preset file path "${options.filePath}".`);
    }
    if (requested !== undefined) {
      const target = await this.readExplicitPreset(trimmed, requested);
      if (target.kind === 'mismatch') {
        throw new Error(target.message);
      }
      if (target.kind === 'match' && options?.overwrite !== true) {
        throw new Error(`A shared preset named "${trimmed}" already exists.`);
      }
      return requested;
    }
    const named = presets.filter(
      (preset) => preset.name === trimmed && preset.filePath !== undefined,
    );
    if (named.length > 1) {
      if (options?.overwrite !== true) {
        throw new Error(`A shared preset named "${trimmed}" already exists.`);
      }
      const defaultDir = this.defaultDir();
      const inDefault = named.filter(
        (preset) => fileDirname(preset.filePath) === defaultDir,
      );
      if (inDefault.length === 1 && inDefault[0]?.filePath !== undefined) {
        return inDefault[0].filePath;
      }
      throw new Error(ambiguousSharedPresetMessage(trimmed, named));
    }
    const only = named[0]?.filePath;
    if (only !== undefined) {
      if (options?.overwrite === false) {
        throw new Error(`A shared preset named "${trimmed}" already exists.`);
      }
      return only;
    }
    const baseDir =
      options?.targetDirectory !== undefined
        ? sanitizePresetDirectory(options.targetDirectory, this.defaultDir())
        : this.defaultDir();
    return nextAvailableYamlPath(baseDir, trimmed, existingPaths);
  }
}

/**
 * Parse a webview session mirror. Any invalid file rejects the whole payload.
 * Extra fields such as file contents are ignored.
 */
export function parseSessionSyncPayload(
  value: unknown,
): SessionSyncPayload | undefined {
  if (
    !isRecord(value) ||
    typeof value.documentTitle !== 'string' ||
    typeof value.customRoot !== 'string'
  ) {
    return undefined;
  }
  if (typeof value.totalSizeAck !== 'boolean' || !Array.isArray(value.files)) {
    return undefined;
  }
  const customRoot = toWorkspaceRelative(value.customRoot);
  if (customRoot === undefined) {
    return undefined;
  }
  const files: SessionSyncFile[] = [];
  const seen = new Set<string>();
  for (const entry of value.files) {
    const saved = parseSavedFile(entry, { allowSensitiveFalse: true });
    if (
      saved === undefined ||
      !isRecord(entry) ||
      seen.has(saved.workspaceRelPath)
    ) {
      return undefined;
    }
    if (
      typeof entry.sizeWarningAck !== 'boolean' ||
      typeof entry.gitignoreAck !== 'boolean'
    ) {
      return undefined;
    }
    seen.add(saved.workspaceRelPath);
    files.push({
      ...saved,
      sizeWarningAck: entry.sizeWarningAck,
      gitignoreAck: entry.gitignoreAck,
      ...(typeof entry.driftAck === 'boolean'
        ? { driftAck: entry.driftAck }
        : {}),
    });
  }
  const mode = parsePresetMode(value.mode);
  if (value.mode !== undefined && mode === undefined) {
    return undefined;
  }

  let targetPartMaxKB: number | undefined;
  if (value.targetPartMaxKB !== undefined) {
    if (
      typeof value.targetPartMaxKB !== 'number' ||
      !Number.isFinite(value.targetPartMaxKB) ||
      value.targetPartMaxKB <= 0
    ) {
      return undefined;
    }
    targetPartMaxKB = value.targetPartMaxKB;
  }

  const payload: SessionSyncPayload = {
    documentTitle: value.documentTitle,
    customRoot,
    totalSizeAck: value.totalSizeAck,
    files,
  };
  if (mode !== undefined) {
    payload.mode = mode;
  }
  if (targetPartMaxKB !== undefined) {
    payload.targetPartMaxKB = targetPartMaxKB;
  }
  if (value.parts !== undefined) {
    if (!Array.isArray(value.parts)) {
      return undefined;
    }
    const parsedParts: SessionSyncPart[] = [];
    const seenPartIds = new Set<string>();
    const assignedPaths = new Set<string>();
    for (const rawPart of value.parts) {
      if (
        !isRecord(rawPart) ||
        typeof rawPart.id !== 'string' ||
        rawPart.id.trim() === '' ||
        typeof rawPart.title !== 'string' ||
        !Array.isArray(rawPart.filePaths)
      ) {
        return undefined;
      }
      const partId = rawPart.id.trim();
      if (seenPartIds.has(partId)) {
        return undefined;
      }
      seenPartIds.add(partId);
      const filePaths: string[] = [];
      for (const rawPath of rawPart.filePaths) {
        if (typeof rawPath !== 'string') {
          return undefined;
        }
        const rel = toWorkspaceRelative(rawPath);
        if (rel === undefined || rel === '' || isGitInternalPath(rel)) {
          return undefined;
        }
        if (!seen.has(rel) || assignedPaths.has(rel)) {
          return undefined;
        }
        assignedPaths.add(rel);
        filePaths.push(rel);
      }
      if (
        rawPart.preamble !== undefined &&
        typeof rawPart.preamble !== 'string'
      ) {
        return undefined;
      }
      if (rawPart.pinned !== undefined && typeof rawPart.pinned !== 'boolean') {
        return undefined;
      }
      const partPreamble =
        typeof rawPart.preamble === 'string'
          ? normalizeOptionalText(rawPart.preamble)
          : undefined;
      parsedParts.push({
        id: partId,
        title: rawPart.title,
        ...(partPreamble !== undefined ? { preamble: partPreamble } : {}),
        ...(rawPart.pinned === true ? { pinned: true } : {}),
        filePaths,
      });
    }
    if (mode === 'split' && parsedParts.length > 0) {
      for (const file of files) {
        if (!assignedPaths.has(file.workspaceRelPath)) {
          parsedParts[0]!.filePaths.push(file.workspaceRelPath);
          assignedPaths.add(file.workspaceRelPath);
        }
      }
      payload.parts = parsedParts;
    }
  }
  if (value.gitDiffBaseRef !== undefined) {
    if (
      typeof value.gitDiffBaseRef !== 'string' ||
      value.gitDiffBaseRef.trim() === ''
    ) {
      return undefined;
    }
    payload.gitDiffBaseRef = value.gitDiffBaseRef;
  }
  if (value.outputFormat !== undefined) {
    if (value.outputFormat === null) {
      payload.outputFormat = null;
    } else {
      const format = parseOutputFormat(value.outputFormat);
      if (format === undefined) {
        return undefined;
      }
      payload.outputFormat = format;
    }
  }
  if (value.activePresetName !== undefined) {
    if (typeof value.activePresetName !== 'string') {
      return undefined;
    }
    payload.activePresetName = value.activePresetName;
  }
  if (value.activePresetScope !== undefined) {
    if (value.activePresetScope === null) {
      payload.activePresetScope = null;
    } else if (isPresetScope(value.activePresetScope)) {
      payload.activePresetScope = value.activePresetScope;
    } else {
      return undefined;
    }
  }
  if (value.activePresetFilePath !== undefined) {
    if (
      value.activePresetFilePath === null ||
      value.activePresetFilePath === ''
    ) {
      payload.activePresetFilePath = null;
    } else if (typeof value.activePresetFilePath === 'string') {
      const relative = requestedYamlPath(value.activePresetFilePath);
      if (relative === undefined) {
        return undefined;
      }
      payload.activePresetFilePath = relative;
    } else {
      return undefined;
    }
  }
  const telemetry = parseTelemetry(value.telemetry);
  if (value.telemetry !== undefined && telemetry === undefined) {
    return undefined;
  }
  if (telemetry !== undefined) {
    payload.telemetry = telemetry;
  }
  if (value.taskTemplateId !== undefined) {
    const templateId = parseTaskTemplateId(value.taskTemplateId);
    if (templateId === undefined) {
      return undefined;
    }
    payload.taskTemplateId = templateId;
  }
  if (value.taskCustomText !== undefined) {
    if (typeof value.taskCustomText !== 'string') {
      return undefined;
    }
    payload.taskCustomText = value.taskCustomText;
  }
  if (value.scrubReplacements !== undefined) {
    if (value.scrubReplacements === null) {
      payload.scrubReplacements = null;
    } else if (isRecord(value.scrubReplacements)) {
      const normalized = normalizeScrubReplacements(value.scrubReplacements);
      payload.scrubReplacements = normalized ?? {};
    } else {
      return undefined;
    }
  }
  if (value.documentPreamble === undefined) {
    return payload;
  }
  if (typeof value.documentPreamble !== 'string') {
    return undefined;
  }
  const preamble = normalizeOptionalText(value.documentPreamble);
  if (preamble !== undefined) {
    payload.documentPreamble = preamble;
  }
  return payload;
}

/** Parse a webview snapshot. Any invalid file rejects the whole snapshot. */
export function parsePresetSnapshot(
  value: unknown,
): PresetSnapshot | undefined {
  if (
    !isRecord(value) ||
    typeof value.documentTitle !== 'string' ||
    typeof value.customRoot !== 'string'
  ) {
    return undefined;
  }
  if (!Array.isArray(value.files)) {
    return undefined;
  }
  const customRoot = toWorkspaceRelative(value.customRoot);
  if (customRoot === undefined) {
    return undefined;
  }
  const mode = parsePresetMode(value.mode);
  if (value.mode !== undefined && mode === undefined) {
    return undefined;
  }

  let targetPartMaxKB: number | undefined;
  if (value.targetPartMaxKB !== undefined) {
    if (
      typeof value.targetPartMaxKB !== 'number' ||
      !Number.isFinite(value.targetPartMaxKB) ||
      value.targetPartMaxKB <= 0
    ) {
      return undefined;
    }
    targetPartMaxKB = value.targetPartMaxKB;
  }

  const seen = new Set<string>();
  const files: SavedPresetFile[] = [];
  for (const entry of value.files) {
    const file = parseSavedFile(entry);
    if (file === undefined || seen.has(file.workspaceRelPath)) {
      return undefined;
    }
    seen.add(file.workspaceRelPath);
    files.push(file);
  }

  let parts: PresetPart[] | undefined;
  if (value.parts !== undefined) {
    const parsedParts = parseSnapshotParts(value.parts);
    if (parsedParts === undefined) {
      return undefined;
    }
    parts = parsedParts;
  }

  const snapshot: PresetSnapshot = {
    documentTitle: value.documentTitle,
    customRoot,
    files:
      mode === 'split' && parts !== undefined && files.length === 0
        ? parts.flatMap((part) => part.files)
        : files,
  };
  if (mode !== undefined) {
    snapshot.mode = mode;
  }
  if (parts !== undefined) {
    snapshot.parts = parts;
  }
  if (targetPartMaxKB !== undefined) {
    snapshot.targetPartMaxKB = targetPartMaxKB;
  }
  if (value.outputFormat !== undefined) {
    const format = parseOutputFormat(value.outputFormat);
    if (format === undefined) {
      return undefined;
    }
    snapshot.outputFormat = format;
  }
  if (value.taskTemplateId !== undefined) {
    const templateId = parseTaskTemplateId(value.taskTemplateId);
    if (templateId === undefined) {
      return undefined;
    }
    if (templateId !== 'none') {
      snapshot.taskTemplateId = templateId;
    }
  }
  if (value.taskCustomText !== undefined) {
    if (typeof value.taskCustomText !== 'string') {
      return undefined;
    }
    const taskCustom = normalizeOptionalText(value.taskCustomText);
    if (taskCustom !== undefined) {
      snapshot.taskCustomText = taskCustom;
    }
  }
  if (value.scrubReplacements !== undefined) {
    if (!isRecord(value.scrubReplacements)) {
      return undefined;
    }
    const normalized = normalizeScrubReplacements(value.scrubReplacements);
    if (normalized !== undefined) {
      snapshot.scrubReplacements = normalized;
    }
  }
  if (
    typeof value.ownerFolderKey === 'string' &&
    value.ownerFolderKey.trim() !== ''
  ) {
    snapshot.ownerFolderKey = value.ownerFolderKey.trim();
  }
  if (value.documentPreamble === undefined) {
    return snapshot;
  }
  if (typeof value.documentPreamble !== 'string') {
    return undefined;
  }
  const preamble = normalizeOptionalText(value.documentPreamble);
  if (preamble !== undefined) {
    snapshot.documentPreamble = preamble;
  }
  return snapshot;
}

/**
 * Parse legacy `.vscode/code-context-presets.json`.
 * Invalid JSON yields no presets. Invalid entries are dropped and `malformed` is set.
 */
export function readSharedPresetDocument(raw: string): PresetRead {
  try {
    return readPresetRecords(JSON.parse(raw), 'shared');
  } catch {
    return { presets: [], malformed: true };
  }
}

/** Pretty-printed JSON array for legacy preset compatibility/tests. */
export function writeSharedPresetDocument(
  presets: readonly ContextPreset[],
): string {
  return `${JSON.stringify(
    presets.map((preset) => normalizePreset(preset, 'shared')),
    null,
    2,
  )}\n`;
}

export function readPresetRecords(
  value: unknown,
  scope: PresetScope,
): PresetRead {
  if (value === undefined) {
    return { presets: [], malformed: false };
  }
  if (!Array.isArray(value)) {
    return { presets: [], malformed: true };
  }
  const presets: ContextPreset[] = [];
  const seen = new Set<string>();
  let malformed = false;
  for (const entry of value) {
    const parsed = parseStoredPreset(entry, scope);
    if (parsed.preset === undefined) {
      malformed = true;
      continue;
    }
    if (parsed.malformed || seen.has(parsed.preset.name)) {
      malformed = true;
    }
    if (seen.has(parsed.preset.name)) {
      const index = presets.findIndex(
        (preset) => preset.name === parsed.preset?.name,
      );
      if (index >= 0) {
        presets.splice(index, 1);
      }
    }
    seen.add(parsed.preset.name);
    presets.push(parsed.preset);
  }
  return { presets, malformed };
}

function nextAvailableYamlPath(
  rawDirectory: string,
  name: string,
  existingPaths: readonly string[],
): string {
  const dir = sanitizePresetDirectory(rawDirectory);
  const slug = presetSlug(name);
  const taken = new Set(existingPaths.map((entry) => entry.toLowerCase()));
  const primary = `${dir}/${slug}${YAML_PRESET_EXTENSION}`;
  if (!taken.has(primary.toLowerCase())) {
    return primary;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${dir}/${slug}-${suffix}${YAML_PRESET_EXTENSION}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
}

function sanitizePresetDirectory(
  rawDirectory: string,
  fallback: string = DEFAULT_PRESETS_DIRECTORY,
): string {
  const normalized = toWorkspaceRelative(rawDirectory);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return fallback;
  }
  return normalized;
}

function requestedYamlPath(filePath: string | undefined): string | undefined {
  if (filePath === undefined) {
    return undefined;
  }
  const relative = toWorkspaceRelative(filePath);
  return isYamlPresetPath(relative) ? relative : undefined;
}

function ambiguousSharedPresetMessage(
  name: string,
  presets: readonly ContextPreset[],
): string {
  const paths = presets
    .map((preset) => preset.filePath)
    .filter((path): path is string => path !== undefined);
  return `Several shared presets are named "${name}": ${paths.join(', ')}. Pass filePath to choose one.`;
}

function isYamlPresetPath(
  workspaceRelPath: string | undefined,
): workspaceRelPath is string {
  return (
    workspaceRelPath !== undefined &&
    workspaceRelPath !== '' &&
    !isGitInternalPath(workspaceRelPath) &&
    workspaceRelPath.toLowerCase().endsWith(YAML_PRESET_EXTENSION)
  );
}

function mergePresets(
  local: readonly ContextPreset[],
  shared: readonly ContextPreset[],
): ContextPreset[] {
  return [
    ...sortByName(local.map((preset) => normalizePreset(preset, 'local'))),
    ...sortByName(shared.map((preset) => normalizePreset(preset, 'shared'))),
  ];
}

function upsertPreset(
  presets: readonly ContextPreset[],
  preset: ContextPreset,
): ContextPreset[] {
  return [...presets.filter((entry) => entry.name !== preset.name), preset];
}

function sortByName(presets: readonly ContextPreset[]): ContextPreset[] {
  return [...presets].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }),
  );
}

/**
 * Choose the shared file a save just wrote.
 * A brand-new preset that reuses a name from another directory must bind to the
 * new path, not the older same-name file that sorts first.
 */
export function selectSavedSharedPresetPath(
  saved: readonly ContextPreset[],
  name: string,
  filePath: string | undefined,
  previousUpdatedAt: ReadonlyMap<string, string>,
): string | undefined {
  if (filePath !== undefined) {
    const exact = saved.find(
      (preset) => preset.scope === 'shared' && preset.filePath === filePath,
    );
    if (exact?.filePath !== undefined) {
      return exact.filePath;
    }
  }
  const named = saved.filter(
    (preset): preset is ContextPreset & { filePath: string } =>
      preset.scope === 'shared' &&
      preset.name === name &&
      preset.filePath !== undefined,
  );
  const created = named.filter(
    (preset) => !previousUpdatedAt.has(preset.filePath),
  );
  if (created.length > 0) {
    return newestPreset(created).filePath;
  }
  const rewritten = named.filter((preset) => {
    const before = previousUpdatedAt.get(preset.filePath);
    return before !== undefined && before !== preset.updatedAt;
  });
  if (rewritten.length > 0) {
    return newestPreset(rewritten).filePath;
  }
  return named.length === 1 ? named[0]?.filePath : undefined;
}

function newestPreset<T extends { updatedAt: string }>(
  presets: readonly T[],
): T {
  return presets.reduce((latest, preset) =>
    preset.updatedAt > latest.updatedAt ? preset : latest,
  );
}

function buildPreset(
  scope: PresetScope,
  name: string,
  snapshot: PresetSnapshot,
  updatedAt: string,
  filePath?: string,
): ContextPreset {
  const mode: PresetMode = snapshot.mode === 'split' ? 'split' : 'standalone';
  const parts =
    mode === 'split' && snapshot.parts !== undefined
      ? snapshot.parts.map(copyPart)
      : undefined;
  const files =
    mode === 'split' && parts !== undefined
      ? parts.flatMap((part) => part.files)
      : snapshot.files.map((file) => copyFile(file));

  const preset: ContextPreset = {
    name,
    scope,
    mode,
    documentTitle: snapshot.documentTitle,
    customRoot: snapshot.customRoot,
    files,
    updatedAt,
  };
  if (parts !== undefined) {
    preset.parts = parts;
  }
  if (snapshot.targetPartMaxKB !== undefined) {
    preset.targetPartMaxKB = snapshot.targetPartMaxKB;
  }
  if (filePath !== undefined) {
    preset.filePath = filePath;
  }
  if (snapshot.documentPreamble !== undefined) {
    preset.documentPreamble = snapshot.documentPreamble;
  }
  if (
    snapshot.taskTemplateId !== undefined &&
    snapshot.taskTemplateId !== 'none'
  ) {
    preset.taskTemplateId = snapshot.taskTemplateId;
  }
  const taskCustom =
    snapshot.taskCustomText === undefined
      ? undefined
      : normalizeOptionalText(snapshot.taskCustomText);
  if (taskCustom !== undefined) {
    preset.taskCustomText = taskCustom;
  }
  const scrubReplacements = normalizeScrubReplacements(
    snapshot.scrubReplacements,
  );
  if (scrubReplacements !== undefined) {
    preset.scrubReplacements = scrubReplacements;
  }
  if (snapshot.outputFormat !== undefined) {
    preset.outputFormat = snapshot.outputFormat;
  }
  if (snapshot.multiRoot === true) {
    preset.multiRoot = true;
  }
  if (snapshot.ownerAlias !== undefined && snapshot.ownerAlias !== '') {
    preset.ownerAlias = snapshot.ownerAlias;
  }
  if (snapshot.ownerFolderKey !== undefined && snapshot.ownerFolderKey !== '') {
    preset.ownerFolderKey = snapshot.ownerFolderKey;
  }
  return preset;
}

function normalizePreset(
  preset: ContextPreset,
  scope: PresetScope,
): ContextPreset {
  const parts =
    preset.mode === 'split' && preset.parts !== undefined
      ? preset.parts.map(copyPart)
      : undefined;
  const next: ContextPreset = {
    name: preset.name.trim(),
    scope,
    ...(preset.mode !== undefined ? { mode: preset.mode } : {}),
    documentTitle: preset.documentTitle,
    customRoot: toWorkspaceRelative(preset.customRoot) ?? '',
    files:
      preset.mode === 'split' && parts !== undefined
        ? parts.flatMap((part) => part.files)
        : preset.files.map((file) => copyFile(file)),
    updatedAt: preset.updatedAt,
  };
  if (parts !== undefined) {
    next.parts = parts;
  }
  if (preset.targetPartMaxKB !== undefined) {
    next.targetPartMaxKB = preset.targetPartMaxKB;
  }
  if (preset.filePath !== undefined) {
    next.filePath = preset.filePath;
  }
  const preamble =
    preset.documentPreamble === undefined
      ? undefined
      : normalizeOptionalText(preset.documentPreamble);
  if (preamble !== undefined) {
    next.documentPreamble = preamble;
  }
  if (preset.taskTemplateId !== undefined && preset.taskTemplateId !== 'none') {
    next.taskTemplateId = preset.taskTemplateId;
  }
  const taskCustom =
    preset.taskCustomText === undefined
      ? undefined
      : normalizeOptionalText(preset.taskCustomText);
  if (taskCustom !== undefined) {
    next.taskCustomText = taskCustom;
  }
  const scrubReplacements = normalizeScrubReplacements(
    preset.scrubReplacements,
  );
  if (scrubReplacements !== undefined) {
    next.scrubReplacements = scrubReplacements;
  }
  if (preset.outputFormat !== undefined) {
    next.outputFormat = preset.outputFormat;
  }
  if (preset.multiRoot === true) {
    next.multiRoot = true;
  }
  if (preset.ownerAlias !== undefined && preset.ownerAlias !== '') {
    next.ownerAlias = preset.ownerAlias;
  }
  if (preset.ownerFolderKey !== undefined && preset.ownerFolderKey !== '') {
    next.ownerFolderKey = preset.ownerFolderKey;
  }
  return next;
}

function copyPart(part: PresetPart): PresetPart {
  const copy: PresetPart = {
    id: part.id.trim(),
    title: part.title,
    ...(part.pinned === true ? { pinned: true } : {}),
    files: part.files.map(copyFile),
  };
  const preamble =
    part.preamble === undefined
      ? undefined
      : normalizeOptionalText(part.preamble);
  if (preamble !== undefined) {
    copy.preamble = preamble;
  }
  return copy;
}

function copyFile(file: SavedPresetFile): SavedPresetFile {
  const copy: SavedPresetFile = {
    workspaceRelPath: file.workspaceRelPath,
    mode: file.mode,
  };
  if (file.sensitive === true) {
    copy.sensitive = true;
  }
  if (file.description !== undefined) {
    copy.description = file.description;
  }
  if (file.prependedFileText !== undefined && file.prependedFileText !== '') {
    copy.prependedFileText = file.prependedFileText;
  }
  if (file.ranges !== undefined && file.ranges.length > 0) {
    copy.ranges = file.ranges.map((range) => {
      const next: SavedPresetRange = { spec: range.spec };
      if (range.prependedText !== undefined && range.prependedText !== '') {
        next.prependedText = range.prependedText;
      }
      if (range.anchor !== undefined) {
        next.anchor = { ...range.anchor };
      }
      return next;
    });
  }
  return copy;
}

function parseSnapshotParts(value: unknown): PresetPart[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: PresetPart[] = [];
  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  for (const rawPart of value) {
    if (
      !isRecord(rawPart) ||
      typeof rawPart.id !== 'string' ||
      rawPart.id.trim() === '' ||
      typeof rawPart.title !== 'string'
    ) {
      return undefined;
    }
    if (!Array.isArray(rawPart.files)) {
      return undefined;
    }
    const id = rawPart.id.trim();
    if (seenIds.has(id)) {
      return undefined;
    }
    seenIds.add(id);
    const files: SavedPresetFile[] = [];
    for (const entry of rawPart.files) {
      const file = parseSavedFile(entry);
      if (file === undefined || seenFiles.has(file.workspaceRelPath)) {
        return undefined;
      }
      seenFiles.add(file.workspaceRelPath);
      files.push(file);
    }
    if (rawPart.pinned !== undefined && typeof rawPart.pinned !== 'boolean') {
      return undefined;
    }
    const part: PresetPart = {
      id,
      title: rawPart.title,
      ...(rawPart.pinned === true ? { pinned: true } : {}),
      files,
    };
    if (rawPart.preamble !== undefined) {
      if (typeof rawPart.preamble !== 'string') {
        return undefined;
      }
      const preamble = normalizeOptionalText(rawPart.preamble);
      if (preamble !== undefined) {
        part.preamble = preamble;
      }
    }
    parts.push(part);
  }
  return parts;
}

function parseStoredPreset(
  value: unknown,
  scope: PresetScope,
): { preset?: ContextPreset; malformed: boolean } {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    value.name.trim() === ''
  ) {
    return { malformed: true };
  }
  if (
    typeof value.documentTitle !== 'string' ||
    typeof value.customRoot !== 'string' ||
    !Array.isArray(value.files)
  ) {
    return { malformed: true };
  }
  const customRoot = toWorkspaceRelative(value.customRoot);
  if (customRoot === undefined) {
    return { malformed: true };
  }
  let malformed = false;
  let mode: PresetMode | undefined;
  if (value.mode !== undefined) {
    const parsedMode = parsePresetMode(value.mode);
    if (parsedMode === undefined) {
      malformed = true;
    } else {
      mode = parsedMode;
    }
  }

  let targetPartMaxKB: number | undefined;
  if (value.targetPartMaxKB !== undefined) {
    if (
      typeof value.targetPartMaxKB === 'number' &&
      Number.isFinite(value.targetPartMaxKB) &&
      value.targetPartMaxKB > 0
    ) {
      targetPartMaxKB = value.targetPartMaxKB;
    } else {
      malformed = true;
    }
  }

  const files: SavedPresetFile[] = [];
  const seen = new Set<string>();
  for (const entry of value.files) {
    const file = parseSavedFile(entry);
    if (file === undefined) {
      malformed = true;
      continue;
    }
    if (seen.has(file.workspaceRelPath)) {
      malformed = true;
      continue;
    }
    seen.add(file.workspaceRelPath);
    files.push(file);
  }

  let parts: PresetPart[] | undefined;
  if (mode === 'split' && value.parts !== undefined) {
    const parsedParts = parseSnapshotParts(value.parts);
    if (parsedParts === undefined) {
      malformed = true;
    } else {
      parts = parsedParts;
    }
  }

  const preset: ContextPreset = {
    name: value.name.trim(),
    scope,
    ...(mode !== undefined ? { mode } : {}),
    documentTitle: value.documentTitle,
    customRoot,
    files:
      mode === 'split' && parts !== undefined
        ? parts.flatMap((part) => part.files)
        : files,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
  };
  if (parts !== undefined) {
    preset.parts = parts;
  }
  if (targetPartMaxKB !== undefined) {
    preset.targetPartMaxKB = targetPartMaxKB;
  }
  if (value.outputFormat !== undefined) {
    const format = parseOutputFormat(value.outputFormat);
    if (format === undefined) {
      malformed = true;
    } else {
      preset.outputFormat = format;
    }
  }
  if (value.taskTemplateId !== undefined) {
    const templateId: BuiltInTaskTemplateId | undefined = parseTaskTemplateId(
      value.taskTemplateId,
    );
    if (templateId === undefined) {
      malformed = true;
    } else if (templateId !== 'none') {
      preset.taskTemplateId = templateId;
    }
  }
  if (value.taskCustomText !== undefined) {
    if (typeof value.taskCustomText !== 'string') {
      malformed = true;
    } else {
      const taskCustom = normalizeOptionalText(value.taskCustomText);
      if (taskCustom !== undefined) {
        preset.taskCustomText = taskCustom;
      }
    }
  }
  if (value.scrubReplacements !== undefined) {
    if (!isRecord(value.scrubReplacements)) {
      malformed = true;
    } else {
      const normalized = normalizeScrubReplacements(value.scrubReplacements);
      if (normalized !== undefined) {
        preset.scrubReplacements = normalized;
      }
    }
  }
  if (value.multiRoot !== undefined) {
    if (value.multiRoot !== true && value.multiRoot !== false) {
      malformed = true;
    } else if (value.multiRoot === true) {
      preset.multiRoot = true;
    }
  }
  if (typeof value.ownerAlias === 'string' && value.ownerAlias.trim() !== '') {
    preset.ownerAlias = value.ownerAlias.trim();
  }
  if (
    typeof value.ownerFolderKey === 'string' &&
    value.ownerFolderKey.trim() !== ''
  ) {
    preset.ownerFolderKey = value.ownerFolderKey.trim();
  }
  if (value.documentPreamble === undefined) {
    return { preset, malformed };
  }
  if (typeof value.documentPreamble !== 'string') {
    return { preset, malformed: true };
  }
  const preamble = normalizeOptionalText(value.documentPreamble);
  if (preamble !== undefined) {
    preset.documentPreamble = preamble;
  }
  return { preset, malformed };
}

function parseSavedFile(
  value: unknown,
  options?: { allowSensitiveFalse?: boolean },
): SavedPresetFile | undefined {
  if (
    !isRecord(value) ||
    typeof value.workspaceRelPath !== 'string' ||
    !isOutputMode(value.mode)
  ) {
    return undefined;
  }
  const workspaceRelPath = toWorkspaceRelative(value.workspaceRelPath);
  if (
    workspaceRelPath === undefined ||
    workspaceRelPath === '' ||
    isGitInternalPath(workspaceRelPath)
  ) {
    return undefined;
  }
  const file: SavedPresetFile = { workspaceRelPath, mode: value.mode };
  if (value.sensitive !== undefined) {
    if (typeof value.sensitive !== 'boolean') {
      return undefined;
    }
    if (value.sensitive) {
      file.sensitive = true;
    } else if (options?.allowSensitiveFalse === true) {
      file.sensitive = false;
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== 'string') {
      return undefined;
    }
    file.description = value.description;
  }
  if (value.prependedFileText !== undefined) {
    if (typeof value.prependedFileText !== 'string') {
      return undefined;
    }
    if (value.prependedFileText !== '') {
      file.prependedFileText = value.prependedFileText;
    }
  }
  if (value.ranges !== undefined) {
    const ranges = parseRanges(value.ranges);
    if (ranges === undefined) {
      return undefined;
    }
    if (ranges.length > 0) {
      file.ranges = ranges;
    }
  }
  return file;
}

function parseRanges(value: unknown): SavedPresetRange[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ranges: SavedPresetRange[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.spec !== 'string' ||
      entry.spec.trim() === ''
    ) {
      return undefined;
    }
    const range: SavedPresetRange = { spec: entry.spec.trim() };
    if (entry.prependedText !== undefined) {
      if (typeof entry.prependedText !== 'string') {
        return undefined;
      }
      if (entry.prependedText !== '') {
        range.prependedText = entry.prependedText;
      }
    }
    const anchor = parseRangeAnchor(entry.anchor);
    if (anchor !== undefined) {
      range.anchor = anchor;
    }
    ranges.push(range);
  }
  return ranges;
}

function parseOutputFormat(value: unknown): OutputFormat | undefined {
  return value === 'markdown' || value === 'xml' ? value : undefined;
}

function parsePresetMode(value: unknown): PresetMode | undefined {
  return value === 'standalone' || value === 'split' ? value : undefined;
}

function parseTelemetry(value: unknown): SessionTelemetry | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const totalDocBytes = value.totalDocBytes;
  const estimatedTokens = value.estimatedTokens;
  const redactedMatchCount = value.redactedMatchCount;
  if (
    !isNonNegativeFinite(totalDocBytes) ||
    !isNonNegativeFinite(estimatedTokens) ||
    !isNonNegativeFinite(redactedMatchCount) ||
    typeof value.hasSoftWarning !== 'boolean'
  ) {
    return undefined;
  }
  const telemetry: SessionTelemetry = {
    totalDocBytes,
    estimatedTokens,
    redactedMatchCount,
    hasSoftWarning: value.hasSoftWarning,
  };
  if (value.blocker !== undefined) {
    if (typeof value.blocker !== 'string') {
      return undefined;
    }
    telemetry.blocker = value.blocker;
  }
  return telemetry;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPresetScope(value: unknown): value is PresetScope {
  return value === 'local' || value === 'shared';
}
