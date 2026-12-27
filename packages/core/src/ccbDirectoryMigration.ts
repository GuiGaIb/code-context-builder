import {
  DEFAULT_PRESETS_DIRECTORY,
  DEFAULT_SNAPSHOTS_DIRECTORY,
  LEGACY_PRESETS_DIRECTORY,
  LEGACY_SNAPSHOTS_DIRECTORY,
} from './config';
import { fileDirname, isGitInternalPath, toWorkspaceRelative } from './paths';
import { YAML_PRESET_EXTENSION } from './yamlPreset';

const LEGACY_CODE_CONTEXT_ROOT = '.code-context';
const SNAPSHOT_EXTENSIONS = ['.md', '.markdown', '.xml'] as const;

export interface CcbDirMigrationAccess {
  /** Returns workspace-relative file paths recursively under `relDir`. */
  listFiles(relDir: string): Promise<readonly string[]>;
  exists(workspaceRelPath: string): Promise<boolean>;
  copyFile(fromRelPath: string, toRelPath: string): Promise<void>;
  deleteFile(workspaceRelPath: string): Promise<void>;
  removeEmptyDir?(relDir: string): Promise<void>;
  /** Optional short-circuit probe returning true as soon as one matching file is found under `relDir`. */
  hasMatchingFile?(
    relDir: string,
    predicate: (workspaceRelPath: string) => boolean,
  ): Promise<boolean>;
}

export interface LegacyCodeContextDetection {
  hasLegacyPresets: boolean;
  hasLegacySnapshots: boolean;
  presetCount: number;
  snapshotCount: number;
}

export interface CcbDirMovedEntry {
  from: string;
  to: string;
  kind: 'preset' | 'snapshot';
}

export interface CcbDirSkippedEntry {
  from: string;
  to: string;
  reason: string;
}

export interface CcbDirMigrationResult {
  moved: CcbDirMovedEntry[];
  skipped: CcbDirSkippedEntry[];
  removedEmptyDirs: string[];
}

export function isLegacyPresetFile(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(YAML_PRESET_EXTENSION);
}

export function isLegacySnapshotFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return SNAPSHOT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function normalizeLegacyFiles(
  rawPaths: readonly string[],
  legacyDir: string,
  predicate: (relPath: string) => boolean,
): string[] {
  const prefix = `${legacyDir}/`;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    const rel = toWorkspaceRelative(raw);
    if (
      rel === undefined ||
      !rel.startsWith(prefix) ||
      isGitInternalPath(rel) ||
      !predicate(rel) ||
      seen.has(rel)
    ) {
      continue;
    }
    seen.add(rel);
    result.push(rel);
  }
  return result;
}

/** Detect legacy `.code-context/presets/*.ctx.yaml` and `.code-context/snapshots/*.{md,markdown,xml}` artifacts. */
export async function detectLegacyCodeContextDirs(
  access: Pick<CcbDirMigrationAccess, 'listFiles'>,
): Promise<LegacyCodeContextDetection> {
  const [rawPresets, rawSnapshots] = await Promise.all([
    access.listFiles(LEGACY_PRESETS_DIRECTORY),
    access.listFiles(LEGACY_SNAPSHOTS_DIRECTORY),
  ]);
  const presetCount = normalizeLegacyFiles(
    rawPresets,
    LEGACY_PRESETS_DIRECTORY,
    isLegacyPresetFile,
  ).length;
  const snapshotCount = normalizeLegacyFiles(
    rawSnapshots,
    LEGACY_SNAPSHOTS_DIRECTORY,
    isLegacySnapshotFile,
  ).length;
  return {
    hasLegacyPresets: presetCount > 0,
    hasLegacySnapshots: snapshotCount > 0,
    presetCount,
    snapshotCount,
  };
}

/**
 * True when any legacy `.code-context` preset or snapshot artifact exists.
 * Prefers `hasMatchingFile` so callers can stop at the first hit without listing snapshots
 * after a preset match. Falls back to {@link detectLegacyCodeContextDirs} when the probe is absent.
 */
export async function hasLegacyCodeContextArtifacts(
  access: Pick<CcbDirMigrationAccess, 'listFiles' | 'hasMatchingFile'>,
): Promise<boolean> {
  if (access.hasMatchingFile !== undefined) {
    if (
      await access.hasMatchingFile(LEGACY_PRESETS_DIRECTORY, isLegacyPresetFile)
    ) {
      return true;
    }
    return access.hasMatchingFile(
      LEGACY_SNAPSHOTS_DIRECTORY,
      isLegacySnapshotFile,
    );
  }
  const detected = await detectLegacyCodeContextDirs(access);
  return detected.hasLegacyPresets || detected.hasLegacySnapshots;
}

/**
 * Move legacy `.code-context/presets/*` → `.ccb/presets/*` and
 * `.code-context/snapshots/*` → `.ccb/snapshots/*` without overwriting destination collisions.
 */
export async function migrateCodeContextToCcb(
  access: CcbDirMigrationAccess,
): Promise<CcbDirMigrationResult> {
  const moved: CcbDirMovedEntry[] = [];
  const skipped: CcbDirSkippedEntry[] = [];
  const removedEmptyDirs: string[] = [];
  const candidateEmptyDirs = new Set<string>();
  const touchedGroupDirs = new Set<string>();

  const groups: ReadonlyArray<{
    kind: 'preset' | 'snapshot';
    legacyDir: string;
    targetDir: string;
    predicate: (relPath: string) => boolean;
  }> = [
    {
      kind: 'preset',
      legacyDir: LEGACY_PRESETS_DIRECTORY,
      targetDir: DEFAULT_PRESETS_DIRECTORY,
      predicate: isLegacyPresetFile,
    },
    {
      kind: 'snapshot',
      legacyDir: LEGACY_SNAPSHOTS_DIRECTORY,
      targetDir: DEFAULT_SNAPSHOTS_DIRECTORY,
      predicate: isLegacySnapshotFile,
    },
  ];

  for (const group of groups) {
    const rawFiles = await access.listFiles(group.legacyDir);
    const files = normalizeLegacyFiles(
      rawFiles,
      group.legacyDir,
      group.predicate,
    );
    const prefix = `${group.legacyDir}/`;

    for (const from of files) {
      const relative = from.slice(prefix.length);
      const to = `${group.targetDir}/${relative}`;
      if (await access.exists(to)) {
        skipped.push({
          from,
          to,
          reason: `Skipped because ${to} already exists.`,
        });
        continue;
      }

      await access.copyFile(from, to);
      await access.deleteFile(from);
      moved.push({ from, to, kind: group.kind });
      touchedGroupDirs.add(group.legacyDir);

      // Track ancestor subdirectories under the legacy group for cleanup.
      let dir = fileDirname(from);
      while (dir !== '' && dir !== group.legacyDir && dir.startsWith(prefix)) {
        candidateEmptyDirs.add(dir);
        dir = fileDirname(dir);
      }
    }
  }

  if (access.removeEmptyDir !== undefined && moved.length > 0) {
    const sortedSubdirs = [...candidateEmptyDirs].sort(
      (left, right) => right.split('/').length - left.split('/').length,
    );
    const dirsToCheck = [
      ...sortedSubdirs,
      ...touchedGroupDirs,
      LEGACY_CODE_CONTEXT_ROOT,
    ];
    for (const dir of dirsToCheck) {
      const remaining = await access.listFiles(dir);
      if (remaining.length === 0) {
        await access.removeEmptyDir(dir);
        removedEmptyDirs.push(dir);
      }
    }
  }

  return { moved, skipped, removedEmptyDirs };
}
