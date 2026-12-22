import { describe, expect, it } from 'vitest';
import { renderTree, toDisplayRelPath, treeOrder } from '../src/treeRenderer';

describe('toDisplayRelPath', () => {
  it('projects paths under a custom root and leaves workspace-root paths unchanged', () => {
    expect(toDisplayRelPath('apps/api/src/index.ts', 'apps/api')).toBe(
      'src/index.ts',
    );
    expect(toDisplayRelPath('apps\\api\\src\\index.ts', 'apps/api')).toBe(
      'src/index.ts',
    );
    expect(toDisplayRelPath('apps/api/src/index.ts', '')).toBe(
      'apps/api/src/index.ts',
    );
    expect(toDisplayRelPath('apps/api/src/index.ts', '.')).toBe(
      'apps/api/src/index.ts',
    );
    expect(toDisplayRelPath('apps/web/a.ts', 'apps/api')).toBeUndefined();
    expect(
      toDisplayRelPath('apps/api-extra/file.ts', 'apps/api'),
    ).toBeUndefined();
    expect(toDisplayRelPath('apps/api', 'apps/api')).toBeUndefined();
  });
});

describe('renderTree', () => {
  const paths = [
    '.env.local',
    'apps/api/src/index.ts',
    'apps/web/app.tsx',
    'README.md',
  ];

  it('sorts case-insensitively with dotfiles first and omits a root dot', () => {
    expect(renderTree(paths, 'unicode')).toBe(
      [
        '.env.local',
        'apps/',
        '├── api/',
        '│   └── src/',
        `${'│'}${' '.repeat(7)}└── index.ts`,
        '└── web/',
        '    └── app.tsx',
        'README.md',
      ].join('\n'),
    );
  });

  it('uses ascii connectors without a leading root line', () => {
    expect(renderTree(paths, 'ascii')).toBe(
      [
        '.env.local',
        'apps/',
        '|-- api/',
        '|   `-- src/',
        `${'|'}${' '.repeat(7)}\`-- index.ts`,
        '`-- web/',
        '    `-- app.tsx',
        'README.md',
      ].join('\n'),
    );
  });

  it('places files and directories in one sort and keeps depth-first file order', () => {
    expect(renderTree(['src/B.ts', 'src/a.ts'], 'unicode')).toBe(
      ['src/', '├── a.ts', '└── B.ts'].join('\n'),
    );
    expect(renderTree(['README.md'], 'unicode')).toBe('README.md');
    expect(treeOrder(['z.ts', 'm/b.ts', 'a.ts'])).toEqual([
      'a.ts',
      'm/b.ts',
      'z.ts',
    ]);
  });

  it('omits unchecked paths and directories that have no checked descendants', () => {
    const tree = renderTree(['src/keep.ts'], 'unicode');
    expect(tree).toBe(['src/', '└── keep.ts'].join('\n'));
    expect(tree).not.toContain('skip.ts');
    expect(tree).not.toContain('empty');
  });
});
