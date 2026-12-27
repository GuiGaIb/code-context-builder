import { describe, expect, it } from 'vitest';
import {
  detectLegacyCodeContextDirs,
  hasLegacyCodeContextArtifacts,
  migrateCodeContextToCcb,
  type CcbDirMigrationAccess,
} from '../src/ccbDirectoryMigration';

function memoryFs(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const removedDirs: string[] = [];

  const access: CcbDirMigrationAccess = {
    async listFiles(relDir: string): Promise<readonly string[]> {
      const prefix = relDir === '' ? '' : `${relDir}/`;
      return [...files.keys()].filter(
        (key) => key === relDir || key.startsWith(prefix),
      );
    },
    async exists(workspaceRelPath: string): Promise<boolean> {
      return files.has(workspaceRelPath);
    },
    async copyFile(fromRelPath: string, toRelPath: string): Promise<void> {
      const content = files.get(fromRelPath);
      if (content === undefined) {
        throw new Error(`Missing source file: ${fromRelPath}`);
      }
      files.set(toRelPath, content);
    },
    async deleteFile(workspaceRelPath: string): Promise<void> {
      files.delete(workspaceRelPath);
    },
    async removeEmptyDir(relDir: string): Promise<void> {
      const prefix = `${relDir}/`;
      const hasAny = [...files.keys()].some((key) => key.startsWith(prefix));
      if (hasAny) {
        throw new Error(`Directory not empty: ${relDir}`);
      }
      removedDirs.push(relDir);
    },
  };

  return { files, removedDirs, access };
}

describe('detectLegacyCodeContextDirs', () => {
  it('detects legacy presets and snapshots while ignoring unrelated files', async () => {
    const fs = memoryFs({
      '.code-context/presets/auth.ctx.yaml': 'version: 1\nname: Auth\n',
      '.code-context/presets/notes.txt': 'ignore me',
      '.code-context/snapshots/2026-12-01-auth.md': '# Snapshot',
      '.code-context/snapshots/2026-12-02-api/part-0-index.xml': '<context />',
      '.code-context/snapshots/2026-12-02-api/part-1.markdown': '# Part 1',
      '.ccb/presets/already-new.ctx.yaml': 'version: 1\nname: New\n',
    });

    const detected = await detectLegacyCodeContextDirs(fs.access);
    expect(detected).toEqual({
      hasLegacyPresets: true,
      hasLegacySnapshots: true,
      presetCount: 1,
      snapshotCount: 3,
    });
  });

  it('reports false when no legacy artifacts exist', async () => {
    const fs = memoryFs({
      '.ccb/presets/core.ctx.yaml': 'version: 1\nname: Core\n',
    });
    const detected = await detectLegacyCodeContextDirs(fs.access);
    expect(detected).toEqual({
      hasLegacyPresets: false,
      hasLegacySnapshots: false,
      presetCount: 0,
      snapshotCount: 0,
    });
  });
});

describe('hasLegacyCodeContextArtifacts', () => {
  it('uses hasMatchingFile and stops after the first preset match without scanning snapshots', async () => {
    const scanned: string[] = [];
    const files = [
      '.code-context/presets/auth.ctx.yaml',
      '.code-context/snapshots/2026-12-01-auth.md',
    ];
    const access: Pick<CcbDirMigrationAccess, 'listFiles' | 'hasMatchingFile'> =
      {
        async listFiles(): Promise<readonly string[]> {
          throw new Error(
            'listFiles should not run when hasMatchingFile exists',
          );
        },
        async hasMatchingFile(relDir, predicate) {
          scanned.push(relDir);
          return files.some(
            (file) =>
              (file === relDir || file.startsWith(`${relDir}/`)) &&
              predicate(file),
          );
        },
      };

    await expect(hasLegacyCodeContextArtifacts(access)).resolves.toBe(true);
    expect(scanned).toEqual(['.code-context/presets']);
  });

  it('falls back to detectLegacyCodeContextDirs when hasMatchingFile is omitted', async () => {
    const fs = memoryFs({
      '.code-context/snapshots/2026-12-01-auth.md': '# Snapshot',
    });
    await expect(hasLegacyCodeContextArtifacts(fs.access)).resolves.toBe(true);

    const empty = memoryFs({
      '.ccb/presets/core.ctx.yaml': 'version: 1\nname: Core\n',
    });
    await expect(hasLegacyCodeContextArtifacts(empty.access)).resolves.toBe(
      false,
    );
  });
});

describe('migrateCodeContextToCcb', () => {
  it('moves presets and snapshots into .ccb/ and removes empty legacy dirs', async () => {
    const fs = memoryFs({
      '.code-context/presets/auth.ctx.yaml': 'auth-yaml',
      '.code-context/snapshots/2026-12-01-auth.md': 'snap-md',
      '.code-context/snapshots/2026-12-02-split/part-1-api.xml': 'snap-xml',
    });

    const result = await migrateCodeContextToCcb(fs.access);
    expect(result.moved).toEqual([
      {
        from: '.code-context/presets/auth.ctx.yaml',
        to: '.ccb/presets/auth.ctx.yaml',
        kind: 'preset',
      },
      {
        from: '.code-context/snapshots/2026-12-01-auth.md',
        to: '.ccb/snapshots/2026-12-01-auth.md',
        kind: 'snapshot',
      },
      {
        from: '.code-context/snapshots/2026-12-02-split/part-1-api.xml',
        to: '.ccb/snapshots/2026-12-02-split/part-1-api.xml',
        kind: 'snapshot',
      },
    ]);
    expect(result.skipped).toEqual([]);
    expect(fs.files.get('.ccb/presets/auth.ctx.yaml')).toBe('auth-yaml');
    expect(fs.files.get('.ccb/snapshots/2026-12-01-auth.md')).toBe('snap-md');
    expect(fs.files.get('.ccb/snapshots/2026-12-02-split/part-1-api.xml')).toBe(
      'snap-xml',
    );
    expect(fs.files.has('.code-context/presets/auth.ctx.yaml')).toBe(false);
    expect(result.removedEmptyDirs).toEqual([
      '.code-context/snapshots/2026-12-02-split',
      '.code-context/presets',
      '.code-context/snapshots',
      '.code-context',
    ]);
    expect(fs.removedDirs).toEqual(result.removedEmptyDirs);
  });

  it('skips colliding destination files and leaves non-empty legacy dirs intact', async () => {
    const fs = memoryFs({
      '.code-context/presets/auth.ctx.yaml': 'legacy-auth',
      '.code-context/presets/new-only.ctx.yaml': 'legacy-new',
      '.ccb/presets/auth.ctx.yaml': 'existing-ccb-auth',
      '.code-context/snapshots/2026-12-01-snap.md': 'legacy-snap',
    });

    const result = await migrateCodeContextToCcb(fs.access);
    expect(result.moved).toEqual([
      {
        from: '.code-context/presets/new-only.ctx.yaml',
        to: '.ccb/presets/new-only.ctx.yaml',
        kind: 'preset',
      },
      {
        from: '.code-context/snapshots/2026-12-01-snap.md',
        to: '.ccb/snapshots/2026-12-01-snap.md',
        kind: 'snapshot',
      },
    ]);
    expect(result.skipped).toEqual([
      {
        from: '.code-context/presets/auth.ctx.yaml',
        to: '.ccb/presets/auth.ctx.yaml',
        reason: 'Skipped because .ccb/presets/auth.ctx.yaml already exists.',
      },
    ]);

    // Collision left both source and destination untouched
    expect(fs.files.get('.code-context/presets/auth.ctx.yaml')).toBe(
      'legacy-auth',
    );
    expect(fs.files.get('.ccb/presets/auth.ctx.yaml')).toBe(
      'existing-ccb-auth',
    );

    // Only emptied snapshots dir was removed; presets and root stayed
    expect(result.removedEmptyDirs).toEqual(['.code-context/snapshots']);
  });

  it('does not remove directories containing unrelated files', async () => {
    const fs = memoryFs({
      '.code-context/presets/auth.ctx.yaml': 'auth',
      '.code-context/presets/.gitkeep': '',
    });

    const result = await migrateCodeContextToCcb(fs.access);
    expect(result.moved).toHaveLength(1);
    expect(result.removedEmptyDirs).toEqual([]);
  });
});
