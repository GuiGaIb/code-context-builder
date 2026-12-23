import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { BYTES_PER_KB } from '@ccb/core/fileInspector';
import { classifyTotalLimit } from '@ccb/core/markdownGenerator';
import { computeRangeAnchor } from '@ccb/core/rangeDrift';
import {
  copyBlockers,
  fileLimitState,
  unackedWarningCount,
  unmatchedDriftBlocks,
} from '@ccb/core/outputState';
import type {
  ContextPreset,
  FileMetadata,
  WorkspaceTreeNode,
} from '@ccb/core/protocol';
import { presetSnapshot } from '../src/state/presetSnapshot';
import { initialState, reducer, type BuilderState } from '../src/state/reducer';

const tree: WorkspaceTreeNode = {
  name: '',
  workspaceRelPath: '',
  kind: 'directory',
  ignored: false,
  children: [
    {
      name: 'apps',
      workspaceRelPath: 'apps',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'api.ts',
          workspaceRelPath: 'apps/api.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'web.ts',
          workspaceRelPath: 'apps/web.ts',
          kind: 'file',
          ignored: false,
        },
      ],
    },
    {
      name: 'packages',
      workspaceRelPath: 'packages',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'db.ts',
          workspaceRelPath: 'packages/db.ts',
          kind: 'file',
          ignored: false,
        },
      ],
    },
    {
      name: 'README.md',
      workspaceRelPath: 'README.md',
      kind: 'file',
      ignored: false,
    },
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
      presets: [],
    },
  });
}

function facts(workspaceRelPath: string, byteSize: number): FileMetadata {
  return {
    workspaceRelPath,
    byteSize,
    isBinary: false,
    totalLines: 20,
    languageId: 'ts',
    ignored: false,
  };
}

describe('split reducer state machine', () => {
  it('seeds Part 1 on standalone -> split and preserves files on split -> standalone', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'packages/db.ts' });

    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });
    expect(state.presetMode).toBe('split');
    expect(state.parts).toHaveLength(1);
    expect(state.parts[0]?.filePaths).toEqual([
      'apps/api.ts',
      'packages/db.ts',
    ]);
    expect(state.activePartId).toBe(state.parts[0]?.id);

    state = reducer(state, { type: 'set-preset-mode', mode: 'standalone' });
    expect(state.presetMode).toBe('standalone');
    expect(state.files.map((f) => f.draft.workspaceRelPath)).toEqual([
      'apps/api.ts',
      'packages/db.ts',
    ]);
  });

  it('adds, updates, moves files 1:1 across parts, and reassigns orphans on delete', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'apps/web.ts' });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });

    state = reducer(state, { type: 'add-part' });
    expect(state.parts).toHaveLength(2);
    const part1 = state.parts[0]!.id;
    const part2 = state.parts[1]!.id;
    expect(state.activePartId).toBe(part2);

    // Selecting a new file while Part 2 is active adds it to Part 2 only
    state = reducer(state, { type: 'toggle-file', path: 'packages/db.ts' });
    expect(state.parts[0]?.filePaths).toEqual(['apps/api.ts', 'apps/web.ts']);
    expect(state.parts[1]?.filePaths).toEqual(['packages/db.ts']);

    // Move apps/web.ts from Part 1 -> Part 2 (1:1 invariant)
    state = reducer(state, {
      type: 'move-file-to-part',
      path: 'apps/web.ts',
      targetPartId: part2,
    });
    expect(state.parts[0]?.filePaths).toEqual(['apps/api.ts']);
    expect(state.parts[1]?.filePaths).toEqual([
      'packages/db.ts',
      'apps/web.ts',
    ]);

    // Update Part 2 metadata
    state = reducer(state, {
      type: 'update-part',
      partId: part2,
      title: 'Web & DB',
      preamble: 'Client and schema slice',
    });
    expect(state.parts[1]?.title).toBe('Web & DB');
    expect(state.parts[1]?.preamble).toBe('Client and schema slice');

    // Snapshot preserves split mode and part membership
    const snap = presetSnapshot({
      mode: state.presetMode,
      documentTitle: state.documentTitle,
      documentPreamble: state.documentPreamble,
      customRoot: state.customRoot,
      files: state.files.map((f) => f.draft),
      parts: state.parts,
      targetPartMaxKB: state.targetPartMaxKB,
    });
    expect(snap.mode).toBe('split');
    expect(
      snap.parts?.map((p) => p.files.map((f) => f.workspaceRelPath)),
    ).toEqual([['apps/api.ts'], ['packages/db.ts', 'apps/web.ts']]);

    // Deleting Part 2 reassigns its files to Part 1 and switches activePartId
    state = reducer(state, { type: 'delete-part', partId: part2 });
    expect(state.parts).toHaveLength(1);
    expect(state.activePartId).toBe(part1);
    expect(state.parts[0]?.filePaths).toEqual([
      'apps/api.ts',
      'packages/db.ts',
      'apps/web.ts',
    ]);

    // Cannot delete the last remaining part
    const unchanged = reducer(state, { type: 'delete-part', partId: part1 });
    expect(unchanged.parts).toHaveLength(1);
  });

  it('prunes unchecked and root-excluded files from split parts', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'README.md' });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });

    state = reducer(state, { type: 'uncheck', path: 'apps/api.ts' });
    expect(state.parts[0]?.filePaths).toEqual(['README.md']);

    state = reducer(state, { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, {
      type: 'host',
      message: { type: 'CUSTOM_ROOT_UPDATED', customRoot: 'apps' },
    });
    expect(state.parts[0]?.filePaths).toEqual(['apps/api.ts']);
  });

  it('auto-packs selected files into parts under targetPartMaxKB', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'apps/web.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'packages/db.ts' });

    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_DATA_RESULT',
        payload: [
          facts('apps/api.ts', 1200),
          facts('apps/web.ts', 1200),
          facts('packages/db.ts', 1200),
        ],
      },
    });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_SLICE_RESULTS',
        items: [
          {
            workspaceRelPath: 'apps/api.ts',
            token: '1',
            content: 'a'.repeat(1200),
            totalLines: 20,
          },
          {
            workspaceRelPath: 'apps/web.ts',
            token: '1',
            content: 'b'.repeat(1200),
            totalLines: 20,
          },
          {
            workspaceRelPath: 'packages/db.ts',
            token: '1',
            content: 'c'.repeat(1200),
            totalLines: 20,
          },
        ],
      },
    });

    // ~1.2 KB each -> with 2 KB per part budget, each file lands in its own part (2 * 1024 = 2048 bytes)
    state = reducer(state, { type: 'set-target-part-max-kb', value: 2 });
    state = reducer(state, { type: 'auto-pack-parts' });

    expect(state.presetMode).toBe('split');
    expect(state.parts).toHaveLength(3);
    expect(state.parts.flatMap((part) => part.filePaths).sort()).toEqual([
      'apps/api.ts',
      'apps/web.ts',
      'packages/db.ts',
    ]);
  });

  it('hydrates split presets and deduplicates repeated paths across parts', () => {
    const splitPreset: ContextPreset = {
      name: 'Arch Split',
      scope: 'shared',
      mode: 'split',
      documentTitle: 'Architecture',
      documentPreamble: 'Shared context',
      customRoot: '',
      targetPartMaxKB: 150,
      updatedAt: '2026-11-27T00:00:00.000Z',
      files: [],
      parts: [
        {
          id: 'api-part',
          title: 'Part 1: API',
          preamble: 'API handlers',
          files: [
            { workspaceRelPath: 'apps/api.ts', mode: 'full' },
            { workspaceRelPath: 'README.md', mode: 'full' },
          ],
        },
        {
          id: 'web-part',
          title: 'Part 2: Web',
          files: [
            { workspaceRelPath: 'README.md', mode: 'full' },
            { workspaceRelPath: 'apps/web.ts', mode: 'full' },
          ],
        },
      ],
    };

    const next = reducer(boot(), { type: 'apply-preset', preset: splitPreset });
    expect(next.presetMode).toBe('split');
    expect(next.targetPartMaxKB).toBe(150);
    expect(next.activePartId).toBe('api-part');
    expect(next.parts).toEqual([
      {
        id: 'api-part',
        title: 'Part 1: API',
        preamble: 'API handlers',
        filePaths: ['apps/api.ts', 'README.md'],
      },
      {
        id: 'web-part',
        title: 'Part 2: Web',
        preamble: '',
        filePaths: ['apps/web.ts'],
      },
    ]);
    expect(next.files.map((f) => f.draft.workspaceRelPath)).toEqual([
      'apps/api.ts',
      'README.md',
      'apps/web.ts',
    ]);
  });

  it('acknowledges unmatched range drift via ack-drift', () => {
    const originalLines = ['one', 'two', 'three', 'four', 'five'];
    const anchor = computeRangeAnchor(originalLines, 2, 4);
    const preset: ContextPreset = {
      name: 'Drifted',
      scope: 'local',
      documentTitle: 'Drifted',
      customRoot: '',
      updatedAt: '2026-11-27T00:00:00.000Z',
      files: [
        {
          workspaceRelPath: 'apps/api.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L2:4', anchor }],
        },
      ],
    };

    let state = reducer(boot(), { type: 'apply-preset', preset });
    state = reducer(state, {
      type: 'host',
      message: { type: 'FILE_DATA_RESULT', payload: [facts('apps/api.ts', 5)] },
    });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_SLICE_RESULTS',
        items: [
          {
            workspaceRelPath: 'apps/api.ts',
            token: '1',
            content: ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].join('\n'),
            totalLines: 5,
          },
        ],
      },
    });

    const beforeAck = state.files[0]!.draft;
    expect(unmatchedDriftBlocks(beforeAck)).toBe(true);

    state = reducer(state, { type: 'ack-drift', path: 'apps/api.ts' });
    const afterAck = state.files[0]!.draft;
    expect(afterAck.driftAck).toBe(true);
    expect(unmatchedDriftBlocks(afterAck)).toBe(false);
  });

  it('resets split and preset state when Explorer reopens a selection', () => {
    const splitPreset: ContextPreset = {
      name: 'Arch Split',
      scope: 'shared',
      filePath: 'presets/arch.ctx.yaml',
      mode: 'split',
      documentTitle: 'Architecture',
      customRoot: '',
      updatedAt: '2026-11-27T00:00:00.000Z',
      files: [],
      parts: [
        {
          id: 'api-part',
          title: 'Part 1: API',
          files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
        },
      ],
    };
    let state = reducer(boot(), { type: 'apply-preset', preset: splitPreset });
    state = { ...state, gitDiffBaseRef: 'main', titleEdited: true };
    expect(state.activePresetFilePath).toBe('presets/arch.ctx.yaml');

    state = reducer(state, {
      type: 'host',
      message: {
        type: 'INIT_STATE',
        config: DEFAULT_CONFIG,
        workspaceTree: tree,
        initialSelectedPaths: ['README.md'],
        customRoot: '',
        presets: [],
      },
    });

    expect(state.presetMode).toBe('standalone');
    expect(state.parts).toEqual([]);
    expect(state.activePresetName).toBeUndefined();
    expect(state.activePresetScope).toBeUndefined();
    expect(state.activePresetFilePath).toBeUndefined();
    expect(state.gitDiffBaseRef).toBeUndefined();
    expect(state.titleEdited).toBe(false);
    expect(state.documentTitle).toBe(DEFAULT_CONFIG.documentTitle);
    expect(state.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'README.md',
    ]);
  });

  it('keeps a preset applied before the first empty init', () => {
    const pending: BuilderState = {
      ...initialState,
      presetMode: 'split',
      parts: [
        {
          id: 'api-part',
          title: 'Part 1',
          preamble: '',
          filePaths: ['README.md'],
        },
      ],
      activePartId: 'api-part',
      activePresetName: 'Arch Split',
      activePresetScope: 'shared',
      activePresetFilePath: 'presets/arch.ctx.yaml',
      gitDiffBaseRef: 'main',
    };
    const next = reducer(pending, {
      type: 'host',
      message: {
        type: 'INIT_STATE',
        config: DEFAULT_CONFIG,
        workspaceTree: tree,
        initialSelectedPaths: [],
        customRoot: '',
        presets: [],
      },
    });
    expect(next.booted).toBe(true);
    expect(next.presetMode).toBe('split');
    expect(next.activePresetName).toBe('Arch Split');
    expect(next.activePresetFilePath).toBe('presets/arch.ctx.yaml');
    expect(next.gitDiffBaseRef).toBe('main');
  });

  it('applies a batched slice result in one pass', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'README.md' });
    state = reducer(state, { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'apps/web.ts' });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_DATA_RESULT',
        payload: [
          facts('README.md', 12),
          facts('apps/api.ts', 40),
          facts('apps/web.ts', 8),
        ],
      },
    });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_SLICE_RESULTS',
        items: [
          {
            workspaceRelPath: 'README.md',
            token: '1',
            content: 'hello',
            totalLines: 1,
          },
          {
            workspaceRelPath: 'apps/api.ts',
            token: '1',
            totalLines: 16,
            slices: [
              {
                start: 10,
                end: 12,
                content: 'moved',
                drift: {
                  status: 'drifted_relocatable',
                  suggestedStart: 14,
                  suggestedEnd: 16,
                  suggestedSpec: 'L14:16',
                  deltaLines: 4,
                },
              },
            ],
          },
          {
            workspaceRelPath: 'apps/web.ts',
            token: '1',
            error: 'could not read apps/web.ts',
          },
        ],
      },
    });

    const readme = state.files.find(
      (file) => file.draft.workspaceRelPath === 'README.md',
    )?.draft;
    const api = state.files.find(
      (file) => file.draft.workspaceRelPath === 'apps/api.ts',
    )?.draft;
    const web = state.files.find(
      (file) => file.draft.workspaceRelPath === 'apps/web.ts',
    )?.draft;
    expect(readme?.content).toBe('hello');
    expect(readme?.metadata?.totalLines).toBe(1);
    expect(api?.metadata?.totalLines).toBe(16);
    expect(api?.rangeSlices?.[0]?.drift).toEqual({
      status: 'drifted_relocatable',
      suggestedStart: 14,
      suggestedEnd: 16,
      suggestedSpec: 'L14:16',
      deltaLines: 4,
    });
    expect(web?.readError).toBe('could not read apps/web.ts');
  });

  it('acknowledges a soft total limit on an inactive split part', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'README.md' });
    state = reducer(state, {
      type: 'host',
      message: {
        type: 'FILE_DATA_RESULT',
        payload: [
          facts('apps/api.ts', 10 * BYTES_PER_KB),
          facts('README.md', 600 * BYTES_PER_KB),
        ],
      },
    });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });
    state = reducer(state, { type: 'add-part' });
    const second = state.parts[1];
    if (second === undefined) {
      throw new Error('expected a second part');
    }
    state = reducer(state, {
      type: 'move-file-to-part',
      path: 'README.md',
      targetPartId: second.id,
    });

    const limits = {
      fileSoftLimitKB: state.config.fileSoftLimitKB,
      fileHardLimitKB: state.config.fileHardLimitKB,
      totalSoftLimitKB: state.config.totalSoftLimitKB,
      totalHardLimitKB: state.config.totalHardLimitKB,
    };
    const api = state.files.find(
      (file) => file.draft.workspaceRelPath === 'apps/api.ts',
    )?.draft;
    const readme = state.files.find(
      (file) => file.draft.workspaceRelPath === 'README.md',
    )?.draft;
    if (api === undefined || readme === undefined) {
      throw new Error('expected both part files');
    }
    expect(state.parts[0]?.filePaths).toEqual(['apps/api.ts']);
    expect(state.parts[1]?.filePaths).toEqual(['README.md']);
    expect(fileLimitState(api, limits).level).toBe('ok');
    expect(
      classifyTotalLimit(
        10 * BYTES_PER_KB,
        limits.totalSoftLimitKB,
        limits.totalHardLimitKB,
      ),
    ).toBe('ok');
    expect(
      classifyTotalLimit(
        600 * BYTES_PER_KB,
        limits.totalSoftLimitKB,
        limits.totalHardLimitKB,
      ),
    ).toBe('soft');

    const drafts = state.files.map((file) => file.draft);
    const quiet = { level: 'ok' as const, acknowledged: false };
    const softTotal = { level: 'soft' as const, acknowledged: false };
    expect(
      unackedWarningCount(drafts, limits, state.config.respectGitignore, quiet),
    ).toBe(0);
    expect(
      unackedWarningCount(
        drafts,
        limits,
        state.config.respectGitignore,
        softTotal,
      ),
    ).toBe(1);

    const before = copyBlockers(
      [readme],
      limits,
      state.config.respectGitignore,
      softTotal,
    );
    expect(before.map((blocker) => blocker.message)).toContain(
      'Acknowledge the total size warning.',
    );

    state = reducer(state, { type: 'suppress-all', totalLevel: 'soft' });
    expect(state.totalSizeAck).toBe(true);
    const acked = state.files.find(
      (file) => file.draft.workspaceRelPath === 'README.md',
    )?.draft;
    if (acked === undefined) {
      throw new Error('expected the soft part file');
    }
    const after = copyBlockers([acked], limits, state.config.respectGitignore, {
      level: 'soft',
      acknowledged: state.totalSizeAck,
    });
    expect(after.map((blocker) => blocker.message)).not.toContain(
      'Acknowledge the total size warning.',
    );
  });

  it('preserves a pinned part and its preamble when auto-packing the remaining files', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'README.md' });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });
    state = reducer(state, { type: 'add-part' });
    const pinnedId = state.parts[0]?.id ?? '';
    const secondId = state.parts[1]?.id ?? '';
    state = reducer(state, {
      type: 'move-file-to-part',
      path: 'README.md',
      targetPartId: secondId,
    });
    state = reducer(state, {
      type: 'update-part',
      partId: pinnedId,
      preamble: 'Keep me',
    });
    state = reducer(state, { type: 'toggle-pin-part', partId: pinnedId });
    expect(state.parts.find((part) => part.id === pinnedId)?.pinned).toBe(true);

    state = reducer(state, { type: 'auto-pack-parts', strategy: 'feature' });
    const pinned = state.parts.find((part) => part.id === pinnedId);
    expect(pinned).toMatchObject({
      id: pinnedId,
      pinned: true,
      preamble: 'Keep me',
      filePaths: ['apps/api.ts'],
    });
    expect(state.parts.flatMap((part) => part.filePaths).sort()).toEqual(
      ['README.md', 'apps/api.ts'].sort(),
    );
    expect(
      state.parts.filter((part) => part.filePaths.includes('apps/api.ts')),
    ).toHaveLength(1);
    expect(state.activePartId).toBe(pinnedId);
  });

  it('rounds a fractional part budget and leaves the previous budget when rounding lands on zero', () => {
    let state = reducer(boot(), { type: 'set-target-part-max-kb', value: 12 });
    const kept = reducer(state, { type: 'set-target-part-max-kb', value: 0.4 });
    expect(kept.targetPartMaxKB).toBe(12);
    state = reducer(kept, { type: 'set-target-part-max-kb', value: 0.6 });
    expect(state.targetPartMaxKB).toBe(1);

    const loaded = reducer(state, {
      type: 'apply-preset',
      preset: {
        name: 'Budget',
        scope: 'local',
        mode: 'standalone',
        documentTitle: 'Budget',
        customRoot: '',
        updatedAt: '2026-01-01T00:00:00.000Z',
        files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
        targetPartMaxKB: 0.4,
      },
    });
    expect(loaded.targetPartMaxKB).toBe(1);
  });

  it('does not reorder a file that is already in the target part, and focus switches the active part', () => {
    let state = reducer(boot(), { type: 'toggle-file', path: 'apps/api.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'apps/web.ts' });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });
    state = reducer(state, { type: 'add-part' });
    const part1 = state.parts[0]!.id;
    const part2 = state.parts[1]!.id;
    expect(state.parts[0]?.filePaths).toEqual(['apps/api.ts', 'apps/web.ts']);
    const parts = state.parts;
    state = reducer(state, {
      type: 'move-file-to-part',
      path: 'apps/web.ts',
      targetPartId: part1,
    });
    expect(state.parts).toBe(parts);

    state = reducer(state, { type: 'focus', path: 'apps/api.ts' });
    expect(state.activePartId).toBe(part1);
    expect(state.focusSeq).toBeGreaterThan(0);
    state = reducer(state, { type: 'set-active-part', partId: part2 });
    state = reducer(state, { type: 'focus', path: 'apps/web.ts' });
    expect(state.activePartId).toBe(part1);
  });
});
