export interface SelectionPoint {
  /** Zero-based line. */
  line: number;
  /** Zero-based character on that line. */
  character: number;
}

/**
 * One editor selection. Positions are zero-based, matching VS Code.
 * `start` is the earlier position and `end` is the later one.
 */
export interface EditorSelectionSpan {
  isEmpty: boolean;
  /** Zero-based cursor line. Used when `isEmpty` is true. */
  activeLine: number;
  start: SelectionPoint;
  end: SelectionPoint;
}

/**
 * `L15` or `L1:4`.
 * An empty selection is the cursor line.
 * A selection that ends at column 0 of the next line does not include that line.
 */
export function rangeSpecFromSelection(selection: EditorSelectionSpan): string {
  if (selection.isEmpty) {
    return `L${selection.activeLine + 1}`;
  }
  const start = selection.start.line + 1;
  let end = selection.end.line + 1;
  if (
    selection.end.character === 0 &&
    selection.end.line > selection.start.line
  ) {
    end -= 1;
  }
  return start === end ? `L${start}` : `L${start}:${end}`;
}

/** Range specs in selection order, with exact duplicates removed. */
export function rangeSpecsFromSelections(
  selections: readonly EditorSelectionSpan[],
): string[] {
  const specs: string[] = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    const spec = rangeSpecFromSelection(selection);
    if (seen.has(spec)) {
      continue;
    }
    seen.add(spec);
    specs.push(spec);
  }
  return specs;
}
