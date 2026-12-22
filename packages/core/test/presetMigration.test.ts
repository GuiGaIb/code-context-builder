import { describe, expect, it } from 'vitest';
import {
  migrateLegacyJsonPresets,
  type LegacyMigrationAccess,
} from '../src/presetMigration';
import { parseYamlPreset } from '../src/yamlPreset';

function memoryMigrationAccess(
  legacyJson: string | undefined,
  initialYamlFiles: Record<string, string> = {},
): {
  access: LegacyMigrationAccess;
  yamlFiles: Map<string, string>;
  deletedLegacy: () => boolean;
} {
  let legacy = legacyJson;
  let deleted = false;
  const yamlFiles = new Map<string, string>(Object.entries(initialYamlFiles));
  return {
    yamlFiles,
    deletedLegacy: () => deleted,
    access: {
      async readLegacyJson(): Promise<string | undefined> {
        return legacy;
      },
      async listExistingYamlPaths(): Promise<readonly string[]> {
        return [...yamlFiles.keys()];
      },
      async writeYamlFile(
        workspaceRelPath: string,
        text: string,
      ): Promise<void> {
        yamlFiles.set(workspaceRelPath, text);
      },
      async deleteLegacyJson(): Promise<void> {
        legacy = undefined;
        deleted = true;
      },
    },
  };
}

describe('migrateLegacyJsonPresets', () => {
  it('returns found: false when .vscode/code-context-presets.json does not exist', async () => {
    const harness = memoryMigrationAccess(undefined);
    const result = await migrateLegacyJsonPresets(harness.access);
    expect(result).toEqual({
      found: false,
      migrated: [],
      skipped: [],
      malformed: false,
      deletedLegacy: false,
    });
    expect(harness.yamlFiles.size).toBe(0);
  });

  it('converts legacy JSON presets into slugified *.ctx.yaml files preserving anchors and notes', async () => {
    const legacy = JSON.stringify([
      {
        name: 'Auth Flow',
        scope: 'shared',
        documentTitle: 'Auth Flow',
        documentPreamble: 'Token validation and session revocation.',
        customRoot: 'apps/api',
        outputFormat: 'xml',
        updatedAt: '2026-11-20T00:00:00.000Z',
        files: [
          {
            workspaceRelPath: 'apps/api/src/auth.ts',
            mode: 'ranges',
            prependedFileText: 'Core handler',
            ranges: [
              {
                spec: 'L10:25',
                prependedText: 'Verify JWT',
                anchor: {
                  sliceHash: 'abcd1234',
                  headLine: 'export function verify() {',
                  tailLine: '}',
                  spanLength: 16,
                },
              },
            ],
          },
          {
            workspaceRelPath: 'apps/api/.env',
            mode: 'description',
            sensitive: true,
            description: 'Sensitive environment configuration omitted.',
          },
        ],
      },
    ]);

    const harness = memoryMigrationAccess(legacy);
    const result = await migrateLegacyJsonPresets(harness.access);
    expect(result).toEqual({
      found: true,
      migrated: [
        {
          name: 'Auth Flow',
          filePath: '.code-context/presets/auth-flow.ctx.yaml',
        },
      ],
      skipped: [],
      malformed: false,
      deletedLegacy: false,
    });

    const written = harness.yamlFiles.get(
      '.code-context/presets/auth-flow.ctx.yaml',
    );
    expect(written).toBeDefined();
    const parsed = parseYamlPreset(written ?? '', {
      scope: 'shared',
      filePath: '.code-context/presets/auth-flow.ctx.yaml',
    });
    expect(parsed.malformed).toBe(false);
    expect(parsed.preset).toMatchObject({
      name: 'Auth Flow',
      mode: 'standalone',
      documentTitle: 'Auth Flow',
      documentPreamble: 'Token validation and session revocation.',
      customRoot: 'apps/api',
      outputFormat: 'xml',
    });
    expect(parsed.preset?.files[0]?.ranges?.[0]?.anchor?.sliceHash).toBe(
      'abcd1234',
    );
    expect(harness.deletedLegacy()).toBe(false);
  });

  it('does not overwrite existing YAML presets and preserves legacy JSON when entries are skipped or malformed', async () => {
    const legacy = JSON.stringify([
      { name: 'Broken' },
      {
        name: 'Existing Preset',
        documentTitle: 'Old Title',
        customRoot: '',
        files: [{ workspaceRelPath: 'src/old.ts', mode: 'full' }],
      },
      {
        name: 'New Preset',
        documentTitle: 'New Title',
        customRoot: '',
        files: [{ workspaceRelPath: 'src/new.ts', mode: 'full' }],
      },
    ]);

    const existingYaml =
      'version: 1\nname: Existing Preset\nmode: standalone\ncustomRoot: ""\ndocumentTitle: Hand Edited\nfiles: []\n';
    const harness = memoryMigrationAccess(legacy, {
      '.code-context/presets/existing-preset.ctx.yaml': existingYaml,
    });

    const result = await migrateLegacyJsonPresets(harness.access, {
      deleteLegacyOnSuccess: true,
    });
    expect(result.found).toBe(true);
    expect(result.malformed).toBe(true);
    expect(result.migrated).toEqual([
      {
        name: 'New Preset',
        filePath: '.code-context/presets/new-preset.ctx.yaml',
      },
    ]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.filePath).toBe(
      '.code-context/presets/existing-preset.ctx.yaml',
    );
    expect(result.deletedLegacy).toBe(false);
    expect(
      harness.yamlFiles.get('.code-context/presets/existing-preset.ctx.yaml'),
    ).toBe(existingYaml);
    expect(harness.deletedLegacy()).toBe(false);
  });

  it('deletes legacy JSON when deleteLegacyOnSuccess is enabled and all entries migrate cleanly', async () => {
    const legacy = JSON.stringify([
      {
        name: 'Clean',
        documentTitle: 'Clean',
        customRoot: '',
        files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
      },
    ]);
    const harness = memoryMigrationAccess(legacy);
    const result = await migrateLegacyJsonPresets(harness.access, {
      targetDirectory: 'custom/presets',
      deleteLegacyOnSuccess: true,
    });
    expect(result.migrated).toEqual([
      { name: 'Clean', filePath: 'custom/presets/clean.ctx.yaml' },
    ]);
    expect(result.deletedLegacy).toBe(true);
    expect(harness.deletedLegacy()).toBe(true);
  });
});
