import { describe, expect, it } from 'vitest';
import { coveredLineNumbers, findPeekLine } from '../src/codePeek';

describe('code peek helpers', () => {
  const lines = ['alpha', 'beta', 'ALPHA tail', 'gamma'];

  it('covers every line named by a valid spec and skips a bad one', () => {
    expect(
      [...coveredLineNumbers(['L1:2', 'L4', 'nope'], lines.length)].sort(
        (left, right) => left - right,
      ),
    ).toEqual([1, 2, 4]);
    expect(coveredLineNumbers(['L1'], 0).size).toBe(0);
  });

  it('finds the next case-insensitive match and wraps to the top', () => {
    expect(findPeekLine(lines, 'alpha', 1)).toBe(1);
    expect(findPeekLine(lines, 'alpha', 2)).toBe(3);
    expect(findPeekLine(lines, 'alpha', 4)).toBe(1);
    expect(findPeekLine(lines, 'missing', 1)).toBe(0);
    expect(findPeekLine(lines, '   ', 1)).toBe(0);
  });
});
