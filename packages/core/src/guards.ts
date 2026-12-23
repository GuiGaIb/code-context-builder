import type { RangeAnchor } from './rangeDrift';
import type { OutputMode } from './types';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isOutputMode(value: unknown): value is OutputMode {
  return (
    value === 'full' ||
    value === 'ranges' ||
    value === 'outline' ||
    value === 'diff' ||
    value === 'description'
  );
}

/** A missing or malformed anchor is ignored. The range itself stays. */
export function parseRangeAnchor(value: unknown): RangeAnchor | undefined {
  if (
    !isRecord(value) ||
    typeof value.sliceHash !== 'string' ||
    value.sliceHash.trim() === ''
  ) {
    return undefined;
  }
  if (
    typeof value.headLine !== 'string' ||
    typeof value.tailLine !== 'string'
  ) {
    return undefined;
  }
  if (
    typeof value.spanLength !== 'number' ||
    !Number.isInteger(value.spanLength) ||
    value.spanLength < 1
  ) {
    return undefined;
  }
  return {
    sliceHash: value.sliceHash,
    headLine: value.headLine,
    tailLine: value.tailLine,
    spanLength: value.spanLength,
  };
}

/**
 * Normalize a split-part KB budget: reject non-finite numbers and non-numbers,
 * round to the nearest integer, and reject anything below 1 KB.
 */
export function normalizePartMaxKB(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  const rounded = Math.round(value);
  return rounded >= 1 ? rounded : undefined;
}
