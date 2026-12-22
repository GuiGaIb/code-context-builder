import { describe, expect, it } from 'vitest';
import { DEFAULT_PART_MAX_KB } from '../src/partAutoPacker';
import { isPresetDirty } from '../src/presetDirty';
import type {
  ContextPreset,
  PresetSnapshot,
  SavedPresetFile,
} from '../src/protocol';

const anchor = {
  sliceHash: 'abc',
  headLine: 'const login',
  tailLine: 'return user',
  spanLength: 4,
};

function preset(overrides: Partial<ContextPreset> = {}): ContextPreset {
  return {
    name: 'Auth',
    scope: 'local',
    documentTitle: 'Auth Flow',
    customRoot: 'src',
    updatedAt: '2026-01-01T00:00:00.000Z',
    files: [file('src/app.ts', 'full')],
    ...overrides,
  };
}

function file(
  path: string,
  mode: SavedPresetFile['mode'],
  extra: Partial<SavedPresetFile> = {},
): SavedPresetFile {
  return { workspaceRelPath: path, mode, ...extra };
}

function snapshot(overrides: Partial<PresetSnapshot> = {}): PresetSnapshot {
  return {
    documentTitle: 'Auth Flow',
    customRoot: 'src',
    files: [file('src/app.ts', 'full')],
    ...overrides,
  };
}

describe('isPresetDirty', () => {
  it('is clean when no preset is applied', () => {
    expect(isPresetDirty(undefined, snapshot())).toBe(false);
  });

  it('is clean when the snapshot matches the preset, including normalized blanks and anchors', () => {
    const applied = preset({
      documentPreamble: '  Trace the login bug.  \r\n',
      taskCustomText: '   ',
      scrubReplacements: {},
      files: [
        file('src/app.ts', 'ranges', {
          description: '  ',
          ranges: [{ spec: ' L1:4 ', prependedText: ' entry ', anchor }],
        }),
      ],
    });
    const current = snapshot({
      documentPreamble: 'Trace the login bug.',
      files: [
        file('src/app.ts', 'ranges', {
          ranges: [
            {
              spec: 'L1:4',
              prependedText: 'entry',
              anchor: { ...anchor, sliceHash: 'changed' },
            },
          ],
        }),
      ],
    });
    expect(isPresetDirty(applied, current)).toBe(false);
    expect(isPresetDirty(preset({ taskTemplateId: 'none' }), snapshot())).toBe(
      false,
    );
    expect(
      isPresetDirty(
        preset({ scrubReplacements: { b: '2', a: '1' } }),
        snapshot({ scrubReplacements: { a: '1', b: '2' } }),
      ),
    ).toBe(false);
  });

  it('treats an omitted output format as the config default', () => {
    expect(isPresetDirty(preset(), snapshot(), 'xml')).toBe(false);
    expect(
      isPresetDirty(preset(), snapshot({ outputFormat: 'xml' }), 'xml'),
    ).toBe(false);
    expect(
      isPresetDirty(preset(), snapshot({ outputFormat: 'markdown' }), 'xml'),
    ).toBe(true);
    expect(
      isPresetDirty(
        preset({ outputFormat: 'markdown' }),
        snapshot({ outputFormat: 'markdown' }),
        'xml',
      ),
    ).toBe(false);
  });

  it('is dirty when files, modes, ranges, preamble, task, or scrub rules change', () => {
    const applied = preset({
      documentPreamble: 'Trace the login bug.',
      taskTemplateId: 'review',
      scrubReplacements: { Client: 'Acme' },
      files: [
        file('src/app.ts', 'ranges', {
          ranges: [{ spec: 'L1:4', prependedText: 'entry' }],
        }),
        file('src/auth.ts', 'full'),
      ],
    });
    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [
            file('src/app.ts', 'ranges', {
              ranges: [{ spec: 'L1:4', prependedText: 'entry' }],
            }),
            file('src/auth.ts', 'full'),
          ],
        }),
      ),
    ).toBe(false);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [
            file('src/app.ts', 'ranges', {
              ranges: [{ spec: 'L1:4', prependedText: 'entry' }],
            }),
          ],
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [
            file('src/auth.ts', 'full'),
            file('src/app.ts', 'ranges', {
              ranges: [{ spec: 'L1:4', prependedText: 'entry' }],
            }),
          ],
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [file('src/app.ts', 'full'), file('src/auth.ts', 'full')],
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [
            file('src/app.ts', 'ranges', {
              ranges: [{ spec: 'L2:4', prependedText: 'entry' }],
            }),
            file('src/auth.ts', 'full'),
          ],
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: [
            file('src/app.ts', 'ranges', {
              ranges: [{ spec: 'L1:4', prependedText: 'changed' }],
            }),
            file('src/auth.ts', 'full'),
          ],
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Different goal.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Acme' },
          files: applied.files,
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'explain-bug',
          scrubReplacements: { Client: 'Acme' },
          files: applied.files,
        }),
      ),
    ).toBe(true);

    expect(
      isPresetDirty(
        applied,
        snapshot({
          documentPreamble: 'Trace the login bug.',
          taskTemplateId: 'review',
          scrubReplacements: { Client: 'Other' },
          files: applied.files,
        }),
      ),
    ).toBe(true);
  });

  it('is dirty when a split part title, preamble, or file list changes', () => {
    const partFiles = [file('src/app.ts', 'full')];
    const applied = preset({
      mode: 'split',
      files: partFiles,
      parts: [
        { id: 'api', title: 'API', preamble: 'Handlers', files: partFiles },
      ],
    });
    const current = snapshot({
      mode: 'split',
      files: partFiles,
      parts: [
        { id: 'api', title: 'API', preamble: 'Handlers', files: partFiles },
      ],
      targetPartMaxKB: DEFAULT_PART_MAX_KB,
    });
    expect(isPresetDirty(applied, current)).toBe(false);
    expect(
      isPresetDirty(applied, {
        ...current,
        parts: [
          { id: 'api', title: 'Web', preamble: 'Handlers', files: partFiles },
        ],
      }),
    ).toBe(true);
    expect(
      isPresetDirty(applied, {
        ...current,
        parts: [
          { id: 'api', title: 'API', preamble: 'Routes', files: partFiles },
        ],
      }),
    ).toBe(true);
    expect(
      isPresetDirty(applied, {
        ...current,
        parts: [
          {
            id: 'api',
            title: 'API',
            preamble: 'Handlers',
            files: [file('src/web.ts', 'full')],
          },
        ],
      }),
    ).toBe(true);
  });

  it('is dirty when a split part pin is toggled and clean when it is toggled back', () => {
    const partFiles = [file('src/app.ts', 'full')];
    const applied = preset({
      mode: 'split',
      files: partFiles,
      parts: [{ id: 'api', title: 'API', files: partFiles }],
    });
    const current = snapshot({
      mode: 'split',
      files: partFiles,
      parts: [{ id: 'api', title: 'API', files: partFiles }],
      targetPartMaxKB: DEFAULT_PART_MAX_KB,
    });
    expect(isPresetDirty(applied, current)).toBe(false);
    expect(
      isPresetDirty(applied, {
        ...current,
        parts: [{ id: 'api', title: 'API', pinned: true, files: partFiles }],
      }),
    ).toBe(true);
    expect(
      isPresetDirty(
        preset({
          mode: 'split',
          files: partFiles,
          parts: [{ id: 'api', title: 'API', pinned: true, files: partFiles }],
        }),
        {
          ...current,
          parts: [{ id: 'api', title: 'API', pinned: true, files: partFiles }],
        },
      ),
    ).toBe(false);
  });
});
