import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { serializeKbManifest } from '@ccb/core/knowledgeBase';
import type { ContextPreset } from '@ccb/core/protocol';
import { serializeYamlPreset } from '@ccb/core/yamlPreset';

const schemaPath = fileURLToPath(
  new URL('../schemas/ctx-preset.schema.json', import.meta.url),
);
const kbSchemaPath = fileURLToPath(
  new URL('../schemas/kb-manifest.schema.json', import.meta.url),
);
const packageJsonPath = fileURLToPath(
  new URL('../package.json', import.meta.url),
);

interface JsonSchemaNode {
  type?: string;
  const?: unknown;
  minLength?: number;
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchemaNode>;
}

function validateAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
): string[] {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return ['expected object'];
    }
    const record = value as Record<string, unknown>;
    const errors: string[] = [];
    for (const key of schema.required ?? []) {
      if (!(key in record)) {
        errors.push(`missing ${key}`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (schema.properties?.[key] === undefined) {
          errors.push(`extra ${key}`);
        }
      }
    }
    for (const [key, propertySchema] of Object.entries(
      schema.properties ?? {},
    )) {
      if (key in record) {
        errors.push(
          ...validateAgainstSchema(record[key], propertySchema).map(
            (error) => `${key}: ${error}`,
          ),
        );
      }
    }
    return errors;
  }

  const errors: string[] = [];
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      errors.push('expected integer');
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') {
      errors.push('expected string');
    } else if (
      schema.minLength !== undefined &&
      value.length < schema.minLength
    ) {
      errors.push('minLength');
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    errors.push('const mismatch');
  }
  return errors;
}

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
      {
        fileMatch: 'manifest.kb.yaml',
        url: './schemas/kb-manifest.schema.json',
      },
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

describe('kb-manifest.schema.json', () => {
  const schema = JSON.parse(
    readFileSync(kbSchemaPath, 'utf8'),
  ) as JsonSchemaNode & {
    $schema: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, JsonSchemaNode>;
  };

  it('is valid JSON Schema Draft 07 covering Knowledge Base manifest properties', () => {
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['schemaVersion', 'name']);
    expect(schema.properties.schemaVersion).toMatchObject({
      type: 'integer',
      const: 1,
    });
    expect(schema.properties.name).toMatchObject({
      type: 'string',
      minLength: 1,
    });
    expect(schema.properties.description).toMatchObject({ type: 'string' });
    expect(schema.properties.targetRoot).toMatchObject({ type: 'string' });
  });

  it('accepts valid manifests, including optional targetRoot', () => {
    expect(
      validateAgainstSchema({ schemaVersion: 1, name: 'Auth & RBAC' }, schema),
    ).toEqual([]);
    expect(
      validateAgainstSchema(
        {
          schemaVersion: 1,
          name: 'Auth & RBAC',
          description: 'Authentication lifecycle and RBAC enforcement.',
          targetRoot: 'apps/api',
        },
        schema,
      ),
    ).toEqual([]);
    expect(
      validateAgainstSchema(
        { schemaVersion: 1, name: 'Root KB', targetRoot: '' },
        schema,
      ),
    ).toEqual([]);

    const serialized = parseYaml(
      serializeKbManifest({
        schemaVersion: 1,
        name: 'Auth & RBAC',
        description: 'Authentication lifecycle and RBAC enforcement.',
        targetRoot: 'apps/api',
      }),
    );
    expect(validateAgainstSchema(serialized, schema)).toEqual([]);
  });

  it('rejects invalid schemaVersion, empty names, and extra properties', () => {
    expect(
      validateAgainstSchema({ schemaVersion: 2, name: 'Auth' }, schema),
    ).toContain('schemaVersion: const mismatch');
    expect(
      validateAgainstSchema({ schemaVersion: 1, name: '' }, schema),
    ).toContain('name: minLength');
    expect(validateAgainstSchema({ name: 'Auth' }, schema)).toContain(
      'missing schemaVersion',
    );
    expect(validateAgainstSchema({ schemaVersion: 1 }, schema)).toContain(
      'missing name',
    );
    expect(
      validateAgainstSchema(
        {
          schemaVersion: 1,
          name: 'Auth',
          updatedAt: '2026-12-23T09:00:00.000Z',
        },
        schema,
      ),
    ).toContain('extra updatedAt');
  });
});
