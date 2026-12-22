import { describe, expect, it } from 'vitest';
import {
  expandSelection,
  findWorkspaceNode,
  isGitInternalPath,
} from '../src/selection';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
  type WorkspaceNode,
} from '../src/workspaceScanner';

async function fixture(): Promise<WorkspaceNode> {
  return scanWorkspace(
    createMemoryWorkspaceFs({
      '.gitignore': '*.log\n',
      'keep.ts': 'export const value = 1;\n',
      'debug.log': 'noise\n',
      'src/a.ts': 'a\n',
      'src/b.ts': 'b\n',
      'src/skip.log': 'skipped\n',
    }),
  );
}

describe('expandSelection', () => {
  it('keeps an explicit gitignored file and skips gitignored children of a folder', async () => {
    const tree = await fixture();
    expect(findWorkspaceNode(tree, 'debug.log')?.ignored).toBe(true);
    expect(expandSelection(tree, ['debug.log', 'src'], true)).toEqual([
      'debug.log',
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  it('includes gitignored children when respectGitignore is false', async () => {
    const tree = await fixture();
    expect(expandSelection(tree, ['src'], false)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/skip.log',
    ]);
  });

  it('expands the workspace root in scan order', async () => {
    const tree = await fixture();
    expect(expandSelection(tree, [''], true)).toEqual([
      '.gitignore',
      'keep.ts',
      'src/a.ts',
      'src/b.ts',
    ]);
    expect(expandSelection(tree, ['.'], false)).toEqual([
      '.gitignore',
      'debug.log',
      'keep.ts',
      'src/a.ts',
      'src/b.ts',
      'src/skip.log',
    ]);
  });

  it('normalizes dot segments and drops duplicates, missing paths, and parent escapes', async () => {
    const tree = await fixture();
    expect(
      expandSelection(
        tree,
        ['src/./a.ts', 'src/a.ts', 'missing.ts', 'foo/../keep.ts'],
        true,
      ),
    ).toEqual(['src/a.ts']);
  });

  it('drops .git internals even when a tree contains them', () => {
    const tree: WorkspaceNode = {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: '.git',
          workspaceRelPath: '.git',
          kind: 'directory',
          ignored: false,
          children: [
            {
              name: 'config',
              workspaceRelPath: '.git/config',
              kind: 'file',
              ignored: false,
            },
          ],
        },
        {
          name: 'keep.ts',
          workspaceRelPath: 'keep.ts',
          kind: 'file',
          ignored: false,
        },
      ],
    };
    expect(isGitInternalPath('src/.git/config')).toBe(true);
    expect(
      expandSelection(tree, ['.git', '.git/config', 'keep.ts'], false),
    ).toEqual(['keep.ts']);
  });
});
