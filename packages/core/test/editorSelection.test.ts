import { describe, expect, it } from 'vitest';
import {
  rangeSpecFromSelection,
  rangeSpecsFromSelections,
  type EditorSelectionSpan,
} from '../src/editorSelection';

function span(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): EditorSelectionSpan {
  const isEmpty = startLine === endLine && startCharacter === endCharacter;
  return {
    isEmpty,
    activeLine: startLine,
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}

describe('rangeSpecFromSelection', () => {
  it('uses the cursor line when the selection is empty', () => {
    expect(
      rangeSpecFromSelection({
        isEmpty: true,
        activeLine: 9,
        start: { line: 9, character: 4 },
        end: { line: 9, character: 4 },
      }),
    ).toBe('L10');
  });

  it('collapses a partial line to a single line spec', () => {
    expect(rangeSpecFromSelection(span(4, 1, 4, 8))).toBe('L5');
  });

  it('keeps an inclusive multi-line span', () => {
    expect(rangeSpecFromSelection(span(0, 0, 2, 3))).toBe('L1:3');
  });

  it('drops the trailing line when the selection ends at column 0', () => {
    expect(rangeSpecFromSelection(span(9, 0, 10, 0))).toBe('L10');
    expect(rangeSpecFromSelection(span(9, 2, 11, 0))).toBe('L10:11');
  });
});

describe('rangeSpecsFromSelections', () => {
  it('keeps every cursor and drops exact duplicate specs', () => {
    const cursor = span(4, 0, 4, 0);
    expect(
      rangeSpecsFromSelections([
        cursor,
        span(1, 0, 3, 1),
        { ...cursor, isEmpty: true, activeLine: 4 },
        span(7, 0, 7, 2),
      ]),
    ).toEqual(['L5', 'L2:4', 'L8']);
  });
});
