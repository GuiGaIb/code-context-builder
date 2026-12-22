import { describe, expect, it } from 'vitest';
import {
  computeFolderCheckStates,
  folderCheckState,
} from '../src/treeSelection';
import {
  expandAllDirectories,
  isInsideCustomRoot,
  projectVisibleRows,
  selectAllVisible,
  type VisibleTreeNode,
} from '../src/visibleTree';

const tree: VisibleTreeNode = {
  name: '',
  workspaceRelPath: '',
  kind: 'directory',
  ignored: false,
  children: [
    {
      name: 'src',
      workspaceRelPath: 'src',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'index.ts',
          workspaceRelPath: 'src/index.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'logo.png',
          workspaceRelPath: 'src/logo.png',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'vendor',
          workspaceRelPath: 'src/vendor',
          kind: 'directory',
          ignored: true,
          children: [
            {
              name: 'x.ts',
              workspaceRelPath: 'src/vendor/x.ts',
              kind: 'file',
              ignored: true,
            },
          ],
        },
        {
          name: 'lib',
          workspaceRelPath: 'src/lib',
          kind: 'directory',
          ignored: false,
          children: [
            {
              name: 'util.ts',
              workspaceRelPath: 'src/lib/util.ts',
              kind: 'file',
              ignored: false,
            },
          ],
        },
      ],
    },
    {
      name: 'node_modules',
      workspaceRelPath: 'node_modules',
      kind: 'directory',
      ignored: true,
      children: [
        {
          name: 'pkg',
          workspaceRelPath: 'node_modules/pkg',
          kind: 'directory',
          ignored: true,
          children: [
            {
              name: 'index.js',
              workspaceRelPath: 'node_modules/pkg/index.js',
              kind: 'file',
              ignored: true,
            },
          ],
        },
      ],
    },
    {
      name: 'notes.md',
      workspaceRelPath: 'notes.md',
      kind: 'file',
      ignored: false,
    },
  ],
};

describe('projectVisibleRows', () => {
  it('starts at the custom root and hides children of collapsed directories', () => {
    const rows = projectVisibleRows(tree, '', new Set(), '');
    expect(rows.map((row) => row.workspaceRelPath)).toEqual([
      'src',
      'node_modules',
      'notes.md',
    ]);
    expect(rows.every((row) => row.depth === 0)).toBe(true);
  });

  it('opens an expanded directory without opening an ignored child directory', () => {
    const rows = projectVisibleRows(tree, '', new Set(['src']), '');
    expect(rows.map((row) => row.workspaceRelPath)).toEqual([
      'src',
      'src/index.ts',
      'src/logo.png',
      'src/vendor',
      'src/lib',
      'node_modules',
      'notes.md',
    ]);
    expect(
      rows.find((row) => row.workspaceRelPath === 'src/vendor')?.expanded,
    ).toBe(false);
  });

  it('keeps search matches and opens their ancestors in the projection', () => {
    const rows = projectVisibleRows(tree, '', new Set(), 'util');
    expect(rows.map((row) => row.workspaceRelPath)).toEqual([
      'src',
      'src/lib',
      'src/lib/util.ts',
    ]);
    expect(rows.find((row) => row.workspaceRelPath === 'src')?.expanded).toBe(
      true,
    );
  });

  it('lists files under a custom root with workspace paths unchanged', () => {
    const rows = projectVisibleRows(tree, 'src', new Set(['src/lib']), '');
    expect(rows.map((row) => row.workspaceRelPath)).toEqual([
      'src/index.ts',
      'src/logo.png',
      'src/vendor',
      'src/lib',
      'src/lib/util.ts',
    ]);
    expect(isInsideCustomRoot('src/lib/util.ts', 'src')).toBe(true);
    expect(isInsideCustomRoot('notes.md', 'src')).toBe(false);
  });
});

describe('expandAllDirectories', () => {
  it('skips ignored directories and their descendants', () => {
    expect(expandAllDirectories(tree, '')).toEqual(['src', 'src/lib']);
  });
});

describe('selectAllVisible', () => {
  it('skips gitignored rows and known binary extensions', () => {
    const rows = projectVisibleRows(
      tree,
      '',
      new Set(['src', 'src/lib', 'src/vendor']),
      '',
    );
    expect(selectAllVisible(rows)).toEqual([
      'src/index.ts',
      'src/lib/util.ts',
      'notes.md',
    ]);
  });
});

describe('folderCheckState', () => {
  it('matches folderCheckState for a large ignored directory', () => {
    const children = Array.from({ length: 5000 }, (_, index) => ({
      name: `file-${index}.js`,
      workspaceRelPath: `node_modules/file-${index}.js`,
      kind: 'file' as const,
      ignored: true,
    }));
    const modules: VisibleTreeNode = {
      name: 'node_modules',
      workspaceRelPath: 'node_modules',
      kind: 'directory',
      ignored: true,
      children,
    };
    const root: VisibleTreeNode = {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [
        modules,
        {
          name: 'index.ts',
          workspaceRelPath: 'index.ts',
          kind: 'file',
          ignored: false,
        },
      ],
    };
    const inside = (workspaceRelPath: string): boolean =>
      isInsideCustomRoot(workspaceRelPath, '');
    const empty = new Set<string>();
    const one = new Set(['node_modules/file-10.js']);
    expect(
      computeFolderCheckStates(root, empty, true, inside).get('node_modules'),
    ).toBe(folderCheckState(modules, empty, true, inside));
    expect(
      computeFolderCheckStates(root, empty, true, inside).get('node_modules'),
    ).toBe('unchecked');
    expect(
      computeFolderCheckStates(root, one, true, inside).get('node_modules'),
    ).toBe(folderCheckState(modules, one, true, inside));
    expect(
      computeFolderCheckStates(root, one, true, inside).get('node_modules'),
    ).toBe('indeterminate');
  });

  it('is checked only when every candidate is selected and ignored extras are not', () => {
    const src = tree.children?.[0];
    if (src === undefined) {
      throw new Error('missing src');
    }
    const inside = (workspaceRelPath: string): boolean =>
      isInsideCustomRoot(workspaceRelPath, '');
    expect(
      folderCheckState(
        src,
        new Set(['src/index.ts', 'src/logo.png', 'src/lib/util.ts']),
        true,
        inside,
      ),
    ).toBe('checked');
    expect(folderCheckState(src, new Set(['src/index.ts']), true, inside)).toBe(
      'indeterminate',
    );
    expect(
      folderCheckState(
        src,
        new Set([
          'src/index.ts',
          'src/logo.png',
          'src/lib/util.ts',
          'src/vendor/x.ts',
        ]),
        true,
        inside,
      ),
    ).toBe('indeterminate');
    expect(folderCheckState(src, new Set(), true, inside)).toBe('unchecked');
  });

  it('matches computeFolderCheckStates for empty, partial, full, ignored, and rooted selections', () => {
    const directories: VisibleTreeNode[] = [];
    const walk = (node: VisibleTreeNode): void => {
      if (node.kind !== 'directory') {
        return;
      }
      directories.push(node);
      for (const child of node.children ?? []) {
        walk(child);
      }
    };
    walk(tree);
    const selections = [
      new Set<string>(),
      new Set(['src/index.ts']),
      new Set(['src/index.ts', 'src/logo.png', 'src/lib/util.ts', 'notes.md']),
      new Set([
        'src/index.ts',
        'src/logo.png',
        'src/lib/util.ts',
        'src/vendor/x.ts',
      ]),
    ];
    const roots = ['', 'src'];
    for (const customRoot of roots) {
      const inside = (workspaceRelPath: string): boolean =>
        isInsideCustomRoot(workspaceRelPath, customRoot);
      for (const selected of selections) {
        const states = computeFolderCheckStates(tree, selected, true, inside);
        for (const directory of directories) {
          expect(states.get(directory.workspaceRelPath) ?? 'unchecked').toBe(
            folderCheckState(directory, selected, true, inside),
          );
        }
      }
    }
  });
});
