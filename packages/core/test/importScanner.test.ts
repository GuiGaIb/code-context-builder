import { describe, expect, it } from 'vitest';
import {
  extractModuleSpecifiers,
  mergeRelatedCandidates,
  scanImports,
  scanRelativeImports,
} from '../src/importScanner';
import {
  collectIndexableSourceFiles,
  findReverseImporters,
  invalidateRelatedFilesCache,
  MAX_INDEXED_FILE_BYTES,
  MAX_INDEXED_SOURCE_FILES,
} from '../src/reverseImportIndex';
import { parseTsconfigAliases } from '../src/tsconfigAliases';
import type { WorkspaceNode } from '../src/workspaceScanner';

const TREE: WorkspaceNode = {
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
          name: 'app.ts',
          workspaceRelPath: 'src/app.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'auth.ts',
          workspaceRelPath: 'src/auth.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'types.tsx',
          workspaceRelPath: 'src/types.tsx',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'utils',
          workspaceRelPath: 'src/utils',
          kind: 'directory',
          ignored: false,
          children: [
            {
              name: 'index.ts',
              workspaceRelPath: 'src/utils/index.ts',
              kind: 'file',
              ignored: false,
            },
            {
              name: 'crypto.ts',
              workspaceRelPath: 'src/utils/crypto.ts',
              kind: 'file',
              ignored: false,
            },
          ],
        },
      ],
    },
    {
      name: 'py',
      workspaceRelPath: 'py',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'main.py',
          workspaceRelPath: 'py/main.py',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'helpers.py',
          workspaceRelPath: 'py/helpers.py',
          kind: 'file',
          ignored: false,
        },
      ],
    },
  ],
};

describe('scanRelativeImports & mergeRelatedCandidates', () => {
  it('resolves relative TS/JS imports, .js -> .ts/.tsx ESM specifiers, and directory indexes', () => {
    const code = `
      import { login } from './auth';
      import type { Props } from './types.js';
      import { hash } from './utils';
      const mod = require('./utils/crypto');
      import React from 'react';
    `;
    expect(scanRelativeImports(TREE, 'src/app.ts', code)).toEqual([
      'src/auth.ts',
      'src/types.tsx',
      'src/utils/index.ts',
      'src/utils/crypto.ts',
    ]);
  });

  it('resolves Python relative dot imports', () => {
    const py = 'from .helpers import verify\n';
    expect(scanRelativeImports(TREE, 'py/main.py', py)).toEqual([
      'py/helpers.py',
    ]);
  });

  it('deduplicates, prioritizes imports over references, and enforces customRoot', () => {
    const merged = mergeRelatedCandidates(
      TREE,
      'src/app.ts',
      [
        { workspaceRelPath: 'src/app.ts', relationship: 'reference' },
        { workspaceRelPath: 'src/auth.ts', relationship: 'reference' },
        { workspaceRelPath: 'src/auth.ts', relationship: 'imports' },
        { workspaceRelPath: 'py/main.py', relationship: 'definition' },
        { workspaceRelPath: 'src/utils/crypto.ts', relationship: 'definition' },
        { workspaceRelPath: 'src/does-not-exist.ts', relationship: 'imports' },
      ],
      'src',
    );
    expect(merged).toEqual([
      { workspaceRelPath: 'src/auth.ts', relationship: 'imports' },
      { workspaceRelPath: 'src/utils/crypto.ts', relationship: 'definition' },
    ]);
  });

  it('finishes a large export-only file without matching a later from-string', () => {
    const lines = Array.from(
      { length: 5000 },
      (_, index) => `export const value${index} = ${index};`,
    );
    lines.push(`const decoy = "from './fake'";`);
    lines.push("import { a,\n b } from './real';");
    lines.push("import './setup';");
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
              name: 'app.ts',
              workspaceRelPath: 'src/app.ts',
              kind: 'file',
              ignored: false,
            },
            {
              name: 'real.ts',
              workspaceRelPath: 'src/real.ts',
              kind: 'file',
              ignored: false,
            },
            {
              name: 'setup.ts',
              workspaceRelPath: 'src/setup.ts',
              kind: 'file',
              ignored: false,
            },
            {
              name: 'fake.ts',
              workspaceRelPath: 'src/fake.ts',
              kind: 'file',
              ignored: false,
            },
          ],
        },
      ],
    };
    const started = Date.now();
    const found = scanRelativeImports(tree, 'src/app.ts', lines.join('\n'));
    expect(Date.now() - started).toBeLessThan(50);
    expect(found).toEqual(['src/setup.ts', 'src/real.ts']);
  });
});

describe('extractModuleSpecifiers', () => {
  it('records multi-line import positions and skips comments and decoy from-strings', () => {
    const text = [
      'import type {',
      '  Foo,',
      '  Bar,',
      "} from '@/core/types';",
      'export {',
      '  baz,',
      "} from '../shared/baz.js';",
      "const lazy = () => import('./lazyWidget');",
      "const from = 'oops';",
      'const x = 1; const from = "oops2";',
      "// import x from './dead'",
      "/* import y from './dead2' */",
      '/*',
      "import z from './dead3';",
      '*/',
      '',
    ].join('\n');
    const specs = extractModuleSpecifiers(text);
    expect(specs.map((spec) => spec.specifier)).toEqual([
      '@/core/types',
      '../shared/baz.js',
      './lazyWidget',
    ]);
    const lines = text.split('\n');
    expect(specs.map((spec) => spec.line)).toEqual([3, 6, 7]);
    for (const spec of specs) {
      const line = lines[spec.line] ?? '';
      expect(
        line.slice(spec.character, spec.character + spec.specifier.length),
      ).toBe(spec.specifier);
      expect(line[spec.character - 1]).toMatch(/['"]/);
    }
  });

  it('does not let a quote inside a regex literal hide or invent later imports', () => {
    const text = [
      "const re = /can't/;",
      'const quoted = /["\']/g;',
      "const embedded = /import\\('\\.\\/fake'\\)/;",
      "// import x from './dead'",
      "import { real } from './real';",
      "const dyn = import('./dynamic');",
      "const req = require('./required');",
      'const width = size / 2;',
    ].join('\n');
    expect(extractModuleSpecifiers(text).map((spec) => spec.specifier)).toEqual(
      ['./real', './dynamic', './required'],
    );
  });

  it('does not treat division after postfix ++, --, or non-null ! as a regex', () => {
    const text = [
      "const re = /can't/; import { real } from './real';",
      "const negated = !/can't/; const dyn = import('./dynamic');",
      "const bumped = count++ / arr[1 / 2] + import('./bumped');",
      "const dropped = count-- / arr[1 / 2] + import('./dropped');",
      "const asserted = obj.prop! / arr[1 / 2] + import('./asserted');",
      "const grouped = (obj.prop)! / arr[1 / 2] + import('./grouped');",
      "const added = count + /can't/ + import('./added');",
    ].join('\n');
    expect(extractModuleSpecifiers(text).map((spec) => spec.specifier)).toEqual(
      [
        './real',
        './dynamic',
        './bumped',
        './dropped',
        './asserted',
        './grouped',
        './added',
      ],
    );
  });

  it('keeps JS/TS imports on ES2022 private field lines after a shebang', () => {
    const text = [
      '#! /usr/bin/env node',
      'class Loader {',
      "  #load = () => import('./lazy');",
      "  #req = require('./dep');",
      '}',
    ].join('\n');
    expect(extractModuleSpecifiers(text).map((spec) => spec.specifier)).toEqual(
      ['./lazy', './dep'],
    );
    const tree = treeFromFiles(['src/loader.ts', 'src/lazy.ts', 'src/dep.ts']);
    expect(
      scanImports(tree, 'src/loader.ts', text).map(
        (hit) => hit.workspaceRelPath,
      ),
    ).toEqual(['src/lazy.ts', 'src/dep.ts']);
  });
});

describe('scanImports aliases', () => {
  it('resolves tsconfig path aliases, including directory index files', () => {
    const tree = treeFromFiles([
      'src/app.ts',
      'src/core/types.ts',
      'src/components/index.tsx',
    ]);
    const rules = parseTsconfigAliases(`{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@/*": ["src/*"] }
      }
    }`);
    const code = [
      'import type {',
      '  Foo,',
      "} from '@/core/types';",
      "import { Widget } from '@/components';",
      '',
    ].join('\n');
    expect(
      scanImports(tree, 'src/app.ts', code, rules).map(
        (hit) => hit.workspaceRelPath,
      ),
    ).toEqual(['src/core/types.ts', 'src/components/index.tsx']);
  });
});

describe('findReverseImporters', () => {
  it('finds multi-line alias importers and rewrites one file after cache invalidation', async () => {
    const tree = treeFromFiles([
      'src/a.ts',
      'src/c.ts',
      'src/lib/util.ts',
      'src/lib/b.ts',
    ]);
    const texts = new Map<string, string>([
      ['src/a.ts', "import {\n  util,\n} from '@/lib/util';\n"],
      ['src/lib/b.ts', "export * from './util';\n"],
      ['src/c.ts', 'export const c = 1;\n'],
      ['src/lib/util.ts', 'export const util = 1;\n'],
    ]);
    const rules = parseTsconfigAliases(`{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@/*": ["src/*"] }
      }
    }`);
    const key = 'reverse-alias';
    invalidateRelatedFilesCache(key);
    let reads = 0;
    const source = {
      tree,
      async readText(relPath: string): Promise<string | undefined> {
        reads += 1;
        return texts.get(relPath);
      },
      aliasRulesForFile: () => rules,
    };
    const first = await findReverseImporters(
      key,
      source,
      'src/lib/util.ts',
      1_000,
    );
    expect(first).toEqual([
      { workspaceRelPath: 'src/a.ts', relationship: 'imported-by' },
      { workspaceRelPath: 'src/lib/b.ts', relationship: 'imported-by' },
    ]);
    const afterBuild = reads;
    texts.set('src/a.ts', 'export const a = 1;\n');
    invalidateRelatedFilesCache(key, 'src/a.ts');
    const second = await findReverseImporters(
      key,
      source,
      'src/lib/util.ts',
      2_000,
    );
    expect(second).toEqual([
      { workspaceRelPath: 'src/lib/b.ts', relationship: 'imported-by' },
    ]);
    expect(reads).toBe(afterBuild + 1);

    texts.set('src/lib/b.ts', 'export const b = 1;\n');
    const stale = await findReverseImporters(
      key,
      source,
      'src/lib/util.ts',
      2_000 + 10_000,
    );
    expect(stale).toEqual([
      { workspaceRelPath: 'src/lib/b.ts', relationship: 'imported-by' },
    ]);
    const fresh = await findReverseImporters(
      key,
      source,
      'src/lib/util.ts',
      2_000 + 15_000,
    );
    expect(fresh).toEqual([]);
  });

  it('skips files over the byte cap and files past the index count cap', async () => {
    const paths = ['src/small.ts', 'src/util.ts', 'src/big.ts'];
    const tree = treeFromFiles(paths);
    const texts = new Map<string, string>([
      ['src/small.ts', "import { util } from './util';\n"],
      ['src/util.ts', 'export const util = 1;\n'],
      ['src/big.ts', "import { util } from './util';\n"],
    ]);
    const key = 'reverse-size';
    invalidateRelatedFilesCache(key);
    const sized = await findReverseImporters(
      key,
      {
        tree,
        async readText(relPath: string): Promise<string | undefined> {
          if (relPath === 'src/big.ts') {
            throw new Error('oversized file was read');
          }
          return texts.get(relPath);
        },
        async fileByteLength(relPath: string): Promise<number> {
          return relPath === 'src/big.ts' ? MAX_INDEXED_FILE_BYTES + 1 : 32;
        },
      },
      'src/util.ts',
      5_000,
    );
    expect(sized.map((hit) => hit.workspaceRelPath)).toEqual(['src/small.ts']);

    const fillerCount = MAX_INDEXED_SOURCE_FILES - 2;
    const cappedPaths = ['src/in.ts', 'src/util.ts'];
    for (let index = 0; index < fillerCount; index += 1) {
      cappedPaths.push(`src/f${index}.ts`);
    }
    cappedPaths.push('src/out.ts');
    const cappedTree = treeFromFiles(cappedPaths);
    const capKey = 'reverse-count';
    invalidateRelatedFilesCache(capKey);
    const capped = await findReverseImporters(
      capKey,
      {
        tree: cappedTree,
        async readText(relPath: string): Promise<string | undefined> {
          if (relPath === 'src/out.ts') {
            throw new Error('file past the index cap was read');
          }
          if (relPath === 'src/in.ts') {
            return "import { util } from './util';\n";
          }
          return '';
        },
      },
      'src/util.ts',
      9_000,
    );
    expect(cappedPaths).toHaveLength(MAX_INDEXED_SOURCE_FILES + 1);
    expect(capped).toEqual([
      { workspaceRelPath: 'src/in.ts', relationship: 'imported-by' },
    ]);
  });

  it('indexes late source roots instead of filling the cap from an early alphabetical directory', () => {
    const paths: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      paths.push(`aaa/file-${index}.ts`);
    }
    paths.push('src/lib.ts', 'webview-ui/app.tsx', 'zzz/other.ts');
    const indexed = collectIndexableSourceFiles(treeFromFiles(paths), 4);
    expect(indexed).toContain('src/lib.ts');
    expect(indexed).toContain('webview-ui/app.tsx');
    expect(indexed).toHaveLength(4);
    expect(
      indexed.filter((path) => path.startsWith('aaa/')).length,
    ).toBeLessThan(8);
  });
});

function treeFromFiles(paths: readonly string[]): WorkspaceNode {
  const root: WorkspaceNode = {
    name: '',
    workspaceRelPath: '',
    kind: 'directory',
    ignored: false,
    children: [],
  };
  for (const relPath of paths) {
    const parts = relPath.split('/');
    let directory = root;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const isFile = index === parts.length - 1;
      const workspaceRelPath = parts.slice(0, index + 1).join('/');
      const children = directory.children ?? [];
      directory.children = children;
      let child = children.find((entry) => entry.name === part);
      if (child === undefined) {
        child = {
          name: part,
          workspaceRelPath,
          kind: isFile ? 'file' : 'directory',
          ignored: false,
          children: isFile ? undefined : [],
        };
        children.push(child);
      }
      if (!isFile) {
        directory = child;
      }
    }
  }
  return root;
}
