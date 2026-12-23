import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import {
  buildSplitBundle,
  renderSplitBundleIndex,
  splitPartSuggestedFileName,
  type BundleWorkspaceAccess,
} from '../src/headlessBundler';
import { compileRedactor } from '@ccb/core/secretRedactor';
import { splitSnapshotPartFileName } from '@ccb/core/snapshotFormat';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
  type WorkspaceNode,
} from '@ccb/core/workspaceScanner';
import type { ExtensionConfig } from '@ccb/core/protocol';

const encoder = new TextEncoder();

function memoryAccess(
  files: Readonly<Record<string, string>>,
): BundleWorkspaceAccess {
  const bytesOf = (workspaceRelPath: string): Uint8Array => {
    const value = files[workspaceRelPath];
    if (value === undefined) {
      throw new Error(`missing ${workspaceRelPath}`);
    }
    return encoder.encode(value);
  };
  return {
    async fileSize(workspaceRelPath: string): Promise<number> {
      return bytesOf(workspaceRelPath).byteLength;
    },
    async readFileSample(
      workspaceRelPath: string,
      maxBytes: number,
    ): Promise<Uint8Array> {
      return bytesOf(workspaceRelPath).subarray(0, maxBytes);
    },
    async readFileBytes(workspaceRelPath: string): Promise<Uint8Array> {
      return bytesOf(workspaceRelPath);
    },
  };
}

async function scanned(
  files: Readonly<Record<string, string | null>>,
): Promise<WorkspaceNode> {
  return scanWorkspace(createMemoryWorkspaceFs(files));
}

function config(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_CONFIG,
    sensitiveFiles: { ...DEFAULT_CONFIG.sensitiveFiles },
    ...overrides,
  };
}

describe('buildSplitBundle', () => {
  it('renders Markdown parts with cross-reference banner, shared preamble, custom root, and redaction', async () => {
    const fakeOpenAiKey = `sk-${'a'.repeat(24)}`;
    const files = {
      'apps/api/db.ts': `export const dbKey = "${fakeOpenAiKey}";\n`,
      'apps/api/auth.ts': 'export const login = () => true;\n',
      'apps/api/.env': 'SECRET=do-not-read\n',
    };
    const tree = await scanned(files);
    const redactor = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    });

    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      documentTitle: 'Auth Architecture',
      documentPreamble: 'Shared architectural overview.',
      customRoot: 'apps/api',
      redactor,
      outputFormat: 'markdown',
      parts: [
        {
          id: 'db-layer',
          title: 'Auth Architecture - Part 1: DB',
          preamble: 'Database connection details.',
          files: [
            { workspaceRelPath: 'apps/api/db.ts', mode: 'full' },
            { workspaceRelPath: 'apps/api/.env', mode: 'description' },
          ],
        },
        {
          id: 'auth-layer',
          title: 'Auth Architecture - Part 2: Auth',
          preamble: 'Login controller.',
          files: [{ workspaceRelPath: 'apps/api/auth.ts', mode: 'full' }],
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.parts).toHaveLength(2);
    expect(result.totalFileCount).toBe(3);
    expect(result.totalRedactedMatchCount).toBe(1);

    const part1 = result.parts[0]!;
    expect(part1.suggestedFileName).toBe(
      'auth-architecture-part-1-db-layer.md',
    );
    expect(part1.markdown).toContain('# Auth Architecture - Part 1: DB');
    expect(part1.markdown).toContain(
      '> **Split Context Bundle — Part 1 of 2** (Parent: Auth Architecture). Shared Overview included below.',
    );
    expect(part1.markdown).toContain('Shared architectural overview.');
    expect(part1.markdown).toContain('Database connection details.');
    expect(part1.markdown).toContain('**Root dir**: `apps/api`');
    expect(part1.markdown).toContain('<REDACTED>');
    expect(part1.markdown).not.toContain(fakeOpenAiKey);
    expect(part1.markdown).toContain(
      'Sensitive environment configuration omitted.',
    );

    const part2 = result.parts[1]!;
    expect(part2.suggestedFileName).toBe(
      'auth-architecture-part-2-auth-layer.md',
    );
    expect(part2.markdown).toContain('Part 2 of 2');
    expect(part2.markdown).toContain('export const login = () => true;');

    // Aggregated Markdown index is populated automatically
    expect(result.indexSuggestedFileName).toBe(
      'auth-architecture-part-0-index.md',
    );
    expect(result.indexContent).toContain(
      '# Auth Architecture — Split Context Index',
    );
    expect(result.indexContent).toContain('2 parts · 3 total files');
    expect(result.indexContent).toContain('Shared architectural overview.');
    expect(result.indexContent).toContain('## Parts Summary');
    expect(result.indexContent).toContain(
      '`auth-architecture-part-1-db-layer.md`',
    );
    expect(result.indexContent).toContain(
      '`auth-architecture-part-2-auth-layer.md`',
    );
    expect(result.indexContent).toContain('## Aggregated File Tree');
    expect(result.indexContent).toContain('**Root dir**: `apps/api`');
    expect(result.indexContent).toContain('auth.ts');
    expect(result.indexContent).toContain('db.ts');
    expect(result.indexContent).toContain('## File-to-Part Map');
    expect(result.indexContent).toContain('- `db.ts` (full)');
    expect(result.indexContent).toContain('- `.env` (description)');
    expect(result.indexContent).toContain('- `auth.ts` (full)');
  });

  it('renders XML split attributes and shared_overview tag', async () => {
    const files = {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    };
    const tree = await scanned(files);
    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      documentTitle: 'Core & Utils',
      documentPreamble: 'Shared <note>.',
      outputFormat: 'xml',
      parts: [
        {
          id: 'part-a',
          title: 'Part A',
          preamble: 'Local overview.',
          files: [{ workspaceRelPath: 'src/a.ts', mode: 'full' }],
        },
        {
          id: 'part-b',
          title: 'Part B',
          files: [{ workspaceRelPath: 'src/b.ts', mode: 'full' }],
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.parts[0]!.suggestedFileName).toBe(
      'core-utils-part-1-part-a.xml',
    );
    expect(result.parts[0]!.markdown).toContain(
      '<context title="Part A" part="1" total_parts="2" parent_title="Core &amp; Utils">',
    );
    expect(result.parts[0]!.markdown).toContain(
      '<shared_overview>\nShared &lt;note&gt;.\n</shared_overview>',
    );
    expect(result.parts[0]!.markdown).toContain(
      '<overview>\nLocal overview.\n</overview>',
    );
    expect(result.parts[1]!.markdown).toContain(
      '<context title="Part B" part="2" total_parts="2" parent_title="Core &amp; Utils">',
    );

    expect(result.indexSuggestedFileName).toBe('core-utils-part-0-index.xml');
    expect(result.indexContent).toContain(
      '<context_index title="Core &amp; Utils" total_parts="2" total_files="2">',
    );
    expect(result.indexContent).toContain(
      '<shared_overview>\nShared &lt;note&gt;.\n</shared_overview>',
    );
    expect(result.indexContent).toContain(
      'file="core-utils-part-1-part-a.xml"',
    );
    expect(result.indexContent).toContain('<aggregated_file_tree>');
    expect(result.indexContent).toContain('a.ts');
    expect(result.indexContent).toContain('b.ts');
  });

  it('indents continuation lines of a multi-line part note in the markdown index', () => {
    const rendered = renderSplitBundleIndex({
      parentTitle: 'Repo',
      customRoot: '',
      treeStyle: 'ascii',
      outputFormat: 'markdown',
      fileNameForPart: (partIndex, partId) => `${partIndex}-${partId}.md`,
      parts: [
        {
          id: 'core',
          title: 'Core',
          partIndex: 1,
          preamble: 'First line\nSecond line',
          bytes: 10,
          estimatedTokens: 4,
          files: [{ displayRelPath: 'src/a.ts', mode: 'full' }],
        },
      ],
    });
    expect(rendered.content).toContain(
      '- **Part 1 (Core):** First line\n  Second line',
    );
  });

  it('de-duplicates redundant part-N prefixes in suggested filenames and supports custom snapshot filenames in index', () => {
    expect(
      splitPartSuggestedFileName('Code Context', 1, 'part-1', 'markdown'),
    ).toBe('code-context-part-1.md');
    expect(
      splitPartSuggestedFileName(
        'Code Context',
        1,
        'part-1-src-core',
        'markdown',
      ),
    ).toBe('code-context-part-1-src-core.md');
    expect(
      splitPartSuggestedFileName('Code Context', 2, 'src-host', 'xml'),
    ).toBe('code-context-part-2-src-host.xml');

    const rendered = renderSplitBundleIndex({
      parentTitle: 'Repo',
      customRoot: 'src',
      treeStyle: 'ascii',
      outputFormat: 'xml',
      fileNameForPart: (partIndex, partId) =>
        splitSnapshotPartFileName(partIndex, partId, 'xml'),
      parts: [
        {
          id: 'core',
          title: 'Part 1',
          partIndex: 1,
          bytes: 2048,
          estimatedTokens: 512,
          files: [{ displayRelPath: 'core/b.ts', mode: 'full' }],
        },
        {
          id: 'host',
          title: 'Part 2',
          partIndex: 2,
          bytes: 1024,
          estimatedTokens: 256,
          files: [{ displayRelPath: 'core/a.ts', mode: 'ranges' }],
        },
      ],
    });

    expect(rendered.content).toContain(
      '<context_index title="Repo" root="src" total_parts="2" total_files="2">',
    );
    expect(rendered.content).toContain('file="part-1-core.xml"');
    expect(rendered.content).toContain('file="part-2-host.xml"');
    const aPos = rendered.content.indexOf(
      'a.ts',
      rendered.content.indexOf('<aggregated_file_tree>'),
    );
    const bPos = rendered.content.indexOf(
      'b.ts',
      rendered.content.indexOf('<aggregated_file_tree>'),
    );
    expect(aPos).toBeGreaterThan(-1);
    expect(bPos).toBeGreaterThan(aPos);
  });

  it('flags parts exceeding targetPartMaxKB with a warning', async () => {
    const files = {
      'src/big.ts': `${'x'.repeat(3000)}\n`,
      'src/small.ts': 'export const ok = true;\n',
    };
    const tree = await scanned(files);
    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      documentTitle: 'Budget Test',
      targetPartMaxKB: 1,
      parts: [
        {
          id: 'big',
          title: 'Big Part',
          files: [{ workspaceRelPath: 'src/big.ts', mode: 'full' }],
        },
        {
          id: 'small',
          title: 'Small Part',
          files: [{ workspaceRelPath: 'src/small.ts', mode: 'full' }],
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.parts[0]!.exceedsTargetMaxKB).toBe(true);
    expect(
      result.parts[0]!.warnings.some((w) =>
        w.includes('exceeding targetPartMaxKB (1 KB)'),
      ),
    ).toBe(true);
    expect(result.parts[1]!.exceedsTargetMaxKB).toBe(false);
    expect(result.warnings.some((w) => w.includes('[Part 1: big]'))).toBe(true);
  });

  it('rejects duplicate part ids or empty parts', async () => {
    const files = { 'src/a.ts': 'export const a = 1;\n' };
    const tree = await scanned(files);

    const emptyResult = await buildSplitBundle(
      memoryAccess(files),
      tree,
      config(),
      {
        policy: 'stateless',
        parts: [],
      },
    );
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.errors).toEqual([
      'Add at least one part to build a split bundle.',
    ]);

    const dupResult = await buildSplitBundle(
      memoryAccess(files),
      tree,
      config(),
      {
        policy: 'stateless',
        parts: [
          {
            id: 'dup',
            title: 'One',
            files: [{ workspaceRelPath: 'src/a.ts', mode: 'full' }],
          },
          {
            id: 'dup',
            title: 'Two',
            files: [{ workspaceRelPath: 'src/a.ts', mode: 'full' }],
          },
        ],
      },
    );
    expect(dupResult.ok).toBe(false);
    expect(dupResult.errors).toEqual(['Duplicate split part id: dup']);
  });

  it('skips an empty part under missingFiles warning when another part still has files', async () => {
    const files = { 'src/a.ts': 'export const a = 1;\n' };
    const tree = await scanned(files);
    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      documentTitle: 'Auth',
      parts: [
        { id: 'gone', title: 'Deleted', files: [] },
        {
          id: 'kept',
          title: 'Kept',
          files: [{ workspaceRelPath: 'src/a.ts', mode: 'full' }],
        },
        {
          id: 'missing',
          title: 'Missing',
          files: [{ workspaceRelPath: 'src/missing.ts', mode: 'full' }],
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.parts.map((part) => part.id)).toEqual(['kept']);
    expect(result.parts[0]?.partIndex).toBe(1);
    expect(result.parts[0]?.totalParts).toBe(1);
    expect(result.errors).toEqual([]);
    expect(
      result.warnings.some((warning) =>
        warning.includes('Skipped empty part "Deleted"'),
      ),
    ).toBe(true);
    expect(
      result.warnings.some((warning) =>
        warning.includes('Skipped empty part "Missing"'),
      ),
    ).toBe(true);
    expect(result.indexContent).toContain('part-1-kept.md');
    expect(result.parts[0]?.markdown).toContain('Part 1 of 1');
  });

  it('fails when every split part is empty under missingFiles warning', async () => {
    const files = { 'src/a.ts': 'export const a = 1;\n' };
    const tree = await scanned(files);
    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      parts: [
        { id: 'gone', title: 'Deleted', files: [] },
        {
          id: 'missing',
          title: 'Missing',
          files: [{ workspaceRelPath: 'src/missing.ts', mode: 'full' }],
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      'No preset files remain in any split part.',
    ]);
  });

  it('B1: escapes part titles in split index table, notes, and headings', async () => {
    const files = { 'src/a.ts': 'export const a = 1;\n' };
    const tree = await scanned(files);
    const result = await buildSplitBundle(memoryAccess(files), tree, config(), {
      policy: 'stateless',
      documentTitle: 'Split\n## Injected',
      parts: [
        {
          id: 'p1',
          title: 'Core | Auth\n## Evil',
          preamble: 'Part note',
          files: [{ workspaceRelPath: 'src/a.ts', mode: 'full' }],
        },
      ],
    });
    expect(result.ok).toBe(true);
    const index = result.indexContent ?? '';
    expect(index.split('\n')[0]).toBe(
      '# Split ## Injected — Split Context Index',
    );
    expect(index).toContain('| 1 | Core \\| Auth ## Evil |');
    expect(index).toContain('- **Part 1 (Core \\| Auth ## Evil):** Part note');
    expect(index).toContain('### Part 1: Core \\| Auth ## Evil (');
  });
});
