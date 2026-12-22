import { describe, expect, it } from 'vitest';
import {
  computeRangeAnchor,
  evaluateRangeDrift,
  type RangeAnchor,
} from '../src/rangeDrift';

function anchorOf(
  lines: readonly string[],
  start: number,
  end: number,
): RangeAnchor {
  const anchor = computeRangeAnchor(lines, start, end);
  expect(anchor).toBeDefined();
  if (anchor === undefined) {
    throw new Error('expected an anchor');
  }
  return anchor;
}

describe('computeRangeAnchor', () => {
  it('hashes trimmed lines and refuses a span outside the file', () => {
    const anchor = anchorOf(['  alpha  ', 'beta'], 1, 2);
    expect(anchor.sliceHash).toBe(anchorOf(['alpha', 'beta'], 1, 2).sliceHash);
    expect(anchor.sliceHash).toMatch(/^[0-9a-f]{8}$/);
    expect(anchor.headLine).toBe('alpha');
    expect(anchor.tailLine).toBe('beta');
    expect(anchor.spanLength).toBe(2);
    expect(computeRangeAnchor(['   '], 1, 1)?.sliceHash).toBe('811c9dc5');
    expect(computeRangeAnchor(['a'], 0, 1)).toBeUndefined();
    expect(computeRangeAnchor(['a'], 1, 2)).toBeUndefined();
    expect(computeRangeAnchor(['a', 'b'], 2, 1)).toBeUndefined();
  });

  it('stores at most 160 characters of the head and tail lines', () => {
    const long = 'H'.repeat(180);
    const anchor = anchorOf([long, 'tail'], 1, 2);
    expect(anchor.headLine).toBe('H'.repeat(160));
    expect(anchor.tailLine).toBe('tail');
  });
});

describe('evaluateRangeDrift', () => {
  it('accepts a legacy in-bounds range and an unchanged anchored range', () => {
    expect(evaluateRangeDrift(['a', 'b'], { start: 1, end: 2 })).toEqual({
      status: 'ok',
    });
    const lines = ['  alpha  ', 'beta', 'gamma'];
    const anchor = anchorOf(['alpha', 'beta', 'gamma'], 1, 3);
    expect(evaluateRangeDrift(lines, { start: 1, end: 3 }, anchor)).toEqual({
      status: 'ok',
    });
  });

  it('relocates a shifted exact block and breaks ties toward the lower start', () => {
    const block = ['alpha', 'beta', 'gamma'];
    const anchor = anchorOf(block, 1, 3);
    expect(
      evaluateRangeDrift(['', '', ...block], { start: 1, end: 3 }, anchor),
    ).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 3,
      suggestedEnd: 5,
      suggestedSpec: 'L3:5',
      deltaLines: 2,
    });

    const pair = anchorOf(['aaa', 'bbb'], 1, 2);
    expect(
      evaluateRangeDrift(
        ['keep', 'aaa', 'bbb', 'aaa', 'bbb', 'other'],
        { start: 3, end: 4 },
        pair,
      ),
    ).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 2,
      suggestedEnd: 3,
      suggestedSpec: 'L2:3',
      deltaLines: -1,
    });
    expect(
      evaluateRangeDrift(
        ['pad', 'only'],
        { start: 1, end: 1 },
        anchorOf(['only'], 1, 1),
      ),
    ).toMatchObject({
      status: 'drifted_relocatable',
      suggestedSpec: 'L2',
    });
  });

  it('relocates an edited interior by its head and tail lines', () => {
    const original = ['function hello() {', '  return 1;', '}'];
    const anchor = anchorOf(original, 1, 3);
    const edited = ['intro', 'function hello() {', '  return 2;', '}'];
    expect(evaluateRangeDrift(edited, { start: 1, end: 3 }, anchor)).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 2,
      suggestedEnd: 4,
      suggestedSpec: 'L2:4',
      deltaLines: 1,
    });

    const long = `${'H'.repeat(180)}EXTRA`;
    const stored = anchorOf(['H'.repeat(180), 'tail'], 1, 2);
    expect(
      evaluateRangeDrift(['pad', long, 'tail'], { start: 1, end: 2 }, stored),
    ).toMatchObject({
      status: 'drifted_relocatable',
      suggestedStart: 2,
      suggestedEnd: 3,
      suggestedSpec: 'L2:3',
    });
  });

  it('reports an unmatched edit and keeps out-of-bounds suggestions optional', () => {
    const anchor = anchorOf(['alpha', 'beta', 'gamma'], 1, 3);
    expect(
      evaluateRangeDrift(
        ['completely', 'different'],
        { start: 1, end: 2 },
        anchor,
      ),
    ).toEqual({
      status: 'drifted_unmatched',
    });

    expect(
      evaluateRangeDrift(
        ['alpha', 'beta', 'gamma'],
        { start: 8, end: 10 },
        anchor,
      ),
    ).toEqual({
      status: 'out_of_bounds',
      suggestedStart: 1,
      suggestedEnd: 3,
      suggestedSpec: 'L1:3',
      deltaLines: -7,
    });
    expect(evaluateRangeDrift(['a'], { start: 4, end: 9 })).toEqual({
      status: 'out_of_bounds',
    });
    expect(evaluateRangeDrift(['nope'], { start: 4, end: 9 }, anchor)).toEqual({
      status: 'out_of_bounds',
    });
    expect(evaluateRangeDrift(['a', 'b'], { start: 2, end: 1 })).toEqual({
      status: 'out_of_bounds',
    });
  });

  it('prefers the boundary pair whose length is closest to the saved span', () => {
    const anchor: RangeAnchor = {
      sliceHash: 'deadbeef',
      headLine: 'HEAD',
      tailLine: 'TAIL',
      spanLength: 6,
    };
    const lines = [
      'pad',
      'HEAD',
      'a',
      'TAIL',
      'gap',
      'gap',
      'gap',
      'HEAD',
      'b',
      'c',
      'd',
      'e',
      'TAIL',
    ];
    expect(evaluateRangeDrift(lines, { start: 5, end: 10 }, anchor)).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 8,
      suggestedEnd: 13,
      suggestedSpec: 'L8:13',
      deltaLines: 3,
    });
  });

  it('rejects a boundary pair outside the length tolerance', () => {
    const anchor: RangeAnchor = {
      sliceHash: 'deadbeef',
      headLine: 'HEAD',
      tailLine: 'TAIL',
      spanLength: 4,
    };
    const tooLong = ['HEAD', ...Array.from({ length: 9 }, () => 'x'), 'TAIL'];
    expect(evaluateRangeDrift(tooLong, { start: 1, end: 4 }, anchor)).toEqual({
      status: 'drifted_unmatched',
    });

    const withNearPair = [
      'HEAD',
      'a',
      'b',
      'TAIL',
      ...Array.from({ length: 9 }, () => 'y'),
      'HEAD',
      'TAIL',
    ];
    expect(
      evaluateRangeDrift(withNearPair, { start: 1, end: 4 }, anchor),
    ).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 1,
      suggestedEnd: 4,
      suggestedSpec: 'L1:4',
      deltaLines: 0,
    });
  });
});
