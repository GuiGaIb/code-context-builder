import { normalizeOptionalText } from '@ccb/core/fileInspector';
import { generateMarkdown } from '@ccb/core/markdownGenerator';
import { compileScrubber, type CompiledScrubber } from '@ccb/core/nameScrubber';
import {
  toMarkdownDocument,
  type FileDraft,
  type LoadedRangeSlice,
} from '@ccb/core/outputState';
import { compileRedactor, type RedactOptions } from '@ccb/core/secretRedactor';
import { toDisplayRelPath } from '@ccb/core/treeRenderer';
import type {
  GeneratedMarkdown,
  MarkdownDocument,
  OutputFormat,
  OutputMode,
  SplitPartMeta,
  TreeStyle,
} from '@ccb/core/types';

export interface RenderDocumentInput {
  id: string;
  doc: MarkdownDocument;
}

export interface RenderedDocumentOutput {
  id: string;
  result: GeneratedMarkdown;
}

export interface WorkerFilePayloadPatch {
  workspaceRelPath: string;
  /** Deterministic revision string for this file's heavy text payload. */
  payloadRevision: string;
  content?: string;
  outlineText?: string;
  diffText?: string;
  diffHasHunks?: boolean;
  diffBaseText?: string;
  diffBaseRef?: string;
  rangeSlices?: readonly LoadedRangeSlice[];
  totalLines?: number;
  lineCountDeferred?: boolean;
}

export interface LightweightRangeSpec {
  id: string;
  spec: string;
  prependedText?: string;
}

/**
 * Lightweight per-file render descriptor sent on every 150 ms tick.
 * Contains NO megabyte file bodies—heavy text is hydrated from WorkerPayloadStore.
 */
export interface LightweightFileDescriptor {
  workspaceRelPath: string;
  /** Effective relative path under customRoot (same path `toMarkdownDocument` passes to `SelectedFile`). */
  relPath: string;
  payloadRevision: string;
  mode: OutputMode;
  hasMetadata: boolean;
  languageId: string;
  byteSize: number;
  isBinary: boolean;
  totalLines: number;
  lineCountDeferred?: boolean;
  sensitiveReason?: string;
  readError?: string;
  outlineError?: string;
  diffError?: string;
  diffBaseRef?: string;
  description?: string;
  prependedFileText?: string;
  redacted?: boolean;
  rangeRows?: readonly LightweightRangeSpec[];
}

export interface LightweightDocumentDescriptor {
  id: string;
  /** Deterministic cache key covering redact/scrub settings, doc meta, and every file's revision + config. */
  fingerprint: string;
  meta: Omit<MarkdownDocument, 'files'>;
  files: readonly LightweightFileDescriptor[];
}

export interface RenderDeltaRequest {
  type: 'RENDER_DELTA';
  seq: number;
  /** Full reset flag when worker boots or full state resets. */
  resetStore?: boolean;
  upserts: readonly WorkerFilePayloadPatch[];
  removedPaths: readonly string[];
  redactOptions: RedactOptions;
  scrubReplacements?: Record<string, string>;
  documents: readonly LightweightDocumentDescriptor[];
}

function fastHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function textDigest(value: string | undefined): string {
  if (value === undefined || value === '') {
    return '';
  }
  return `${value.length}:${fastHash(value)}`;
}

/**
 * Deterministic revision string for a `FileDraft`'s heavy text payload.
 * Intentionally excludes `draft.peekContent` because peek lines never enter rendered output.
 */
export function computeFilePayloadRevision(
  draft: FileDraft,
  contentEpoch?: number,
): string {
  const slicesSig =
    draft.rangeSlices === undefined
      ? ''
      : draft.rangeSlices
          .map(
            (s) =>
              `${s.start}-${s.end}:${s.content.length}:${fastHash(s.content)}:${s.drift?.status ?? ''}:${s.redacted?.matchCount ?? 0}`,
          )
          .join(',');
  return [
    contentEpoch ?? 0,
    draft.content !== undefined
      ? `c${draft.content.length}:${fastHash(draft.content)}`
      : 'nc',
    draft.outlineText !== undefined
      ? `o${draft.outlineText.length}:${fastHash(draft.outlineText)}`
      : 'no',
    draft.diffText !== undefined
      ? `d${draft.diffText.length}:${fastHash(draft.diffText)}:${draft.diffBaseRef ?? ''}:${draft.diffHasHunks ? 1 : 0}`
      : draft.diffBaseText !== undefined
        ? `db${draft.diffBaseText.length}:${fastHash(draft.diffBaseText)}:${draft.diffBaseRef ?? ''}`
        : 'nd',
    slicesSig,
    draft.metadata !== undefined ? 'm1' : 'm0',
    draft.metadata?.totalLines ?? 0,
    draft.metadata?.linesDeferred ? 'def' : 'exact',
  ].join('|');
}

export function extractFilePayloadPatch(
  draft: FileDraft,
  payloadRevision: string,
): WorkerFilePayloadPatch {
  const patch: WorkerFilePayloadPatch = {
    workspaceRelPath: draft.workspaceRelPath,
    payloadRevision,
  };
  if (draft.content !== undefined) {
    patch.content = draft.content;
  }
  if (draft.outlineText !== undefined) {
    patch.outlineText = draft.outlineText;
  }
  if (draft.diffText !== undefined) {
    patch.diffText = draft.diffText;
  }
  if (draft.diffHasHunks !== undefined) {
    patch.diffHasHunks = draft.diffHasHunks;
  }
  if (draft.diffText === undefined && draft.diffBaseText !== undefined) {
    patch.diffBaseText = draft.diffBaseText;
  }
  if (draft.diffBaseRef !== undefined) {
    patch.diffBaseRef = draft.diffBaseRef;
  }
  if (draft.rangeSlices !== undefined) {
    patch.rangeSlices = draft.rangeSlices;
  }
  if (draft.metadata !== undefined) {
    patch.totalLines = draft.metadata.totalLines;
    if (draft.metadata.linesDeferred === true) {
      patch.lineCountDeferred = true;
    }
  }
  return patch;
}

export function buildLightweightDescriptor(
  draft: FileDraft,
  customRoot: string,
  payloadRevision: string,
): LightweightFileDescriptor {
  const relPath =
    toDisplayRelPath(draft.workspaceRelPath, customRoot) ??
    draft.workspaceRelPath;
  const descriptor: LightweightFileDescriptor = {
    workspaceRelPath: draft.workspaceRelPath,
    relPath,
    payloadRevision,
    mode: draft.mode,
    hasMetadata: draft.metadata !== undefined,
    languageId: draft.metadata?.languageId ?? '',
    byteSize: draft.metadata?.byteSize ?? 0,
    isBinary: draft.metadata?.isBinary === true,
    totalLines: draft.metadata?.totalLines ?? 0,
  };
  if (draft.metadata?.linesDeferred === true) {
    descriptor.lineCountDeferred = true;
  }
  if (draft.metadata?.sensitiveMessage !== undefined) {
    descriptor.sensitiveReason = draft.metadata.sensitiveMessage;
  }
  if (draft.readError !== undefined) {
    descriptor.readError = draft.readError;
  }
  if (draft.outlineReadError !== undefined) {
    descriptor.outlineError = draft.outlineReadError;
  }
  if (draft.diffReadError !== undefined) {
    descriptor.diffError = draft.diffReadError;
  }
  if (draft.diffBaseRef !== undefined) {
    descriptor.diffBaseRef = draft.diffBaseRef;
  }
  if (draft.description !== '') {
    descriptor.description = draft.description;
  }
  if (draft.prependedFileText !== '') {
    descriptor.prependedFileText = draft.prependedFileText;
  }
  if (draft.sensitive) {
    descriptor.redacted = true;
  }
  if (draft.rangeRows.length > 0) {
    descriptor.rangeRows = draft.rangeRows.map((row) => ({
      id: row.id,
      spec: row.spec,
      ...(row.prependedText !== '' ? { prependedText: row.prependedText } : {}),
    }));
  }
  return descriptor;
}

export function buildDocumentMeta(options: {
  customRoot: string;
  documentTitle: string;
  treeStyle: TreeStyle;
  documentPreamble?: string;
  taskInstructions?: string;
  taskTemplateId?: string;
  outputFormat?: OutputFormat;
  splitPartMeta?: SplitPartMeta;
}): Omit<MarkdownDocument, 'files'> {
  const meta: Omit<MarkdownDocument, 'files'> = {
    documentTitle: options.documentTitle,
    customRootRelToWorkspace: options.customRoot,
    treeStyle: options.treeStyle,
  };
  const preamble = normalizeOptionalText(options.documentPreamble);
  if (preamble !== undefined && preamble.length > 0) {
    meta.documentPreamble = preamble;
  }
  const taskInstructions = normalizeOptionalText(options.taskInstructions);
  if (taskInstructions !== undefined && taskInstructions.length > 0) {
    meta.taskInstructions = taskInstructions;
    if (
      options.taskTemplateId !== undefined &&
      options.taskTemplateId !== 'none'
    ) {
      meta.taskTemplateId = options.taskTemplateId;
    }
  }
  if (options.outputFormat !== undefined) {
    meta.outputFormat = options.outputFormat;
  }
  if (options.splitPartMeta !== undefined) {
    meta.splitPartMeta = options.splitPartMeta;
  }
  return meta;
}

export function computeDocumentFingerprint(
  meta: Omit<MarkdownDocument, 'files'>,
  files: readonly LightweightFileDescriptor[],
  redactOptions: RedactOptions,
  scrubReplacements?: Readonly<Record<string, string>>,
): string {
  const sortedScrub =
    scrubReplacements === undefined
      ? undefined
      : Object.entries(scrubReplacements).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
  return JSON.stringify({
    redactOptions: {
      enableInlineRedaction: redactOptions.enableInlineRedaction,
      builtInRedactPatterns: redactOptions.builtInRedactPatterns,
      redactStrictness: redactOptions.redactStrictness ?? 'standard',
      redactPatterns: redactOptions.redactPatterns,
    },
    scrubReplacements: sortedScrub,
    meta: {
      documentTitle: meta.documentTitle,
      documentPreamble: textDigest(meta.documentPreamble),
      taskInstructions: textDigest(meta.taskInstructions),
      taskTemplateId: meta.taskTemplateId ?? '',
      customRootRelToWorkspace: meta.customRootRelToWorkspace,
      treeStyle: meta.treeStyle,
      outputFormat: meta.outputFormat ?? 'markdown',
      splitPartMeta:
        meta.splitPartMeta === undefined
          ? null
          : {
              partIndex: meta.splitPartMeta.partIndex,
              totalParts: meta.splitPartMeta.totalParts,
              parentTitle: meta.splitPartMeta.parentTitle,
              sharedPreamble: textDigest(meta.splitPartMeta.sharedPreamble),
            },
    },
    files: files.map((f) => [
      f.workspaceRelPath,
      f.relPath,
      f.payloadRevision,
      f.mode,
      f.hasMetadata ? 1 : 0,
      f.languageId,
      f.byteSize,
      f.isBinary ? 1 : 0,
      f.totalLines,
      f.lineCountDeferred ? 1 : 0,
      f.sensitiveReason ?? '',
      f.readError ?? '',
      f.outlineError ?? '',
      f.diffError ?? '',
      f.diffBaseRef ?? '',
      textDigest(f.description),
      textDigest(f.prependedFileText),
      f.redacted ? 1 : 0,
      f.rangeRows?.map((r) => [r.id, r.spec, textDigest(r.prependedText)]) ??
        null,
    ]),
  });
}

export function hydrateMarkdownDocument(
  docDesc: LightweightDocumentDescriptor,
  payloadStore: ReadonlyMap<string, WorkerFilePayloadPatch>,
): MarkdownDocument {
  const drafts: FileDraft[] = docDesc.files.map((desc) => {
    const patch = payloadStore.get(desc.workspaceRelPath);
    const totalLines = patch?.totalLines ?? desc.totalLines;
    const lineCountDeferred =
      patch?.lineCountDeferred ?? desc.lineCountDeferred;
    return {
      workspaceRelPath: desc.workspaceRelPath,
      ignoredHint: false,
      mode: desc.mode,
      sensitive: desc.redacted === true,
      sensitiveManual: false,
      description: desc.description ?? '',
      descriptionEdited: false,
      prependedFileText: desc.prependedFileText ?? '',
      rangeRows: (desc.rangeRows ?? []).map((row) => ({
        id: row.id,
        spec: row.spec,
        prependedText: row.prependedText ?? '',
      })),
      sizeWarningAck: false,
      gitignoreAck: false,
      driftAck: false,
      modeTouched: false,
      ...(desc.hasMetadata
        ? {
            metadata: {
              byteSize: desc.byteSize,
              isBinary: desc.isBinary,
              totalLines,
              ...(lineCountDeferred === true ? { linesDeferred: true } : {}),
              languageId: desc.languageId,
              ignored: false,
              ...(desc.sensitiveReason !== undefined
                ? { sensitiveMessage: desc.sensitiveReason }
                : {}),
            },
          }
        : {}),
      ...(patch?.content !== undefined ? { content: patch.content } : {}),
      ...(patch?.outlineText !== undefined
        ? { outlineText: patch.outlineText }
        : {}),
      ...(patch?.diffText !== undefined ? { diffText: patch.diffText } : {}),
      ...(patch?.diffHasHunks !== undefined
        ? { diffHasHunks: patch.diffHasHunks }
        : {}),
      ...(patch?.diffBaseText !== undefined
        ? { diffBaseText: patch.diffBaseText }
        : {}),
      ...(patch?.diffBaseRef !== undefined
        ? { diffBaseRef: patch.diffBaseRef }
        : desc.diffBaseRef !== undefined
          ? { diffBaseRef: desc.diffBaseRef }
          : {}),
      ...(patch?.rangeSlices !== undefined
        ? { rangeSlices: patch.rangeSlices }
        : {}),
      ...(desc.readError !== undefined ? { readError: desc.readError } : {}),
      ...(desc.diffError !== undefined
        ? { diffReadError: desc.diffError }
        : {}),
      ...(desc.outlineError !== undefined
        ? { outlineReadError: desc.outlineError }
        : {}),
    };
  });

  return toMarkdownDocument(drafts, {
    customRoot: docDesc.meta.customRootRelToWorkspace,
    documentTitle: docDesc.meta.documentTitle,
    treeStyle: docDesc.meta.treeStyle,
    documentPreamble: docDesc.meta.documentPreamble,
    taskInstructions: docDesc.meta.taskInstructions,
    taskTemplateId: docDesc.meta.taskTemplateId,
    outputFormat: docDesc.meta.outputFormat,
    splitPartMeta: docDesc.meta.splitPartMeta,
  });
}

export class WorkerRenderSession {
  private readonly payloadStore = new Map<string, WorkerFilePayloadPatch>();
  private readonly docCache = new Map<
    string,
    { fingerprint: string; output: RenderedDocumentOutput }
  >();
  private cachedRedactKey = '';
  private cachedRedactor: ReturnType<typeof compileRedactor> | undefined;
  private cachedScrubKey = '';
  private cachedScrubber: CompiledScrubber | undefined;

  /** Number of actual `generateMarkdown` executions (exposed for unit-test verification). */
  public renderExecutionCount = 0;

  public applyDeltaAndRender(
    req: RenderDeltaRequest,
  ): RenderedDocumentOutput[] {
    if (req.resetStore) {
      this.payloadStore.clear();
      this.docCache.clear();
    }
    for (const removed of req.removedPaths) {
      this.payloadStore.delete(removed);
    }
    for (const patch of req.upserts) {
      this.payloadStore.set(patch.workspaceRelPath, patch);
    }

    const activeDocIds = new Set(req.documents.map((d) => d.id));
    for (const cachedId of this.docCache.keys()) {
      if (!activeDocIds.has(cachedId)) {
        this.docCache.delete(cachedId);
      }
    }

    const { redactor, scrubber } = this.resolveCompilers(
      req.redactOptions,
      req.scrubReplacements,
    );

    return req.documents.map((docDesc) => {
      const hit = this.docCache.get(docDesc.id);
      if (hit !== undefined && hit.fingerprint === docDesc.fingerprint) {
        return hit.output;
      }
      const hydratedDoc = hydrateMarkdownDocument(docDesc, this.payloadStore);
      const output: RenderedDocumentOutput = {
        id: docDesc.id,
        result: generateMarkdown(hydratedDoc, redactor, scrubber),
      };
      this.renderExecutionCount += 1;
      this.docCache.set(docDesc.id, {
        fingerprint: docDesc.fingerprint,
        output,
      });
      return output;
    });
  }

  public getCachedPayloadCount(): number {
    return this.payloadStore.size;
  }

  private resolveCompilers(
    redactOptions: RedactOptions,
    scrubReplacements?: Readonly<Record<string, string>>,
  ): {
    redactor: ReturnType<typeof compileRedactor> | undefined;
    scrubber: CompiledScrubber | undefined;
  } {
    const key = JSON.stringify(redactOptions);
    if (key !== this.cachedRedactKey) {
      this.cachedRedactKey = key;
      this.cachedRedactor = redactOptions.enableInlineRedaction
        ? compileRedactor(redactOptions)
        : undefined;
    }
    const scrubKey =
      scrubReplacements === undefined ? '' : JSON.stringify(scrubReplacements);
    if (scrubKey !== this.cachedScrubKey) {
      this.cachedScrubKey = scrubKey;
      this.cachedScrubber = compileScrubber(scrubReplacements);
    }
    return { redactor: this.cachedRedactor, scrubber: this.cachedScrubber };
  }
}

let cachedKey = '';
let cachedRedactor: ReturnType<typeof compileRedactor> | undefined;
let cachedScrubKey = '';
let cachedScrubber: CompiledScrubber | undefined;

/** Render documents the same way on the main thread and in the worker. */
export function renderDocuments(
  redactOptions: RedactOptions,
  documents: readonly RenderDocumentInput[],
  scrubReplacements?: Readonly<Record<string, string>>,
): RenderedDocumentOutput[] {
  const key = JSON.stringify(redactOptions);
  if (key !== cachedKey) {
    cachedKey = key;
    cachedRedactor = redactOptions.enableInlineRedaction
      ? compileRedactor(redactOptions)
      : undefined;
  }
  const scrubKey =
    scrubReplacements === undefined ? '' : JSON.stringify(scrubReplacements);
  if (scrubKey !== cachedScrubKey) {
    cachedScrubKey = scrubKey;
    cachedScrubber = compileScrubber(scrubReplacements);
  }
  return documents.map(({ id, doc }) => ({
    id,
    result: generateMarkdown(doc, cachedRedactor, cachedScrubber),
  }));
}
