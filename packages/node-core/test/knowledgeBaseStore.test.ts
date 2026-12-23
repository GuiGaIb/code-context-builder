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
});
