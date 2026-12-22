import { fileExtension } from './paths';
import type { LimitLevel, OutputMode } from './types';

export const BYTES_PER_KB = 1024;
export const BINARY_SAMPLE_BYTES = 8000;
/** Line ranges may read a file up to this size. Larger files are refused. */
export const MAX_RANGED_FILE_BYTES = 25 * 1024 * 1024;
/** Eager line counting always covers at least this much, even below a tiny hard limit. */
const INSPECT_TEXT_FLOOR_BYTES = 5 * 1024 * 1024;

/**
 * Largest file whose lines are counted during metadata inspection.
 * At least 5 MB, and always at least the per-file hard limit, so a file that
 * can still be shown in full has a real line count.
 */
export function maxInspectTextBytes(fileHardLimitKB: number): number {
  return Math.max(fileHardLimitKB * BYTES_PER_KB, INSPECT_TEXT_FLOOR_BYTES);
}

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'pdf',
  'zip',
  'tar',
  'gz',
  'woff',
  'woff2',
  'ttf',
  'exe',
  'dll',
  'so',
  'dylib',
  'wasm',
]);

export interface EffectiveContent {
  mode: OutputMode;
  content: string;
  ranges?: readonly { start: number; end: number; content?: string }[];
  description?: string;
}

/** True when the path's extension is a known binary type. Does not read bytes. */
export function isBinaryPath(relativePath: string): boolean {
  const extension = fileExtension(relativePath);
  return extension !== undefined && BINARY_EXTENSIONS.has(extension);
}

/** True when any of the first {@link BINARY_SAMPLE_BYTES} bytes is `0x00`. */
export function bufferHasNullByte(
  buffer: Uint8Array,
  sampleBytes = BINARY_SAMPLE_BYTES,
): boolean {
  const limit = Math.min(buffer.length, sampleBytes);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Binary when the extension is in the fast-path list, or the sampled bytes
 * contain a null byte. A known binary extension does not need `content`.
 */
export function isBinary(relativePath: string, content?: Uint8Array): boolean {
  if (isBinaryPath(relativePath)) {
    return true;
  }
  if (content === undefined) {
    return false;
  }
  return bufferHasNullByte(content);
}

/**
 * Split on `/\r?\n/`. A trailing newline does not add an empty selectable line.
 * `""` has 0 lines, `"a\n"` has 1, and `"a\n\n"` has 2 (`"a"` and `""`).
 */
export function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const parts = content.split(/\r?\n/);
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

export function lineCount(content: string): number {
  return splitLines(content).length;
}

/** Convert CRLF to LF without dropping a trailing blank line. Text with no CR is returned as-is. */
export function normalizeLineEndings(content: string): string {
  return content.indexOf('\r') === -1
    ? content
    : content.replace(/\r\n/g, '\n');
}

/** CRLF to LF, then trim. Missing text becomes `""`. */
export function normalizeTrimmedText(value: string | undefined): string {
  return normalizeLineEndings(value ?? '').trim();
}

/** CRLF to LF, then trim. Missing or blank text becomes `undefined`. */
export function normalizeOptionalText(
  value: string | undefined,
): string | undefined {
  const normalized = normalizeTrimmedText(value);
  return normalized === '' ? undefined : normalized;
}

/** Inclusive 1-based slice joined with `\n`. Out-of-bounds ranges yield `""`. */
export function sliceLines(
  lines: readonly string[],
  start: number,
  end: number,
): string {
  if (start > end) {
    return '';
  }
  const from = Math.max(1, start);
  const to = Math.min(lines.length, end);
  if (from > to) {
    return '';
  }
  return lines.slice(from - 1, to).join('\n');
}

const nodeBufferByteLength: ((value: string) => number) | undefined = (() => {
  const host = globalThis as {
    Buffer?: { byteLength?: (value: string, encoding: string) => number };
  };
  const byteLength = host.Buffer?.byteLength;
  if (typeof byteLength !== 'function') {
    return undefined;
  }
  return (value: string) => byteLength(value, 'utf8');
})();

/** UTF-8 byte length without allocating a `Uint8Array`. Node uses `Buffer.byteLength`. */
export function utf8ByteLength(value: string): number {
  if (nodeBufferByteLength !== undefined) {
    return nodeBufferByteLength(value);
  }
  return utf8ByteLengthFallback(value);
}

/** Browser and worker path. A surrogate pair is 4 bytes; a lone surrogate is 3. */
export function utf8ByteLengthFallback(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next !== undefined && next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Payload that counts toward the per-file limit.
 * Prepended notes are not part of this input, so they cannot affect the result.
 */
export function effectiveBytes(file: EffectiveContent): number {
  switch (file.mode) {
    case 'full':
    case 'outline':
      return utf8ByteLength(file.content);
    case 'ranges':
      return rangePayloadBytes(file.content, file.ranges ?? []);
    case 'description':
      return utf8ByteLength(file.description ?? '');
    case 'diff':
      return utf8ByteLength(file.content);
    default: {
      const unreachable: never = file.mode;
      return unreachable;
    }
  }
}

function rangePayloadBytes(
  content: string,
  ranges: readonly { start: number; end: number; content?: string }[],
): number {
  if (ranges.every((range) => range.content !== undefined)) {
    return ranges.reduce(
      (sum, range) => sum + utf8ByteLength(range.content ?? ''),
      0,
    );
  }
  const lines = splitLines(content);
  let total = 0;
  for (const range of ranges) {
    total += utf8ByteLength(
      range.content ?? sliceLines(lines, range.start, range.end),
    );
  }
  return total;
}

/**
 * `byteLength > hard` is `hard`.
 * `soft < byteLength <= hard` is `soft`.
 * `byteLength <= soft` is `ok`.
 * Limits are in kibibytes (`1 KB = 1024 bytes`).
 */
export function classifyByteLimit(
  byteLength: number,
  softLimitKB: number,
  hardLimitKB: number,
): LimitLevel {
  const soft = softLimitKB * BYTES_PER_KB;
  const hard = hardLimitKB * BYTES_PER_KB;
  if (byteLength > hard) {
    return 'hard';
  }
  if (byteLength > soft) {
    return 'soft';
  }
  return 'ok';
}

export function classifyFileLimit(
  byteLength: number,
  softLimitKB: number,
  hardLimitKB: number,
): LimitLevel {
  return classifyByteLimit(byteLength, softLimitKB, hardLimitKB);
}
