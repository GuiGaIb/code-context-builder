import { describe, expect, it } from 'vitest';
import { comparisonRef, diffPayload, unifiedDiff } from '../src/unifiedDiff';

describe('unifiedDiff', () => {
  it('keeps a trailing blank line instead of inventing a deletion', () => {
    const text = 'alpha\nbeta\n\n';
    expect(unifiedDiff(text, text, 'src/app.ts')).toBe('');
    expect(unifiedDiff(text, 'alpha\nbeta\n', 'src/app.ts')).not.toBe('');
    expect(diffPayload(text, text, 'src/app.ts', 'HEAD').text).toBe(
      '_No changes relative to HEAD_',
    );
  });

  it('returns an empty string when the line arrays match, including CRLF', () => {
    expect(unifiedDiff('a\r\nb\n', 'a\nb', 'src/a.ts')).toBe('');
    expect(unifiedDiff('', '', 'src/a.ts')).toBe('');
  });

  it('renders a replacement, an insertion, and a deletion', () => {
    expect(unifiedDiff('a\nb\nc\nd\n', 'a\nb\nx\nd\n', 'file.txt')).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -1,4 +1,4 @@',
        ' a',
        ' b',
        '-c',
        '+x',
        ' d',
        '',
      ].join('\n'),
    );
    expect(unifiedDiff('a\nb\n', 'a\nb\nc\n', 'f.txt')).toBe(
      [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,2 +1,3 @@',
        ' a',
        ' b',
        '+c',
        '',
      ].join('\n'),
    );
    expect(unifiedDiff('a\nb\nc\n', 'a\nc\n', 'f.txt')).toBe(
      [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,3 +1,2 @@',
        ' a',
        '-b',
        ' c',
        '',
      ].join('\n'),
    );
  });

  it('limits context and splits hunks that sit far apart', () => {
    const base = ['1', '2', '3', '4', '5', '6', '7', '8'];
    const replaced = ['1', '2', '3', '4', 'X', '6', '7', '8'];
    expect(
      unifiedDiff(base.join('\n'), replaced.join('\n'), 'nums.txt', 1),
    ).toBe(
      [
        '--- a/nums.txt',
        '+++ b/nums.txt',
        '@@ -4,3 +4,3 @@',
        ' 4',
        '-5',
        '+X',
        ' 6',
        '',
      ].join('\n'),
    );

    const long = Array.from({ length: 25 }, (_, index) => String(index + 1));
    const edited = long.slice();
    edited[0] = 'one';
    edited[19] = 'twenty';
    const diff = unifiedDiff(long.join('\n'), edited.join('\n'), 'nums.txt');
    expect(diff.match(/^@@ /gm)).toHaveLength(2);
    expect(diff).toContain('@@ -1,4 +1,4 @@\n-1\n+one\n 2\n 3\n 4\n');
    expect(diff).toContain(
      '@@ -17,7 +17,7 @@\n 17\n 18\n 19\n-20\n+twenty\n 21\n 22\n 23\n',
    );
    expect(diff).not.toContain('\n 10\n');
  });

  it('uses zero counts for an empty side and honors a zero context', () => {
    expect(unifiedDiff('', 'hi\n', 'new.txt')).toBe(
      ['--- a/new.txt', '+++ b/new.txt', '@@ -0,0 +1,1 @@', '+hi', ''].join(
        '\n',
      ),
    );
    expect(unifiedDiff('hi\n', '', 'old.txt')).toBe(
      ['--- a/old.txt', '+++ b/old.txt', '@@ -1,1 +0,0 @@', '-hi', ''].join(
        '\n',
      ),
    );
    expect(unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', 'f.txt', 0)).toBe(
      ['--- a/f.txt', '+++ b/f.txt', '@@ -2,1 +2,1 @@', '-b', '+B', ''].join(
        '\n',
      ),
    );
  });

  it('diffs a large file with one edit without allocating an N by M table', () => {
    const base = Array.from({ length: 5000 }, (_, index) => `line ${index}`);
    const head = base.slice();
    head[2500] = 'changed';
    const started = Date.now();
    const diff = unifiedDiff(base.join('\n'), head.join('\n'), 'big.ts');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(diff).toContain('-line 2500\n+changed\n');
    expect(diff).toContain('--- a/big.ts\n+++ b/big.ts\n');
    expect(diff).not.toContain('\n-line 0\n');
  });

  it('emits one replacement hunk when two large files share no lines', () => {
    const base = Array.from({ length: 2000 }, (_, index) => `left-${index}`);
    const head = Array.from({ length: 2000 }, (_, index) => `right-${index}`);
    const started = Date.now();
    const diff = unifiedDiff(base.join('\n'), head.join('\n'), 'swap.ts', 0);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(
      diff.startsWith(
        '--- a/swap.ts\n+++ b/swap.ts\n@@ -1,2000 +1,2000 @@\n-left-0\n',
      ),
    ).toBe(true);
    expect(diff).toContain('\n-left-1999\n+right-0\n');
    expect(diff.endsWith('+right-1999\n')).toBe(true);
  });
});

describe('diffPayload', () => {
  it('treats a missing ref and HEAD as the uncommitted comparison', () => {
    expect(comparisonRef(undefined)).toEqual({
      label: 'HEAD',
      uncommitted: true,
    });
    expect(comparisonRef('  HEAD  ')).toEqual({
      label: 'HEAD',
      uncommitted: true,
    });
    expect(comparisonRef('main')).toEqual({
      label: 'main',
      uncommitted: false,
    });
    expect(diffPayload('a\n', 'a\n', 'src/a.ts', 'main')).toEqual({
      text: '_No changes relative to main_',
      hunks: false,
      ref: 'main',
    });
    expect(diffPayload('a\n', 'b\n', 'src/a.ts', undefined).text).toContain(
      '--- a/src/a.ts',
    );
  });
});
