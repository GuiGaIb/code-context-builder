import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeSourceSha256,
  createKnowledgeBaseStore,
  createNodeKbWorkspaceFs,
  matchesKbDiscoveryGlobs,
  type KbWorkspaceFs,
} from '../src/knowledgeBaseStore';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ccb-kb-store-'));
  tempDirs.push(dir);
  return dir;
}

async function writeWorkspaceFile(
  root: string,
  relPath: string,
  content: string,
): Promise<void> {
  const full = path.join(root, ...relPath.split('/'));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('knowledgeBaseStore', () => {
  it('discovers root and sub-project KBs even when .ccb is gitignored, skipping ignored dirs and symlinks', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, '.gitignore', '.ccb/\n');
    await writeWorkspaceFile(root, 'src/index.ts', 'export const root = 1;\n');
    await writeWorkspaceFile(
      root,
      'apps/app-a/src/main.ts',
      'export const appA = true;\n',
    );
    await writeWorkspaceFile(
      root,
      'node_modules/pkg/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: Ignored\n',
    );
    await writeWorkspaceFile(
      root,
      'dist/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: Ignored Dist\n',
    );
    await writeWorkspaceFile(
      root,
      '.nx/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: Ignored Nx\n',
    );

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root), {
      now: () => '2026-12-23T09:00:00.000Z',
    });

    const rootUpsert = await store.upsert({
      kbDir: '.ccb/kb/default',
      name: 'Root Architecture',
      description: 'Top-level files.',
      entries: [
        {
          workspaceRelPath: 'src/index.ts',
          description: '- **Role:** Root entrypoint.',
        },
      ],
    });
    expect(rootUpsert.anchorRoot).toBe('');
    expect(rootUpsert.writtenArtifacts).toEqual([
      '.ccb/kb/default/manifest.kb.yaml',
      '.ccb/kb/default/src/index.ts.kb.md',
    ]);
    // Standard KB dir omits targetRoot from manifest.kb.yaml
    const rootManifest = await readFile(
      path.join(root, '.ccb/kb/default/manifest.kb.yaml'),
      'utf8',
    );
    expect(rootManifest).not.toContain('targetRoot');

    const subUpsert = await store.upsert({
      kbDir: 'apps/app-a/.ccb/kb/default',
      name: 'App A',
      entries: [
        {
          workspaceRelPath: 'apps/app-a/src/main.ts',
          description: '- **Role:** App A entrypoint.',
        },
      ],
    });
    expect(subUpsert.anchorRoot).toBe('apps/app-a');
    expect(subUpsert.writtenArtifacts).toEqual([
      'apps/app-a/.ccb/kb/default/manifest.kb.yaml',
      'apps/app-a/.ccb/kb/default/src/main.ts.kb.md',
    ]);
    // Portable targetPath strips anchor root prefix
    const subEntry = await readFile(
      path.join(root, 'apps/app-a/.ccb/kb/default/src/main.ts.kb.md'),
      'utf8',
    );
    expect(subEntry).toContain('targetPath: src/main.ts');
    expect(subEntry).not.toContain('targetPath: apps/app-a/src/main.ts');

    // Create a symlinked KB dir that must be ignored
    const externalDir = await makeTempWorkspace();
    await writeWorkspaceFile(
      externalDir,
      'manifest.kb.yaml',
      'schemaVersion: 1\nname: Symlinked\n',
    );
    await symlink(externalDir, path.join(root, '.ccb/kb/symlinked'), 'dir');

    const discovered = await store.discover();
    expect(discovered.map((kb) => kb.kbDir)).toEqual([
      '.ccb/kb/default',
      'apps/app-a/.ccb/kb/default',
    ]);
    expect(discovered[0]?.slug).toBe('default');
    expect(discovered[0]?.staleCount).toBe(0);
    expect(discovered[1]?.anchorRoot).toBe('apps/app-a');
    expect(discovered[1]?.entries[0]?.workspaceRelPath).toBe(
      'apps/app-a/src/main.ts',
    );
    expect(discovered[1]?.entries[0]?.targetPath).toBe('src/main.ts');
    expect(discovered[1]?.entries[0]?.status).toBe('fresh');
  });

  it('tracks fresh, stale, and missing_target transitions with exact SHA-256 and byte counts', async () => {
    const root = await makeTempWorkspace();
    const initialContent = 'export function verify() { return true; }\n';
    await writeWorkspaceFile(root, 'src/auth.ts', initialContent);

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root), {
      now: () => '2026-12-23T10:00:00.000Z',
    });

    await store.upsert({
      kbDir: '.ccb/kb/auth',
      name: 'Auth & RBAC',
      entries: [
        {
          workspaceRelPath: 'src/auth.ts',
          description: 'Verifies caller sessions.',
        },
      ],
    });

    let kb = await store.get('.ccb/kb/auth');
    expect(kb?.entryCount).toBe(1);
    expect(kb?.staleCount).toBe(0);
    expect(kb?.missingCount).toBe(0);
    expect(kb?.entries[0]?.status).toBe('fresh');
    expect(kb?.entries[0]?.sourceBytes).toBe(
      Buffer.byteLength(initialContent, 'utf8'),
    );
    expect(kb?.entries[0]?.currentBytes).toBe(
      Buffer.byteLength(initialContent, 'utf8'),
    );

    const entryRaw = await readFile(
      path.join(root, '.ccb/kb/auth/src/auth.ts.kb.md'),
      'utf8',
    );
    expect(entryRaw).toContain(
      `sourceSha256: ${computeSourceSha256(Buffer.from(initialContent, 'utf8'))}`,
    );

    // Edit tracked source file -> stale
    const updatedContent =
      'export function verify() { return false; /* changed */ }\n';
    await writeWorkspaceFile(root, 'src/auth.ts', updatedContent);
    kb = await store.get('.ccb/kb/auth');
    expect(kb?.staleCount).toBe(1);
    expect(kb?.entries[0]?.status).toBe('stale');
    expect(kb?.entries[0]?.sourceBytes).toBe(
      Buffer.byteLength(initialContent, 'utf8'),
    );
    expect(kb?.entries[0]?.currentBytes).toBe(
      Buffer.byteLength(updatedContent, 'utf8'),
    );

    // Delete tracked source file -> missing_target
    await unlink(path.join(root, 'src/auth.ts'));
    kb = await store.get('.ccb/kb/auth');
    expect(kb?.staleCount).toBe(0);
    expect(kb?.missingCount).toBe(1);
    expect(kb?.entries[0]?.status).toBe('missing_target');
    expect(kb?.entries[0]?.currentBytes).toBeUndefined();
  });

  it('rejects files outside a sub-project anchorRoot and writes targetRoot for custom KB dirs', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, 'src/shared.ts', 'export const s = 1;\n');
    await writeWorkspaceFile(
      root,
      'apps/web/src/app.ts',
      'export const a = 1;\n',
    );

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root));

    await expect(
      store.upsert({
        kbDir: 'apps/web/.ccb/kb/default',
        name: 'Web',
        entries: [
          { workspaceRelPath: 'src/shared.ts', description: 'Outside web.' },
        ],
      }),
    ).rejects.toThrow(/outside Knowledge Base/);

    await store.upsert({
      kbDir: 'docs/kb/custom',
      name: 'Custom KB',
      entries: [
        { workspaceRelPath: 'src/shared.ts', description: 'Shared helper.' },
      ],
    });
    const customManifest = await readFile(
      path.join(root, 'docs/kb/custom/manifest.kb.yaml'),
      'utf8',
    );
    expect(customManifest).toContain('targetRoot: ""');

    const customDiscovered = await store.discover(['docs/kb/*']);
    expect(customDiscovered.map((kb) => kb.kbDir)).toEqual(['docs/kb/custom']);
    expect(customDiscovered[0]?.anchorRoot).toBe('');
  });

  it('deletes artifacts and flags malformed manifests or entries without throwing', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 1;\n');
    await writeWorkspaceFile(root, 'src/b.ts', 'export const b = 2;\n');

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root));
    await store.upsert({
      kbDir: '.ccb/kb/core',
      name: 'Core',
      entries: [
        { workspaceRelPath: 'src/a.ts', description: 'Module A' },
        { workspaceRelPath: 'src/b.ts', description: 'Module B' },
      ],
    });

    const deleted = await store.upsert({
      kbDir: '.ccb/kb/core',
      deletePaths: ['src/b.ts'],
    });
    expect(deleted.deletedArtifacts).toEqual(['.ccb/kb/core/src/b.ts.kb.md']);
    expect(deleted.knowledgeBase.entryCount).toBe(1);

    // Add a malformed entry alongside the valid entry
    await writeWorkspaceFile(
      root,
      '.ccb/kb/core/src/broken.ts.kb.md',
      'not frontmatter at all',
    );
    const reloaded = await store.get('.ccb/kb/core');
    expect(reloaded?.malformed).toBe(true);
    expect(reloaded?.entryCount).toBe(1);

    // Add a malformed manifest
    await writeWorkspaceFile(
      root,
      '.ccb/kb/bad/manifest.kb.yaml',
      'schemaVersion: 99\nname: Bad\n',
    );
    const all = await store.discover();
    const bad = all.find((kb) => kb.kbDir === '.ccb/kb/bad');
    expect(bad?.malformed).toBe(true);
  });

  it('skips heavy build/virtualenv directories during root-level discovery', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(
      root,
      '.ccb/kb/real/manifest.kb.yaml',
      'schemaVersion: 1\nname: Real\n',
    );
    await writeWorkspaceFile(
      root,
      '.venv/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: IgnoredVenv\n',
    );
    await writeWorkspaceFile(
      root,
      'target/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: IgnoredTarget\n',
    );
    await writeWorkspaceFile(
      root,
      'vendor/.ccb/kb/ignored/manifest.kb.yaml',
      'schemaVersion: 1\nname: IgnoredVendor\n',
    );

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root));
    const discovered = await store.discover();
    expect(discovered.map((kb) => kb.kbDir)).toEqual(['.ccb/kb/real']);
  });

  it('serializes concurrent upserts and skips writing paths that are also deleted', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 1;\n');
    await writeWorkspaceFile(root, 'src/b.ts', 'export const b = 2;\n');

    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root));
    const [first, second] = await Promise.all([
      store.upsert({
        kbDir: '.ccb/kb/serial',
        name: 'Serial',
        entries: [{ workspaceRelPath: 'src/a.ts', description: 'Entry A' }],
      }),
      store.upsert({
        kbDir: '.ccb/kb/serial',
        entries: [
          { workspaceRelPath: 'src/b.ts', description: 'Entry B' },
          { workspaceRelPath: 'src/a.ts', description: 'Will be deleted' },
        ],
        deletePaths: ['src/a.ts'],
      }),
    ]);

    expect(first.knowledgeBase.name).toBe('Serial');
    expect(second.writtenArtifacts).toEqual([
      '.ccb/kb/serial/manifest.kb.yaml',
      '.ccb/kb/serial/src/b.ts.kb.md',
    ]);
    expect(second.deletedArtifacts).toEqual(['.ccb/kb/serial/src/a.ts.kb.md']);
    expect(
      second.knowledgeBase.entries.map((entry) => entry.workspaceRelPath),
    ).toEqual(['src/b.ts']);
  });

  it('checks whether a kbDir matches configured discovery globs', () => {
    expect(matchesKbDiscoveryGlobs('.ccb/kb/auth')).toBe(true);
    expect(matchesKbDiscoveryGlobs('packages/api/.ccb/kb/auth')).toBe(true);
    expect(matchesKbDiscoveryGlobs('docs/kb/auth')).toBe(false);
    expect(matchesKbDiscoveryGlobs('docs/kb/auth', ['docs/kb/*'])).toBe(true);
  });

  it('B2: rejects sensitive target files like .env without reading any bytes', async () => {
    const readPaths: string[] = [];
    const fs: KbWorkspaceFs = {
      async listManifestPaths() {
        return [];
      },
      async listEntryPaths() {
        return [];
      },
      async readBytes(relPath) {
        readPaths.push(relPath);
        return undefined;
      },
      writeText() {
        return Promise.resolve();
      },
    };
    const store = createKnowledgeBaseStore(fs);
    await expect(
      store.upsert({
        kbDir: '.ccb/kb/default',
        name: 'Default',
        entries: [{ workspaceRelPath: '.env', description: 'Secrets' }],
      }),
    ).rejects.toThrow(/sensitive/i);
    expect(readPaths).not.toContain('.env');
  });

  it('B5: caches target hashes across discoveries, re-hashes only invalidated files, and skips reading >25MB targets', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 1;\n');
    await writeWorkspaceFile(root, 'src/b.ts', 'export const b = 2;\n');
    await writeWorkspaceFile(root, 'src/big.bin', 'x');

    const baseFs = createNodeKbWorkspaceFs(root);
    const readCounts = new Map<string, number>();
    const sizeOverrides = new Map<string, number>();
    const countingFs: KbWorkspaceFs = {
      listManifestPaths: (globs) => baseFs.listManifestPaths(globs),
      listEntryPaths: (dir) => baseFs.listEntryPaths(dir),
      async stat(relPath) {
        const override = sizeOverrides.get(relPath);
        if (override !== undefined) {
          return { size: override, mtimeMs: 1000 };
        }
        return baseFs.stat?.(relPath);
      },
      async readBytes(relPath) {
        readCounts.set(relPath, (readCounts.get(relPath) ?? 0) + 1);
        return baseFs.readBytes(relPath);
      },
      writeText: (relPath, content) => baseFs.writeText(relPath, content),
      deleteFile: baseFs.deleteFile,
    };

    const store = createKnowledgeBaseStore(countingFs);
    await store.upsert({
      kbDir: '.ccb/kb/one',
      name: 'One',
      entries: [
        { workspaceRelPath: 'src/a.ts', description: 'File A' },
        { workspaceRelPath: 'src/big.bin', description: 'Big file' },
      ],
    });
    await store.upsert({
      kbDir: '.ccb/kb/two',
      name: 'Two',
      entries: [{ workspaceRelPath: 'src/b.ts', description: 'File B' }],
    });

    // Simulate big.bin growing over 25 MB before discovery
    sizeOverrides.set('src/big.bin', 26 * 1024 * 1024);
    readCounts.clear();
    store.invalidate();

    const first = await store.discover();
    const kbOne = first.find((kb) => kb.kbDir === '.ccb/kb/one');
    expect(
      kbOne?.entries.find((e) => e.workspaceRelPath === 'src/big.bin')?.status,
    ).toBe('stale');
    // >25MB file was never read!
    expect(readCounts.get('src/big.bin') ?? 0).toBe(0);

    // Second discovery with no changes reads ZERO target bytes
    readCounts.clear();
    await store.discover();
    expect(readCounts.get('src/a.ts') ?? 0).toBe(0);
    expect(readCounts.get('src/b.ts') ?? 0).toBe(0);
    expect(readCounts.get('src/big.bin') ?? 0).toBe(0);

    // Saving one tracked file re-hashes only that file and reloads only its KB
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 999;\n');
    store.invalidate('src/a.ts');
    readCounts.clear();
    const afterSave = await store.discover();
    expect(readCounts.get('src/a.ts') ?? 0).toBe(0); // size changed -> stale via stat without reading!
    expect(readCounts.get('src/b.ts') ?? 0).toBe(0);
    expect(readCounts.get('.ccb/kb/two/manifest.kb.yaml') ?? 0).toBe(0);
    expect(
      afterSave
        .find((kb) => kb.kbDir === '.ccb/kb/one')
        ?.entries.find((e) => e.workspaceRelPath === 'src/a.ts')?.status,
    ).toBe('stale');

    // Same-size edit re-hashes ONLY src/a.ts and not src/b.ts
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 2;\n');
    store.invalidate('src/a.ts');
    readCounts.clear();
    await store.discover();
    expect(readCounts.get('src/a.ts')).toBe(1);
    expect(readCounts.get('src/b.ts') ?? 0).toBe(0);
  });

  it('B6: deduplicates duplicate targetPath entries, prefers kbEntryFilePath, and marks malformed', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, 'src/a.ts', 'export const a = 1;\n');
    const store = createKnowledgeBaseStore(createNodeKbWorkspaceFs(root));
    await store.upsert({
      kbDir: '.ccb/kb/dup',
      name: 'Dup',
      entries: [{ workspaceRelPath: 'src/a.ts', description: 'Canonical A' }],
    });

    // Write a stray .kb.md pointing at the same targetPath src/a.ts
    await writeWorkspaceFile(
      root,
      '.ccb/kb/dup/aaa-stray.kb.md',
      '---\nschemaVersion: 1\ntargetPath: src/a.ts\n---\n\nStray duplicate\n',
    );
    store.invalidate();

    const kb = await store.get('.ccb/kb/dup');
    expect(kb?.malformed).toBe(true);
    expect(kb?.entries).toHaveLength(1);
    expect(kb?.entries[0]?.artifactRelPath).toBe('.ccb/kb/dup/src/a.ts.kb.md');
    expect(kb?.entries[0]?.description).toBe('Canonical A');
  });

  it('coalesces concurrent discover() calls after invalidation and hashes the target once', async () => {
    const root = await makeTempWorkspace();
    const initialContent = 'export const flag = 1;\n';
    await writeWorkspaceFile(root, 'src/auth.ts', initialContent);

    const baseFs = createNodeKbWorkspaceFs(root);
    const readCounts = new Map<string, number>();
    const countingFs: KbWorkspaceFs = {
      listManifestPaths: (globs) => baseFs.listManifestPaths(globs),
      listEntryPaths: (dir) => baseFs.listEntryPaths(dir),
      stat: (relPath) => baseFs.stat?.(relPath) ?? Promise.resolve(undefined),
      async readBytes(relPath) {
        readCounts.set(relPath, (readCounts.get(relPath) ?? 0) + 1);
        return baseFs.readBytes(relPath);
      },
      writeText: (relPath, content) => baseFs.writeText(relPath, content),
      deleteFile: baseFs.deleteFile,
    };

    const store = createKnowledgeBaseStore(countingFs);
    await store.upsert({
      kbDir: '.ccb/kb/auth',
      name: 'Auth',
      entries: [
        {
          workspaceRelPath: 'src/auth.ts',
          description: 'Verifies caller sessions.',
        },
      ],
    });
    const warmed = await store.discover();
    expect(warmed[0]?.entries[0]?.status).toBe('fresh');

    const updatedContent = 'export const flag = 2;\n';
    expect(Buffer.byteLength(updatedContent, 'utf8')).toBe(
      Buffer.byteLength(initialContent, 'utf8'),
    );
    await writeWorkspaceFile(root, 'src/auth.ts', updatedContent);
    store.invalidate('src/auth.ts');
    readCounts.clear();

    const [first, second] = await Promise.all([
      store.discover(),
      store.discover(),
    ]);
    expect(
      first
        .find((kb) => kb.kbDir === '.ccb/kb/auth')
        ?.entries.find((entry) => entry.workspaceRelPath === 'src/auth.ts')
        ?.status,
    ).toBe('stale');
    expect(
      second
        .find((kb) => kb.kbDir === '.ccb/kb/auth')
        ?.entries.find((entry) => entry.workspaceRelPath === 'src/auth.ts')
        ?.status,
    ).toBe('stale');
    expect(readCounts.get('src/auth.ts')).toBe(1);
  });

  it('re-evaluates a Knowledge Base when invalidate() arrives mid-flight', async () => {
    const root = await makeTempWorkspace();
    const initialContent = 'export const flag = 1;\n';
    await writeWorkspaceFile(root, 'src/auth.ts', initialContent);

    const baseFs = createNodeKbWorkspaceFs(root);
    let releaseRead: (() => void) | undefined;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let delayReads = false;
    let gatedReads = 0;
    const delayedFs: KbWorkspaceFs = {
      listManifestPaths: (globs) => baseFs.listManifestPaths(globs),
      listEntryPaths: (dir) => baseFs.listEntryPaths(dir),
      stat: (relPath) => baseFs.stat?.(relPath) ?? Promise.resolve(undefined),
      async readBytes(relPath) {
        const bytes = await baseFs.readBytes(relPath);
        if (delayReads && relPath === 'src/auth.ts') {
          gatedReads += 1;
          if (gatedReads === 1) {
            await firstReadGate;
          }
        }
        return bytes;
      },
      writeText: (relPath, content) => baseFs.writeText(relPath, content),
      deleteFile: baseFs.deleteFile,
    };

    const store = createKnowledgeBaseStore(delayedFs);
    await store.upsert({
      kbDir: '.ccb/kb/auth',
      name: 'Auth',
      entries: [
        {
          workspaceRelPath: 'src/auth.ts',
          description: 'Verifies caller sessions.',
        },
      ],
    });
    await store.discover();

    const staleContent = 'export const flag = 2;\n';
    await writeWorkspaceFile(root, 'src/auth.ts', staleContent);
    store.invalidate('src/auth.ts');
    delayReads = true;

    const discoverPromise = store.discover();
    await viWaitFor(() => gatedReads === 1);
    await writeWorkspaceFile(root, 'src/auth.ts', initialContent);
    store.invalidate('src/auth.ts');
    releaseRead?.();

    const discovered = await discoverPromise;
    expect(
      discovered
        .find((kb) => kb.kbDir === '.ccb/kb/auth')
        ?.entries.find((entry) => entry.workspaceRelPath === 'src/auth.ts')
        ?.status,
    ).toBe('fresh');
    expect(gatedReads).toBeGreaterThanOrEqual(2);
  });

  it('never reads or hashes a sensitive target that already has a .kb.md artifact', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(root, '.env.production', 'SECRET=1\n');
    await writeWorkspaceFile(
      root,
      '.ccb/kb/secrets/manifest.kb.yaml',
      'schemaVersion: 1\nname: Secrets\n',
    );
    await writeWorkspaceFile(
      root,
      '.ccb/kb/secrets/.env.production.kb.md',
      '---\nschemaVersion: 1\ntargetPath: .env.production\n---\n\nMust not hash.\n',
    );

    const baseFs = createNodeKbWorkspaceFs(root);
    const readPaths: string[] = [];
    const countingFs: KbWorkspaceFs = {
      listManifestPaths: (globs) => baseFs.listManifestPaths(globs),
      listEntryPaths: (dir) => baseFs.listEntryPaths(dir),
      stat: (relPath) => baseFs.stat?.(relPath) ?? Promise.resolve(undefined),
      async readBytes(relPath) {
        readPaths.push(relPath);
        return baseFs.readBytes(relPath);
      },
      writeText: (relPath, content) => baseFs.writeText(relPath, content),
      deleteFile: baseFs.deleteFile,
    };

    const store = createKnowledgeBaseStore(countingFs);
    const discovered = await store.discover();
    const entry = discovered[0]?.entries.find(
      (item) => item.workspaceRelPath === '.env.production',
    );
    expect(entry?.status).toBe('stale');
    expect(readPaths).not.toContain('.env.production');
  });

  it('discovers nested KBs and deep entries while pruning skip dirs and .ccb/snapshots', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(
      root,
      'apps/api/.ccb/kb/auth/manifest.kb.yaml',
      'schemaVersion: 1\nname: Auth\n',
    );
    await writeWorkspaceFile(
      root,
      'apps/api/.ccb/kb/auth/src/a/b/c/service.ts.kb.md',
      '---\nschemaVersion: 1\ntargetPath: src/a/b/c/service.ts\n---\n\n- **Role:** Nested service.\n',
    );
    await writeWorkspaceFile(
      root,
      '.nx/cache/.ccb/kb/hidden/manifest.kb.yaml',
      'schemaVersion: 1\nname: Hidden Nx\n',
    );
    await writeWorkspaceFile(
      root,
      'out-tsc/.ccb/kb/hidden/manifest.kb.yaml',
      'schemaVersion: 1\nname: Hidden Out Tsc\n',
    );
    await writeWorkspaceFile(
      root,
      '.ccb/snapshots/history/.ccb/kb/hidden/manifest.kb.yaml',
      'schemaVersion: 1\nname: Hidden Snapshot\n',
    );
    await writeWorkspaceFile(
      root,
      '.ccb/presets/decoy/.ccb/kb/hidden/manifest.kb.yaml',
      'schemaVersion: 1\nname: Hidden Preset\n',
    );
    await writeWorkspaceFile(
      root,
      'apps/api/.ccb/kb/auth/.nx/ignored.ts.kb.md',
      '---\nschemaVersion: 1\ntargetPath: ignored.ts\n---\n\n- **Role:** Skip.\n',
    );

    const fs = createNodeKbWorkspaceFs(root);
    await expect(
      fs.listManifestPaths(['.ccb/kb/*', '**/.ccb/kb/*']),
    ).resolves.toEqual(['apps/api/.ccb/kb/auth/manifest.kb.yaml']);
    await expect(fs.listEntryPaths('apps/api/.ccb/kb/auth')).resolves.toEqual([
      'apps/api/.ccb/kb/auth/src/a/b/c/service.ts.kb.md',
    ]);
  });

  it('walks .ccb/snapshots when a custom KB glob explicitly targets that directory', async () => {
    const root = await makeTempWorkspace();
    await writeWorkspaceFile(
      root,
      '.ccb/snapshots/custom/manifest.kb.yaml',
      'schemaVersion: 1\nname: Snapshot Kb\n',
    );
    const fs = createNodeKbWorkspaceFs(root);
    await expect(fs.listManifestPaths(['.ccb/snapshots/*'])).resolves.toEqual([
      '.ccb/snapshots/custom/manifest.kb.yaml',
    ]);
  });
});

async function viWaitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
