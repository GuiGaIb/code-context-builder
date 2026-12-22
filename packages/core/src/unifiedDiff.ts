import { splitLines } from './fileInspector';

interface Edit {
  kind: 'equal' | 'delete' | 'insert';
  line: string;
}

interface DiffRow {
  kind: 'context' | 'delete' | 'insert';
  line: string;
  oldLine: number | undefined;
  newLine: number | undefined;
}

/** `HEAD` and a missing ref both mean the uncommitted working tree. */
export function comparisonRef(ref: string | undefined): {
  label: string;
  uncommitted: boolean;
} {
  if (ref === undefined || ref.trim() === '' || ref.trim() === 'HEAD') {
    return { label: 'HEAD', uncommitted: true };
  }
  return { label: ref.trim(), uncommitted: false };
}

/** Body used when {@link unifiedDiff} has no hunks. */
export function noChangesMessage(ref: string | undefined): string {
  return `_No changes relative to ${comparisonRef(ref).label}_`;
}

/** Unified diff, or the no-changes sentence when the two texts match. */
export function diffPayload(
  baseText: string,
  headText: string,
  displayRelPath: string,
  ref: string | undefined,
): { text: string; hunks: boolean; ref: string } {
  const comparison = comparisonRef(ref);
  const diff = unifiedDiff(baseText, headText, displayRelPath);
  if (diff.trim() === '') {
    return {
      text: noChangesMessage(comparison.label),
      hunks: false,
      ref: comparison.label,
    };
  }
  return { text: diff, hunks: true, ref: comparison.label };
}

/**
 * Unified diff of two texts. Identical line arrays (after {@link splitLines}) return `''`.
 * Does not spawn `git` or any other process.
 */
export function unifiedDiff(
  baseText: string,
  headText: string,
  displayRelPath: string,
  contextLines = 3,
): string {
  const base = splitLines(baseText);
  const head = splitLines(headText);
  if (sameLines(base, head)) {
    return '';
  }
  const context = normalizeContext(contextLines);
  const rows = toRows(diffEdits(base, head));
  const body = groupHunks(rows, includedRows(rows, context))
    .map((hunk) => formatHunk(hunk))
    .join('\n');
  return `--- a/${displayRelPath}\n+++ b/${displayRelPath}\n${body}\n`;
}

function normalizeContext(contextLines: number): number {
  if (!Number.isFinite(contextLines)) {
    return 3;
  }
  return Math.max(0, Math.floor(contextLines));
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/** Stop searching once the divergent middle needs more than this many edits. */
const MAX_DIFF_DISTANCE = 768;

/**
 * Shortest edit script after stripping a shared prefix and suffix.
 * A divergent middle past {@link MAX_DIFF_DISTANCE} becomes one replacement hunk
 * instead of an N×M table.
 */
function diffEdits(base: readonly string[], head: readonly string[]): Edit[] {
  const prefix = commonPrefixLength(base, head);
  let suffix = 0;
  const baseLimit = base.length - prefix;
  const headLimit = head.length - prefix;
  while (
    suffix < baseLimit &&
    suffix < headLimit &&
    base[base.length - 1 - suffix] === head[head.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const baseMid = base.slice(prefix, base.length - suffix);
  const headMid = head.slice(prefix, head.length - suffix);
  const middle = middleEdits(baseMid, headMid);
  const edits: Edit[] = [];
  for (let index = 0; index < prefix; index++) {
    const line = base[index];
    if (line !== undefined) {
      edits.push({ kind: 'equal', line });
    }
  }
  edits.push(...middle);
  for (let index = base.length - suffix; index < base.length; index++) {
    const line = base[index];
    if (line !== undefined) {
      edits.push({ kind: 'equal', line });
    }
  }
  return edits;
}

function middleEdits(base: readonly string[], head: readonly string[]): Edit[] {
  if (base.length === 0 && head.length === 0) {
    return [];
  }
  const worst = base.length + head.length;
  if (worst > MAX_DIFF_DISTANCE && !sharesLine(base, head)) {
    return replaceEdits(base, head);
  }
  const limit = Math.min(MAX_DIFF_DISTANCE, worst);
  return myersDiff(base, head, limit) ?? replaceEdits(base, head);
}

function replaceEdits(
  base: readonly string[],
  head: readonly string[],
): Edit[] {
  const edits: Edit[] = [];
  for (const line of base) {
    edits.push({ kind: 'delete', line });
  }
  for (const line of head) {
    edits.push({ kind: 'insert', line });
  }
  return edits;
}

function sharesLine(base: readonly string[], head: readonly string[]): boolean {
  if (base.length === 0 || head.length === 0) {
    return false;
  }
  const [smaller, larger] =
    base.length <= head.length ? [base, head] : [head, base];
  const seen = new Set(smaller);
  for (const line of larger) {
    if (seen.has(line)) {
      return true;
    }
  }
  return false;
}

function commonPrefixLength(
  base: readonly string[],
  head: readonly string[],
): number {
  const limit = Math.min(base.length, head.length);
  let index = 0;
  while (index < limit && base[index] === head[index]) {
    index += 1;
  }
  return index;
}

/**
 * Myers O((N + M) * D) diff. Returns `undefined` when the shortest script is longer than `maxDistance`.
 * Diagonal history is O(D²), not an (N + 1) × (M + 1) table.
 */
function myersDiff(
  base: readonly string[],
  head: readonly string[],
  maxDistance: number,
): Edit[] | undefined {
  const baseLength = base.length;
  const headLength = head.length;
  const ceiling = baseLength + headLength;
  const offset = maxDistance + 1;
  const frontier = new Int32Array(2 * maxDistance + 3);
  frontier[1 + offset] = 0;
  const trace: Int32Array[] = [];

  for (
    let distance = 0;
    distance <= maxDistance && distance <= ceiling;
    distance++
  ) {
    trace.push(frontier.slice());
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const previous = diagonalAt(frontier, diagonal - 1, offset);
      const next = diagonalAt(frontier, diagonal + 1, offset);
      let baseIndex: number;
      if (
        diagonal === -distance ||
        (diagonal !== distance && previous < next)
      ) {
        baseIndex = next;
      } else {
        baseIndex = previous + 1;
      }
      let headIndex = baseIndex - diagonal;
      while (
        baseIndex < baseLength &&
        headIndex < headLength &&
        base[baseIndex] === head[headIndex]
      ) {
        baseIndex += 1;
        headIndex += 1;
      }
      frontier[diagonal + offset] = baseIndex;
      if (baseIndex >= baseLength && headIndex >= headLength) {
        return backtrack(trace, base, head, offset);
      }
    }
  }
  return undefined;
}

function diagonalAt(
  frontier: Int32Array,
  diagonal: number,
  offset: number,
): number {
  const index = diagonal + offset;
  if (index < 0 || index >= frontier.length) {
    return 0;
  }
  return frontier[index] ?? 0;
}

function backtrack(
  trace: readonly Int32Array[],
  base: readonly string[],
  head: readonly string[],
  offset: number,
): Edit[] {
  const edits: Edit[] = [];
  let baseIndex = base.length;
  let headIndex = head.length;
  for (let distance = trace.length - 1; distance >= 0; distance--) {
    const frontier = trace[distance];
    if (frontier === undefined) {
      break;
    }
    const diagonal = baseIndex - headIndex;
    const previous = diagonalAt(frontier, diagonal - 1, offset);
    const next = diagonalAt(frontier, diagonal + 1, offset);
    const down =
      diagonal === -distance || (diagonal !== distance && previous < next);
    const previousDiagonal = down ? diagonal + 1 : diagonal - 1;
    const previousBase = diagonalAt(frontier, previousDiagonal, offset);
    const previousHead = previousBase - previousDiagonal;
    while (baseIndex > previousBase && headIndex > previousHead) {
      const line = base[baseIndex - 1];
      if (line !== undefined) {
        edits.push({ kind: 'equal', line });
      }
      baseIndex -= 1;
      headIndex -= 1;
    }
    if (distance === 0) {
      continue;
    }
    if (baseIndex === previousBase) {
      const line = head[headIndex - 1];
      if (line !== undefined) {
        edits.push({ kind: 'insert', line });
      }
      headIndex -= 1;
    } else {
      const line = base[baseIndex - 1];
      if (line !== undefined) {
        edits.push({ kind: 'delete', line });
      }
      baseIndex -= 1;
    }
  }
  edits.reverse();
  return edits;
}

function toRows(edits: readonly Edit[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const edit of edits) {
    if (edit.kind === 'equal') {
      rows.push({ kind: 'context', line: edit.line, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else if (edit.kind === 'delete') {
      rows.push({
        kind: 'delete',
        line: edit.line,
        oldLine,
        newLine: undefined,
      });
      oldLine += 1;
    } else {
      rows.push({
        kind: 'insert',
        line: edit.line,
        oldLine: undefined,
        newLine,
      });
      newLine += 1;
    }
  }
  return rows;
}

function includedRows(
  rows: readonly DiffRow[],
  contextLines: number,
): boolean[] {
  const included = rows.map(() => false);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row === undefined || row.kind === 'context') {
      continue;
    }
    const from = Math.max(0, index - contextLines);
    const to = Math.min(rows.length - 1, index + contextLines);
    for (let cursor = from; cursor <= to; cursor++) {
      included[cursor] = true;
    }
  }
  return included;
}

function groupHunks(
  rows: readonly DiffRow[],
  included: readonly boolean[],
): DiffRow[][] {
  const hunks: DiffRow[][] = [];
  let current: DiffRow[] | undefined;
  for (let index = 0; index < rows.length; index++) {
    if (included[index] !== true) {
      if (current !== undefined) {
        hunks.push(current);
        current = undefined;
      }
      continue;
    }
    const row = rows[index];
    if (row === undefined) {
      continue;
    }
    if (current === undefined) {
      current = [];
    }
    current.push(row);
  }
  if (current !== undefined) {
    hunks.push(current);
  }
  return hunks;
}

function formatHunk(rows: readonly DiffRow[]): string {
  let oldStart = 0;
  let oldCount = 0;
  let newStart = 0;
  let newCount = 0;
  const body: string[] = [];
  for (const row of rows) {
    if (row.kind === 'insert') {
      if (newCount === 0 && row.newLine !== undefined) {
        newStart = row.newLine;
      }
      newCount += 1;
      body.push(`+${row.line}`);
      continue;
    }
    if (row.kind === 'delete') {
      if (oldCount === 0 && row.oldLine !== undefined) {
        oldStart = row.oldLine;
      }
      oldCount += 1;
      body.push(`-${row.line}`);
      continue;
    }
    if (oldCount === 0 && row.oldLine !== undefined) {
      oldStart = row.oldLine;
    }
    if (newCount === 0 && row.newLine !== undefined) {
      newStart = row.newLine;
    }
    oldCount += 1;
    newCount += 1;
    body.push(` ${row.line}`);
  }
  if (oldCount === 0) {
    oldStart = 0;
  }
  if (newCount === 0) {
    newStart = 0;
  }
  return [
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...body,
  ].join('\n');
}
