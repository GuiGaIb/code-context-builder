import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ContextPreset } from '@ccb/core/protocol';
import { serializeYamlPreset } from '@ccb/core/yamlPreset';

const schemaPath = fileURLToPath(
  new URL('../schemas/ctx-preset.schema.json', import.meta.url),
);
const packageJsonPath = fileURLToPath(
  new URL('../package.json', import.meta.url),
);

describe('ctx-preset.schema.json', () => {
  it('is valid JSON Schema Draft 07 covering preset properties and modes', () => {
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      $schema: string;
      properties: Record<string, unknown>;
      $defs: {
        outputMode: { enum: string[] };
        fileEntry: { properties: Record<string, unknown> };
        rangeEntry: { properties: Record<string, unknown> };
        partEntry: { properties: Record<string, unknown> };
      };
    };

    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.properties.version).toMatchObject({ const: 1 });
    expect(schema.properties.mode).toMatchObject({
      enum: ['standalone', 'split'],
    });
    expect(schema.properties.outputFormat).toMatchObject({
      enum: ['markdown', 'xml'],
    });
    expect(schema.properties.taskTemplateId).toMatchObject({
      enum: [
        'none',
        'review',
        'explain-bug',
        'write-tests',
        'refactor',
        'architecture',
        'custom',
      ],
    });
    expect(schema.properties.taskCustomText).toBeDefined();
    expect(schema.properties.scrubReplacements).toBeDefined();
    expect(schema.properties.multiRoot).toMatchObject({ type: 'boolean' });
    expect(schema.$defs.outputMode.enum).toEqual([
      'full',
      'ranges',
      'outline',
      'diff',
      'description',
    ]);
    expect(schema.$defs.fileEntry.properties.ranges).toBeDefined();
    expect(schema.$defs.rangeEntry.properties.anchor).toBeDefined();
    expect(schema.$defs.partEntry.properties.files).toBeDefined();
    expect(schema.$defs.partEntry.properties.pinned).toMatchObject({
      type: 'boolean',
    });
    expect(schema.$defs.partEntry).toMatchObject({
      additionalProperties: false,
    });
  });

  it('is wired into package.json contributes.yamlValidation for *.ctx.yaml', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      contributes: { yamlValidation?: { fileMatch: string; url: string }[] };
    };
    expect(pkg.contributes.yamlValidation).toEqual([
      { fileMatch: '*.ctx.yaml', url: './schemas/ctx-preset.schema.json' },
    ]);
  });

  it('accepts every key of a serialized pinned preset and declares multiRoot as a boolean', () => {
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
      $defs: {
        partEntry: {
          properties: Record<string, unknown>;
          additionalProperties: boolean;
        };
      };
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.multiRoot).toMatchObject({ type: 'boolean' });

    const pinnedPreset: ContextPreset = {
      name: 'Pinned Split',
      scope: 'shared',
      mode: 'split',
      customRoot: '',
      documentTitle: 'Pinned Split',
      updatedAt: '2026-01-01T00:00:00.000Z',
      parts: [
        {
          id: 'core',
          title: 'Core',
          pinned: true,
          files: [{ workspaceRelPath: 'src/core/a.ts', mode: 'full' }],
        },
        {
          id: 'host',
          title: 'Host',
          files: [{ workspaceRelPath: 'src/host/b.ts', mode: 'full' }],
        },
      ],
      files: [
        { workspaceRelPath: 'src/core/a.ts', mode: 'full' },
        { workspaceRelPath: 'src/host/b.ts', mode: 'full' },
      ],
    };
    const document = parseYaml(serializeYamlPreset(pinnedPreset)) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(document)) {
      expect(schema.properties).toHaveProperty(key);
    }
    const parts = document.parts as Record<string, unknown>[];
    expect(parts[0]?.pinned).toBe(true);
    expect(parts[1]?.pinned).toBeUndefined();
    for (const part of parts) {
      for (const key of Object.keys(part)) {
        expect(schema.$defs.partEntry.properties).toHaveProperty(key);
      }
      expect(schema.$defs.partEntry.additionalProperties).toBe(false);
    }
  });
});
