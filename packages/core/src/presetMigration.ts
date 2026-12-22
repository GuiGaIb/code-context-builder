import { DEFAULT_PRESETS_DIRECTORY } from './config';
import { isGitInternalPath, toWorkspaceRelative } from './paths';
import {
  YAML_PRESET_EXTENSION,
  presetSlug,
  serializeYamlPreset,
} from './yamlPreset';
import { readSharedPresetDocument } from './presetStore';

export interface LegacyMigrationAccess {
  readLegacyJson(): Promise<string | undefined>;
  listExistingYamlPaths(): Promise<readonly string[]>;
  writeYamlFile(workspaceRelPath: string, text: string): Promise<void>;
  deleteLegacyJson?(): Promise<void>;
}

export interface LegacyMigrationOptions {
  targetDirectory?: string;
  deleteLegacyOnSuccess?: boolean;
}

export interface LegacyMigrationResult {
  found: boolean;
  migrated: Array<{ name: string; filePath: string }>;
  skipped: Array<{ name: string; filePath: string; reason: string }>;
  malformed: boolean;
  deletedLegacy: boolean;
}

/**
 * Convert legacy `.vscode/code-context-presets.json` entries into individual
 * `<targetDirectory>/<slug>.ctx.yaml` files without overwriting existing YAML files.
 */
export async function migrateLegacyJsonPresets(
  access: LegacyMigrationAccess,
  options?: LegacyMigrationOptions,
): Promise<LegacyMigrationResult> {
  const rawJson = await access.readLegacyJson();
  if (rawJson === undefined) {
    return {
      found: false,
      migrated: [],
      skipped: [],
      malformed: false,
      deletedLegacy: false,
    };
  }

  const parsed = readSharedPresetDocument(rawJson);
  const targetDir = sanitizeTargetDir(options?.targetDirectory);
  const existingLower = new Set(
    (await access.listExistingYamlPaths())
      .map((entry) => toWorkspaceRelative(entry)?.toLowerCase())
      .filter((entry): entry is string => entry !== undefined && entry !== ''),
  );

  const migrated: Array<{ name: string; filePath: string }> = [];
  const skipped: Array<{ name: string; filePath: string; reason: string }> = [];

  for (const preset of parsed.presets) {
    const slug = presetSlug(preset.name);
    const filePath = `${targetDir}/${slug}${YAML_PRESET_EXTENSION}`;
    if (existingLower.has(filePath.toLowerCase())) {
      skipped.push({
        name: preset.name,
        filePath,
        reason: `Skipped because ${filePath} already exists.`,
      });
      continue;
    }

    const yamlText = serializeYamlPreset({
      ...preset,
      scope: 'shared',
      mode: preset.mode ?? 'standalone',
      filePath,
    });
    await access.writeYamlFile(filePath, yamlText);
    existingLower.add(filePath.toLowerCase());
    migrated.push({ name: preset.name, filePath });
  }

  let deletedLegacy = false;
  if (
    options?.deleteLegacyOnSuccess === true &&
    !parsed.malformed &&
    skipped.length === 0 &&
    access.deleteLegacyJson !== undefined
  ) {
    await access.deleteLegacyJson();
    deletedLegacy = true;
  }

  return {
    found: true,
    migrated,
    skipped,
    malformed: parsed.malformed,
    deletedLegacy,
  };
}

function sanitizeTargetDir(rawDir: string | undefined): string {
  if (rawDir === undefined) {
    return DEFAULT_PRESETS_DIRECTORY;
  }
  const normalized = toWorkspaceRelative(rawDir);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return DEFAULT_PRESETS_DIRECTORY;
  }
  return normalized;
}
