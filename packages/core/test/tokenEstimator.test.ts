import { describe, expect, it } from 'vitest';
import {
  applyMetadata,
  createDraft,
  createRangeRow,
  draftTokens,
  setContent,
  setDescription,
  setDiffBase,
  setMode,
  setOutlineText,
  setRangeRows,
} from '../src/outputState';
import { estimateTokens } from '../src/tokenEstimator';

describe('estimateTokens', () => {
  it('returns 0 for empty strings and at least 1 for minimal non-empty inputs', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens(' ')).toBe(1);
    expect(estimateTokens('\n')).toBe(1);
  });

  it('normalizes CRLF and LF to produce identical token estimates', () => {
    const crlf = 'const a = 1;\r\nconst b = 2;\r\nexport { a, b };\r\n';
    const lf = 'const a = 1;\nconst b = 2;\nexport { a, b };\n';
    expect(estimateTokens(crlf)).toBe(estimateTokens(lf));
  });

  it('estimates more tokens for operator/camelCase-dense code than equal-length prose', () => {
    const codeUnit =
      "export function parseFooBar(x: Record<string, number[]>): boolean { return x['a']?.[0] === 42; }\n";
    const proseUnit =
      'The engineering team reviewed the deployment notes carefully before publishing the release summary. ';

    const targetLen = 400;
    const codeSnippet = codeUnit.repeat(5).slice(0, targetLen);
    const proseSnippet = proseUnit.repeat(5).slice(0, targetLen);

    expect(codeSnippet.length).toBe(targetLen);
    expect(proseSnippet.length).toBe(targetLen);
    expect(estimateTokens(codeSnippet)).toBeGreaterThan(
      estimateTokens(proseSnippet),
    );
  });

  it('handles Unicode, CJK, and UTF-16 surrogate pairs deterministically', () => {
    const unicode = 'const msg = "café 日本語 🚀🔥";\n';
    const first = estimateTokens(unicode);
    const second = estimateTokens(unicode);
    expect(Number.isInteger(first)).toBe(true);
    expect(Number.isNaN(first)).toBe(false);
    expect(first).toBeGreaterThan(0);
    expect(first).toBe(second);
  });

  it('scans a 1 MB TypeScript payload in under 50 ms', () => {
    const large = 'const fooBar = (x: number) => x + 1;\n'.repeat(28_000);
    expect(large.length).toBeGreaterThan(1_000_000);

    // Warm up JIT once
    estimateTokens('const warmup = 1;');

    const start = performance.now();
    const tokens = estimateTokens(large);
    const elapsedMs = performance.now() - start;

    expect(tokens).toBeGreaterThan(100_000);
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe('draftTokens WeakMap cache', () => {
  it('caches token estimates across modes and ignores peekContent', () => {
    const base = applyMetadata(createDraft('src/app.ts', false), {
      byteSize: 360,
      isBinary: false,
      totalLines: 10,
      languageId: 'typescript',
      ignored: false,
    });
    // Unloaded full file falls back to Math.ceil(byteSize / 3.6)
    expect(draftTokens(base)).toBe(100);

    const text = 'export const alpha = 1;\nexport const beta = 2;\n';
    const loaded = setContent(base, text);
    expect(draftTokens(loaded)).toBe(estimateTokens(text));

    // peekContent must never inflate or alter draftTokens
    const withPeek = { ...loaded, peekContent: 'x\n'.repeat(500) };
    expect(draftTokens(withPeek)).toBe(estimateTokens(text));

    const ranged = setRangeRows(setMode(loaded, 'ranges'), [
      createRangeRow('L1'),
    ]);
    expect(draftTokens(ranged)).toBe(estimateTokens('export const alpha = 1;'));

    const outlined = setOutlineText(
      setMode(loaded, 'outline'),
      'const alpha\nconst beta',
    );
    expect(draftTokens(outlined)).toBe(
      estimateTokens('const alpha\nconst beta'),
    );

    const described = setDescription(
      setMode(loaded, 'description'),
      'Short summary',
    );
    expect(draftTokens(described)).toBe(estimateTokens('Short summary'));

    const diffed = setDiffBase(
      setMode(loaded, 'diff'),
      'export const alpha = 0;\nexport const beta = 2;\n',
      'HEAD',
    );
    expect(draftTokens(diffed)).toBe(estimateTokens(diffed.diffText ?? ''));
  });
});
