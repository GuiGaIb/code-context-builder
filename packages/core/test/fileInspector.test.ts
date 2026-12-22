import { describe, expect, it } from 'vitest';
import {
  BYTES_PER_KB,
  bufferHasNullByte,
  classifyFileLimit,
  effectiveBytes,
  isBinary,
  lineCount,
  MAX_RANGED_FILE_BYTES,
  maxInspectTextBytes,
  normalizeLineEndings,
  sliceLines,
  splitLines,
  utf8ByteLength,
  utf8ByteLengthFallback,
} from '../src/fileInspector';

describe('inspect size caps', () => {
  it('counts lines up to the larger of 5 MB and the hard limit, and caps ranged reads at 25 MB', () => {
    expect(maxInspectTextBytes(250)).toBe(5 * 1024 * 1024);
    expect(maxInspectTextBytes(10 * 1024)).toBe(10 * 1024 * BYTES_PER_KB);
    expect(MAX_RANGED_FILE_BYTES).toBe(25 * 1024 * 1024);
  });
});

describe('isBinary', () => {
  it('treats known binary extensions as binary without reading bytes', () => {
    expect(isBinary('assets/photo.png')).toBe(true);
    expect(isBinary('assets/photo.PNG')).toBe(true);
    expect(isBinary('lib/native.so')).toBe(true);
    expect(isBinary('font.woff2')).toBe(true);
    expect(isBinary('mod.wasm')).toBe(true);
  });

  it('detects a null byte only inside the first 8000 bytes', () => {
    const atStart = new Uint8Array([0x61, 0x00, 0x62]);
    expect(isBinary('src/a.ts', atStart)).toBe(true);

    const atSampleEnd = new Uint8Array(8000);
    atSampleEnd.fill(0x61);
    atSampleEnd[7999] = 0;
    expect(bufferHasNullByte(atSampleEnd)).toBe(true);
    expect(isBinary('src/a.ts', atSampleEnd)).toBe(true);

    const pastSample = new Uint8Array(8001);
    pastSample.fill(0x61);
    pastSample[8000] = 0;
    expect(isBinary('src/a.ts', pastSample)).toBe(false);

    expect(isBinary('src/a.ts')).toBe(false);
    expect(isBinary('src/a.ts', new Uint8Array([0x61, 0x62]))).toBe(false);
  });
});

describe('splitLines', () => {
  it('drops one trailing newline and keeps a blank line before it', () => {
    expect(splitLines('')).toEqual([]);
    expect(lineCount('only')).toBe(1);
    expect(lineCount('only\n')).toBe(1);
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
    expect(splitLines('a\r\nb\r\n')).toEqual(['a', 'b']);
    expect(normalizeLineEndings('alpha\r\nbeta\r\n\r\n')).toBe(
      'alpha\nbeta\n\n',
    );
    expect(lineCount(normalizeLineEndings('alpha\r\nbeta\r\n\r\n'))).toBe(3);
    expect(splitLines(normalizeLineEndings('alpha\nbeta\n\n'))).toEqual([
      'alpha',
      'beta',
      '',
    ]);
    expect(sliceLines(['a', 'b', 'c', 'd'], 1, 4)).toBe('a\nb\nc\nd');
    expect(sliceLines(['a', 'b', 'c', 'd'], 2, 2)).toBe('b');
  });
});

describe('effectiveBytes and classifyFileLimit', () => {
  const softKB = 50;
  const hardKB = 250;

  it('classifies a 300 KB payload as hard, a 65 KB slice as soft, and a 2 KB slice as ok', () => {
    const hardPayload = 'a'.repeat(300 * BYTES_PER_KB);
    expect(effectiveBytes({ mode: 'full', content: hardPayload })).toBe(
      300 * BYTES_PER_KB,
    );
    expect(
      classifyFileLimit(
        effectiveBytes({ mode: 'full', content: hardPayload }),
        softKB,
        hardKB,
      ),
    ).toBe('hard');

    const softLine = 'b'.repeat(65 * BYTES_PER_KB);
    const softFile = `${softLine}\nx\n`;
    const softBytes = effectiveBytes({
      mode: 'ranges',
      content: softFile,
      ranges: [{ start: 1, end: 1 }],
    });
    expect(softBytes).toBe(65 * BYTES_PER_KB);
    expect(classifyFileLimit(softBytes, softKB, hardKB)).toBe('soft');

    const okLine = 'c'.repeat(2 * BYTES_PER_KB);
    const okBytes = effectiveBytes({
      mode: 'ranges',
      content: `${okLine}\nx\n`,
      ranges: [{ start: 1, end: 1 }],
    });
    expect(okBytes).toBe(2 * BYTES_PER_KB);
    expect(classifyFileLimit(okBytes, softKB, hardKB)).toBe('ok');
  });

  it('treats the soft limit as inclusive on the ok side and the hard limit as inclusive on the soft side', () => {
    expect(classifyFileLimit(softKB * BYTES_PER_KB, softKB, hardKB)).toBe('ok');
    expect(classifyFileLimit(softKB * BYTES_PER_KB + 1, softKB, hardKB)).toBe(
      'soft',
    );
    expect(classifyFileLimit(hardKB * BYTES_PER_KB, softKB, hardKB)).toBe(
      'soft',
    );
    expect(classifyFileLimit(hardKB * BYTES_PER_KB + 1, softKB, hardKB)).toBe(
      'hard',
    );
  });

  it('sizes description text instead of the original file and sums range slices separately', () => {
    const original = 'a'.repeat(300 * BYTES_PER_KB);
    const description = '_Binary file omitted_';
    expect(
      effectiveBytes({ mode: 'description', content: original, description }),
    ).toBe(Buffer.byteLength(description, 'utf8'));

    expect(
      effectiveBytes({
        mode: 'ranges',
        content: 'aaaa\nbb',
        ranges: [
          { start: 1, end: 1 },
          { start: 2, end: 2 },
        ],
      }),
    ).toBe(6);

    expect(effectiveBytes({ mode: 'full', content: 'é' })).toBe(2);
    expect(effectiveBytes({ mode: 'full', content: 'a\r\n' })).toBe(3);
  });

  it('counts UTF-8 bytes for surrogate pairs without allocating', () => {
    expect(utf8ByteLength('A')).toBe(1);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('€')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('\uD800')).toBe(3);
    expect(utf8ByteLengthFallback('😀')).toBe(utf8ByteLength('😀'));
    expect(utf8ByteLengthFallback('é€')).toBe(utf8ByteLength('é€'));
  });
});
