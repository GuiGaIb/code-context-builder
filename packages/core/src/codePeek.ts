import { parseRangeSpec } from './rangeParser';

/** Line numbers already covered by a saved range spec. Invalid specs are ignored. */
export function coveredLineNumbers(
  specs: readonly string[],
  totalLines: number,
): Set<number> {
  const covered = new Set<number>();
  if (totalLines <= 0) {
    return covered;
  }
  for (const spec of specs) {
    const parsed = parseRangeSpec(spec, totalLines);
    if (!parsed.ok) {
      continue;
    }
    for (const range of parsed.ranges) {
      for (let line = range.start; line <= range.end; line += 1) {
        covered.add(line);
      }
    }
  }
  return covered;
}

/**
 * Next line whose text contains `needle`, searching from `start` and wrapping once.
 * Line numbers are 1-based. Returns 0 when nothing matches.
 */
export function findPeekLine(
  lines: readonly string[],
  needle: string,
  start: number,
): number {
  const folded = needle.trim().toLowerCase();
  if (folded === '' || lines.length === 0) {
    return 0;
  }
  const origin = (((start - 1) % lines.length) + lines.length) % lines.length;
  for (let offset = 0; offset < lines.length; offset += 1) {
    const index = (origin + offset) % lines.length;
    const line = lines[index];
    if (line !== undefined && line.toLowerCase().includes(folded)) {
      return index + 1;
    }
  }
  return 0;
}
