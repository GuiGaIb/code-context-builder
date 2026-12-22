import { describe, expect, it } from 'vitest';
import { BYTES_PER_KB, utf8ByteLength } from '../src/fileInspector';
import { generateMarkdown } from '../src/markdownGenerator';
import {
  applyMetadata,
  createDraft,
  setContent,
  toMarkdownDocument,
  type FileDraft,
} from '../src/outputState';
import {
  autoPackFilesIntoParts,
  DEFAULT_BASE_OVERHEAD_BYTES,
  estimateDraftRenderedBytes,
  SPLIT_BANNER_AND_TREE_PAD_BYTES,
  type PackedPart,
} from '../src/partAutoPacker';
import { parseTsconfigAliases } from '../src/tsconfigAliases';

function makeLoadedDraft(
  workspaceRelPath: string,
  byteSize: number,
): FileDraft {
  const content = 'x'.repeat(byteSize);
  const draft = applyMetadata(createDraft(workspaceRelPath, false), {
    byteSize,
    isBinary: false,
    totalLines: 1,
    languageId: 'ts',
    ignored: false,
  });
  return setContent(draft, content);
}

describe('autoPackFilesIntoParts', () => {
  it('returns empty parts for empty input', () => {
    const result = autoPackFilesIntoParts([], {
      maxBytesPerPart: 190 * BYTES_PER_KB,
    });
    expect(result.parts).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('packs a 50-file monorepo tree under the byte budget while preserving directory locality', () => {
    const drafts: FileDraft[] = [];
    const groups = [
      'apps/web/src',
      'apps/api/src',
      'packages/db/src',
      'packages/ui/src',
      'packages/core/src',
    ];
    for (const group of groups) {
      for (let i = 0; i < 10; i += 1) {
        drafts.push(
          makeLoadedDraft(
            `${group}/file-${String(i).padStart(2, '0')}.ts`,
            8 * BYTES_PER_KB,
          ),
        );
      }
    }

    const maxBytesPerPart = 64 * BYTES_PER_KB;
    const baseOverheadBytes = 512;
    const result = autoPackFilesIntoParts(drafts, {
      maxBytesPerPart,
      baseOverheadBytes,
      parentTitle: 'Monorepo',
    });

    expect(result.warnings).toEqual([]);
    expect(result.parts.length).toBeGreaterThan(1);

    const packedPaths: string[] = [];
    const seenIds = new Set<string>();
    for (const part of result.parts) {
      expect(part.oversized).toBe(false);
      expect(part.estimatedBytes).toBeLessThanOrEqual(maxBytesPerPart);
      expect(seenIds.has(part.id)).toBe(false);
      seenIds.add(part.id);

      const sumOfFiles = part.files.reduce(
        (sum, file) => sum + estimateDraftRenderedBytes(file),
        baseOverheadBytes + SPLIT_BANNER_AND_TREE_PAD_BYTES,
      );
      expect(part.estimatedBytes).toBe(sumOfFiles);

      for (const file of part.files) {
        packedPaths.push(file.workspaceRelPath);
      }
    }

    expect(packedPaths).toHaveLength(50);
    expect(new Set(packedPaths).size).toBe(50);
    expect(result.parts[0]!.id).not.toMatch(/^part-\d+-/);
    expect(result.parts[0]!.id).toBe('apps-api');
    expect(result.parts[0]!.title).toContain('Monorepo - Part 1');
  });

  it('disambiguates repeated directory affinity slugs with a numeric suffix', () => {
    const drafts: FileDraft[] = [];
    for (let i = 0; i < 6; i += 1) {
      drafts.push(
        makeLoadedDraft(`test/unit/spec-${i}.test.ts`, 12 * BYTES_PER_KB),
      );
    }

    const result = autoPackFilesIntoParts(drafts, {
      maxBytesPerPart: 30 * BYTES_PER_KB,
      baseOverheadBytes: 512,
    });

    expect(result.parts.map((p) => p.id)).toEqual([
      'test-unit',
      'test-unit-2',
      'test-unit-3',
    ]);
  });

  it('isolates an oversized single file in its own flagged part and warns about Line Ranges', () => {
    const drafts = [
      makeLoadedDraft('src/small-1.ts', 1024),
      makeLoadedDraft('src/huge.ts', 220 * BYTES_PER_KB),
      makeLoadedDraft('src/small-2.ts', 1024),
    ];

    const result = autoPackFilesIntoParts(drafts, {
      maxBytesPerPart: 190 * BYTES_PER_KB,
      baseOverheadBytes: 512,
    });

    expect(result.parts).toHaveLength(2);
    const nonOversized = result.parts.filter((p) => !p.oversized);
    expect(nonOversized).toHaveLength(1);
    expect(nonOversized[0]!.files.map((f) => f.workspaceRelPath)).toEqual([
      'src/small-1.ts',
      'src/small-2.ts',
    ]);
    const oversizedPart = result.parts.find((p) => p.oversized);
    expect(oversizedPart).toBeDefined();
    expect(oversizedPart!.files.map((f) => f.workspaceRelPath)).toEqual([
      'src/huge.ts',
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('src/huge.ts');
    expect(result.warnings[0]).toContain('Line Ranges');
  });

  it('deducts shared preamble bytes so every rendered part stays inside the budget', () => {
    const files = [0, 1, 2, 3].map((index) =>
      makeLoadedDraft(`src/f${index}.ts`, 45 * BYTES_PER_KB),
    );
    const maxBytesPerPart = 100 * BYTES_PER_KB;
    const sharedPreamble = 'p'.repeat(15 * BYTES_PER_KB);

    const withoutPreamble = autoPackFilesIntoParts(files, { maxBytesPerPart });
    expect(withoutPreamble.parts.length).toBe(2);
    expect(withoutPreamble.parts.every((part) => part.files.length === 2)).toBe(
      true,
    );

    const withPreamble = autoPackFilesIntoParts(files, {
      maxBytesPerPart,
      sharedPreamble,
    });
    expect(withPreamble.parts.length).toBeGreaterThan(
      withoutPreamble.parts.length,
    );
    for (const bytes of renderedPartBytes(withPreamble.parts, {
      sharedPreamble,
    })) {
      expect(bytes).toBeLessThanOrEqual(maxBytesPerPart);
    }
  });

  it('peels the final part when task instructions would push it over the budget', () => {
    const files = [0, 1].map((index) =>
      makeLoadedDraft(`src/task-${index}.ts`, 46 * BYTES_PER_KB),
    );
    const maxBytesPerPart = 100 * BYTES_PER_KB;
    const taskInstructions = 't'.repeat(8 * BYTES_PER_KB);

    const withoutTask = autoPackFilesIntoParts(files, { maxBytesPerPart });
    const withTask = autoPackFilesIntoParts(files, {
      maxBytesPerPart,
      taskInstructions,
    });

    expect(withoutTask.parts).toHaveLength(1);
    expect(withTask.parts.length).toBeGreaterThan(withoutTask.parts.length);
    const rendered = renderedPartBytes(withTask.parts, { taskInstructions });
    for (const bytes of rendered) {
      expect(bytes).toBeLessThanOrEqual(maxBytesPerPart);
    }
    expect(utf8ByteLength(taskInstructions)).toBe(8 * BYTES_PER_KB);
  });

  it('preserves pinned parts verbatim and avoids slug collisions', () => {
    const files = [
      makeLoadedDraft('src/core/a.ts', 1000),
      makeLoadedDraft('src/core/b.ts', 1000),
      makeLoadedDraft('src/core/c.ts', 1000),
      makeLoadedDraft('src/host/d.ts', 1000),
    ];
    const result = autoPackFilesIntoParts(files, {
      maxBytesPerPart: 190 * BYTES_PER_KB,
      pinnedParts: [
        {
          id: 'src-core',
          title: 'Core Schemas',
          preamble: 'Hand-curated notes',
          filePaths: ['src/core/a.ts'],
        },
      ],
    });

    expect(result.parts[0]).toMatchObject({
      id: 'src-core',
      title: 'Core Schemas',
      preamble: 'Hand-curated notes',
      pinned: true,
    });
    expect(result.parts[0]!.files.map((file) => file.workspaceRelPath)).toEqual(
      ['src/core/a.ts'],
    );
    const packedPaths = result.parts.flatMap((part) =>
      part.files.map((file) => file.workspaceRelPath),
    );
    expect(packedPaths.filter((path) => path === 'src/core/a.ts')).toEqual([
      'src/core/a.ts',
    ]);
    const remainder = result.parts.find((part) =>
      part.files.some((file) => file.workspaceRelPath === 'src/core/b.ts'),
    );
    expect(remainder?.id).toBe('src-core-2');
    expect(remainder?.pinned).toBeUndefined();

    const allPinned = autoPackFilesIntoParts([files[0]!, files[3]!], {
      maxBytesPerPart: 190 * BYTES_PER_KB,
      pinnedParts: [
        {
          id: 'src-core',
          title: 'Core Schemas',
          preamble: 'Hand-curated notes',
          filePaths: ['src/core/a.ts'],
        },
        { id: 'src-host', title: 'Host', filePaths: ['src/host/d.ts'] },
      ],
    });
    expect(allPinned.parts.map((part) => part.id)).toEqual([
      'src-core',
      'src-host',
    ]);
    expect(
      allPinned.parts.map((part) =>
        part.files.map((file) => file.workspaceRelPath),
      ),
    ).toEqual([['src/core/a.ts'], ['src/host/d.ts']]);
    expect(allPinned.parts.every((part) => part.pinned === true)).toBe(true);
  });

  it('packs matching test stems and direct imports together without gluing hub modules', () => {
    const login = makeLoadedDraft(
      'src/auth/loginService.ts',
      20 * BYTES_PER_KB,
    );
    const invoice = makeLoadedDraft(
      'src/billing/invoiceService.ts',
      20 * BYTES_PER_KB,
    );
    const loginTest = makeLoadedDraft(
      'test/unit/loginService.test.ts',
      20 * BYTES_PER_KB,
    );
    const invoiceTest = makeLoadedDraft(
      'test/unit/invoiceService.test.ts',
      20 * BYTES_PER_KB,
    );
    const featureFiles = [login, invoice, loginTest, invoiceTest];
    const sample = estimateDraftRenderedBytes(login);
    const pairBudget =
      sample * 2 +
      DEFAULT_BASE_OVERHEAD_BYTES +
      SPLIT_BANNER_AND_TREE_PAD_BYTES +
      128;

    const byFeature = autoPackFilesIntoParts(featureFiles, {
      maxBytesPerPart: pairBudget,
      strategy: 'feature',
    });
    const byDirectory = autoPackFilesIntoParts(featureFiles, {
      maxBytesPerPart: pairBudget,
      strategy: 'directory',
    });

    expect(partPaths(byFeature)).toEqual([
      ['src/auth/loginService.ts', 'test/unit/loginService.test.ts'],
      ['src/billing/invoiceService.ts', 'test/unit/invoiceService.test.ts'],
    ]);
    expect(partPaths(byDirectory)).toEqual([
      ['src/auth/loginService.ts', 'src/billing/invoiceService.ts'],
      ['test/unit/invoiceService.test.ts', 'test/unit/loginService.test.ts'],
    ]);
    expect(byFeature.parts.every((part) => !part.id.startsWith('part-'))).toBe(
      true,
    );

    const other = makeLoadedDraft('src/state/other.ts', 20 * BYTES_PER_KB);
    const hook = makeLoadedDraft('src/state/useCheckout.ts', 20 * BYTES_PER_KB);
    const form = {
      ...makeLoadedDraft('src/ui/CheckoutForm.tsx', 20 * BYTES_PER_KB),
      sourceText: "import { useCheckout } from '../state/useCheckout';\n",
    };
    const imported = autoPackFilesIntoParts([other, hook, form], {
      maxBytesPerPart: pairBudget,
      strategy: 'feature',
    });
    expect(partPaths(imported)).toEqual([
      ['src/state/other.ts'],
      ['src/state/useCheckout.ts', 'src/ui/CheckoutForm.tsx'],
    ]);

    const aliased = {
      ...makeLoadedDraft('src/ui/CheckoutForm.tsx', 20 * BYTES_PER_KB),
      sourceText:
        "import { useCheckout } from '@/state/useCheckout';\n// import { other } from '@/state/other';\n",
    };
    const aliasRules = parseTsconfigAliases(`{
      "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } }
    }`);
    const withoutAliases = autoPackFilesIntoParts([other, hook, aliased], {
      maxBytesPerPart: pairBudget,
      strategy: 'feature',
    });
    expect(
      partPaths(withoutAliases).some(
        (paths) =>
          paths.includes('src/ui/CheckoutForm.tsx') &&
          paths.includes('src/state/useCheckout.ts'),
      ),
    ).toBe(false);
    const withAliases = autoPackFilesIntoParts([other, hook, aliased], {
      maxBytesPerPart: pairBudget,
      strategy: 'feature',
      aliasScopes: [{ directory: '', rules: aliasRules }],
    });
    expect(partPaths(withAliases)).toEqual([
      ['src/state/other.ts'],
      ['src/state/useCheckout.ts', 'src/ui/CheckoutForm.tsx'],
    ]);

    const features = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => ({
      ...makeLoadedDraft(`src/${name}/${name}.ts`, 8 * BYTES_PER_KB),
      sourceText: "import { formatBytes } from '../../vendor/format';\n",
    }));
    const formatFile = makeLoadedDraft('vendor/format.ts', 8 * BYTES_PER_KB);
    const hubFiles = [...features, formatFile];
    const hubSample = estimateDraftRenderedBytes(formatFile);
    const hubBudget =
      hubSample * 3 +
      DEFAULT_BASE_OVERHEAD_BYTES +
      SPLIT_BANNER_AND_TREE_PAD_BYTES +
      128;
    const hubPacked = autoPackFilesIntoParts(hubFiles, {
      maxBytesPerPart: hubBudget,
      strategy: 'feature',
    });

    expect(hubPacked.parts.length).toBeGreaterThan(1);
    expect(hubPacked.parts.every((part) => part.files.length <= 3)).toBe(true);
    expect(
      hubPacked.parts.every((part) => part.estimatedBytes <= hubBudget),
    ).toBe(true);
    const formatPart = hubPacked.parts.find((part) =>
      part.files.some((file) => file.workspaceRelPath === 'vendor/format.ts'),
    );
    expect(
      formatPart?.files.some((file) => file.workspaceRelPath === 'src/a/a.ts'),
    ).toBe(false);
    expect(
      new Set(
        hubPacked.parts.flatMap((part) =>
          part.files.map((file) => file.workspaceRelPath),
        ),
      ).size,
    ).toBe(9);
  });
});

function partPaths(result: { parts: readonly PackedPart[] }): string[][] {
  return result.parts.map((part) =>
    part.files.map((file) => file.workspaceRelPath),
  );
}

function renderedPartBytes(
  parts: readonly PackedPart[],
  options: { sharedPreamble?: string; taskInstructions?: string },
): number[] {
  return parts.map((part, index) => {
    const document = toMarkdownDocument(part.files, {
      customRoot: '',
      documentTitle: part.title,
      treeStyle: 'unicode',
      documentPreamble: part.preamble,
      taskInstructions:
        index === parts.length - 1 ? options.taskInstructions : undefined,
      splitPartMeta: {
        partIndex: index + 1,
        totalParts: parts.length,
        parentTitle: 'Code Context',
        ...(options.sharedPreamble !== undefined &&
        options.sharedPreamble.trim() !== ''
          ? { sharedPreamble: options.sharedPreamble }
          : {}),
      },
    });
    return generateMarkdown(document).totalDocBytes;
  });
}
