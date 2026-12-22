import { describe, expect, it } from 'vitest';
import { matchSensitiveFile, resolveLanguage } from '../src/globResolver';
import { isPresetDirty } from '../src/presetDirty';
import {
  allocateWorkspaceRootAliases,
  prepareUnifiedSnapshotForSave,
  projectPresetToUnifiedView,
  scanCompositeTree,
  splitCompositeRelPath,
} from '../src/multiRootPaths';
import { findWorkspaceNode } from '../src/selection';
import { createMemoryWorkspaceFs } from '../src/workspaceScanner';
import type { ContextPreset, PresetSnapshot } from '../src/protocol';

describe('allocateWorkspaceRootAliases', () => {
  it('keeps distinct folder names', () => {
    expect(
      allocateWorkspaceRootAliases([
        { folderKey: '1', rawName: 'api' },
        { folderKey: '2', rawName: 'web' },
      ]).map((root) => root.alias),
    ).toEqual(['api', 'web']);
  });

  it('disambiguates duplicate and case-colliding names in folder order', () => {
    expect(
      allocateWorkspaceRootAliases([
        { folderKey: '1', rawName: 'app' },
        { folderKey: '2', rawName: 'app' },
        { folderKey: '3', rawName: 'App' },
      ]).map((root) => root.alias),
    ).toEqual(['app', 'app-2', 'App-3']);
  });

  it('sanitizes path separators and empty names into a single segment', () => {
    const aliases = allocateWorkspaceRootAliases([
      { folderKey: '1', rawName: 'my/service' },
      { folderKey: '2', rawName: '..' },
      { folderKey: '3', rawName: 'my\\service:edge' },
    ]).map((root) => root.alias);
    expect(aliases).toEqual(['my-service', 'workspace-2', 'my-service-edge']);
    for (const alias of aliases) {
      expect(alias.includes('/')).toBe(false);
      expect(alias.includes('\\')).toBe(false);
      expect(alias.includes('..')).toBe(false);
    }
  });
});

describe('splitCompositeRelPath', () => {
  const aliases = new Set(['api', 'web']);

  it('splits a composite file path', () => {
    expect(splitCompositeRelPath('api/src/index.ts', aliases)).toEqual({
      alias: 'api',
      innerRelPath: 'src/index.ts',
    });
  });

  it('rejects an unknown alias', () => {
    expect(
      splitCompositeRelPath('unknown/src/index.ts', aliases),
    ).toBeUndefined();
  });

  it('rejects parent-directory traversal', () => {
    expect(
      splitCompositeRelPath('api/../web/secret.ts', aliases),
    ).toBeUndefined();
  });
});

describe('scanCompositeTree gitignore isolation', () => {
  it('applies each folder gitignore only inside that folder', async () => {
    const { tree } = await scanCompositeTree([
      {
        alias: 'api',
        access: createMemoryWorkspaceFs({
          '.gitignore': 'generated/\n',
          'generated/client.ts': 'export {}\n',
          'src/server.ts': 'export {}\n',
        }),
      },
      {
        alias: 'web',
        access: createMemoryWorkspaceFs({
          'generated/types.ts': 'export type Id = string;\n',
          'src/App.tsx': 'export {}\n',
        }),
      },
    ]);

    expect(findWorkspaceNode(tree, 'api/generated/client.ts')?.ignored).toBe(
      true,
    );
    expect(findWorkspaceNode(tree, 'web/generated/types.ts')?.ignored).toBe(
      false,
    );
    expect(findWorkspaceNode(tree, 'api/src/server.ts')?.ignored).toBe(false);
  });
});

describe('dual-path sensitive and language globs', () => {
  it('matches a root-anchored rule against the inner path', () => {
    expect(
      matchSensitiveFile(
        'api/secrets/prod.pem',
        { 'secrets/*.pem': 'Private key omitted.' },
        'secrets/prod.pem',
      ),
    ).toBe('Private key omitted.');
  });

  it('matches a folder-prefixed rule against the composite path', () => {
    expect(
      matchSensitiveFile(
        'web/config/dev.key',
        { 'web/config/*.key': 'Key omitted.' },
        'config/dev.key',
      ),
    ).toBe('Key omitted.');
  });

  it('keeps first-match-wins across composite and inner paths', () => {
    expect(
      matchSensitiveFile(
        'api/secrets/prod.pem',
        {
          'secrets/*.pem': 'inner-wins',
          'api/secrets/*.pem': 'composite-later',
        },
        'secrets/prod.pem',
      ),
    ).toBe('inner-wins');
    expect(
      resolveLanguage(
        'web/config/dev.key',
        {
          'web/config/*.key': 'composite-wins',
          'config/*.key': 'inner-later',
        },
        'config/dev.key',
      ),
    ).toBe('composite-wins');
  });
});

describe('portable preset projection', () => {
  const aliases = new Set(['api', 'web']);

  it('prefixes a single-repo preset and stays clean for isPresetDirty', () => {
    const preset: ContextPreset = {
      name: 'Auth',
      scope: 'shared',
      documentTitle: 'Auth',
      customRoot: '',
      updatedAt: '2026-01-01T00:00:00.000Z',
      files: [{ workspaceRelPath: 'src/auth.ts', mode: 'full' }],
    };
    const projected = projectPresetToUnifiedView(preset, 'api');
    expect(projected.files[0]?.workspaceRelPath).toBe('api/src/auth.ts');
    expect(projected.multiRoot).toBeUndefined();
    const snapshot: PresetSnapshot = {
      documentTitle: projected.documentTitle,
      customRoot: projected.customRoot,
      files: projected.files,
    };
    expect(isPresetDirty(projected, snapshot)).toBe(false);
  });

  it('strips a single-root unified selection into a portable preset', () => {
    const prepared = prepareUnifiedSnapshotForSave(
      {
        documentTitle: 'Auth',
        customRoot: 'api/src',
        files: [
          { workspaceRelPath: 'api/src/auth.ts', mode: 'full' },
          { workspaceRelPath: 'api/src/db.ts', mode: 'full' },
        ],
      },
      aliases,
    );
    expect(prepared.multiRoot).toBe(false);
    expect(prepared.targetAlias).toBe('api');
    expect(prepared.normalizedSnapshot.customRoot).toBe('src');
    expect(
      prepared.normalizedSnapshot.files.map((file) => file.workspaceRelPath),
    ).toEqual(['src/auth.ts', 'src/db.ts']);
  });

  it('keeps prefixes when a selection spans two roots', () => {
    const prepared = prepareUnifiedSnapshotForSave(
      {
        documentTitle: 'Auth',
        customRoot: '',
        files: [
          { workspaceRelPath: 'api/src/auth.ts', mode: 'full' },
          { workspaceRelPath: 'web/src/Login.tsx', mode: 'full' },
        ],
      },
      aliases,
    );
    expect(prepared.multiRoot).toBe(true);
    expect(prepared.targetAlias).toBeUndefined();
    expect(
      prepared.normalizedSnapshot.files.map((file) => file.workspaceRelPath),
    ).toEqual(['api/src/auth.ts', 'web/src/Login.tsx']);
  });
});
