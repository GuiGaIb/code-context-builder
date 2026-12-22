import { describe, expect, it } from 'vitest';
import {
  attachRangeAnchors,
  collectPresetDriftWarnings,
  readAnchorText,
  relocatePresetFiles,
  relocateSavedRanges,
} from '../src/presetAnchors';
import { computeRangeAnchor } from '../src/rangeDrift';
import type { SavedPresetFile } from '../src/protocol';

const original = ['alpha', 'beta', 'gamma', 'delta'];

describe('preset anchors', () => {
  it('attaches an anchor for one valid range and drops a stale anchor on a bad spec', async () => {
    const files: SavedPresetFile[] = [
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [
          {
            spec: 'L1:2',
            anchor: {
              sliceHash: 'stale',
              headLine: 'nope',
              tailLine: 'nope',
              spanLength: 2,
            },
          },
          { spec: 'L1:2, L4' },
        ],
      },
    ];
    const attached = await attachRangeAnchors(files, async () => ({
      status: 'text',
      text: original.join('\n'),
    }));
    expect(attached[0]?.ranges).toHaveLength(3);
    expect(attached[0]?.ranges?.[0]?.anchor).toEqual(
      computeRangeAnchor(original, 1, 2),
    );
    expect(attached[0]?.ranges?.[1]).toMatchObject({
      spec: 'L1:2',
      anchor: computeRangeAnchor(original, 1, 2),
    });
    expect(attached[0]?.ranges?.[2]).toMatchObject({
      spec: 'L4',
      anchor: computeRangeAnchor(original, 4, 4),
    });
  });

  it('relocates a shifted range and leaves a comma spec in place', () => {
    const anchor = computeRangeAnchor(original, 1, 2);
    const file: SavedPresetFile = {
      workspaceRelPath: 'src/app.ts',
      mode: 'ranges',
      ranges: [
        { spec: 'L1:2', anchor },
        { spec: 'L1:2, L4', anchor },
      ],
    };
    const relocated = relocateSavedRanges(file, ['pad', ...original]);
    expect(relocated.ranges?.[0]?.spec).toBe('L2:3');
    expect(relocated.ranges?.[0]?.anchor?.sliceHash).toBe(anchor?.sliceHash);
    expect(relocated.ranges?.[1]?.spec).toBe('L1:2, L4');
  });

  it('warns about missing files and ranges that cannot be parsed as one span', async () => {
    const anchor = computeRangeAnchor(original, 2, 3);
    const files: SavedPresetFile[] = [
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L2:3', anchor }, { spec: 'L1:2, L4' }],
      },
      { workspaceRelPath: 'src/gone.ts', mode: 'full' },
    ];
    const warnings = await collectPresetDriftWarnings(
      files,
      ['src/gone.ts'],
      async (path) =>
        path === 'src/app.ts'
          ? { status: 'text', text: ['pad', ...original].join('\n') }
          : { status: 'missing' },
    );
    expect(warnings).toContain('src/gone.ts no longer exists on disk');
    expect(
      warnings.some((warning) =>
        warning.includes('src/app.ts L2:3 drifted; suggested L3:4'),
      ),
    ).toBe(true);
    expect(warnings.some((warning) => warning.includes('L1:2, L4'))).toBe(
      false,
    );
  });

  it('anchors each span of a comma spec and does not warn when those lines are unchanged', async () => {
    const files: SavedPresetFile[] = [
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L1:2, L4' }],
      },
    ];
    const attached = await attachRangeAnchors(files, async () => ({
      status: 'text',
      text: original.join('\n'),
    }));
    expect(attached[0]?.ranges?.map((range) => range.spec)).toEqual([
      'L1:2',
      'L4',
    ]);
    expect(attached[0]?.ranges?.[0]?.anchor).toEqual(
      computeRangeAnchor(original, 1, 2),
    );
    expect(attached[0]?.ranges?.[1]?.anchor).toEqual(
      computeRangeAnchor(original, 4, 4),
    );
    const warnings = await collectPresetDriftWarnings(
      attached,
      [],
      async () => ({ status: 'text', text: original.join('\n') }),
    );
    expect(warnings).toEqual([]);
  });

  it('relocates a drifted range before a headless render and keeps an unmatched anchor', async () => {
    const anchor = computeRangeAnchor(original, 1, 2);
    const files: SavedPresetFile[] = [
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L1:2', anchor, prependedText: 'entry' }],
      },
      { workspaceRelPath: 'src/full.ts', mode: 'full' },
    ];
    const shifted = ['pad', ...original].join('\n');
    const relocated = await relocatePresetFiles(files, async (path) =>
      path === 'src/app.ts'
        ? { status: 'text', text: shifted }
        : { status: 'text', text: 'export const full = 1;\n' },
    );
    expect(relocated.files[1]).toEqual(files[1]);
    expect(relocated.files[0]?.ranges?.[0]?.spec).toBe('L2:3');
    expect(relocated.files[0]?.ranges?.[0]?.prependedText).toBe('entry');
    expect(relocated.files[0]?.ranges?.[0]?.anchor).toEqual(
      computeRangeAnchor(['pad', ...original], 2, 3),
    );
    expect(relocated.warnings).toEqual([
      'src/app.ts L1:2 drifted; relocated to L2:3',
    ]);
  });

  it('keeps an existing drift anchor when saving a title change', async () => {
    const stale = {
      sliceHash: 'stale',
      headLine: 'alpha',
      tailLine: 'beta',
      spanLength: 2,
    };
    const files: SavedPresetFile[] = [
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L1:2', anchor: stale }, { spec: 'L4' }],
      },
    ];
    const attached = await attachRangeAnchors(
      files,
      async () => ({ status: 'text', text: original.join('\n') }),
      {
        preserveExistingAnchors: true,
      },
    );
    expect(attached[0]?.ranges?.[0]?.anchor).toEqual(stale);
    expect(attached[0]?.ranges?.[1]?.anchor).toEqual(
      computeRangeAnchor(original, 4, 4),
    );
  });

  it('does not read a sensitive, binary, or oversized file while attaching anchors', async () => {
    const reads: string[] = [];
    const access = {
      async fileSize(path: string): Promise<number> {
        reads.push(`size:${path}`);
        if (path === 'huge.ts') {
          return 26 * 1024 * 1024;
        }
        return 4;
      },
      async readFileSample(path: string): Promise<Uint8Array> {
        reads.push(`sample:${path}`);
        if (path === 'blob.dat') {
          return Uint8Array.of(0);
        }
        return new TextEncoder().encode('text');
      },
      async readFileBytes(path: string): Promise<Uint8Array> {
        reads.push(`bytes:${path}`);
        return new TextEncoder().encode('secret');
      },
    };
    const sensitive = { '**/.env': 'omit' };
    expect(await readAnchorText(access, '.env', sensitive)).toEqual({
      status: 'skip',
    });
    expect(await readAnchorText(access, 'logo.png', sensitive)).toEqual({
      status: 'skip',
    });
    expect(await readAnchorText(access, 'huge.ts', sensitive)).toEqual({
      status: 'skip',
    });
    expect(await readAnchorText(access, 'blob.dat', sensitive)).toEqual({
      status: 'skip',
    });
    expect(reads).toEqual(['size:huge.ts', 'size:blob.dat', 'sample:blob.dat']);
    expect(reads.some((read) => read.startsWith('bytes:'))).toBe(false);

    const warnings = await collectPresetDriftWarnings(
      [
        {
          workspaceRelPath: '.env',
          mode: 'ranges',
          ranges: [{ spec: 'L1:2' }],
        },
      ],
      [],
      () => readAnchorText(access, '.env', sensitive),
    );
    expect(warnings).toEqual([]);
  });
});
