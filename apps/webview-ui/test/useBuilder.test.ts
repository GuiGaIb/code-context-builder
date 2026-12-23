import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { normalizePartMaxKB } from '@ccb/core/guards';
import {
  createRangeRow,
  setRangeRows,
  createDraft,
  setMode,
} from '@ccb/core/outputState';
import { canonicalRangeSpec } from '@ccb/core/rangeParser';
import type {
  FileMetadata,
  HostToWebviewMessage,
  WorkspaceTreeNode,
} from '@ccb/core/protocol';
import { commitPartMaxKBInput } from '../src/components/AppHeader';
import {
  presetSnapshot,
  sessionSyncPayload,
} from '../src/state/presetSnapshot';
import { initialState, reducer, type BuilderState } from '../src/state/reducer';
import { BuilderRequestCoordinator } from '../src/state/builderRequests';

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
      ],
    },
    {
      name: '.env',
      workspaceRelPath: '.env',
      kind: 'file',
      ignored: false,
    },
  ],
};

function boot(gitAvailable = true): BuilderState {
  return reducer(initialState, {
    type: 'host',
    message: {
      type: 'INIT_STATE',
      config: DEFAULT_CONFIG,
      workspaceTree: tree,
      initialSelectedPaths: [],
      customRoot: '',
      presets: [],
      gitAvailable,
    },
  });
}

function facts(
  workspaceRelPath: string,
  epoch: number,
  overrides: Partial<FileMetadata> = {},
): FileMetadata {
  return {
    workspaceRelPath,
    displayRelPath: workspaceRelPath,
    byteSize: 40,
    isBinary: false,
    totalLines: 10,
    languageId: 'typescript',
    ignored: false,
    epoch,
    ...overrides,
  };
}

function deliver(
  coordinator: BuilderRequestCoordinator,
  state: BuilderState,
  message: HostToWebviewMessage,
): BuilderState {
  const accepted = coordinator.receiveHostMessage(message, state.files);
  if (accepted === undefined) {
    return state;
  }
  return reducer(state, { type: 'host', message: accepted });
}

describe('A1: tokened diff-base and content replies', () => {
  it('drops a late diff-base reply after GIT_STATE_CHANGED and requests a new base', () => {
    const coordinator = new BuilderRequestCoordinator();
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });

    const metaReqs = coordinator.collectRequests(state);
    expect(metaReqs).toHaveLength(1);
    expect(metaReqs[0]?.type).toBe('LOAD_FILE_METADATA');

    const epoch1 = state.files[0]!.epoch;
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch1)],
    });

    const readReqs = coordinator.collectRequests(state);
    const diffReq1 = readReqs.find((m) => m.type === 'GET_FILE_DIFF_BASES');
    expect(diffReq1).toBeDefined();
    expect(
      diffReq1?.type === 'GET_FILE_DIFF_BASES' && diffReq1.items[0]?.token,
    ).toBe(`${epoch1}:HEAD`);

    // HEAD moves while the first diff-base read is still in flight.
    state = deliver(coordinator, state, { type: 'GIT_STATE_CHANGED' });
    const epoch2 = state.files[0]!.epoch;
    expect(epoch2).toBeGreaterThan(epoch1);

    // Late reply for epoch1 arrives and must be dropped.
    state = deliver(coordinator, state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'HEAD',
          token: `${epoch1}:HEAD`,
          baseText: 'stale-old-base\n',
        },
      ],
    });
    expect(state.files[0]?.draft.diffBaseText).toBeUndefined();

    // New metadata arrives for epoch2, and the coordinator requests a new diff base.
    const metaReqs2 = coordinator.collectRequests(state);
    expect(metaReqs2.some((m) => m.type === 'LOAD_FILE_METADATA')).toBe(true);
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch2)],
    });

    const readReqs2 = coordinator.collectRequests(state);
    const diffReq2 = readReqs2.find((m) => m.type === 'GET_FILE_DIFF_BASES');
    expect(diffReq2).toBeDefined();
    expect(
      diffReq2?.type === 'GET_FILE_DIFF_BASES' && diffReq2.items[0]?.token,
    ).toBe(`${epoch2}:HEAD`);

    state = deliver(coordinator, state, {
      type: 'FILE_DIFF_BASE_RESULTS',
      items: [
        {
          workspaceRelPath: 'src/app.ts',
          ref: 'HEAD',
          token: `${epoch2}:HEAD`,
          baseText: 'fresh-new-base\n',
        },
      ],
    });
    expect(state.files[0]?.draft.diffBaseText).toBe('fresh-new-base\n');
  });

  it('checks token and epoch on single-file peek replies', () => {
    const coordinator = new BuilderRequestCoordinator();
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    const epoch1 = state.files[0]!.epoch;
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('src/app.ts', epoch1, { byteSize: 400 * 1024, totalLines: 5000 }),
      ],
    });

    const peekReq = coordinator.createPeekRequest(
      'src/app.ts',
      state.files,
      state.config,
    );
    expect(peekReq).toMatchObject({
      type: 'GET_FILE_CONTENT_SLICE',
      workspaceRelPath: 'src/app.ts',
      purpose: 'peek',
      token: String(epoch1),
      epoch: epoch1,
    });

    // Wrong token is dropped.
    state = deliver(coordinator, state, {
      type: 'FILE_SLICE_RESULT',
      workspaceRelPath: 'src/app.ts',
      purpose: 'peek',
      token: '999',
      content: 'wrong',
      totalLines: 5000,
    });
    expect(state.files[0]?.draft.peekContent).toBeUndefined();

    // Matching token + epoch is accepted.
    state = deliver(coordinator, state, {
      type: 'FILE_SLICE_RESULT',
      workspaceRelPath: 'src/app.ts',
      purpose: 'peek',
      token: String(epoch1),
      content: 'peek-ok',
      totalLines: 5000,
    });
    expect(state.files[0]?.draft.peekContent).toBe('peek-ok');
  });
});

describe('A2: epoch-checked per-file HOST_ERROR', () => {
  it('drops an error from an older request after the file epoch was bumped', () => {
    const coordinator = new BuilderRequestCoordinator();
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    const epoch1 = state.files[0]!.epoch;
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch1)],
    });
    const req1 = coordinator.collectRequests(state);
    expect(req1.some((m) => m.type === 'GET_FILE_CONTENT_SLICES')).toBe(true);

    // File changes on disk -> epoch bumps to epoch2.
    state = deliver(coordinator, state, {
      type: 'FS_UPDATED',
      workspaceTree: tree,
      changes: { created: [], changed: ['src/app.ts'], deleted: [] },
    });
    const epoch2 = state.files[0]!.epoch;
    expect(epoch2).toBeGreaterThan(epoch1);

    // Late HOST_ERROR from epoch1 arrives.
    state = deliver(coordinator, state, {
      type: 'HOST_ERROR',
      message: 'Old read failed',
      workspaceRelPath: 'src/app.ts',
      epoch: epoch1,
      token: String(epoch1),
    });

    expect(state.files[0]?.draft.readError).toBeUndefined();

    // Current epoch2 request is NOT blocked.
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch2)],
    });
    const req2 = coordinator.collectRequests(state);
    const contentReq2 = req2.find((m) => m.type === 'GET_FILE_CONTENT_SLICES');
    expect(contentReq2).toBeDefined();
    expect(
      contentReq2?.type === 'GET_FILE_CONTENT_SLICES' &&
        contentReq2.items[0]?.token,
    ).toBe(String(epoch2));
  });

  it('sets readError and blocks retries when HOST_ERROR matches the current epoch', () => {
    const coordinator = new BuilderRequestCoordinator();
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    const epoch1 = state.files[0]!.epoch;
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch1)],
    });
    expect(
      coordinator
        .collectRequests(state)
        .some((m) => m.type === 'GET_FILE_CONTENT_SLICES'),
    ).toBe(true);

    state = deliver(coordinator, state, {
      type: 'HOST_ERROR',
      message: 'Permission denied',
      workspaceRelPath: 'src/app.ts',
      epoch: epoch1,
      token: String(epoch1),
    });
    expect(state.files[0]?.draft.readError).toBe('Permission denied');

    // Retries stay blocked while nothing has changed.
    expect(coordinator.collectRequests(state)).toEqual([]);

    // Once the file changes on disk, a new epoch request is allowed.
    state = deliver(coordinator, state, {
      type: 'FS_UPDATED',
      workspaceTree: tree,
      changes: { created: [], changed: ['src/app.ts'], deleted: [] },
    });
    const epoch2 = state.files[0]!.epoch;
    state = deliver(coordinator, state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts', epoch2)],
    });
    expect(
      coordinator
        .collectRequests(state)
        .some((m) => m.type === 'GET_FILE_CONTENT_SLICES'),
    ).toBe(true);
  });
});

describe('A3: leave diff mode when Git goes away', () => {
  it('moves diff-mode drafts to full and keeps sensitive files in description when gitAvailable becomes false', () => {
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    state = reducer(state, { type: 'toggle-file', path: '.env' });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_DATA_RESULT',
        payload: [
          facts('src/app.ts', state.files[0]!.epoch),
          facts('.env', state.files[1]!.epoch, {
            sensitiveMessage: 'Sensitive environment file omitted.',
          }),
        ],
      },
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/app.ts',
      mode: 'diff',
    });
    expect(state.files[0]?.draft.mode).toBe('diff');
    expect(state.files[1]?.draft.mode).toBe('description');

    state = reducer(state, {
      type: 'host',
      message: {
        type: 'SESSION_META',
        gitAvailable: false,
      },
    });

    expect(state.gitAvailable).toBe(false);
    expect(state.files[0]?.draft.mode).toBe('full');
    expect(state.files[1]?.draft.mode).toBe('description');
  });
});

describe('A4: single rule for split-part budget', () => {
  it('normalizes budgets identically across core, presetSnapshot, and header commit helper', () => {
    for (const bad of [0.4, 0, -5, Number.NaN, '10', undefined, null]) {
      expect(normalizePartMaxKB(bad)).toBeUndefined();
    }
    expect(normalizePartMaxKB(10.6)).toBe(11);
    expect(normalizePartMaxKB(0.5)).toBe(1);

    const draft = createDraft('src/app.ts', false);
    const snap = presetSnapshot({
      mode: 'split',
      documentTitle: 'Doc',
      documentPreamble: '',
      customRoot: '',
      files: [draft],
      parts: [{ id: 'p1', title: 'Part 1', filePaths: ['src/app.ts'] }],
      targetPartMaxKB: 10.6,
    });
    expect(snap.targetPartMaxKB).toBe(11);

    const badSnap = presetSnapshot({
      mode: 'split',
      documentTitle: 'Doc',
      documentPreamble: '',
      customRoot: '',
      files: [draft],
      parts: [{ id: 'p1', title: 'Part 1', filePaths: ['src/app.ts'] }],
      targetPartMaxKB: 0.4,
    });
    expect(badSnap.targetPartMaxKB).toBeUndefined();

    const sync = sessionSyncPayload({
      mode: 'split',
      documentTitle: 'Doc',
      documentPreamble: '',
      customRoot: '',
      totalSizeAck: false,
      files: [draft],
      parts: [{ id: 'p1', title: 'Part 1', filePaths: ['src/app.ts'] }],
      targetPartMaxKB: 10.6,
    });
    expect(sync.targetPartMaxKB).toBe(11);

    // Header commit helper: only emits one update for "190" on commit and rejects invalid input.
    expect(commitPartMaxKBInput('190', 100)).toEqual({
      display: '190',
      next: 190,
    });
    expect(commitPartMaxKBInput('10.6', 100)).toEqual({
      display: '11',
      next: 11,
    });
    expect(commitPartMaxKBInput('0.4', 190)).toEqual({ display: '190' });
    expect(commitPartMaxKBInput('190', 190)).toEqual({ display: '190' });
  });
});

describe('A5: canonical range specs everywhere', () => {
  it('canonicalizes single- and multi-span specs and merges notes on duplicate rows', () => {
    expect(canonicalRangeSpec('1:3')).toBe('L1:3');
    expect(canonicalRangeSpec('L1:3')).toBe('L1:3');
    expect(canonicalRangeSpec('L1:L3')).toBe('L1:3');
    expect(canonicalRangeSpec('1:2,5')).toBe('L1:2, L5');

    // setRangeRows canonicalizes and merges duplicate rows without dropping notes.
    const draft = setRangeRows(
      setMode(createDraft('src/app.ts', false), 'ranges'),
      [
        createRangeRow('1:3', 'First note'),
        createRangeRow('L1:L3', 'Second note'),
        createRangeRow('1:2,5', 'Multi-span'),
      ],
    );
    expect(
      draft.rangeRows.map((row) => ({
        spec: row.spec,
        note: row.prependedText,
      })),
    ).toEqual([
      { spec: 'L1:3', note: 'First note\nSecond note' },
      { spec: 'L1:2, L5', note: 'Multi-span' },
    ]);

    // Curated append merges duplicate rows and keeps both notes.
    let state = reducer(boot(true), {
      type: 'toggle-file',
      path: 'src/app.ts',
    });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'replace',
          entries: [
            {
              path: 'src/app.ts',
              mode: 'ranges',
              ranges: [
                { spec: '1:3', prependedText: 'Note A' },
                { spec: 'L1:L3', prependedText: 'Note B' },
              ],
            },
          ],
        },
      },
    });
    expect(
      state.files[0]?.draft.rangeRows.map((row) => ({
        spec: row.spec,
        note: row.prependedText,
      })),
    ).toEqual([{ spec: 'L1:3', note: 'Note A\nNote B' }]);

    // Appending L1:3 with a third note joins into the same single row.
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'APPLY_CURATED_SELECTION',
        payload: {
          action: 'append',
          entries: [
            {
              path: 'src/app.ts',
              mode: 'ranges',
              ranges: [{ spec: 'L1:3', prependedText: 'Note C' }],
            },
          ],
        },
      },
    });
    expect(
      state.files[0]?.draft.rangeRows.map((row) => ({
        spec: row.spec,
        note: row.prependedText,
      })),
    ).toEqual([{ spec: 'L1:3', note: 'Note A\nNote B\nNote C' }]);
  });
});
