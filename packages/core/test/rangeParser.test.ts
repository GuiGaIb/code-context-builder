import { describe, expect, it } from 'vitest';
import { lineCount, sliceLines, splitLines } from '../src/fileInspector';
import { parseRangeSpec, rangesAllowed } from '../src/rangeParser';

describe('parseRangeSpec', () => {
  it('parses L1:4 and L15 into two normalized ranges, preserving order', () => {
    const result = parseRangeSpec('L1:4, L15', 340);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.ranges).toEqual([
      { start: 1, end: 4, header: 'L1:4' },
      { start: 15, end: 15, header: 'L15' },
    ]);
  });

  it('accepts optional L prefixes, bare numbers, and collapses equal bounds', () => {
    expect(
      parseRangeSpec('L1:L128, L250:267, L300', 400).ranges.map(
        (range) => range.header,
      ),
    ).toEqual(['L1:128', 'L250:267', 'L300']);
    expect(parseRangeSpec('1:128', 200).ranges[0]).toEqual({
      start: 1,
      end: 128,
      header: 'L1:128',
    });
    expect(parseRangeSpec('l1:l4', 10).ranges[0]?.header).toBe('L1:4');
    expect(parseRangeSpec('15', 20).ranges[0]).toEqual({
      start: 15,
      end: 15,
      header: 'L15',
    });
    expect(parseRangeSpec('L4:L4', 10).ranges[0]).toEqual({
      start: 4,
      end: 4,
      header: 'L4',
    });
    expect(parseRangeSpec('L01:02', 10).ranges[0]?.header).toBe('L1:2');
    expect(
      parseRangeSpec('L15, L1:4', 20).ranges.map((range) => range.header),
    ).toEqual(['L15', 'L1:4']);
  });

  it('rejects out-of-bounds lines, reversed ranges, and invalid syntax', () => {
    const below = parseRangeSpec('L0', 10);
    const above = parseRangeSpec('L9999', 10);
    const reversed = parseRangeSpec('L5:2', 10);
    const syntax = parseRangeSpec('nope', 10);
    const trailing = parseRangeSpec('L1:4,', 10);

    expect(below.ok).toBe(false);
    expect(below.errors[0]?.message).toMatch(/outside/);
    expect(above.ok).toBe(false);
    expect(above.errors[0]?.message).toMatch(/outside/);
    expect(reversed.ok).toBe(false);
    expect(reversed.errors[0]?.message).toMatch(/after/);
    expect(syntax.ok).toBe(false);
    expect(syntax.errors[0]?.message).toMatch(/syntax/i);
    expect(trailing.ok).toBe(false);
    expect(parseRangeSpec('   ', 10).ok).toBe(false);
    expect(parseRangeSpec('L2:9999', 10).ok).toBe(false);
  });

  it('keeps earlier valid ranges when a later token fails', () => {
    const result = parseRangeSpec('L1:2, L9999, 3', 10);
    expect(result.ok).toBe(false);
    expect(result.ranges.map((range) => range.header)).toEqual(['L1:2', 'L3']);
    expect(result.errors).toHaveLength(1);
  });
});

describe('rangesAllowed', () => {
  it('disables ranges for empty and single-line files', () => {
    expect(rangesAllowed(0)).toBe(false);
    expect(rangesAllowed(1)).toBe(false);
    expect(rangesAllowed(lineCount('only\n'))).toBe(false);
    expect(rangesAllowed(2)).toBe(true);
  });
});

describe('line slicing used by ranges', () => {
  it('slices CRLF files on line boundaries without keeping carriage returns', () => {
    const content = 'l1\r\nl2\r\nl3\r\nl4\r\n';
    const lines = splitLines(content);
    expect(lines).toEqual(['l1', 'l2', 'l3', 'l4']);
    expect(sliceLines(lines, 1, 4)).toBe('l1\nl2\nl3\nl4');
    expect(sliceLines(lines, 1, 4)).not.toContain('\r');
  });
});
