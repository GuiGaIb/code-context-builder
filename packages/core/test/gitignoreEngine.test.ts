import { describe, expect, it } from 'vitest';
import { toDisplayRelPath } from '../src/treeRenderer';
import {
  createGitignoreEngine,
  createMemoryWorkspaceFs,
  filesIncludedByFolderCheck,
  isPathIgnored,
  removeWorkspaceLeaf,
  scanWorkspace,
  scanWorkspaceWithIgnore,
  type WorkspaceFs,
  type WorkspaceNode,
} from '../src/workspaceScanner';

const ACCEPTANCE_FILES: Readonly<Record<string, string | null>> = {
  '.gitignore': '*.log\n',
  'apps/api/.gitignore': '!important.log\ntemp/\n',
  'apps/api/debug.log': 'debug\n',
  'apps/api/important.log': 'keep\n',
  'apps/api/temp/a.ts': 'export {}\n',
  'apps/api/src/index.ts': 'export {}\n',
};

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

function trackingFs(files: Readonly<Record<string, string | null>>): {
  fs: WorkspaceFs;
  reads: string[];
} {
  const inner = createMemoryWorkspaceFs(files);
  const reads: string[] = [];
  return {
    reads,
    fs: {
      readDirectory: (workspaceRelDir) => inner.readDirectory(workspaceRelDir),
      readText: async (workspaceRelPath) => {
        reads.push(workspaceRelPath);
        return inner.readText(workspaceRelPath);
      },
    },
  };
}

describe('nested gitignore', () => {
  const engine = createGitignoreEngine({
    '': '*.log\n',
    'apps/api': '!important.log\ntemp/\n',
  });

  it('applies the section 13 acceptance rules on workspace-relative paths', () => {
    expect(isPathIgnored(engine, 'apps/api/debug.log')).toBe(true);
    expect(isPathIgnored(engine, 'apps/api/temp/a.ts')).toBe(true);
    expect(isPathIgnored(engine, 'apps/api/important.log')).toBe(false);
    expect(isPathIgnored(engine, 'apps/api/src/index.ts')).toBe(false);
    expect(isPathIgnored(engine, 'apps/api/temp', 'directory')).toBe(true);
  });

  it('normalizes backslashes and dot segments before matching', () => {
    expect(isPathIgnored(engine, 'apps\\api\\debug.log')).toBe(true);
    expect(isPathIgnored(engine, './apps/api/debug.log')).toBe(true);
    expect(isPathIgnored(engine, 'apps/./api/debug.log')).toBe(true);
  });

  it('drops paths that contain .. instead of resolving them', () => {
    expect(isPathIgnored(engine, 'apps/../apps/api/debug.log')).toBe(false);
    expect(isPathIgnored(engine, '../secret.log')).toBe(false);
  });

  it('matches patterns case-sensitively', () => {
    const cased = createGitignoreEngine({ '': '*.log\n' });
    expect(isPathIgnored(cased, 'debug.log')).toBe(true);
    expect(isPathIgnored(cased, 'debug.LOG')).toBe(false);
  });

  it('does not re-include a file when a parent directory is ignored', () => {
    const parent = createGitignoreEngine({
      '': 'logs/\n!logs/important.log\n',
    });
    expect(isPathIgnored(parent, 'logs', 'directory')).toBe(true);
    expect(isPathIgnored(parent, 'logs/important.log')).toBe(true);
  });

  it('lets a nested negation re-include a file when the directory itself is not ignored', () => {
    const nested = createGitignoreEngine({
      '': '*.log\n',
      apps: '!*.log\n',
    });
    expect(isPathIgnored(nested, 'apps/debug.log')).toBe(false);
    expect(isPathIgnored(nested, 'other.log')).toBe(true);
  });

  it('keeps an unscoped pattern inside the .gitignore directory', () => {
    const scoped = createGitignoreEngine({ 'apps/api': '*.tmp\n' });
    expect(isPathIgnored(scoped, 'apps/api/a.tmp')).toBe(true);
    expect(isPathIgnored(scoped, 'apps/api/sub/b.tmp')).toBe(true);
    expect(isPathIgnored(scoped, 'apps/other.tmp')).toBe(false);
    expect(isPathIgnored(scoped, 'other.tmp')).toBe(false);
  });

  it('anchors a leading slash to the .gitignore directory', () => {
    const anchored = createGitignoreEngine({ 'apps/api': '/secret.txt\n' });
    expect(isPathIgnored(anchored, 'apps/api/secret.txt')).toBe(true);
    expect(isPathIgnored(anchored, 'apps/api/sub/secret.txt')).toBe(false);
  });

  it('treats a trailing slash as directory-only', () => {
    const directories = createGitignoreEngine({ '': 'build/\n' });
    expect(isPathIgnored(directories, 'build/out.js')).toBe(true);
    expect(isPathIgnored(directories, 'build', 'directory')).toBe(true);
    expect(isPathIgnored(directories, 'build', 'file')).toBe(false);
  });

  it('lets a later rule in the same file win', () => {
    const ordered = createGitignoreEngine({
      '': '*.log\n!keep.log\nkeep.log\n',
    });
    expect(isPathIgnored(ordered, 'keep.log')).toBe(true);
    expect(isPathIgnored(ordered, 'other.log')).toBe(true);
  });

  it('ignores a nested negation inside an ignored directory', () => {
    const blocked = createGitignoreEngine({
      '': 'apps/\n',
      'apps/api': '!important.log\n',
    });
    expect(isPathIgnored(blocked, 'apps/api/important.log')).toBe(true);
    expect(isPathIgnored(blocked, 'apps', 'directory')).toBe(true);
  });

  it('evaluates ignore rules on the workspace path, not the custom-root display path', () => {
    const rooted = createGitignoreEngine({ '': '/apps/api/secret.txt\n' });
    expect(isPathIgnored(rooted, 'apps/api/secret.txt')).toBe(true);
    expect(isPathIgnored(rooted, 'secret.txt')).toBe(false);
    expect(toDisplayRelPath('apps/api/secret.txt', 'apps/api')).toBe(
      'secret.txt',
    );
  });
});

describe('scanWorkspace', () => {
  it('lists ignored files, skips .git, and reads only .gitignore text', async () => {
    const tracked = trackingFs({
      ...ACCEPTANCE_FILES,
      '.git/config': '[core]\n',
      '.git/objects/ab': 'pack\n',
      'notes/empty': null,
    });
    const root = await scanWorkspace(tracked.fs);

    expect(root.workspaceRelPath).toBe('');
    expect(root.ignored).toBe(false);
    expect(tracked.reads.sort()).toEqual(['.gitignore', 'apps/api/.gitignore']);
    expect(
      flatten(root).some(
        (node) =>
          node.workspaceRelPath === '.git' ||
          node.workspaceRelPath.startsWith('.git/'),
      ),
    ).toBe(false);
    expect(nodeAt(root, 'apps/api/debug.log').ignored).toBe(true);
    expect(nodeAt(root, 'apps/api/important.log').ignored).toBe(false);
    expect(nodeAt(root, 'apps/api/temp').ignored).toBe(true);
    expect(nodeAt(root, 'apps/api/temp/a.ts').ignored).toBe(true);
    expect(nodeAt(root, 'apps/api/src/index.ts').ignored).toBe(false);
    expect(nodeAt(root, 'notes/empty')).toMatchObject({
      kind: 'directory',
      ignored: false,
      children: [],
    });
    expect(nodeAt(root, 'apps/api/debug.log').workspaceRelPath).toBe(
      'apps/api/debug.log',
    );
  });

  it('loads nested rules from backslash fixture keys', async () => {
    const root = await scanWorkspace(
      createMemoryWorkspaceFs({
        '.gitignore': '*.log\n',
        'apps\\api\\.gitignore': '!important.log\ntemp/\n',
        'apps\\api\\debug.log': '',
        'apps\\api\\important.log': '',
      }),
    );

    expect(nodeAt(root, 'apps/api/debug.log').ignored).toBe(true);
    expect(nodeAt(root, 'apps/api/important.log').ignored).toBe(false);
  });

  it('sorts siblings case-insensitively with dotfiles first', async () => {
    const root = await scanWorkspace(
      createMemoryWorkspaceFs({
        'b.ts': '',
        'A.ts': '',
        '.env': '',
      }),
    );
    expect(root.children?.map((child) => child.name)).toEqual([
      '.env',
      'A.ts',
      'b.ts',
    ]);
  });

  it('selects non-gitignored files when a folder is checked', async () => {
    const root = await scanWorkspace(createMemoryWorkspaceFs(ACCEPTANCE_FILES));
    const api = nodeAt(root, 'apps/api');

    expect(filesIncludedByFolderCheck(api, true)).toEqual([
      'apps/api/.gitignore',
      'apps/api/important.log',
      'apps/api/src/index.ts',
    ]);
    expect(filesIncludedByFolderCheck(api, false)).toEqual([
      'apps/api/.gitignore',
      'apps/api/debug.log',
      'apps/api/important.log',
      'apps/api/src/index.ts',
      'apps/api/temp/a.ts',
    ]);
  });

  it('matches isPathIgnored across nested negations and ignored parent directories', async () => {
    const rules = {
      '': '*.log\nlogs/\n!logs/important.log\n',
      'apps/api': '!important.log\ntemp/\n',
    };
    const root = await scanWorkspace(
      createMemoryWorkspaceFs({
        '.gitignore': rules[''],
        'apps/api/.gitignore': rules['apps/api'],
        'apps/api/debug.log': 'debug\n',
        'apps/api/important.log': 'keep\n',
        'apps/api/temp/a.ts': 'export {}\n',
        'logs/app.log': 'ignored\n',
        'logs/important.log': 'still ignored\n',
        'src/index.ts': 'export {}\n',
      }),
    );
    const engine = createGitignoreEngine(rules);

    for (const node of flatten(root)) {
      if (node.workspaceRelPath === '') {
        expect(node.ignored).toBe(false);
        continue;
      }
      expect(node.ignored).toBe(
        isPathIgnored(engine, node.workspaceRelPath, node.kind),
      );
    }
    expect(nodeAt(root, 'apps/api/important.log').ignored).toBe(false);
    expect(nodeAt(root, 'logs/important.log').ignored).toBe(true);
  });
});

describe('removeWorkspaceLeaf', () => {
  const tree: WorkspaceNode = {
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
            name: 'a.ts',
            workspaceRelPath: 'src/a.ts',
            kind: 'file',
            ignored: false,
          },
          {
            name: 'b.ts',
            workspaceRelPath: 'src/b.ts',
            kind: 'file',
            ignored: true,
          },
        ],
      },
      {
        name: 'README.md',
        workspaceRelPath: 'README.md',
        kind: 'file',
        ignored: false,
      },
    ],
  };

  it('removes a file leaf and leaves sibling ignore flags alone', () => {
    const next = removeWorkspaceLeaf(tree, 'src/a.ts');
    const src = next?.children?.find(
      (child) => child.workspaceRelPath === 'src',
    );
    expect(src?.kind).toBe('directory');
    expect(src?.children?.map((child) => child.workspaceRelPath)).toEqual([
      'src/b.ts',
    ]);
    expect(src?.children?.[0]?.ignored).toBe(true);
    expect(
      next?.children?.some((child) => child.workspaceRelPath === 'README.md'),
    ).toBe(true);
  });

  it('returns undefined for a directory, a missing path, or a gitignore-style parent removal', () => {
    expect(removeWorkspaceLeaf(tree, 'src')).toBeUndefined();
    expect(removeWorkspaceLeaf(tree, 'missing.ts')).toBeUndefined();
    expect(removeWorkspaceLeaf(tree, '')).toBeUndefined();
  });
});

describe('scanWorkspaceWithIgnore', () => {
  it('survives an unreadable subdirectory and a broken gitignore file', async () => {
    const base = createMemoryWorkspaceFs({
      '.gitignore': '*.log\n',
      'ok.ts': 'export {}\n',
      'debug.log': 'secret\n',
      'locked/hidden.ts': 'nope\n',
      'nested/keep.ts': 'export {}\n',
      'nested/.gitignore': 'keep.ts\n',
    });
    const fs: WorkspaceFs = {
      async readDirectory(dir) {
        if (dir === 'locked') {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return base.readDirectory(dir);
      },
      async readText(file) {
        if (file === 'nested/.gitignore') {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return base.readText(file);
      },
    };

    const scanned = await scanWorkspaceWithIgnore(fs);
    const paths = flatten(scanned.tree).map((node) => node.workspaceRelPath);
    expect(paths).toContain('ok.ts');
    expect(paths).toContain('nested/keep.ts');
    expect(paths).toContain('locked');
    expect(paths).not.toContain('locked/hidden.ts');
    expect(nodeAt(scanned.tree, 'locked').children).toEqual([]);
    expect(isPathIgnored(scanned.gitignore, 'debug.log')).toBe(true);
    expect(isPathIgnored(scanned.gitignore, 'nested/keep.ts')).toBe(false);
    expect(await scanWorkspace(fs)).toEqual(scanned.tree);
  });
});
