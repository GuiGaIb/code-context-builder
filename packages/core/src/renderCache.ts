import { createBoundedCache, type BoundedCache } from './boundedCache';
import { normalizeLineEndings } from './fileInspector';
import type { CompiledRedactor, RedactResult } from './secretRedactor';

const redactedByRedactor = new WeakMap<
  CompiledRedactor,
  BoundedCache<RedactResult>
>();
const wrappedBlocks = createBoundedCache<string>();

/** Redact normalized LF text, reusing the previous result for the same redactor and body. */
export function cachedRedact(
  content: string,
  redactor: CompiledRedactor | undefined,
): RedactResult {
  const normalized = normalizeLineEndings(content);
  if (redactor === undefined) {
    return { text: normalized, matchCount: 0, occurrences: [] };
  }
  let bucket = redactedByRedactor.get(redactor);
  if (bucket === undefined) {
    bucket = createBoundedCache<RedactResult>();
    redactedByRedactor.set(redactor, bucket);
  }
  const hit = bucket.get(normalized);
  if (hit !== undefined) {
    return hit;
  }
  const result = redactor.redact(normalized);
  bucket.set(normalized, result, normalized.length + result.text.length);
  return result;
}

/** Cache a fenced or XML-wrapped body. `build` runs only on a miss. */
export function cachedWrapped(
  kind: 'fence' | 'xml',
  key: string,
  build: () => string,
): string {
  const cacheKey = `${kind}\0${key}`;
  const hit = wrappedBlocks.get(cacheKey);
  if (hit !== undefined) {
    return hit;
  }
  const value = build();
  wrappedBlocks.set(cacheKey, value, cacheKey.length + value.length);
  return value;
}
