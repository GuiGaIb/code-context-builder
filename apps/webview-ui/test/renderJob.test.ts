import { describe, expect, it } from 'vitest';
import { generateMarkdown } from '@ccb/core/markdownGenerator';
import { compileScrubber } from '@ccb/core/nameScrubber';
import {
  applyMetadata,
  createDraft,
  createRangeRow,
  setContent,
  setDescription,
  setDiffBase,
  setMode,
  setOutlineText,
  setPrependedFileText,
  setRangeRows,
  toMarkdownDocument,
  type FileDraft,
} from '@ccb/core/outputState';
import { compileRedactor, type RedactOptions } from '@ccb/core/secretRedactor';
import {
  buildDocumentMeta,
  buildLightweightDescriptor,
  computeDocumentFingerprint,
  computeFilePayloadRevision,
  extractFilePayloadPatch,
  renderDocuments,
  WorkerRenderSession,
  type LightweightDocumentDescriptor,
} from '../src/worker/renderJob';

function makeDraft(
  path: string,
  content: string,
  languageId = 'typescript',
): FileDraft {
  const totalLines = content.split('\n').length;
  return setContent(
    applyMetadata(createDraft(path, false), {
      byteSize: Buffer.byteLength(content, 'utf8'),
      isBinary: false,
      totalLines,
      languageId,
      ignored: false,
    }),
    content,
  );
}

function buildDocDescriptor(
  id: string,
  drafts: readonly FileDraft[],
  options: Parameters<typeof buildDocumentMeta>[0],
  redactOptions: RedactOptions,
  scrubReplacements?: Record<string, string>,
): LightweightDocumentDescriptor {
  const meta = buildDocumentMeta(options);
  const files = drafts.map((draft) =>
    buildLightweightDescriptor(
      draft,
      options.customRoot,
      computeFilePayloadRevision(draft),
    ),
  );
  return {
    id,
    fingerprint: computeDocumentFingerprint(
      meta,
      files,
      redactOptions,
      scrubReplacements,
    ),
    meta,
    files,
  };
}

describe('renderDocuments', () => {
  it('matches generateMarkdown for the same redactor options', () => {
    const doc = {
      documentTitle: 'Auth',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode' as const,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          displayRelPath: 'src/app.ts',
          mode: 'full' as const,
          content: 'export const key = "sk-' + 'a'.repeat(24) + '";\n',
          languageId: 'typescript',
        },
      ],
    };
    const options = {
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    };
    const sync = generateMarkdown(doc, compileRedactor(options));
    const rendered = renderDocuments(options, [{ id: 'standalone', doc }]);
    expect(rendered).toEqual([{ id: 'standalone', result: sync }]);
    expect(rendered[0]?.result.markdown).toContain('<REDACTED>');
  });
});

describe('WorkerRenderSession delta hydration and per-part cache', () => {
  const defaultRedact: RedactOptions = {
    enableInlineRedaction: true,
    builtInRedactPatterns: true,
    redactStrictness: 'standard',
    redactPatterns: [],
  };

  it('hydrates standalone and 3-part split bundles byte-for-byte identically to toMarkdownDocument + generateMarkdown', () => {
    const fullDraft = setPrependedFileText(
      makeDraft(
        'src/a.ts',
        'export const token = "sk-' +
          'b'.repeat(24) +
          '";\nexport const org = "AcmeCorp";\n',
      ),
      'AcmeCorp entry point',
    );
    const rangedFromContent = setRangeRows(
      setMode(
        makeDraft('src/b.ts', 'line 1\nline 2 AcmeCorp\nline 3\nline 4\n'),
        'ranges',
      ),
      [createRangeRow('L2:3', 'Focus AcmeCorp span')],
    );
    const rangedFromSlices: FileDraft = {
      ...setRangeRows(
        setMode(
          applyMetadata(createDraft('src/c.ts', false), {
            byteSize: 500_000,
            isBinary: false,
            totalLines: 100,
            languageId: 'typescript',
            ignored: false,
          }),
          'ranges',
        ),
        [createRangeRow('L10:12', 'Slice note')],
      ),
      rangeSlices: [
        {
          start: 10,
          end: 12,
          content: 'const x = 10;\nconst y = 11;\nconst z = 12;',
        },
      ],
    };
    const outlined = setOutlineText(
      setMode(makeDraft('src/d.ts', 'export function foo() {}\n'), 'outline'),
      'function foo()',
    );
    const diffed = setDiffBase(
      setMode(makeDraft('src/e.ts', 'export const v = 2;\n'), 'diff'),
      'export const v = 1;\n',
      'HEAD',
    );
    const described = setDescription(
      setMode(makeDraft('src/f.ts', 'ignored'), 'description'),
      'Manual AcmeCorp description',
    );

    const allDrafts = [
      fullDraft,
      rangedFromContent,
      rangedFromSlices,
      outlined,
      diffed,
      described,
    ];
    const scrub = { AcmeCorp: 'ClientOne' };

    const session = new WorkerRenderSession();
    const upserts = allDrafts.map((d) =>
      extractFilePayloadPatch(d, computeFilePayloadRevision(d)),
    );

    // 1. Standalone parity
    const standaloneOptions = {
      customRoot: 'src',
      documentTitle: 'AcmeCorp Standalone',
      documentPreamble: 'Overview for AcmeCorp',
      taskInstructions: 'Review AcmeCorp changes',
      taskTemplateId: 'review',
      treeStyle: 'unicode' as const,
      outputFormat: 'markdown' as const,
    };
    const standaloneDesc = buildDocDescriptor(
      'standalone',
      allDrafts,
      standaloneOptions,
      defaultRedact,
      scrub,
    );
    const standaloneSessionOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 1,
      resetStore: true,
      upserts,
      removedPaths: [],
      redactOptions: defaultRedact,
      scrubReplacements: scrub,
      documents: [standaloneDesc],
    });
    const directStandalone = generateMarkdown(
      toMarkdownDocument(allDrafts, standaloneOptions),
      compileRedactor(defaultRedact),
      compileScrubber(scrub),
    );
    expect(standaloneSessionOut).toEqual([
      { id: 'standalone', result: directStandalone },
    ]);

    // 2. 3-part split bundle parity
    const partGroups = [
      {
        id: 'part-1',
        title: 'Part 1',
        preamble: 'First',
        drafts: [fullDraft, rangedFromContent],
      },
      {
        id: 'part-2',
        title: 'Part 2',
        preamble: 'Second',
        drafts: [rangedFromSlices, outlined],
      },
      {
        id: 'part-3',
        title: 'Part 3',
        preamble: 'Third',
        drafts: [diffed, described],
      },
    ];
    const partDescs = partGroups.map((part, idx) =>
      buildDocDescriptor(
        part.id,
        part.drafts,
        {
          customRoot: '',
          documentTitle: part.title,
          documentPreamble: part.preamble,
          taskInstructions: idx === 2 ? 'Final task' : undefined,
          taskTemplateId: idx === 2 ? 'custom' : undefined,
          treeStyle: 'ascii',
          outputFormat: 'xml',
          splitPartMeta: {
            partIndex: idx + 1,
            totalParts: 3,
            parentTitle: 'AcmeCorp Bundle',
            sharedPreamble: 'Shared context',
          },
        },
        defaultRedact,
        scrub,
      ),
    );
    const splitOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 2,
      upserts: [],
      removedPaths: [],
      redactOptions: defaultRedact,
      scrubReplacements: scrub,
      documents: partDescs,
    });
    partGroups.forEach((part, idx) => {
      const directPart = generateMarkdown(
        toMarkdownDocument(part.drafts, {
          customRoot: '',
          documentTitle: part.title,
          documentPreamble: part.preamble,
          taskInstructions: idx === 2 ? 'Final task' : undefined,
          taskTemplateId: idx === 2 ? 'custom' : undefined,
          treeStyle: 'ascii',
          outputFormat: 'xml',
          splitPartMeta: {
            partIndex: idx + 1,
            totalParts: 3,
            parentTitle: 'AcmeCorp Bundle',
            sharedPreamble: 'Shared context',
          },
        }),
        compileRedactor(defaultRedact),
        compileScrubber(scrub),
      );
      expect(splitOut[idx]).toEqual({ id: part.id, result: directPart });
    });
  });

  it('memoizes untouched split parts, invalidates on global settings, and handles payload upserts and removals', () => {
    const a = makeDraft(
      'src/a.ts',
      'export const a = 1;\nexport const secret = "sk-' +
        'c'.repeat(24) +
        '";\n',
    );
    const b = makeDraft('src/b.ts', 'export const b = 2;\n');
    const c = makeDraft('src/c.ts', 'export const c = 3;\n');

    const makeParts = (part2Preamble: string, draftA = a) => {
      const groups = [
        { id: 'p1', title: 'P1', preamble: 'Preamble 1', drafts: [draftA] },
        { id: 'p2', title: 'P2', preamble: part2Preamble, drafts: [b] },
        { id: 'p3', title: 'P3', preamble: 'Preamble 3', drafts: [c] },
      ];
      return groups.map((g, idx) => ({
        ...g,
        metaOptions: {
          customRoot: '',
          documentTitle: g.title,
          documentPreamble: g.preamble,
          treeStyle: 'unicode' as const,
          outputFormat: 'markdown' as const,
          splitPartMeta: {
            partIndex: idx + 1,
            totalParts: 3,
            parentTitle: 'Split',
          },
        },
      }));
    };

    const session = new WorkerRenderSession();
    const initialParts = makeParts('Preamble 2');
    const initialDocs = initialParts.map((p) =>
      buildDocDescriptor(p.id, p.drafts, p.metaOptions, defaultRedact),
    );
    const firstOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 1,
      resetStore: true,
      upserts: [a, b, c].map((d) =>
        extractFilePayloadPatch(d, computeFilePayloadRevision(d)),
      ),
      removedPaths: [],
      redactOptions: defaultRedact,
      documents: initialDocs,
    });
    expect(session.renderExecutionCount).toBe(3);
    expect(session.getCachedPayloadCount()).toBe(3);

    // Edit only Part 2's preamble with upserts: [] -> only 1 part re-renders
    const editedParts = makeParts('Updated Preamble 2');
    const editedDocs = editedParts.map((p) =>
      buildDocDescriptor(p.id, p.drafts, p.metaOptions, defaultRedact),
    );
    const secondOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 2,
      upserts: [],
      removedPaths: [],
      redactOptions: defaultRedact,
      documents: editedDocs,
    });
    expect(session.renderExecutionCount).toBe(4);
    expect(secondOut[0]).toBe(firstOut[0]);
    expect(secondOut[2]).toBe(firstOut[2]);
    expect(secondOut[1]?.result.markdown).toContain('Updated Preamble 2');

    // Toggle global redaction -> all 3 parts invalidate & re-render
    const noRedact: RedactOptions = {
      ...defaultRedact,
      enableInlineRedaction: false,
    };
    const noRedactDocs = editedParts.map((p) =>
      buildDocDescriptor(p.id, p.drafts, p.metaOptions, noRedact),
    );
    const thirdOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 3,
      upserts: [],
      removedPaths: [],
      redactOptions: noRedact,
      documents: noRedactDocs,
    });
    expect(session.renderExecutionCount).toBe(7);
    expect(thirdOut[0]?.result.markdown).not.toContain('<REDACTED>');

    // Update src/a.ts payload -> only Part 1 re-renders
    const aUpdated = makeDraft('src/a.ts', 'export const a = 999;\n');
    const aRev = computeFilePayloadRevision(aUpdated);
    const updatedParts = makeParts('Updated Preamble 2', aUpdated);
    const updatedDocs = updatedParts.map((p) =>
      buildDocDescriptor(p.id, p.drafts, p.metaOptions, noRedact),
    );
    const fourthOut = session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 4,
      upserts: [extractFilePayloadPatch(aUpdated, aRev)],
      removedPaths: [],
      redactOptions: noRedact,
      documents: updatedDocs,
    });
    expect(session.renderExecutionCount).toBe(8);
    expect(fourthOut[0]?.result.markdown).toContain('export const a = 999;');
    expect(fourthOut[1]).toBe(thirdOut[1]);
    expect(fourthOut[2]).toBe(thirdOut[2]);

    // Remove src/a.ts from payload store
    session.applyDeltaAndRender({
      type: 'RENDER_DELTA',
      seq: 5,
      upserts: [],
      removedPaths: ['src/a.ts'],
      redactOptions: noRedact,
      documents: updatedDocs.slice(1),
    });
    expect(session.getCachedPayloadCount()).toBe(2);
  });

  it('excludes peekContent from payload revision and payload patches', () => {
    const base = makeDraft('src/peek.ts', 'export const p = 1;\n');
    const withPeek: FileDraft = {
      ...base,
      peekContent: 'extra peek lines\n'.repeat(100),
    };

    const revBase = computeFilePayloadRevision(base);
    const revPeek = computeFilePayloadRevision(withPeek);
    expect(revPeek).toBe(revBase);

    const patch = extractFilePayloadPatch(withPeek, revPeek);
    expect('peekContent' in patch).toBe(false);
  });
});

describe('computeDocumentFingerprint compact prose digests', () => {
  const defaultRedact: RedactOptions = {
    enableInlineRedaction: true,
    builtInRedactPatterns: true,
    redactStrictness: 'standard',
    redactPatterns: [],
  };

  it('keeps fingerprints under 2 KB even with large KB descriptions and preambles', () => {
    const description = 'K'.repeat(50 * 1024);
    const preamble = 'P'.repeat(20 * 1024);
    const draft = setDescription(
      setMode(makeDraft('src/kb.ts', 'export const kb = 1;\n'), 'description'),
      description,
    );
    const descriptor = buildDocDescriptor(
      'kb',
      [draft],
      {
        customRoot: '',
        documentTitle: 'KB',
        documentPreamble: preamble,
        treeStyle: 'unicode',
        outputFormat: 'markdown',
      },
      defaultRedact,
    );
    expect(descriptor.fingerprint.length).toBeLessThan(2048);
    expect(descriptor.files[0]?.description).toBe(description);
    expect(descriptor.meta.documentPreamble).toBe(preamble);
  });

  it('hits cache when nothing changes and invalidates on same-length prose edits', () => {
    const session = new WorkerRenderSession();
    const rangeRow = createRangeRow('L1:1', 'Note A');
    const baseDraft = setPrependedFileText(
      setDescription(
        setRangeRows(
          setMode(makeDraft('src/edit.ts', 'export const n = 1;\n'), 'ranges'),
          [rangeRow],
        ),
        'Desc A',
      ),
      'File A',
    );

    const render = (
      draft: FileDraft,
      options: Parameters<typeof buildDocumentMeta>[0],
      seq: number,
    ) => {
      const doc = buildDocDescriptor('doc', [draft], options, defaultRedact);
      return session.applyDeltaAndRender({
        type: 'RENDER_DELTA',
        seq,
        upserts: [
          extractFilePayloadPatch(draft, computeFilePayloadRevision(draft)),
        ],
        removedPaths: [],
        redactOptions: defaultRedact,
        documents: [doc],
      });
    };

    const baseOptions = {
      customRoot: '',
      documentTitle: 'Edit',
      documentPreamble: 'Preamble A',
      taskInstructions: 'Task Axxx',
      taskTemplateId: 'custom',
      treeStyle: 'unicode' as const,
      outputFormat: 'markdown' as const,
      splitPartMeta: {
        partIndex: 1,
        totalParts: 1,
        parentTitle: 'Split',
        sharedPreamble: 'Shared A',
      },
    };

    const first = render(baseDraft, baseOptions, 1);
    expect(session.renderExecutionCount).toBe(1);

    const cached = render(baseDraft, baseOptions, 2);
    expect(session.renderExecutionCount).toBe(1);
    expect(cached[0]).toBe(first[0]);

    const described = setDescription(
      setMode(baseDraft, 'description'),
      'Desc B',
    );
    const afterDescription = render(described, baseOptions, 3);
    expect(session.renderExecutionCount).toBe(2);
    expect(afterDescription[0]?.result.markdown).toContain('Desc B');

    const prepended = setPrependedFileText(
      setMode(described, 'ranges'),
      'File B',
    );
    const afterPrepended = render(prepended, baseOptions, 4);
    expect(session.renderExecutionCount).toBe(3);
    expect(afterPrepended[0]?.result.markdown).toContain('File B');

    const afterPreamble = render(
      prepended,
      { ...baseOptions, documentPreamble: 'Preamble B' },
      5,
    );
    expect(session.renderExecutionCount).toBe(4);
    expect(afterPreamble[0]?.result.markdown).toContain('Preamble B');

    const afterTask = render(
      prepended,
      {
        ...baseOptions,
        documentPreamble: 'Preamble B',
        taskInstructions: 'Task Bxxx',
      },
      6,
    );
    expect(session.renderExecutionCount).toBe(5);
    expect(afterTask[0]?.result.markdown).toContain('Task Bxxx');

    const afterShared = render(
      prepended,
      {
        ...baseOptions,
        documentPreamble: 'Preamble B',
        taskInstructions: 'Task Bxxx',
        splitPartMeta: {
          ...baseOptions.splitPartMeta,
          sharedPreamble: 'Shared B',
        },
      },
      7,
    );
    expect(session.renderExecutionCount).toBe(6);
    expect(afterShared[0]?.result.markdown).toContain('Shared B');

    const ranged = setRangeRows(prepended, [
      { ...rangeRow, prependedText: 'Note B' },
    ]);
    const afterRange = render(
      ranged,
      {
        ...baseOptions,
        documentPreamble: 'Preamble B',
        taskInstructions: 'Task Bxxx',
        splitPartMeta: {
          ...baseOptions.splitPartMeta,
          sharedPreamble: 'Shared B',
        },
      },
      8,
    );
    expect(session.renderExecutionCount).toBe(7);
    expect(afterRange[0]?.result.markdown).toContain('Note B');
  });
});
