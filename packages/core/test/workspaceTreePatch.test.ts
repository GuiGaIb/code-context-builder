import { describe, expect, it } from 'vitest';
import { applyWorkspaceTreePatch } from '../src/workspaceTreePatch';
import {
  scanWorkspace,
  createMemoryWorkspaceFs,
} from '../src/workspaceScanner';
import type { WorkspaceNode } from '../src/workspaceScanner';

const file = (workspaceRelPath: string): WorkspaceNode => ({
  name: workspaceRelPath.slice(workspaceRelPath.lastIndexOf('/') + 1),
  workspaceRelPath,
  kind: 'file',
  ignored: false,
});

describe('applyWorkspaceTreePatch', () => {
  it('deletes a file and upserts another without replacing the rest of the tree', () => {
    const tree: WorkspaceNode = {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [
        file('a.ts'),
        {
          name: 'src',
          workspaceRelPath: 'src',
          kind: 'directory',
          ignored: false,
          children: [file('src/old.ts'), file('src/keep.ts')],
        },
      ],
    };
    const next = applyWorkspaceTreePatch(tree, {
      deletedPaths: ['src/old.ts'],
      upsertedNodes: [{ parentRelDir: 'src', node: file('src/new.ts') }],
    });
    expect(next.children?.map((child) => child.name)).toEqual(['a.ts', 'src']);
    expect(
      next.children?.[1]?.children?.map((child) => child.workspaceRelPath),
    ).toEqual(['src/keep.ts', 'src/new.ts']);
    expect(tree.children?.[1]?.children?.map((child) => child.name)).toEqual([
      'old.ts',
      'keep.ts',
    ]);
  });
});

describe('scanWorkspace skipIgnoredDirectories', () => {
  it('keeps an ignored directory node and does not read inside it when nothing can re-include children', async () => {
    const fs = createMemoryWorkspaceFs({
      '.gitignore': 'node_modules/\n',
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
      'src/app.ts': 'export const app = 1;\n',
    });
    const reads: string[] = [];
    const tracking = {
      async readDirectory(path: string) {
        return fs.readDirectory(path);
      },
      async readText(path: string) {
        reads.push(path);
        return fs.readText(path);
      },
    };
    const root = await scanWorkspace(tracking, {
      skipIgnoredDirectories: true,
    });
    const modules = root.children?.find(
      (child) => child.name === 'node_modules',
    );
    expect(modules).toMatchObject({
      kind: 'directory',
      ignored: true,
      children: [],
    });
    expect(reads).toEqual(['.gitignore']);
    expect(root.children?.some((child) => child.name === 'src')).toBe(true);
  });

  it('prunes heavy ignored directories and still walks ordinary ignored folders', async () => {
    const fs = createMemoryWorkspaceFs({
      '.gitignore': 'node_modules/\ndist/\nlogs/\n',
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
      'dist/app.js': 'console.log(1);\n',
      'logs/error.log': 'boom\n',
      'src/app.ts': 'export const app = 1;\n',
    });
    const directories: string[] = [];
    const tracking = {
      async readDirectory(path: string) {
        directories.push(path);
        return fs.readDirectory(path);
      },
      async readText(path: string) {
        return fs.readText(path);
      },
    };
    const root = await scanWorkspace(tracking, {
      skipIgnoredDirectories: true,
    });
    const child = (name: string) =>
      root.children?.find((entry) => entry.name === name);
    expect(child('node_modules')).toMatchObject({
      kind: 'directory',
      ignored: true,
      children: [],
    });
    expect(child('dist')).toMatchObject({
      kind: 'directory',
      ignored: true,
      children: [],
    });
    expect(
      child('logs')?.children?.map((entry) => entry.workspaceRelPath),
    ).toEqual(['logs/error.log']);
    expect(child('logs')?.children?.[0]).toMatchObject({ ignored: true });
    expect(directories).toContain('logs');
    expect(directories).not.toContain('node_modules');
    expect(directories).not.toContain('dist');
  });
});
