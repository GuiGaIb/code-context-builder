import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import type {
  ContextPreset,
  FileMetadata,
  HostToWebviewMessage,
  WorkspaceTreeNode,
} from '@ccb/core/protocol';
import { initialState, reducer, type BuilderState } from '../src/state/reducer';

const tree: WorkspaceTreeNode = {
  name: '',
  workspaceRelPath: '',
  kind: 'directory',
  ignored: false,
  children: [
    {
      name: 'src',
      workspaceRelPath: 'src',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'app.ts',
          workspaceRelPath: 'src/app.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'one.ts',
          workspaceRelPath: 'src/one.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'notes.md',
          workspaceRelPath: 'src/notes.md',
          kind: 'file',
          ignored: true,
        },
      ],
    },
    {
      name: 'README.md',
      workspaceRelPath: 'README.md',
      kind: 'file',
      ignored: false,
    },
    { name: '.env', workspaceRelPath: '.env', kind: 'file', ignored: false },
  ],
};

const preset: ContextPreset = {
  name: 'Auth',
  scope: 'local',
  documentTitle: 'Auth Flow',
  documentPreamble: '  Trace the login bug.\r\n',
  customRoot: 'src',
  updatedAt: '2026-11-25T08:00:00.000Z',
  files: [
    {
      workspaceRelPath: 'src/app.ts',
      mode: 'ranges',
      prependedFileText: 'Handler',
      ranges: [{ spec: 'L1:4', prependedText: 'entry' }, { spec: 'L15' }],
    },
    {
      workspaceRelPath: 'src/notes.md',
      mode: 'description',
      sensitive: true,
      description: 'Secrets omitted.',
    },
    { workspaceRelPath: 'src/deleted.ts', mode: 'full' },
    { workspaceRelPath: 'README.md', mode: 'full' },
  ],
};

function boot(): BuilderState {
  return reducer(initialState, {
    type: 'host',
    message: {
      type: 'INIT_STATE',
      config: DEFAULT_CONFIG,
      workspaceTree: tree,
      initialSelectedPaths: [],
      customRoot: '',
      presets: [preset],
    },
  });
}

function draftOf(state: BuilderState, path: string) {
  const file = state.files.find(
    (entry) => entry.draft.workspaceRelPath === path,
  );
  if (file === undefined) {
    throw new Error(`missing ${path}`);
  }
  return file;
}

describe('preset hydration', () => {
  it('replaces the selection and hydrates modes, notes, and ranges', () => {
    const started = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    const next = reducer(started, { type: 'apply-preset', preset });

    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
      'src/notes.md',
    ]);
    expect(next.customRoot).toBe('src');
    expect(next.documentTitle).toBe('Auth Flow');
    expect(next.titleEdited).toBe(true);
    expect(next.documentPreamble).toBe('Trace the login bug.');
    expect(next.preambleEdited).toBe(true);
    expect(next.focusedPath).toBe('src/app.ts');
    expect(next.expanded).toEqual(['src']);
    expect(next.toast).toBe(
      "Loaded preset 'Auth' (skipped 2 missing files: src/deleted.ts, README.md).",
    );
    expect(next.missingPresetPaths).toEqual(['src/deleted.ts', 'README.md']);
    expect(next.activePresetName).toBe('Auth');
    expect(next.activePresetScope).toBe('local');
    expect(
      reducer(next, { type: 'clear-missing-presets' }).missingPresetPaths,
    ).toEqual([]);
    expect(
      reducer(next, { type: 'host', message: { type: 'PRESET_OVERWRITTEN' } })
        .missingPresetPaths,
    ).toEqual([]);

    const app = draftOf(next, 'src/app.ts');
    expect(app.draft.mode).toBe('ranges');
    expect(app.draft.modeTouched).toBe(true);
    expect(app.draft.prependedFileText).toBe('Handler');
    expect(
      app.draft.rangeRows.map((row) => ({
        spec: row.spec,
        prependedText: row.prependedText,
      })),
    ).toEqual([
      { spec: 'L1:4', prependedText: 'entry' },
      { spec: 'L15', prependedText: '' },
    ]);
    expect(app.draft.content).toBeUndefined();
    expect(app.draft.metadata).toBeUndefined();
    expect(app.metaEpoch).not.toBe(app.epoch);

    const notes = draftOf(next, 'src/notes.md');
    expect(notes.draft.mode).toBe('description');
    expect(notes.draft.sensitive).toBe(true);
    expect(notes.draft.description).toBe('Secrets omitted.');
    expect(notes.draft.descriptionEdited).toBe(true);
    expect(notes.draft.ignoredHint).toBe(true);
  });

  it('falls back to the workspace root when the saved directory is gone', () => {
    const next = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        ...preset,
        customRoot: 'apps/api',
        files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
      },
    });
    expect(next.customRoot).toBe('');
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'README.md',
    ]);
    expect(next.toast).toBe(
      'Custom root "apps/api" no longer exists. Loaded preset \'Auth\' from the workspace root.',
    );
  });

  it('reports a missing root and missing files together', () => {
    const next = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        ...preset,
        customRoot: 'apps/api',
        files: [
          { workspaceRelPath: 'README.md', mode: 'full' },
          { workspaceRelPath: 'gone.ts', mode: 'full' },
        ],
      },
    });
    expect(next.toast).toBe(
      'Custom root "apps/api" no longer exists. Loaded preset \'Auth\' from the workspace root (skipped 1 missing file: gone.ts).',
    );
    expect(next.missingPresetPaths).toEqual(['gone.ts']);
  });

  it('loads metadata on the new epoch and keeps a one-line file in full mode', () => {
    const loaded = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        ...preset,
        customRoot: '',
        files: [
          {
            workspaceRelPath: 'src/one.ts',
            mode: 'ranges',
            ranges: [{ spec: 'L1' }],
          },
        ],
      },
    });
    const tracked = draftOf(loaded, 'src/one.ts');
    const facts: FileMetadata = {
      workspaceRelPath: 'src/one.ts',
      byteSize: 4,
      isBinary: false,
      totalLines: 1,
      languageId: 'ts',
      ignored: false,
    };
    const next = reducer(loaded, {
      type: 'host',
      message: { type: 'FILE_DATA_RESULT', payload: [facts] },
    });
    const draft = draftOf(next, 'src/one.ts').draft;
    expect(draftOf(next, 'src/one.ts').metaEpoch).toBe(tracked.epoch);
    expect(draft.mode).toBe('full');
    expect(draft.modeTouched).toBe(true);
    expect(draft.rangeRows).toEqual([]);
    expect(draft.metadata?.totalLines).toBe(1);
  });

  it('clears the active preset when that preset is deleted', () => {
    const loaded = reducer(boot(), { type: 'apply-preset', preset });
    const next = reducer(loaded, {
      type: 'host',
      message: { type: 'PRESETS_UPDATED', presets: [] },
    });
    expect(next.activePresetName).toBe('');
    expect(next.activePresetScope).toBeUndefined();
    expect(next.presets).toEqual([]);
  });

  it('stores the preset list from init and later updates', () => {
    const started = boot();
    expect(started.presets).toEqual([preset]);
    const shared: ContextPreset = { ...preset, name: 'API', scope: 'shared' };
    const next = reducer(started, {
      type: 'host',
      message: { type: 'PRESETS_UPDATED', presets: [preset, shared] },
    });
    expect(next.presets.map((entry) => entry.name)).toEqual(['Auth', 'API']);
    expect(next.files).toEqual(started.files);
  });

  it('replaces the selection from a curated payload and keeps per-range notes', () => {
    const started = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    const next = reducer(started, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          customRoot: 'src',
          documentTitle: 'Feature',
          documentPreamble: 'How it works.\r\n',
          entries: [
            {
              path: 'src/app.ts',
              mode: 'ranges',
              prependedFileText: 'Entry',
              ranges: [{ spec: 'L15:60', prependedText: 'Validates headers' }],
            },
            { path: 'README.md', mode: 'full' },
            { path: '../secrets.env', mode: 'full' },
            { path: '.git/config', mode: 'full' },
          ],
        },
      },
    });
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
    ]);
    expect(next.customRoot).toBe('src');
    expect(next.documentTitle).toBe('Feature');
    expect(next.documentPreamble).toBe('How it works.');
    expect(next.toast).toContain('Skipped 3 paths');
    const app = draftOf(next, 'src/app.ts');
    expect(app.draft.prependedFileText).toBe('Entry');
    expect(
      app.draft.rangeRows.map((row) => ({
        spec: row.spec,
        prependedText: row.prependedText,
      })),
    ).toEqual([{ spec: 'L15:60', prependedText: 'Validates headers' }]);
    expect(app.draft.content).toBeUndefined();
  });

  it('restores a git diff ref from a curated snapshot and clears it with the selection or a preset', () => {
    const started = reducer(boot(), {
      type: 'host',
      message: {
        type: 'ADD_SELECTED_PATHS',
        workspaceRelPaths: ['src/app.ts'],
        gitDiffBaseRef: 'develop',
      },
    });
    expect(started.gitDiffBaseRef).toBe('develop');
    const restored = reducer(started, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          gitDiffBaseRef: 'main',
          entries: [{ path: 'src/app.ts', mode: 'diff' }],
        },
      },
    });
    expect(restored.gitDiffBaseRef).toBe('main');
    expect(restored.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
    ]);
    const cleared = reducer(restored, { type: 'clear-selection' });
    expect(cleared.gitDiffBaseRef).toBeUndefined();
    expect(cleared.files).toEqual([]);
    const applied = reducer(restored, { type: 'apply-preset', preset });
    expect(applied.gitDiffBaseRef).toBeUndefined();
    const uncommitted = reducer(restored, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          gitDiffBaseRef: null,
          entries: [{ path: 'src/app.ts', mode: 'full' }],
        },
      },
    });
    expect(uncommitted.gitDiffBaseRef).toBeUndefined();
  });

  it('appends curated files and merges range notes onto an existing file', () => {
    const started = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    const next = reducer(started, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'append',
          entries: [
            {
              path: 'README.md',
              ranges: [{ spec: 'L1:2', prependedText: 'intro' }],
            },
            {
              path: 'src/app.ts',
              prependedFileText: 'Handler',
              ranges: [{ spec: 'L4:8', prependedText: 'core' }],
            },
          ],
        },
      },
    });
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'README.md',
      'src/app.ts',
    ]);
    expect(next.customRoot).toBe('');
    const readme = draftOf(next, 'README.md');
    expect(readme.draft.mode).toBe('ranges');
    expect(
      readme.draft.rangeRows.map((row) => ({
        spec: row.spec,
        prependedText: row.prependedText,
      })),
    ).toEqual([{ spec: 'L1:2', prependedText: 'intro' }]);
    const app = draftOf(next, 'src/app.ts');
    expect(app.draft.mode).toBe('ranges');
    expect(app.draft.prependedFileText).toBe('Handler');
    expect(
      app.draft.rangeRows.map((row) => ({
        spec: row.spec,
        prependedText: row.prependedText,
      })),
    ).toEqual([{ spec: 'L4:8', prependedText: 'core' }]);
  });

  it('forces a tampered sensitive preset back to a description', () => {
    const secret = {
      workspaceRelPath: '.env',
      byteSize: 20,
      isBinary: false,
      totalLines: 2,
      languageId: 'sh',
      ignored: false,
      sensitiveMessage: 'Sensitive environment configuration omitted.',
    };
    const full = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        ...preset,
        name: 'Review',
        scope: 'shared',
        customRoot: '',
        files: [{ workspaceRelPath: '.env', mode: 'full' }],
      },
    });
    const fromFull = reducer(full, {
      type: 'host',
      message: { type: 'FILE_DATA_RESULT', payload: [secret] },
    });
    expect(draftOf(fromFull, '.env').draft).toMatchObject({
      sensitive: true,
      mode: 'description',
      description: 'Sensitive environment configuration omitted.',
      rangeRows: [],
    });

    const ranged = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        ...preset,
        name: 'Review',
        scope: 'shared',
        customRoot: '',
        files: [
          {
            workspaceRelPath: '.env',
            mode: 'ranges',
            sensitive: false,
            ranges: [{ spec: 'L1:2' }],
          },
        ],
      },
    });
    const fromRanges = reducer(ranged, {
      type: 'host',
      message: { type: 'FILE_DATA_RESULT', payload: [secret] },
    });
    expect(draftOf(fromRanges, '.env').draft).toMatchObject({
      sensitive: true,
      mode: 'description',
      description: 'Sensitive environment configuration omitted.',
      rangeRows: [],
    });
  });

  it('records a successful save without clearing the selection', () => {
    const started = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    const message: HostToWebviewMessage = {
      type: 'SAVE_SUCCESS',
      savedPath: '/tmp/auth-flow.md',
    };
    const next = reducer(started, { type: 'host', message });
    expect(next.saved).toBe(true);
    expect(next.files).toHaveLength(1);
    expect(reducer(next, { type: 'clear-saved' }).saved).toBe(false);
  });

  it('hydrates split mode, parts, preambles, and targetPartMaxKB from APPLY_CURATED_SELECTION and resets on standalone', () => {
    const split = reducer(boot(), {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          mode: 'split',
          documentTitle: 'Full Repo',
          documentPreamble: 'Shared overview.',
          targetPartMaxKB: 175,
          entries: [
            { path: 'README.md', mode: 'full' },
            { path: 'src/app.ts', mode: 'full' },
          ],
          parts: [
            {
              id: 'docs',
              title: 'Part 1: Docs',
              preamble: 'Docs note.',
              filePaths: ['README.md'],
            },
            { id: 'app', title: 'Part 2: App', filePaths: ['src/app.ts'] },
          ],
        },
      },
    });
    expect(split.presetMode).toBe('split');
    expect(split.targetPartMaxKB).toBe(175);
    expect(split.activePartId).toBe('docs');
    expect(split.parts).toEqual([
      {
        id: 'docs',
        title: 'Part 1: Docs',
        preamble: 'Docs note.',
        filePaths: ['README.md'],
      },
      {
        id: 'app',
        title: 'Part 2: App',
        preamble: '',
        filePaths: ['src/app.ts'],
      },
    ]);

    const standalone = reducer(split, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          mode: 'standalone',
          entries: [{ path: 'README.md', mode: 'full' }],
        },
      },
    });
    expect(standalone.presetMode).toBe('standalone');
    expect(standalone.parts).toEqual([]);
  });

  it('refuses a diff preset when git is unavailable and a ranges preset on a sensitive file', () => {
    const noGit = reducer(boot(), {
      type: 'host',
      message: { type: 'SESSION_META', gitAvailable: false },
    });
    const diff = reducer(noGit, {
      type: 'apply-preset',
      preset: {
        name: 'Diff',
        scope: 'local',
        documentTitle: 'Diff',
        customRoot: '',
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
      },
    });
    expect(draftOf(diff, 'src/app.ts').draft.mode).toBe('full');
    expect(draftOf(diff, 'src/app.ts').draft.modeTouched).toBe(true);

    const sensitive = reducer(boot(), {
      type: 'apply-preset',
      preset: {
        name: 'Secret',
        scope: 'local',
        documentTitle: 'Secret',
        customRoot: '',
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [
          {
            workspaceRelPath: 'src/app.ts',
            mode: 'ranges',
            sensitive: true,
            ranges: [{ spec: 'L1:3' }],
          },
        ],
      },
    });
    expect(draftOf(sensitive, 'src/app.ts').draft.mode).toBe('description');
    expect(draftOf(sensitive, 'src/app.ts').draft.rangeRows).toEqual([]);
  });
});
