import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { createRangeRow } from '@ccb/core/outputState';
import type {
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

function boot(customRoot = ''): BuilderState {
  return host(initialState, {
    type: 'INIT_STATE',
    config: DEFAULT_CONFIG,
    workspaceTree: tree,
    initialSelectedPaths: [],
    customRoot,
    presets: [],
  });
}

function host(
  state: BuilderState,
  message: HostToWebviewMessage,
): BuilderState {
  return reducer(state, { type: 'host', message });
}

function facts(
  workspaceRelPath: string,
  totalLines: number,
  extra: Partial<FileMetadata> = {},
): FileMetadata {
  return {
    workspaceRelPath,
    byteSize: 120,
    isBinary: false,
    totalLines,
    languageId: 'ts',
    ignored: false,
    ...extra,
  };
}

function specsOf(state: BuilderState, path: string): string[] {
  const file = state.files.find(
    (entry) => entry.draft.workspaceRelPath === path,
  );
  return file?.draft.rangeRows.map((row) => row.spec) ?? [];
}

function draftOf(state: BuilderState, path: string) {
  const file = state.files.find(
    (entry) => entry.draft.workspaceRelPath === path,
  );
  if (file === undefined) {
    throw new Error(`missing ${path}`);
  }
  return file.draft;
}

describe('ADD_SELECTED_PATHS', () => {
  it('adds files that are not selected yet, including gitignored files, without dropping the current selection', () => {
    const started = reducer(boot(), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    const next = host(started, {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: [
        'README.md',
        'src/notes.md',
        'src/app.ts',
        '.git/config',
        'missing.ts',
        '',
      ],
      toast: 'Added from Git changes',
    });
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
      'README.md',
      'src/notes.md',
    ]);
    expect(draftOf(next, 'src/notes.md').ignoredHint).toBe(true);
    expect(next.toast).toBe('Added from Git changes');
    expect(next.customRoot).toBe('');
  });

  it('skips files outside the custom root and leaves that root in place', () => {
    const next = host(boot('src'), {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: ['README.md', 'src/one.ts'],
      toast: 'Skipped 1 open tab outside the current root.',
    });
    expect(next.customRoot).toBe('src');
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/one.ts',
    ]);
    expect(next.toast).toBe('Skipped 1 open tab outside the current root.');
  });
});

describe('TOAST_INFO', () => {
  it('shows the host message', () => {
    const next = host(boot(), {
      type: 'TOAST_INFO',
      message: 'No open text tabs found under the current root.',
    });
    expect(next.toast).toBe('No open text tabs found under the current root.');
    expect(next.files).toEqual([]);
  });
});

describe('UPSERT_FILE_RANGES', () => {
  it('checks a new file in ranges mode and keeps files that were already selected', () => {
    const started = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    const next = host(started, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['L1:3', 'L1:3', ' L8 '],
    });
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'README.md',
      'src/app.ts',
    ]);
    expect(draftOf(next, 'README.md').mode).toBe('full');
    expect(draftOf(next, 'src/app.ts').mode).toBe('ranges');
    expect(draftOf(next, 'src/app.ts').modeTouched).toBe(true);
    expect(specsOf(next, 'src/app.ts')).toEqual(['L1:3', 'L8']);
    expect(next.focusedPath).toBe('src/app.ts');
    expect(next.rightTab).toBe('configure');
  });

  it('switches an existing full file to the new ranges', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 40)],
    });
    state = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['L3:8'],
    });
    expect(state.files).toHaveLength(1);
    expect(draftOf(state, 'src/app.ts').mode).toBe('ranges');
    expect(specsOf(state, 'src/app.ts')).toEqual(['L3:8']);
    expect(state.focusedPath).toBe('src/app.ts');
  });

  it('switches description mode to the incoming ranges', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 12)],
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'description',
    });
    state = reducer(state, {
      type: 'set-range-rows',
      path: 'src/app.ts',
      rows: [createRangeRow('L1:2')],
    });
    state = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['L4:5'],
    });
    expect(draftOf(state, 'src/app.ts').mode).toBe('ranges');
    expect(specsOf(state, 'src/app.ts')).toEqual(['L4:5']);
  });

  it('appends range specs that are not already on a ranges file', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'ranges',
    });
    state = reducer(state, {
      type: 'set-range-rows',
      path: 'src/app.ts',
      rows: [createRangeRow('L1:2'), createRangeRow('L8')],
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 30)],
    });
    state = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['L8', 'L10:12'],
    });
    expect(draftOf(state, 'src/app.ts').mode).toBe('ranges');
    expect(specsOf(state, 'src/app.ts')).toEqual(['L1:2', 'L8', 'L10:12']);
  });

  it('keeps a known single-line file in full mode', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/one.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/one.ts', 1)],
    });
    state = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/one.ts',
      rangeSpecs: ['L1'],
    });
    expect(draftOf(state, 'src/one.ts').mode).toBe('full');
    expect(draftOf(state, 'src/one.ts').modeTouched).toBe(true);
    expect(specsOf(state, 'src/one.ts')).toEqual([]);
    expect(state.focusedPath).toBe('src/one.ts');
  });

  it('falls back to full mode once a new file is learned to have one line', () => {
    let state = host(boot(), {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/one.ts',
      rangeSpecs: ['L1'],
    });
    expect(draftOf(state, 'src/one.ts').mode).toBe('ranges');
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/one.ts', 1)],
    });
    expect(draftOf(state, 'src/one.ts').mode).toBe('full');
    expect(specsOf(state, 'src/one.ts')).toEqual([]);
  });

  it('falls back to full mode when a ranged read reports a single line', () => {
    let state = host(boot(), {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/one.ts',
      rangeSpecs: ['L1'],
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/one.ts', 0, { linesDeferred: true })],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/one.ts',
          token: '1',
          totalLines: 1,
          content: 'only',
        },
      ],
    });
    expect(draftOf(state, 'src/one.ts').mode).toBe('full');
    expect(specsOf(state, 'src/one.ts')).toEqual([]);
    expect(draftOf(state, 'src/one.ts').content).toBe('only');
  });

  it('leaves ranges in place when the line count is still deferred', () => {
    let state = host(boot(), {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['L1:4'],
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('src/app.ts', 0, { linesDeferred: true, languageId: 'sql' }),
      ],
    });
    expect(draftOf(state, 'src/app.ts').mode).toBe('ranges');
    expect(specsOf(state, 'src/app.ts')).toEqual(['L1:4']);
    expect(draftOf(state, 'src/app.ts').metadata?.linesDeferred).toBe(true);
  });

  it('resets a custom root that would hide the file and keeps the other selections', () => {
    const started = reducer(boot('src'), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    const next = host(started, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'README.md',
      rangeSpecs: ['L1:2'],
    });
    expect(next.customRoot).toBe('');
    expect(next.toast).toBe(
      'Reset custom root to Workspace Root to include README.md.',
    );
    expect(next.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
      'README.md',
    ]);
    expect(draftOf(next, 'README.md').mode).toBe('ranges');
    expect(specsOf(next, 'README.md')).toEqual(['L1:2']);
  });

  it('realigns cached diff headers when a range outside the custom root resets it', () => {
    let state = reducer(boot('src'), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 1)],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new\n',
          totalLines: 1,
        },
      ],
    });
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'HEAD',
          token: '1:HEAD',
          baseText: 'old\n',
        },
      ],
    });
    expect(draftOf(state, 'src/app.ts').diffText).toContain('--- a/app.ts');
    const next = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'README.md',
      rangeSpecs: ['L1:2'],
    });
    expect(next.customRoot).toBe('');
    expect(draftOf(next, 'src/app.ts').diffText).toContain('--- a/src/app.ts');
    expect(draftOf(next, 'src/app.ts').diffText).not.toContain(
      '--- a/app.ts\n',
    );
  });

  it('does not add a path that is missing from the tree', () => {
    const next = host(boot('src'), {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'missing.ts',
      rangeSpecs: ['L1'],
    });
    expect(next.files).toEqual([]);
    expect(next.customRoot).toBe('src');
    expect(next.toast).toBe('Not a workspace file: missing.ts');
  });
});

describe('task template', () => {
  it('keeps custom task text only while the custom template stays selected', () => {
    let state = reducer(boot(), {
      type: 'set-task-custom-text',
      text: 'Ship the fix.',
    });
    state = reducer(state, { type: 'set-task-template', templateId: 'custom' });
    expect(state.taskTemplateId).toBe('custom');
    expect(state.taskCustomText).toBe('Ship the fix.');
    state = reducer(state, { type: 'set-task-template', templateId: 'review' });
    expect(state.taskTemplateId).toBe('review');
    expect(state.taskCustomText).toBe('');
    state = reducer(state, {
      type: 'set-task-custom-text',
      text: 'Ship the fix.',
    });
    state = reducer(state, { type: 'set-task-template', templateId: 'none' });
    expect(state.taskTemplateId).toBe('none');
    expect(state.taskCustomText).toBe('');
  });
});

describe('inspector controls', () => {
  it('stores the output format and inspector sort', () => {
    let state = reducer(boot(), { type: 'set-output-format', format: 'xml' });
    expect(state.outputFormat).toBe('xml');
    state = reducer(state, { type: 'set-inspector-sort', sort: 'size-desc' });
    expect(state.inspectorSort).toBe('size-desc');
    expect(boot().inspectorSort).toBe('tree');
  });

  it('drops cached diff text when the file changes on disk', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 1)],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new',
          totalLines: 1,
        },
      ],
    });
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'HEAD',
          token: '1:HEAD',
          baseText: 'old',
        },
      ],
    });
    expect(draftOf(state, 'src/app.ts').diffText).toContain('-old');
    state = host(state, {
      type: 'FS_UPDATED',
      workspaceTree: tree,
      changes: { created: [], changed: ['src/app.ts'], deleted: [] },
    });
    expect(draftOf(state, 'src/app.ts').content).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').diffText).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('old');
  });

  it('clears a cached Git blob on every file when the comparison ref changes', () => {
    let state = host(boot(), {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: ['src/app.ts'],
      gitDiffBaseRef: 'main',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 1)],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new',
          totalLines: 1,
        },
      ],
    });
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'main',
          token: '1:main',
          baseText: 'old',
        },
      ],
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'full',
    });
    state = host(state, {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: [],
      gitDiffBaseRef: 'develop',
    });
    expect(state.gitDiffBaseRef).toBe('develop');
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').diffText).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').mode).toBe('full');
  });

  it('turns a range added before metadata into a sensitive description', () => {
    const selected = host(boot(), {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: '.env',
      rangeSpecs: ['L1:2'],
    });
    expect(draftOf(selected, '.env').mode).toBe('ranges');
    const next = host(selected, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('.env', 2, {
          sensitiveMessage: 'Sensitive environment configuration omitted.',
          languageId: 'sh',
        }),
      ],
    });
    expect(draftOf(next, '.env').mode).toBe('description');
    expect(draftOf(next, '.env').sensitive).toBe(true);
    expect(draftOf(next, '.env').rangeRows).toEqual([]);
  });

  it('sets ordinary files to diff and leaves a sensitive file described', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, { type: 'toggle-file', path: '.env' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('src/app.ts', 4),
        facts('.env', 2, {
          sensitiveMessage: 'Sensitive environment configuration omitted.',
          languageId: 'sh',
        }),
      ],
    });
    state = reducer(state, { type: 'set-selected-diff' });
    expect(draftOf(state, 'src/app.ts').mode).toBe('diff');
    expect(draftOf(state, '.env').mode).toBe('description');
    expect(draftOf(state, '.env').sensitive).toBe(true);
  });

  it('leaves files in their current mode when Git is unavailable', () => {
    let state = reducer(
      { ...boot(), gitAvailable: false },
      { type: 'toggle-file', path: 'src/app.ts' },
    );
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 4)],
    });
    state = reducer(state, { type: 'set-selected-diff' });
    expect(draftOf(state, 'src/app.ts').mode).toBe('full');
  });

  it('switches text files to diff and leaves binary files in description mode', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'README.md' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('src/app.ts', 12),
        facts('README.md', 0, { isBinary: true, languageId: '', byteSize: 8 }),
      ],
    });
    state = reducer(state, { type: 'set-selected-diff' });
    expect(draftOf(state, 'src/app.ts').mode).toBe('diff');
    expect(draftOf(state, 'README.md').mode).toBe('description');
  });
});

describe('GIT_STATE_CHANGED', () => {
  it('clears cached diff text when HEAD moves and keeps a pinned commit', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new',
          totalLines: 1,
        },
      ],
    });
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'HEAD',
          token: '1:HEAD',
          baseText: 'old',
        },
      ],
    });
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('old');
    expect(draftOf(state, 'src/app.ts').diffText).toBeDefined();
    const epoch = state.files[0]?.epoch ?? 0;

    state = host(state, { type: 'GIT_STATE_CHANGED' });
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').diffText).toBeUndefined();
    expect(state.files[0]?.epoch).toBeGreaterThan(epoch);

    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '2',
          content: 'new',
          totalLines: 1,
        },
      ],
    });
    state = { ...state, gitDiffBaseRef: 'a'.repeat(40) };
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'a'.repeat(40),
          token: `2:${'a'.repeat(40)}`,
          baseText: 'pinned',
        },
      ],
    });
    const pinnedEpoch = state.files[0]?.epoch ?? 0;
    state = host(state, { type: 'GIT_STATE_CHANGED' });
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('pinned');
    expect(state.files[0]?.epoch).toBe(pinnedEpoch);
  });
});

describe('FILE_DIFF_BASE_RESULTS', () => {
  it('hydrates batched diff bases, records errors, and ignores mismatched refs', () => {
    let state = host(boot(), {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: ['src/app.ts', 'src/one.ts', 'README.md'],
      gitDiffBaseRef: 'main',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/one.ts',
      mode: 'diff',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'README.md',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new app\n',
          totalLines: 1,
        },
        {
          workspaceRelPath: 'src/one.ts',
          token: '1',
          content: 'new one\n',
          totalLines: 1,
        },
        {
          workspaceRelPath: 'README.md',
          token: '1',
          content: 'new readme\n',
          totalLines: 1,
        },
      ],
    });

    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          ref: 'main',
          baseText: 'old app\n',
        },
        {
          workspaceRelPath: 'src/one.ts',
          token: '1',
          ref: 'develop',
          baseText: 'wrong ref\n',
        },
        {
          workspaceRelPath: 'README.md',
          token: '1',
          ref: 'main',
          error: 'could not read diff base',
        },
      ],
    });

    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('old app\n');
    expect(draftOf(state, 'src/app.ts').diffText).toContain('-old app');
    expect(draftOf(state, 'src/app.ts').diffText).toContain('+new app');
    expect(draftOf(state, 'src/one.ts').diffBaseText).toBeUndefined();
    expect(draftOf(state, 'src/one.ts').diffText).toBeUndefined();
    expect(draftOf(state, 'README.md').diffReadError).toBe(
      'could not read diff base',
    );
    expect(draftOf(state, 'README.md').readError).toBeUndefined();
    expect(draftOf(state, 'src/app.ts').readError).toBeUndefined();
  });

  it('keeps a content read error when the diff base arrives, and a diff error when content arrives', () => {
    let state = host(boot(), {
      type: 'ADD_SELECTED_PATHS',
      workspaceRelPaths: ['src/app.ts', 'src/one.ts'],
      gitDiffBaseRef: 'main',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/one.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          error: 'could not read file',
        },
        {
          workspaceRelPath: 'src/one.ts',
          token: '1',
          content: 'next\n',
          totalLines: 1,
        },
      ],
    });
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          ref: 'main',
          baseText: 'old\n',
        },
        {
          workspaceRelPath: 'src/one.ts',
          token: '1',
          ref: 'main',
          error:
            'src/one.ts is larger than 25 MB at main, so a diff was not loaded.',
        },
      ],
    });
    expect(draftOf(state, 'src/app.ts').readError).toBe('could not read file');
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('old\n');
    expect(draftOf(state, 'src/app.ts').diffReadError).toBeUndefined();
    expect(draftOf(state, 'src/one.ts').readError).toBeUndefined();
    expect(draftOf(state, 'src/one.ts').content).toBe('next\n');
    expect(draftOf(state, 'src/one.ts').diffReadError).toContain(
      'larger than 25 MB',
    );
  });
});

describe('FILE_SLICE_RESULT peek', () => {
  it('stores peek text for a file over the hard limit without touching content or slices', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 8000, { byteSize: 400 * 1024 })],
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'ranges',
    });
    state = reducer(state, {
      type: 'set-range-rows',
      path: 'src/app.ts',
      rows: [createRangeRow('L1:2')],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '',
          totalLines: 8000,
          slices: [{ start: 1, end: 2, content: 'a\nb' }],
        },
      ],
    });
    const slices = draftOf(state, 'src/app.ts').rangeSlices;
    expect(slices).toEqual([{ start: 1, end: 2, content: 'a\nb' }]);

    state = host(state, {
      type: 'FILE_SLICE_RESULT',
      workspaceRelPath: 'src/app.ts',
      content: 'peek-only-body',
      totalLines: 8000,
      purpose: 'peek',
      token: '1',
    });
    const peeked = draftOf(state, 'src/app.ts');
    expect(peeked.peekContent).toBe('peek-only-body');
    expect(peeked.content).toBeUndefined();
    expect(peeked.rangeSlices).toEqual(slices);
    expect(peeked.readError).toBeUndefined();
    expect(peeked.metadata?.totalLines).toBe(8000);
    expect(peeked.metadata?.linesDeferred).toBe(false);

    state = host(state, {
      type: 'FS_UPDATED',
      workspaceTree: tree,
      changes: { created: [], changed: ['src/app.ts'], deleted: [] },
    });
    expect(draftOf(state, 'src/app.ts').peekContent).toBeUndefined();
  });

  it('still loads peek text into content when the file is under the hard limit', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', 2)],
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULT',
      workspaceRelPath: 'src/app.ts',
      content: 'full-body',
      totalLines: 2,
      purpose: 'peek',
      token: '1',
    });
    const draft = draftOf(state, 'src/app.ts');
    expect(draft.content).toBe('full-body');
    expect(draft.peekContent).toBeUndefined();
  });
});

describe('file epochs', () => {
  it('does not reuse a file epoch after a change, uncheck, and recheck', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    const selected = state.files[0]?.epoch ?? 0;
    state = host(state, {
      type: 'FS_UPDATED',
      workspaceTree: tree,
      changes: { created: [], changed: ['src/app.ts'], deleted: [] },
    });
    const changed = state.files[0]?.epoch ?? 0;
    expect(changed).toBeGreaterThan(selected);
    expect(state.nextEpoch).toBeGreaterThan(changed);

    state = host(state, { type: 'CONFIG_UPDATED', config: DEFAULT_CONFIG });
    const configured = state.files[0]?.epoch ?? 0;
    expect(configured).toBeGreaterThan(changed);
    expect(state.nextEpoch).toBeGreaterThan(configured);

    state = reducer(state, { type: 'uncheck', path: 'src/app.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    const reselected = state.files[0]?.epoch ?? 0;
    expect(reselected).toBeGreaterThan(configured);
    expect(state.nextEpoch).toBeGreaterThan(reselected);
  });

  it('keeps a cached diff when HEAD moves and the comparison is a SHA-256 commit', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    state = host(state, {
      type: 'FILE_SLICE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          token: '1',
          content: 'new',
          totalLines: 1,
        },
      ],
    });
    state = { ...state, gitDiffBaseRef: 'ab'.repeat(32) };
    state = host(state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'ab'.repeat(32),
          token: `1:${'ab'.repeat(32)}`,
          baseText: 'pinned',
        },
      ],
    });
    const pinnedEpoch = state.files[0]?.epoch ?? 0;
    state = host(state, { type: 'GIT_STATE_CHANGED' });
    expect(draftOf(state, 'src/app.ts').diffBaseText).toBe('pinned');
    expect(state.files[0]?.epoch).toBe(pinnedEpoch);
  });
});

describe('range identity', () => {
  it('treats 1:3, L1:3, and L1:L3 as one range row', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'UPSERT_FILE_RANGES',
      workspaceRelPath: 'src/app.ts',
      rangeSpecs: ['1:3', 'L1:3', 'L1:L3', 'L4'],
    });
    expect(specsOf(state, 'src/app.ts')).toEqual(['L1:3', 'L4']);
  });
});

describe('curated selection copy', () => {
  it('uses the singular when one path is skipped', () => {
    const next = reducer(boot(), {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          entries: [
            { path: 'src/app.ts', mode: 'full' },
            { path: 'missing.ts', mode: 'full' },
          ],
        },
      },
    });
    expect(next.toast).toBe(
      'Skipped 1 path that is missing, outside the root, or not a file.',
    );
  });

  it('uses the plural when several paths are skipped', () => {
    const next = reducer(boot(), {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          entries: [
            { path: 'src/app.ts', mode: 'full' },
            { path: 'missing.ts', mode: 'full' },
            { path: 'also-missing.ts', mode: 'full' },
          ],
        },
      },
    });
    expect(next.toast).toBe(
      'Skipped 2 paths that are missing, outside the root, or not files.',
    );
  });
});
