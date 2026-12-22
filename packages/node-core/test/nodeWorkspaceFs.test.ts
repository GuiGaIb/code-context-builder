import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanWorkspace, type WorkspaceNode } from '@ccb/core/workspaceScanner';
import {
  createNodeWorkspaceFs,
  workspaceRelativeFromAbsolute,
} from '../src/nodeWorkspaceFs';

function flatten(node: WorkspaceNode): WorkspaceNode[] {
  const nodes = [node];
  for (const child of node.children ?? []) {
    nodes.push(...flatten(child));
  }
  return nodes;
}

function nodeAt(root: WorkspaceNode, workspaceRelPath: string): WorkspaceNode {
  const found = flatten(root).find(
    (node) => node.workspaceRelPath === workspaceRelPath,
  );
  if (found === undefined) {
    throw new Error(`Missing ${workspaceRelPath}`);
  }
  return found;
}

describe('workspaceRelativeFromAbsolute', () => {
  it('strips a Windows root to a POSIX relative path and drops escapes', () => {
    expect(
      workspaceRelativeFromAbsolute('C:\\repo', 'C:\\repo\\apps\\api\\a.ts'),
    ).toBe('apps/api/a.ts');
    expect(workspaceRelativeFromAbsolute('C:\\repo\\', 'C:\\repo')).toBe('');
    expect(
      workspaceRelativeFromAbsolute('C:\\repo', 'C:\\other\\a.ts'),
    ).toBeUndefined();
    expect(
      workspaceRelativeFromAbsolute('C:\\repo', 'C:\\repo\\..\\secret'),
    ).toBeUndefined();
  });
});

describe('createNodeWorkspaceFs', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it('scans a real directory with POSIX paths and does not enter .git or symlinks', async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'ccb-scan-'));
    roots.push(rootDir);
    await mkdir(path.join(rootDir, '.git', 'objects'), { recursive: true });
    await writeFile(path.join(rootDir, '.git', 'config'), '[core]\n');
    await mkdir(path.join(rootDir, 'src'));
    await writeFile(path.join(rootDir, 'src', 'a.ts'), 'export {}\n');
    await mkdir(path.join(rootDir, 'real'));
    await writeFile(path.join(rootDir, 'real', 'secret.ts'), 'export {}\n');
    await symlink(
      path.join(rootDir, 'real'),
      path.join(rootDir, 'linked'),
      'dir',
    );

    const root = await scanWorkspace(createNodeWorkspaceFs(rootDir));
    const paths = flatten(root).map((node) => node.workspaceRelPath);

    expect(paths).toContain('src/a.ts');
    expect(paths).toContain('real/secret.ts');
    expect(paths).toContain('linked');
    expect(
      paths.some(
        (workspaceRelPath) =>
          workspaceRelPath === '.git' || workspaceRelPath.startsWith('.git/'),
      ),
    ).toBe(false);
    expect(
      paths.some((workspaceRelPath) => workspaceRelPath.startsWith('linked/')),
    ).toBe(false);
    expect(nodeAt(root, 'linked').kind).toBe('file');
    expect(nodeAt(root, 'src/a.ts').workspaceRelPath).not.toContain('\\');
  });
});
