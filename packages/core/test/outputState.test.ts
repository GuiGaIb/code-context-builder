import { describe, expect, it } from 'vitest';
import { generateMarkdown } from '../src/markdownGenerator';
import {
  acknowledgeDriftWarning,
  alignDiffDisplay,
  annotateRangeDrift,
  acknowledgeGitignore,
  acknowledgeSizeWarning,
  activeReadError,
  applyMetadata,
  BINARY_DESCRIPTION,
  copyBlockers,
  createDraft,
  createRangeRow,
  describeRangeDrift,
  draftHasIssue,
  effectiveCharCount,
  fileLimitState,
  hasUnmatchedRangeDrift,
  orderInspectorDrafts,
  hydrateRangeRows,
  canMergeAdjacentRanges,
  mergeAdjacentRangeRows,
  modeAllowed,
  needsFileText,
  pendingContentRequest,
  rangeValidation,
  relinkDriftedRange,
  setContent,
  setDescription,
  setDiffBase,
  setMode,
  setRangeRows,
  resetSensitiveDescription,
  setSensitive,
  suppressWarnings,
  syncSizeAck,
  toMarkdownDocument,
  unackedWarningCount,
  unmatchedDriftBlocks,
  useSkipMessage,
  type FileDraft,
  type FileFacts,
} from '../src/outputState';
import { computeRangeAnchor } from '../src/rangeDrift';
import type { SizeLimits } from '../src/types';
import { utf8ByteLength } from '../src/fileInspector';

const LIMITS: SizeLimits = {
  fileSoftLimitKB: 50,
  fileHardLimitKB: 250,
  totalSoftLimitKB: 512,
  totalHardLimitKB: 2048,
};

const QUIET_TOTAL = { level: 'ok' as const, acknowledged: false };

function textFacts(overrides: Partial<FileFacts> = {}): FileFacts {
  return {
    byteSize: 4,
    isBinary: false,
    totalLines: 1,
    languageId: 'ts',
    ignored: false,
    ...overrides,
  };
}

function lineBlock(lineCount: number, lineBytes: number): string {
  return Array.from({ length: lineCount }, () => 'a'.repeat(lineBytes)).join(
    '\n',
  );
}

function withText(
  draft: FileDraft,
  content: string,
  facts: FileFacts,
): FileDraft {
  return setContent(applyMetadata(draft, facts), content);
}

describe('output mode defaults', () => {
  it('forces binary files into description mode and locks full and ranges', () => {
    const draft = applyMetadata(createDraft('assets/logo.png', false), {
      byteSize: 32,
      isBinary: true,
      totalLines: 0,
      languageId: '',
      ignored: false,
    });
    expect(draft.mode).toBe('description');
    expect(draft.description).toBe(BINARY_DESCRIPTION);
    expect(setMode(draft, 'full').mode).toBe('description');
    expect(setMode(draft, 'ranges').mode).toBe('description');
    expect(needsFileText(draft, LIMITS)).toBe(false);
    expect(copyBlockers([draft], LIMITS, true, QUIET_TOTAL)).toEqual([]);
  });

  it('does not let the sensitive toggle enable full or ranges on a binary file', () => {
    const binary = applyMetadata(createDraft('assets/logo.png', false), {
      byteSize: 32,
      isBinary: true,
      totalLines: 0,
      languageId: '',
      ignored: false,
    });
    const toggled = setSensitive(binary, true);
    expect(toggled.mode).toBe('description');
    expect(toggled.description).toBe(BINARY_DESCRIPTION);
    expect(setMode(toggled, 'full').mode).toBe('description');
  });

  it('uses the host sensitive message, then returns to full when the toggle is cleared', () => {
    const draft = applyMetadata(
      createDraft('apps/api/.env', false),
      textFacts({
        sensitiveMessage: 'Sensitive environment configuration omitted.',
        totalLines: 2,
      }),
    );
    expect(draft.mode).toBe('description');
    expect(draft.description).toBe(
      'Sensitive environment configuration omitted.',
    );
    const cleared = setSensitive(draft, false);
    expect(cleared.mode).toBe('full');
    expect(cleared.sensitive).toBe(false);
  });

  it('does not overwrite an edited description when metadata arrives again', () => {
    const edited = {
      ...applyMetadata(createDraft('src/a.ts', false), textFacts()),
      mode: 'description' as const,
      description: 'keep me',
      descriptionEdited: true,
      modeTouched: true,
    };
    const again = applyMetadata(
      edited,
      textFacts({
        sensitiveMessage: 'Sensitive environment configuration omitted.',
      }),
    );
    expect(again.description).toBe('keep me');
    expect(again.mode).toBe('description');
  });

  it('rejects ranges on a single-line file', () => {
    const draft = applyMetadata(
      createDraft('src/a.ts', false),
      textFacts({ totalLines: 1 }),
    );
    expect(setMode(draft, 'ranges')).toBe(draft);
  });

  it('locks sensitive files to description until the user unchecks Sensitive', () => {
    const facts = textFacts({
      sensitiveMessage: 'Sensitive environment configuration omitted.',
      totalLines: 2,
    });
    const draft = applyMetadata(createDraft('.env', false), facts);
    expect(modeAllowed(draft, 'full')).toBe(false);
    expect(modeAllowed(draft, 'ranges')).toBe(false);
    expect(modeAllowed(draft, 'diff')).toBe(false);
    expect(modeAllowed(draft, 'description')).toBe(true);
    const cleared = setSensitive(draft, false);
    expect(modeAllowed(cleared, 'full')).toBe(true);
    expect(modeAllowed(cleared, 'ranges')).toBe(true);
    expect(modeAllowed(cleared, 'diff')).toBe(true);
    const again = applyMetadata(cleared, facts);
    expect(again.mode).toBe('full');
    expect(again.sensitive).toBe(false);
  });

  it('keeps ranges available when the line count was deferred', () => {
    const draft = applyMetadata(
      createDraft('dump.sql', false),
      textFacts({
        byteSize: 8 * 1024 * 1024,
        totalLines: 0,
        linesDeferred: true,
        languageId: 'sql',
      }),
    );
    expect(setMode(draft, 'ranges').mode).toBe('ranges');
  });
});

describe('size threshold transitions', () => {
  const content = lineBlock(300, 1024);
  const facts = textFacts({
    byteSize: content.length,
    totalLines: 300,
    languageId: 'ts',
  });

  function ranged(spec: string, acknowledged = false): FileDraft {
    const base = setRangeRows(
      setMode(
        withText(createDraft('src/big.ts', false), content, facts),
        'ranges',
      ),
      [{ id: 'r1', spec, prependedText: '' }],
    );
    const synced = syncSizeAck(base, LIMITS);
    return acknowledged ? acknowledgeSizeWarning(synced, LIMITS) : synced;
  }

  it('blocks a 300KB file, downgrades a 65KB range to a warning, and clears a 2KB range', () => {
    const full = syncSizeAck(
      withText(createDraft('src/big.ts', false), content, facts),
      LIMITS,
    );
    expect(fileLimitState(full, LIMITS).level).toBe('hard');
    expect(
      copyBlockers([full], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('hard size limit'),
      ),
    ).toBe(true);

    const soft = ranged('L1:65');
    expect(fileLimitState(soft, LIMITS).level).toBe('soft');
    expect(
      copyBlockers([soft], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('size warning'),
      ),
    ).toBe(true);

    const acked = acknowledgeSizeWarning(soft, LIMITS);
    expect(copyBlockers([acked], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const cleared = syncSizeAck(
      setRangeRows(acked, [{ id: 'r1', spec: 'L1:2', prependedText: '' }]),
      LIMITS,
    );
    expect(fileLimitState(cleared, LIMITS).level).toBe('ok');
    expect(copyBlockers([cleared], LIMITS, true, QUIET_TOTAL)).toEqual([]);
  });

  it('keeps a soft acknowledgement across later soft edits and clears it after a hard limit', () => {
    const acked = ranged('L1:65', true);
    const stillSoft = syncSizeAck(
      setRangeRows(acked, [{ id: 'r1', spec: 'L1:60', prependedText: '' }]),
      LIMITS,
    );
    expect(fileLimitState(stillSoft, LIMITS).level).toBe('soft');
    expect(stillSoft.sizeWarningAck).toBe(true);
    expect(copyBlockers([stillSoft], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const under = syncSizeAck(
      setRangeRows(stillSoft, [{ id: 'r1', spec: 'L1:2', prependedText: '' }]),
      LIMITS,
    );
    expect(fileLimitState(under, LIMITS).level).toBe('ok');
    expect(under.sizeWarningAck).toBe(true);

    const backToSoft = syncSizeAck(
      setRangeRows(under, [{ id: 'r1', spec: 'L1:65', prependedText: '' }]),
      LIMITS,
    );
    expect(backToSoft.sizeWarningAck).toBe(true);
    expect(copyBlockers([backToSoft], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const hard = syncSizeAck(
      setRangeRows(backToSoft, [
        { id: 'r1', spec: 'L1:300', prependedText: '' },
      ]),
      LIMITS,
    );
    expect(fileLimitState(hard, LIMITS).level).toBe('hard');
    expect(hard.sizeWarningAck).toBe(false);

    const softAgain = syncSizeAck(
      setRangeRows(hard, [{ id: 'r1', spec: 'L1:65', prependedText: '' }]),
      LIMITS,
    );
    expect(fileLimitState(softAgain, LIMITS).level).toBe('soft');
    expect(softAgain.sizeWarningAck).toBe(false);
    expect(
      copyBlockers([softAgain], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('size warning'),
      ),
    ).toBe(true);
  });

  it('leaves a hard error in place when all warnings are suppressed', () => {
    const full = syncSizeAck(
      withText(createDraft('src/big.ts', false), content, facts),
      LIMITS,
    );
    const suppressed = suppressWarnings([full], LIMITS, true, 'ok');
    expect(fileLimitState(suppressed.drafts[0]!, LIMITS).level).toBe('hard');
    expect(suppressed.acknowledgeTotal).toBe(false);
    expect(
      copyBlockers(suppressed.drafts, LIMITS, true, QUIET_TOTAL).some(
        (blocker) => blocker.message.includes('hard size limit'),
      ),
    ).toBe(true);
  });

  it('excludes prepended notes from the per-file payload and includes them in the document', () => {
    const draft = withText(
      createDraft('src/a.ts', false),
      'hello',
      textFacts({ byteSize: 5, totalLines: 1 }),
    );
    const withNote = {
      ...draft,
      prependedFileText: 'A note that is not part of the file payload',
    };
    expect(fileLimitState(withNote, LIMITS).effectiveBytes).toBe(
      fileLimitState(draft, LIMITS).effectiveBytes,
    );

    const options = {
      customRoot: '',
      documentTitle: 'Code Context',
      treeStyle: 'unicode' as const,
    };
    const plain = generateMarkdown(toMarkdownDocument([draft], options));
    const noted = generateMarkdown(toMarkdownDocument([withNote], options));
    expect(noted.markdown).toContain(
      'A note that is not part of the file payload',
    );
    expect(noted.totalDocBytes).toBeGreaterThan(plain.totalDocBytes);
  });

  it('fills a hard-limit skip message from the raw file size', () => {
    const full = withText(createDraft('src/big.ts', false), content, facts);
    const skipped = useSkipMessage(full, LIMITS);
    expect(skipped.mode).toBe('description');
    expect(skipped.description).toContain('exceeds hard limit');
    expect(fileLimitState(skipped, LIMITS).level).toBe('ok');
  });

  it('drops a read error when skip or sensitive description replaces the file', () => {
    const failed = {
      ...withText(createDraft('src/a.ts', false), 'hello\n', textFacts()),
      readError: 'Permission denied',
    };
    expect(draftHasIssue(failed, LIMITS, true)).toBe(true);
    const skipped = useSkipMessage(failed, LIMITS);
    expect(skipped.mode).toBe('description');
    expect(skipped.readError).toBeUndefined();
    expect(draftHasIssue(skipped, LIMITS, true)).toBe(false);
    expect(copyBlockers([skipped], LIMITS, true, QUIET_TOTAL)).toEqual([]);
    const reset = resetSensitiveDescription(failed);
    expect(reset.mode).toBe('description');
    expect(reset.readError).toBeUndefined();
    expect(activeReadError({ ...failed, mode: 'description' })).toBeUndefined();
  });
});

describe('copy gate', () => {
  it('requires a gitignore acknowledgement and then lets the file through', () => {
    const draft = setContent(
      applyMetadata(
        createDraft('debug.log', true),
        textFacts({ ignored: true, totalLines: 1, languageId: '' }),
      ),
      'debug',
    );
    expect(
      copyBlockers([draft], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('.gitignore'),
      ),
    ).toBe(true);
    expect(
      copyBlockers([acknowledgeGitignore(draft)], LIMITS, true, QUIET_TOTAL),
    ).toEqual([]);
    expect(copyBlockers([draft], LIMITS, false, QUIET_TOTAL)).toEqual([]);
  });

  it('blocks an empty description and out-of-bounds ranges', () => {
    const empty = setMode(
      setContent(
        applyMetadata(
          createDraft('src/a.ts', false),
          textFacts({ totalLines: 4 }),
        ),
        'a\nb\nc\nd',
      ),
      'description',
    );
    expect(
      copyBlockers([empty], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('custom description'),
      ),
    ).toBe(true);

    const ranged = setRangeRows(
      setMode(
        setContent(
          applyMetadata(
            createDraft('src/a.ts', false),
            textFacts({ totalLines: 4 }),
          ),
          'a\nb\nc\nd',
        ),
        'ranges',
      ),
      [
        { id: 'bad-1', spec: 'L0', prependedText: '' },
        { id: 'bad-2', spec: 'L9999', prependedText: '' },
      ],
    );
    expect(rangeValidation(ranged).ok).toBe(false);
    expect(
      rangeValidation(ranged).errors.some((error) => error.includes('L0')),
    ).toBe(true);
    expect(
      rangeValidation(ranged).errors.some((error) => error.includes('L9999')),
    ).toBe(true);
    expect(
      copyBlockers([ranged], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('line range'),
      ),
    ).toBe(true);
  });

  it('does not load full text when full mode is already over the hard limit', () => {
    const hardBytes = LIMITS.fileHardLimitKB * 1024;
    const over = applyMetadata(
      createDraft('dump.sql', false),
      textFacts({
        byteSize: hardBytes + 1,
        totalLines: 400,
        languageId: 'sql',
      }),
    );
    expect(over.mode).toBe('full');
    expect(needsFileText(over, LIMITS)).toBe(false);
    expect(pendingContentRequest(over, LIMITS)).toBeUndefined();
    expect(fileLimitState(over, LIMITS).level).toBe('hard');
    const messages = copyBlockers([over], LIMITS, true, QUIET_TOTAL).map(
      (blocker) => blocker.message,
    );
    expect(messages).not.toContain('File contents are still loading.');
    expect(
      messages.some((message) => message.includes('hard size limit')),
    ).toBe(true);

    const atLimit = applyMetadata(
      createDraft('src/edge.txt', false),
      textFacts({ byteSize: hardBytes, totalLines: 10, languageId: '' }),
    );
    expect(needsFileText(atLimit, LIMITS)).toBe(true);
    expect(pendingContentRequest(atLimit, LIMITS)).toEqual({});
  });

  it('requests only the entered spans when ranges mode is over the hard limit', () => {
    const over = setRangeRows(
      setMode(
        applyMetadata(
          createDraft('dump.sql', false),
          textFacts({
            byteSize: LIMITS.fileHardLimitKB * 1024 + 1,
            totalLines: 400,
            languageId: 'sql',
          }),
        ),
        'ranges',
      ),
      [{ id: 'r1', spec: 'L10:12', prependedText: '' }],
    );
    expect(needsFileText(over, LIMITS)).toBe(true);
    expect(pendingContentRequest(over, LIMITS)).toEqual({
      ranges: [{ start: 10, end: 12 }],
    });
    expect(
      copyBlockers([over], LIMITS, true, QUIET_TOTAL).map(
        (blocker) => blocker.message,
      ),
    ).toEqual(['File contents are still loading.']);

    const loaded = {
      ...over,
      rangeSlices: [{ start: 10, end: 12, content: 'alpha\nbeta\ngamma' }],
    };
    expect(needsFileText(loaded, LIMITS)).toBe(false);
    expect(pendingContentRequest(loaded, LIMITS)).toBeUndefined();
    expect(fileLimitState(loaded, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength('alpha\nbeta\ngamma', 'utf8'),
    );
    expect(copyBlockers([loaded], LIMITS, true, QUIET_TOTAL)).toEqual([]);
  });

  it('blocks while a selected text file has no metadata or content', () => {
    expect(
      copyBlockers(
        [createDraft('src/a.ts', false)],
        LIMITS,
        true,
        QUIET_TOTAL,
      ).map((blocker) => blocker.message),
    ).toEqual(['File contents are still loading.']);
  });

  it('blocks an unacknowledged total soft warning and a total hard limit', () => {
    const draft = setContent(
      applyMetadata(createDraft('src/a.ts', false), textFacts()),
      'hello',
    );
    expect(
      copyBlockers([draft], LIMITS, true, {
        level: 'soft',
        acknowledged: false,
      })[0]?.message,
    ).toContain('total size');
    expect(
      copyBlockers([draft], LIMITS, true, {
        level: 'soft',
        acknowledged: true,
      }),
    ).toEqual([]);
    expect(
      copyBlockers([draft], LIMITS, true, {
        level: 'hard',
        acknowledged: true,
      })[0]?.message,
    ).toContain('hard size limit');
  });
});

describe('markdown projection', () => {
  it('emits the display path and the custom root line from workspace-relative files', () => {
    const draft = setContent(
      applyMetadata(
        createDraft('apps/api/src/index.ts', false),
        textFacts({ languageId: 'ts' }),
      ),
      'export {}\n',
    );
    const generated = generateMarkdown(
      toMarkdownDocument([draft], {
        customRoot: 'apps/api',
        documentTitle: 'Code Context',
        treeStyle: 'unicode',
      }),
    );
    expect(generated.markdown).toContain('### `src/index.ts`');
    expect(generated.markdown).toContain('**Root dir**: `apps/api`');
    expect(generated.markdown).not.toContain('### `apps/api/src/index.ts`');
  });

  it('places a trimmed preamble on the document so it counts toward the total', () => {
    const draft = setContent(
      applyMetadata(createDraft('src/a.ts', false), textFacts()),
      'hello',
    );
    const options = {
      customRoot: '',
      documentTitle: 'Code Context',
      treeStyle: 'unicode' as const,
    };
    const plain = generateMarkdown(toMarkdownDocument([draft], options));
    const noted = toMarkdownDocument([draft], {
      ...options,
      documentPreamble: '  Goal: fix the auth bug.\r\n',
    });
    expect(noted.documentPreamble).toBe('Goal: fix the auth bug.');
    const generated = generateMarkdown(noted);
    expect(generated.markdown).toContain(
      '# Code Context\n\nGoal: fix the auth bug.\n\n## File Tree',
    );
    expect(generated.totalDocBytes).toBeGreaterThan(plain.totalDocBytes);
    expect(generated.totalDocBytes).toBe(
      Buffer.byteLength(generated.markdown, 'utf8'),
    );
    expect(
      toMarkdownDocument([draft], { ...options, documentPreamble: ' \n\t ' })
        .documentPreamble,
    ).toBeUndefined();
  });

  it('treats a read failure as an issue only for the mode that surfaces it', () => {
    const ready = setContent(
      applyMetadata(createDraft('src/a.ts', false), textFacts()),
      'hello\n',
    );
    expect(draftHasIssue(ready, LIMITS, true)).toBe(false);
    expect(
      draftHasIssue({ ...ready, readError: 'Permission denied' }, LIMITS, true),
    ).toBe(true);
    expect(
      draftHasIssue(
        { ...ready, mode: 'outline', outlineReadError: 'Could not outline' },
        LIMITS,
        true,
      ),
    ).toBe(true);
    const diffing = {
      ...ready,
      mode: 'diff' as const,
      diffReadError: 'Could not read the base',
    };
    expect(draftHasIssue(diffing, LIMITS, true)).toBe(true);
    expect(draftHasIssue({ ...diffing, mode: 'full' }, LIMITS, true)).toBe(
      false,
    );
  });

  it('reuses a cached diff and refreshes headers when the display root changes', () => {
    let draft = setMode(
      applyMetadata(createDraft('apps/api/src/a.ts', false), textFacts()),
      'diff',
      'apps/api',
    );
    draft = setDiffBase(
      setContent(draft, 'new\n', 'apps/api'),
      'old\n',
      'main',
      'apps/api',
    );
    expect(draft.diffHasHunks).toBe(true);
    const stale = { ...draft, content: 'other\n' };
    const document = toMarkdownDocument([stale], {
      customRoot: 'apps/api',
      documentTitle: 'Code Context',
      treeStyle: 'unicode',
    });
    expect(document.files[0]?.content).toBe(draft.diffText);
    expect(document.files[0]?.content).toContain('--- a/src/a.ts');
    expect(document.files[0]?.content).not.toContain('+other');
    expect(document.files[0]?.languageId).toBe('diff');

    const withoutHunks = toMarkdownDocument(
      [{ ...draft, diffHasHunks: false }],
      {
        customRoot: 'apps/api',
        documentTitle: 'Code Context',
        treeStyle: 'unicode',
      },
    );
    expect(withoutHunks.files[0]?.content).toBe(draft.diffText);
    expect(withoutHunks.files[0]?.languageId).toBe('');

    const aligned = alignDiffDisplay(draft, '');
    expect(aligned.diffText).toContain('--- a/apps/api/src/a.ts');
    expect(aligned.diffText).toContain('+++ b/apps/api/src/a.ts');
    expect(aligned.diffHasHunks).toBe(true);
  });

  it('drops a file that sits outside the custom root', () => {
    const draft = setContent(
      applyMetadata(createDraft('other/a.ts', false), textFacts()),
      'x',
    );
    const document = toMarkdownDocument([draft], {
      customRoot: 'apps/api',
      documentTitle: 'Code Context',
      treeStyle: 'ascii',
    });
    expect(document.files).toEqual([]);
  });
});

describe('hydrateRangeRows', () => {
  it('splits a valid spec into normalized rows and preserves an invalid spec', () => {
    const parsed = hydrateRangeRows('L1:4, L15', 40);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows.map((row) => row.spec)).toEqual(['L1:4', 'L15']);

    const invalid = hydrateRangeRows('L0, L3', 10);
    expect(invalid.errors.length).toBeGreaterThan(0);
    expect(invalid.rows.map((row) => row.spec)).toEqual(['L0, L3']);
  });
});

describe('diff payload and range relocation', () => {
  it('caches the diff under the display path when a custom root is set', () => {
    let draft = setMode(
      applyMetadata(createDraft('apps/api/src/a.ts', false), textFacts()),
      'diff',
    );
    draft = setDiffBase(
      setContent(draft, 'new\n', 'apps/api'),
      'old\n',
      'main',
      'apps/api',
    );
    expect(draft.diffText).toContain('--- a/src/a.ts\n+++ b/src/a.ts\n');
    expect(draft.diffText).not.toContain('apps/api');
  });

  it('counts the no-changes sentence instead of a large unchanged file', () => {
    const text = `${'x'.repeat(4000)}\n`;
    let draft = setMode(
      applyMetadata(
        createDraft('src/app.ts', false),
        textFacts({ byteSize: text.length }),
      ),
      'diff',
    );
    draft = setDiffBase(setContent(draft, text), text, 'main');
    const limit = fileLimitState(draft, {
      ...LIMITS,
      fileSoftLimitKB: 1,
      fileHardLimitKB: 1,
    });
    expect(limit.effectiveBytes).toBe(
      utf8ByteLength('_No changes relative to main_'),
    );
    expect(limit.level).toBe('ok');
    expect(draft.metadata?.byteSize).toBeGreaterThan(1024);
  });

  it('recomputes the diff when a file switches into diff mode', () => {
    let draft = setContent(
      applyMetadata(
        createDraft('src/a.ts', false),
        textFacts({ totalLines: 1 }),
      ),
      'new\n',
    );
    draft = setDiffBase(draft, 'old\n', 'main');
    expect(draft.mode).toBe('full');
    expect(draft.diffText).toBeUndefined();
    const diffed = setMode(draft, 'diff');
    expect(diffed.diffText).toContain('--- a/src/a.ts');
    expect(diffed.diffText).toContain('-old');
    expect(diffed.diffText).toContain('+new');
  });

  it('refuses diff mode when the workspace has no Git repository', () => {
    const draft = setContent(
      applyMetadata(createDraft('src/a.ts', false), textFacts()),
      'new\n',
    );
    expect(setMode(draft, 'diff', '', false)).toBe(draft);
  });

  it('updates the anchor when the slice stayed put but its text changed', () => {
    const original = ['function hello() {', '  return 1;', '}'];
    const anchor = computeRangeAnchor(original, 1, 3);
    let draft: FileDraft = {
      ...createDraft('src/app.ts', false),
      mode: 'ranges',
      rangeRows: [createRangeRow('L1:3', '', anchor)],
    };
    draft = setContent(
      draft,
      ['function hello() {', '  return 2;', '}'].join('\n'),
    );
    expect(draft.rangeRows[0]?.drift).toMatchObject({
      status: 'drifted_relocatable',
      suggestedSpec: 'L1:3',
      deltaLines: 0,
    });
    const relocated = relinkDriftedRange(draft, draft.rangeRows[0]?.id ?? '');
    expect(relocated.rangeRows[0]?.spec).toBe('L1:3');
    expect(relocated.rangeRows[0]?.drift?.status).toBe('ok');
    expect(relocated.rangeRows[0]?.anchor?.sliceHash).not.toBe(
      anchor?.sliceHash,
    );
  });

  it('drops a stale anchor when the user replaces the range spec', () => {
    const anchor = computeRangeAnchor(['alpha', 'beta'], 1, 2);
    let draft: FileDraft = {
      ...createDraft('src/app.ts', false),
      mode: 'ranges',
      rangeRows: [createRangeRow('L1:2', 'note', anchor)],
    };
    draft = setContent(draft, 'alpha\nbeta\ngamma\n');
    draft = setRangeRows(draft, [
      { id: draft.rangeRows[0]?.id ?? 'r1', spec: 'L3', prependedText: 'note' },
    ]);
    expect(draft.rangeRows[0]?.anchor).toBeUndefined();
    expect(draft.rangeRows[0]?.drift?.status).toBe('ok');
  });

  it('replaces a drifted range spec with the suggested relocation', () => {
    const original = ['alpha', 'beta', 'gamma'];
    const anchor = computeRangeAnchor(original, 1, 2);
    expect(anchor).toBeDefined();
    let draft: FileDraft = {
      ...createDraft('src/app.ts', false),
      mode: 'ranges',
      rangeRows: [createRangeRow('L1:2', '', anchor)],
    };
    draft = setContent(draft, ['pad', ...original].join('\n'));
    expect(draft.rangeRows[0]?.drift).toMatchObject({
      status: 'drifted_relocatable',
      suggestedSpec: 'L2:3',
    });
    const relocated = relinkDriftedRange(draft, draft.rangeRows[0]?.id ?? '');
    expect(relocated.rangeRows[0]?.spec).toBe('L2:3');
    expect(relocated.rangeRows[0]?.drift?.status).toBe('ok');
  });
});

describe('inspector metrics', () => {
  it('counts characters of the active payload and orders cards without changing that payload', () => {
    const readme = withText(
      createDraft('README.md', false),
      'hi',
      textFacts({ byteSize: 2, totalLines: 1 }),
    );
    const alpha = withText(
      createDraft('src/alpha.ts', false),
      'x'.repeat(10),
      textFacts({ byteSize: 10, totalLines: 1 }),
    );
    const zeta = withText(
      createDraft('src/zeta.ts', false),
      'x'.repeat(40),
      textFacts({ byteSize: 40, totalLines: 1 }),
    );
    expect(effectiveCharCount(zeta)).toBe(40);
    expect(
      effectiveCharCount({
        ...alpha,
        mode: 'description',
        description: 'note',
      }),
    ).toBe(4);
    expect(effectiveCharCount(createDraft('src/pending.ts', false))).toBe(0);

    const multi = withText(
      createDraft('src/lines.ts', false),
      'aaaa\nbbbb',
      textFacts({ byteSize: 9, totalLines: 2 }),
    );
    const ranged = setRangeRows(setMode(multi, 'ranges'), [
      createRangeRow('L1'),
    ]);
    expect(ranged.mode).toBe('ranges');
    expect(effectiveCharCount(ranged)).toBe(4);

    expect(
      orderInspectorDrafts([zeta, readme, alpha], '', 'tree', LIMITS).map(
        (draft) => draft.workspaceRelPath,
      ),
    ).toEqual(['README.md', 'src/alpha.ts', 'src/zeta.ts']);
    expect(
      orderInspectorDrafts([alpha, readme, zeta], '', 'size-desc', LIMITS).map(
        (draft) => draft.workspaceRelPath,
      ),
    ).toEqual(['src/zeta.ts', 'src/alpha.ts', 'README.md']);
  });

  it('keeps byte and character counts accurate across modes and shallow copies', () => {
    const text = 'café 😀\nline';
    const full = withText(
      createDraft('src/notes.ts', false),
      text,
      textFacts({ byteSize: Buffer.byteLength(text), totalLines: 2 }),
    );
    expect(fileLimitState(full, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength(text),
    );
    expect(effectiveCharCount(full)).toBe(text.length);
    expect(fileLimitState(full, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength(text),
    );

    const described = setDescription(setMode(full, 'description'), 'note');
    expect(effectiveCharCount(described)).toBe(4);
    expect(fileLimitState(described, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength('note'),
    );

    const ranged = setRangeRows(setMode(full, 'ranges'), [
      createRangeRow('L1'),
    ]);
    expect(effectiveCharCount(ranged)).toBe('café 😀'.length);
    expect(fileLimitState(ranged, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength('café 😀'),
    );

    const diff = setDiffBase(setMode(full, 'diff'), 'old', 'HEAD');
    expect(effectiveCharCount(diff)).toBe(diff.diffText?.length ?? -1);
    expect(fileLimitState(diff, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength(diff.diffText ?? ''),
    );

    const spread = {
      ...full,
      mode: 'description' as const,
      description: 'note',
    };
    expect(effectiveCharCount(spread)).toBe(4);
    expect(fileLimitState(spread, LIMITS).effectiveBytes).toBe(
      Buffer.byteLength('note'),
    );
  });
});

describe('guarded unmatched range drift', () => {
  it('treats drifted_unmatched as an acknowledgable warning and exposes anchor preview', () => {
    const original = ['export function login() {', '  return true;', '}'];
    const anchor = computeRangeAnchor(original, 1, 3);
    expect(anchor).toBeDefined();

    let draft = applyMetadata(
      createDraft('src/auth.ts', false),
      textFacts({ byteSize: 64, totalLines: 3 }),
    );
    draft = {
      ...draft,
      mode: 'ranges',
      rangeRows: [createRangeRow('L1:3', '', anchor)],
    };
    draft = setContent(draft, 'completely\ndifferent\ncontents');

    expect(hasUnmatchedRangeDrift(draft)).toBe(true);
    expect(unmatchedDriftBlocks(draft)).toBe(true);
    expect(draftHasIssue(draft, LIMITS, true)).toBe(true);
    expect(unackedWarningCount([draft], LIMITS, true, QUIET_TOTAL)).toBe(1);
    expect(
      copyBlockers([draft], LIMITS, true, QUIET_TOTAL).map((b) => b.message),
    ).toContain(
      'Acknowledge or relocate the drifted line range on src/auth.ts.',
    );

    const notice = describeRangeDrift(draft.rangeRows[0]!);
    expect(notice).toMatchObject({
      status: 'drifted_unmatched',
      canRelocate: false,
      anchorPreview: {
        headLine: 'export function login() {',
        tailLine: '}',
        spanLength: 3,
      },
    });

    const acked = acknowledgeDriftWarning(draft);
    expect(acked.driftAck).toBe(true);
    expect(unmatchedDriftBlocks(acked)).toBe(false);
    expect(draftHasIssue(acked, LIMITS, true)).toBe(false);
    expect(unackedWarningCount([acked], LIMITS, true, QUIET_TOTAL)).toBe(0);
    expect(copyBlockers([acked], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const suppressed = suppressWarnings([draft], LIMITS, true, 'ok');
    expect(suppressed.drafts[0]!.driftAck).toBe(true);
    expect(copyBlockers(suppressed.drafts, LIMITS, true, QUIET_TOTAL)).toEqual(
      [],
    );
  });

  it('detects unmatched drift from a hard-limit slice when full text was not loaded', () => {
    const original = Array.from(
      { length: 12 },
      (_, index) => `line ${index + 1}`,
    );
    const anchor = computeRangeAnchor(original, 10, 12);
    expect(anchor).toBeDefined();
    const draft = annotateRangeDrift({
      ...setRangeRows(
        setMode(
          applyMetadata(
            createDraft('src/huge.sql', false),
            textFacts({
              byteSize: 400 * 1024,
              totalLines: 400,
              languageId: 'sql',
            }),
          ),
          'ranges',
        ),
        [createRangeRow('L10:12', '', anchor)],
      ),
      rangeSlices: [{ start: 10, end: 12, content: 'mutated\nlines\nhere' }],
    });
    expect(draft.content).toBeUndefined();
    expect(hasUnmatchedRangeDrift(draft)).toBe(true);
    expect(unmatchedDriftBlocks(draft)).toBe(true);
    expect(
      copyBlockers([draft], LIMITS, true, QUIET_TOTAL).map(
        (blocker) => blocker.message,
      ),
    ).toContain(
      'Acknowledge or relocate the drifted line range on src/huge.sql.',
    );
    const acked = acknowledgeDriftWarning(draft);
    expect(unmatchedDriftBlocks(acked)).toBe(false);
    expect(copyBlockers([acked], LIMITS, true, QUIET_TOTAL)).toEqual([]);
  });

  it('surfaces a host relocation on a slice when full text was not loaded', () => {
    const anchor = computeRangeAnchor(['a', 'b', 'c'], 1, 3);
    const draft = annotateRangeDrift({
      ...setRangeRows(
        setMode(
          applyMetadata(
            createDraft('src/huge.sql', false),
            textFacts({
              byteSize: 400 * 1024,
              totalLines: 400,
              languageId: 'sql',
            }),
          ),
          'ranges',
        ),
        [createRangeRow('L10:12', '', anchor)],
      ),
      rangeSlices: [
        {
          start: 10,
          end: 12,
          content: 'moved\nslice\nhere',
          drift: {
            status: 'drifted_relocatable',
            suggestedStart: 14,
            suggestedEnd: 16,
            suggestedSpec: 'L14:16',
            deltaLines: 4,
          },
        },
      ],
    });
    expect(describeRangeDrift(draft.rangeRows[0]!)).toMatchObject({
      label: 'Shifted +4 lines -> L14:16',
      canRelocate: true,
      suggestedSpec: 'L14:16',
      deltaLines: 4,
    });
    const relocated = relinkDriftedRange(draft, draft.rangeRows[0]?.id ?? '');
    expect(relocated.content).toBeUndefined();
    expect(relocated.rangeSlices).toBeUndefined();
    expect(relocated.rangeRows[0]?.spec).toBe('L14:16');
    expect(relocated.rangeRows[0]?.anchor).toBeUndefined();
  });

  it('keeps repeated metric lookups identical on large ranged drafts', () => {
    const big = Array.from(
      { length: 2000 },
      (_, index) => `const line_${index} = "${'x'.repeat(40)}";`,
    ).join('\n');
    const draft = setRangeRows(
      setMode(
        applyMetadata(
          createDraft('src/big.ts', false),
          textFacts({ byteSize: utf8ByteLength(big), totalLines: 2000 }),
        ),
        'ranges',
      ),
      [createRangeRow('L1:250'), createRangeRow('L500:750')],
    );
    const loaded = setContent(draft, big);
    const firstLimit = fileLimitState(loaded, LIMITS);
    const firstChars = effectiveCharCount(loaded);
    for (let i = 0; i < 50; i += 1) {
      expect(fileLimitState(loaded, LIMITS)).toEqual(firstLimit);
      expect(effectiveCharCount(loaded)).toBe(firstChars);
    }
    expect(firstLimit.effectiveBytes).toBeGreaterThan(0);
    expect(firstChars).toBeGreaterThan(0);
  });
});

describe('peekContent isolation', () => {
  it('does not count peek text as loaded file content in ranges mode', () => {
    const facts = textFacts({
      byteSize: 400 * 1024,
      totalLines: 4000,
      languageId: 'ts',
    });
    const ranged = setRangeRows(
      setMode(applyMetadata(createDraft('src/big.ts', false), facts), 'ranges'),
      [{ id: 'r1', spec: 'L1:2', prependedText: '' }],
    );
    const peeked = {
      ...ranged,
      peekContent: `PEEK_ONLY_${'x'.repeat(400 * 1024)}`,
    };
    const before = fileLimitState(ranged, LIMITS);
    const after = fileLimitState(peeked, LIMITS);
    const full = syncSizeAck(
      setContent(
        setMode(applyMetadata(createDraft('src/big.ts', false), facts), 'full'),
        peeked.peekContent ?? '',
      ),
      LIMITS,
    );

    expect(peeked.content).toBeUndefined();
    expect(after.level).toBe(before.level);
    expect(after.level).not.toBe('hard');
    expect(after.effectiveBytes).toBe(before.effectiveBytes);
    expect(fileLimitState(full, LIMITS).level).toBe('hard');
    expect(
      generateMarkdown(
        toMarkdownDocument([peeked], {
          customRoot: '',
          documentTitle: 'Code Context',
          treeStyle: 'unicode',
        }),
      ).markdown,
    ).not.toContain('PEEK_ONLY_');
  });
});

describe('mergeAdjacentRangeRows', () => {
  const anchor = {
    sliceHash: 'abc',
    headLine: 'head',
    tailLine: 'tail',
    spanLength: 5,
  };

  it('coalesces overlapping and adjacent rows and leaves a gap untouched', () => {
    expect(
      canMergeAdjacentRanges(
        [
          { id: 'a', spec: 'L5:15', prependedText: '' },
          { id: 'b', spec: 'L10:20', prependedText: '' },
        ],
        40,
      ),
    ).toBe(true);
    expect(
      mergeAdjacentRangeRows(
        [
          { id: 'b', spec: 'L10:20', prependedText: 'later' },
          { id: 'a', spec: 'L5:15', prependedText: 'early' },
        ],
        40,
      ),
    ).toEqual([{ id: 'a', spec: 'L5:20', prependedText: 'early\nlater' }]);

    expect(
      mergeAdjacentRangeRows(
        [
          { id: 'a', spec: 'L1:5', prependedText: 'note' },
          { id: 'b', spec: 'L6:10', prependedText: ' note ' },
        ],
        20,
      ),
    ).toEqual([{ id: 'a', spec: 'L1:10', prependedText: 'note' }]);

    const separated = [
      { id: 'a', spec: 'L1:5', prependedText: '', anchor },
      { id: 'b', spec: 'L7:10', prependedText: '', anchor },
    ];
    expect(canMergeAdjacentRanges(separated, 20)).toBe(false);
    expect(mergeAdjacentRangeRows(separated, 20)).toEqual(separated);
  });

  it('drops anchors on merged spans and keeps invalid specs at the end', () => {
    const merged = mergeAdjacentRangeRows(
      [
        { id: 'bad', spec: 'nope', prependedText: 'keep' },
        { id: 'a', spec: 'L1:4', prependedText: 'alpha', anchor },
        { id: 'b', spec: 'L3:6', prependedText: 'beta', anchor },
      ],
      20,
    );
    expect(merged).toEqual([
      { id: 'a', spec: 'L1:6', prependedText: 'alpha\nbeta' },
      { id: 'bad', spec: 'nope', prependedText: 'keep' },
    ]);
    expect(merged[0]?.anchor).toBeUndefined();
    expect(
      canMergeAdjacentRanges(
        [{ id: 'only', spec: 'L1:2', prependedText: '' }],
        10,
      ),
    ).toBe(false);
    expect(
      mergeAdjacentRangeRows(
        [{ id: 'only', spec: 'L1:2', prependedText: '' }],
        0,
      ),
    ).toEqual([{ id: 'only', spec: 'L1:2', prependedText: '' }]);
  });
});
