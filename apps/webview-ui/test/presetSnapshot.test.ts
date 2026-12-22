import { describe, expect, it } from 'vitest';
import {
  createDraft,
  createRangeRow,
  setDescription,
  setMode,
  setPrependedFileText,
  setRangeRows,
  setSensitive,
} from '@ccb/core/outputState';
import { parseSessionSyncPayload } from '@ccb/core/presetStore';
import {
  presetSnapshot,
  sessionSyncPayload,
} from '../src/state/presetSnapshot';

describe('presetSnapshot', () => {
  it('keeps the title, preamble, root, modes, notes, and ranges', () => {
    const full = setPrependedFileText(
      createDraft('src/app.ts', false),
      'Handler',
    );
    const ranged = setRangeRows(
      setMode(createDraft('src/auth.ts', false), 'ranges'),
      [
        createRangeRow('L1:4', 'entry'),
        createRangeRow('   '),
        createRangeRow('L15'),
      ],
    );
    const described = setDescription(
      setSensitive(createDraft('src/notes.md', true), true),
      'Secrets omitted.',
    );

    expect(
      presetSnapshot({
        documentTitle: 'Auth Flow',
        documentPreamble: '  Trace the login bug.\r\n',
        customRoot: 'src',
        files: [full, ranged, described],
      }),
    ).toEqual({
      documentTitle: 'Auth Flow',
      documentPreamble: 'Trace the login bug.',
      customRoot: 'src',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          prependedFileText: 'Handler',
        },
        {
          workspaceRelPath: 'src/auth.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:4', prependedText: 'entry' }, { spec: 'L15' }],
        },
        {
          workspaceRelPath: 'src/notes.md',
          mode: 'description',
          sensitive: true,
          description: 'Secrets omitted.',
        },
      ],
    });
  });

  it('splits a comma-separated range spec into one saved span per range', () => {
    const ranged = setRangeRows(
      setMode(createDraft('src/auth.ts', false), 'ranges'),
      [createRangeRow('L1:2, L4', 'entry')],
    );
    expect(
      presetSnapshot({
        documentTitle: 'Auth Flow',
        documentPreamble: '',
        customRoot: '',
        files: [ranged],
      }).files,
    ).toEqual([
      {
        workspaceRelPath: 'src/auth.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L1:2', prependedText: 'entry' }, { spec: 'L4' }],
      },
    ]);
  });

  it('omits a blank preamble and a description that was never edited', () => {
    const snapshot = presetSnapshot({
      documentTitle: 'Code Context',
      documentPreamble: ' \n\t ',
      customRoot: '',
      files: [createDraft('README.md', false)],
    });
    expect(snapshot.documentPreamble).toBeUndefined();
    expect(snapshot.files).toEqual([
      { workspaceRelPath: 'README.md', mode: 'full' },
    ]);
  });

  it('omits an unedited description left on a full-mode file', () => {
    const leftover = {
      ...createDraft('src/app.ts', false),
      description: 'Binary file omitted.',
    };
    const snapshot = presetSnapshot({
      documentTitle: 'Code Context',
      documentPreamble: '',
      customRoot: '',
      files: [leftover],
    });
    expect(snapshot.files).toEqual([
      { workspaceRelPath: 'src/app.ts', mode: 'full' },
    ]);
  });

  it('keeps a description the user edited even outside description mode', () => {
    const edited = {
      ...createDraft('src/app.ts', false),
      description: 'Kept on purpose.',
      descriptionEdited: true,
    };
    const snapshot = presetSnapshot({
      documentTitle: 'Code Context',
      documentPreamble: '',
      customRoot: '',
      files: [edited],
    });
    expect(snapshot.files).toEqual([
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'full',
        description: 'Kept on purpose.',
      },
    ]);
  });

  it('mirrors acknowledgement flags and omits file bodies', () => {
    const draft = {
      ...createDraft('src/app.ts', false),
      content: 'SECRET_BODY',
      sizeWarningAck: true,
      gitignoreAck: true,
    };
    const payload = sessionSyncPayload({
      documentTitle: 'Code Context',
      documentPreamble: '',
      customRoot: '',
      totalSizeAck: true,
      files: [draft],
    });
    expect(payload.totalSizeAck).toBe(true);
    expect(payload.files).toEqual([
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'full',
        sizeWarningAck: true,
        gitignoreAck: true,
      },
    ]);
    expect(JSON.stringify(payload)).not.toContain('SECRET_BODY');

    const parsed = parseSessionSyncPayload({
      ...payload,
      files: payload.files.map((file) => ({ ...file, content: 'SECRET_BODY' })),
    });
    expect(parsed).toEqual(payload);
    expect(JSON.stringify(parsed)).not.toContain('SECRET_BODY');
  });

  it('sends sensitive false after the user unchecks Sensitive', () => {
    const draft = setSensitive(createDraft('src/app.ts', false), false);
    const payload = sessionSyncPayload({
      documentTitle: 'Code Context',
      documentPreamble: '',
      customRoot: '',
      totalSizeAck: false,
      files: [draft],
    });
    expect(payload.files[0]?.sensitive).toBe(false);
    expect(parseSessionSyncPayload(payload)?.files[0]?.sensitive).toBe(false);
  });

  it('round-trips split mode, parts, preambles, and targetPartMaxKB through parseSessionSyncPayload', () => {
    const a = createDraft('src/core/a.ts', false);
    const b = createDraft('src/host/b.ts', false);
    const payload = sessionSyncPayload({
      mode: 'split',
      documentTitle: 'Architecture',
      documentPreamble: 'Shared overview.',
      customRoot: '',
      totalSizeAck: false,
      files: [a, b],
      parts: [
        {
          id: 'src-core',
          title: 'Part 1: Core',
          preamble: 'Core layer.',
          filePaths: ['src/core/a.ts'],
        },
        { id: 'src-host', title: 'Part 2: Host', filePaths: ['src/host/b.ts'] },
      ],
      targetPartMaxKB: 180,
    });
    expect(payload.mode).toBe('split');
    expect(payload.targetPartMaxKB).toBe(180);
    expect(payload.parts).toEqual([
      {
        id: 'src-core',
        title: 'Part 1: Core',
        preamble: 'Core layer.',
        filePaths: ['src/core/a.ts'],
      },
      { id: 'src-host', title: 'Part 2: Host', filePaths: ['src/host/b.ts'] },
    ]);

    const parsed = parseSessionSyncPayload(payload);
    expect(parsed).toEqual(payload);
  });

  it('keeps unassigned drafts in part 1 and drops empty trailing parts', () => {
    const assigned = createDraft('src/core/a.ts', false);
    const loose = createDraft('src/host/b.ts', false);
    const snapshot = presetSnapshot({
      mode: 'split',
      documentTitle: 'Architecture',
      documentPreamble: '',
      customRoot: '',
      files: [assigned, loose],
      parts: [
        { id: 'src-core', title: 'Part 1: Core', filePaths: ['src/core/a.ts'] },
        { id: 'empty', title: 'Part 2', filePaths: [] },
      ],
    });
    expect(snapshot.parts?.map((part) => part.id)).toEqual(['src-core']);
    expect(snapshot.files.map((file) => file.workspaceRelPath)).toEqual([
      'src/core/a.ts',
      'src/host/b.ts',
    ]);
    expect(
      snapshot.parts?.[0]?.files.map((file) => file.workspaceRelPath),
    ).toEqual(['src/core/a.ts', 'src/host/b.ts']);
  });
});
