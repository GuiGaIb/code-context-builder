import { describe, expect, it } from 'vitest';
import {
  YAML_PRESET_VERSION,
  parseYamlPreset,
  presetNameFromFilePath,
  presetSlug,
  serializeYamlPreset,
} from '../src/yamlPreset';
import type { ContextPreset } from '../src/protocol';

const UPDATED = '2026-11-27T08:00:00.000Z';

describe('yamlPreset codec', () => {
  it('round-trips a standalone preset with anchors, notes, and sensitive flags', () => {
    const original: ContextPreset = {
      name: 'Auth Flow',
      scope: 'shared',
      mode: 'standalone',
      documentTitle: 'Auth Flow',
      documentPreamble: 'Line 1\nLine 2',
      taskTemplateId: 'review',
      taskCustomText: 'Focus on session expiry.',
      scrubReplacements: { AcmeBank: 'ClientOrg' },
      customRoot: 'apps/api',
      outputFormat: 'markdown',
      filePath: '.code-context/presets/auth-flow.ctx.yaml',
      updatedAt: UPDATED,
      files: [
        {
          workspaceRelPath: 'apps/api/src/auth.ts',
          mode: 'ranges',
          prependedFileText: 'Primary auth entrypoint',
          ranges: [
            {
              spec: 'L10:42',
              prependedText: 'Session verification',
              anchor: {
                sliceHash: '8f3a19c2',
                headLine: 'export function verifySession() {',
                tailLine: '}',
                spanLength: 33,
              },
            },
          ],
        },
        {
          workspaceRelPath: 'apps/api/src/types.ts',
          mode: 'outline',
        },
        {
          workspaceRelPath: 'apps/api/.env',
          mode: 'description',
          sensitive: true,
          description: 'Sensitive environment configuration omitted.',
        },
      ],
    };

    const yaml = serializeYamlPreset(original);
    expect(yaml).toContain(`version: ${YAML_PRESET_VERSION}`);
    expect(yaml).toContain('path: apps/api/src/auth.ts');
    expect(yaml).toContain('note: Primary auth entrypoint');
    expect(yaml.endsWith('\n')).toBe(true);

    const parsed = parseYamlPreset(yaml, {
      scope: 'shared',
      filePath: '.code-context/presets/auth-flow.ctx.yaml',
      updatedAt: UPDATED,
    });
    expect(parsed.malformed).toBe(false);
    expect(parsed.preset).toEqual(original);
  });

  it('round-trips a split preset with multiple parts and targetPartMaxKB', () => {
    const splitPreset: ContextPreset = {
      name: 'Auth Architecture',
      scope: 'shared',
      mode: 'split',
      customRoot: '',
      outputFormat: 'xml',
      targetPartMaxKB: 190,
      documentTitle: 'Auth Architecture',
      documentPreamble: 'End-to-end authentication flow across services.',
      filePath: '.code-context/presets/auth-architecture.ctx.yaml',
      updatedAt: UPDATED,
      parts: [
        {
          id: 'schemas-and-db',
          title: 'Auth Architecture - Part 1: Schemas & Models',
          preamble: 'Database tables and token models.',
          files: [
            {
              workspaceRelPath: 'packages/db/prisma/schema.prisma',
              mode: 'ranges',
              prependedFileText: 'User and Session models',
              ranges: [
                {
                  spec: 'L42:98',
                  prependedText: 'Session revocation fields',
                  anchor: {
                    sliceHash: '12ab34cd',
                    headLine: 'model Session {',
                    tailLine: '}',
                    spanLength: 57,
                  },
                },
              ],
            },
          ],
        },
        {
          id: 'controllers-and-clients',
          title: 'Auth Architecture - Part 2: API & Consumers',
          files: [
            {
              workspaceRelPath: 'apps/api/src/auth/loginController.ts',
              mode: 'full',
            },
            {
              workspaceRelPath: 'apps/api/.env',
              mode: 'description',
              sensitive: true,
              description: 'Sensitive environment configuration omitted.',
            },
          ],
        },
      ],
      files: [
        {
          workspaceRelPath: 'packages/db/prisma/schema.prisma',
          mode: 'ranges',
          prependedFileText: 'User and Session models',
          ranges: [
            {
              spec: 'L42:98',
              prependedText: 'Session revocation fields',
              anchor: {
                sliceHash: '12ab34cd',
                headLine: 'model Session {',
                tailLine: '}',
                spanLength: 57,
              },
            },
          ],
        },
        {
          workspaceRelPath: 'apps/api/src/auth/loginController.ts',
          mode: 'full',
        },
        {
          workspaceRelPath: 'apps/api/.env',
          mode: 'description',
          sensitive: true,
          description: 'Sensitive environment configuration omitted.',
        },
      ],
    };

    const yaml = serializeYamlPreset(splitPreset);
    const parsed = parseYamlPreset(yaml, {
      scope: 'shared',
      filePath: '.code-context/presets/auth-architecture.ctx.yaml',
      updatedAt: UPDATED,
    });
    expect(parsed.malformed).toBe(false);
    expect(parsed.preset).toEqual(splitPreset);
  });

  it('handles malformed YAML and unsupported schema versions without throwing', () => {
    expect(parseYamlPreset(':\n  - [unclosed', { scope: 'shared' })).toEqual({
      malformed: true,
    });
    expect(
      parseYamlPreset('version: 2\nname: Future\nfiles: []\n', {
        scope: 'shared',
      }),
    ).toEqual({ malformed: true });
    expect(parseYamlPreset('42\n', { scope: 'shared' })).toEqual({
      malformed: true,
    });
  });

  it('rejects .. escapes and .git paths in customRoot and file entries', () => {
    const escapedRoot = [
      'version: 1',
      'name: Bad Root',
      'customRoot: ../outside',
      'files:',
      '  - path: src/app.ts',
      '    mode: full',
    ].join('\n');
    expect(parseYamlPreset(escapedRoot, { scope: 'shared' })).toEqual({
      malformed: true,
    });

    const escapedFiles = [
      'version: 1',
      'name: Mixed Entries',
      'files:',
      '  - path: ../secrets.txt',
      '    mode: full',
      '  - path: .git/config',
      '    mode: full',
      '  - path: src/valid.ts',
      '    mode: full',
    ].join('\n');
    const parsed = parseYamlPreset(escapedFiles, {
      scope: 'shared',
      updatedAt: UPDATED,
    });
    expect(parsed.malformed).toBe(true);
    expect(parsed.preset?.files).toEqual([
      { workspaceRelPath: 'src/valid.ts', mode: 'full' },
    ]);
  });

  it('enforces 1:1 file uniqueness across split parts and computes slugs cleanly', () => {
    const dupSplit = [
      'version: 1',
      'name: Dup Split',
      'mode: split',
      'parts:',
      '  - id: p1',
      '    title: Part 1',
      '    files:',
      '      - path: src/a.ts',
      '        mode: full',
      '  - id: p2',
      '    title: Part 2',
      '    files:',
      '      - path: src/a.ts',
      '        mode: full',
      '      - path: src/b.ts',
      '        mode: full',
    ].join('\n');
    const parsed = parseYamlPreset(dupSplit, { scope: 'shared' });
    expect(parsed.malformed).toBe(true);
    expect(
      parsed.preset?.parts?.[0]?.files.map((f) => f.workspaceRelPath),
    ).toEqual(['src/a.ts']);
    expect(
      parsed.preset?.parts?.[1]?.files.map((f) => f.workspaceRelPath),
    ).toEqual(['src/b.ts']);
    expect(presetSlug('  Auth Flow (v2)!  ')).toBe('auth-flow-v2');
    expect(
      presetNameFromFilePath('.code-context/presets/auth-flow.ctx.yaml'),
    ).toBe('auth-flow');
  });

  it('round-trips pinned on split parts and rejects a non-boolean pin', () => {
    const pinnedPreset: ContextPreset = {
      name: 'Pinned Split',
      scope: 'shared',
      mode: 'split',
      customRoot: '',
      documentTitle: 'Pinned Split',
      updatedAt: UPDATED,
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

    const yaml = serializeYamlPreset(pinnedPreset);
    expect(yaml).toContain('pinned: true');
    expect(yaml.split('pinned:').length - 1).toBe(1);
    const parsed = parseYamlPreset(yaml, {
      scope: 'shared',
      updatedAt: UPDATED,
    });
    expect(parsed.malformed).toBe(false);
    expect(parsed.preset?.parts?.[0]?.pinned).toBe(true);
    expect(parsed.preset?.parts?.[1]?.pinned).toBeUndefined();
    expect(parsed.preset).toEqual(pinnedPreset);

    const invalid = [
      'version: 1',
      'name: Bad Pin',
      'mode: split',
      'parts:',
      '  - id: p1',
      '    title: Part 1',
      '    pinned: "yes"',
      '    files:',
      '      - path: src/a.ts',
      '        mode: full',
    ].join('\n');
    const rejected = parseYamlPreset(invalid, {
      scope: 'shared',
      updatedAt: UPDATED,
    });
    expect(rejected.malformed).toBe(true);
    expect(rejected.preset?.parts?.[0]?.pinned).toBeUndefined();
  });

  it('round-trips multiRoot and omits it when false or unset', () => {
    const standalone: ContextPreset = {
      name: 'Cross Root',
      scope: 'shared',
      mode: 'standalone',
      documentTitle: 'Cross Root',
      customRoot: '',
      updatedAt: UPDATED,
      multiRoot: true,
      files: [
        { workspaceRelPath: 'api/src/auth.ts', mode: 'full' },
        { workspaceRelPath: 'web/src/Login.tsx', mode: 'outline' },
      ],
    };
    const standaloneYaml = serializeYamlPreset(standalone);
    expect(standaloneYaml).toContain('multiRoot: true');
    const standaloneParsed = parseYamlPreset(standaloneYaml, {
      scope: 'shared',
      updatedAt: UPDATED,
    });
    expect(standaloneParsed.malformed).toBe(false);
    expect(standaloneParsed.preset).toEqual(standalone);
    const split: ContextPreset = {
      name: 'Cross Root Split',
      scope: 'shared',
      mode: 'split',
      documentTitle: 'Cross Root Split',
      customRoot: '',
      updatedAt: UPDATED,
      multiRoot: true,
      targetPartMaxKB: 32,
      files: [
        { workspaceRelPath: 'api/src/auth.ts', mode: 'full' },
        { workspaceRelPath: 'web/src/Login.tsx', mode: 'full' },
      ],
      parts: [
        {
          id: 'api',
          title: 'API',
          files: [{ workspaceRelPath: 'api/src/auth.ts', mode: 'full' }],
        },
        {
          id: 'web',
          title: 'Web',
          files: [{ workspaceRelPath: 'web/src/Login.tsx', mode: 'full' }],
        },
      ],
    };
    const splitYaml = serializeYamlPreset(split);
    const splitParsed = parseYamlPreset(splitYaml, {
      scope: 'shared',
      updatedAt: UPDATED,
    });
    expect(splitParsed.malformed).toBe(false);
    expect(splitParsed.preset).toEqual(split);

    const portable = serializeYamlPreset({ ...standalone, multiRoot: false });
    expect(portable).not.toContain('multiRoot');
    const omitted = serializeYamlPreset({
      ...standalone,
      multiRoot: undefined,
    });
    expect(omitted).not.toContain('multiRoot');
    expect(
      parseYamlPreset('multiRoot: "yes"\nname: Bad\n', {
        scope: 'shared',
        updatedAt: UPDATED,
      }).malformed,
    ).toBe(true);
  });
});
