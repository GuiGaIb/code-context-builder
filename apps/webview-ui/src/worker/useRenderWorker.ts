import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileDraft, LoadedRangeSlice } from '@ccb/core/outputState';
import type { RedactOptions } from '@ccb/core/secretRedactor';
import type { GeneratedMarkdown, MarkdownDocument } from '@ccb/core/types';
import {
  buildLightweightDescriptor,
  computeDocumentFingerprint,
  computeFilePayloadRevision,
  extractFilePayloadPatch,
  WorkerRenderSession,
  type LightweightDocumentDescriptor,
  type RenderDeltaRequest,
  type RenderedDocumentOutput,
  type WorkerFilePayloadPatch,
} from './renderJob';
import RenderWorker from './renderWorker?worker&inline';

export interface RenderWorkerFileInput {
  draft: FileDraft;
  contentEpoch?: number;
}

export interface RenderWorkerDocumentPlan {
  id: string;
  meta: Omit<MarkdownDocument, 'files'>;
  files: readonly RenderWorkerFileInput[];
}

export interface RenderWorkerRequest {
  redactOptions: RedactOptions;
  scrubReplacements?: Record<string, string>;
  documents: readonly RenderWorkerDocumentPlan[];
  activeFiles?: readonly RenderWorkerFileInput[];
}

export interface RenderWorkerState {
  renderedById: Map<string, GeneratedMarkdown> | undefined;
  workerSettled: boolean;
}

interface AsyncRenderState {
  request: RenderWorkerRequest;
  map: Map<string, GeneratedMarkdown>;
}

interface CachedRevisionEntry {
  contentEpoch: number;
  content: string | undefined;
  outlineText: string | undefined;
  diffText: string | undefined;
  diffBaseText: string | undefined;
  diffBaseRef: string | undefined;
  diffHasHunks: boolean | undefined;
  rangeSlices: readonly LoadedRangeSlice[] | undefined;
  hasMetadata: boolean;
  totalLines: number | undefined;
  linesDeferred: boolean | undefined;
  revision: string;
}

/** Render on a worker in the browser. Vitest and a failed worker render synchronously. */
export function useRenderWorker(
  request: RenderWorkerRequest | undefined,
): RenderWorkerState {
  const [workerFailed, setWorkerFailed] = useState(
    () => workerInstance === null,
  );
  const useSync = typeof Worker === 'undefined' || workerFailed;

  const fallbackSessionRef = useRef<WorkerRenderSession | null>(null);
  const fallbackSentRevisionsRef = useRef<Map<string, string>>(new Map());
  const fallbackNeedsResetRef = useRef<boolean>(true);
  const syncRevisionCacheRef = useRef<Map<string, CachedRevisionEntry>>(
    new Map(),
  );

  const sync = useMemo(() => {
    if (request === undefined || !useSync) {
      return undefined;
    }
    if (fallbackSessionRef.current === null) {
      fallbackSessionRef.current = new WorkerRenderSession();
      fallbackSentRevisionsRef.current.clear();
      fallbackNeedsResetRef.current = true;
    }
    const { delta, nextRevisions } = buildDeltaRequest(
      0,
      request,
      fallbackSentRevisionsRef.current,
      syncRevisionCacheRef.current,
      fallbackNeedsResetRef.current,
    );
    const rendered = fallbackSessionRef.current.applyDeltaAndRender(delta);
    fallbackSentRevisionsRef.current = nextRevisions;
    fallbackNeedsResetRef.current = false;
    return toMap(rendered);
  }, [request, useSync]);

  const [asyncState, setAsyncState] = useState<AsyncRenderState | undefined>();
  const seqRef = useRef(0);
  const activeWorkerRef = useRef<Worker | undefined>(undefined);
  const sentRevisionsRef = useRef<Map<string, string>>(new Map());
  const needsStoreResetRef = useRef<boolean>(true);
  const workerRevisionCacheRef = useRef<Map<string, CachedRevisionEntry>>(
    new Map(),
  );

  useEffect(() => {
    if (request === undefined || useSync) {
      return;
    }
    const worker = sharedWorker();
    if (worker === undefined) {
      setWorkerFailed(true);
      return;
    }
    if (activeWorkerRef.current !== worker) {
      activeWorkerRef.current = worker;
      sentRevisionsRef.current.clear();
      needsStoreResetRef.current = true;
    }
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    const onMessage = (
      event: MessageEvent<{ seq: number; rendered: RenderedDocumentOutput[] }>,
    ) => {
      if (event.data.seq !== seq) {
        return;
      }
      setAsyncState({ request, map: toMap(event.data.rendered) });
    };
    const onError = (): void => {
      workerInstance = null;
      activeWorkerRef.current = undefined;
      sentRevisionsRef.current.clear();
      needsStoreResetRef.current = true;
      worker.terminate();
      setWorkerFailed(true);
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    try {
      const { delta, nextRevisions } = buildDeltaRequest(
        seq,
        request,
        sentRevisionsRef.current,
        workerRevisionCacheRef.current,
        needsStoreResetRef.current,
      );
      worker.postMessage(delta);
      sentRevisionsRef.current = nextRevisions;
      needsStoreResetRef.current = false;
    } catch {
      workerInstance = null;
      activeWorkerRef.current = undefined;
      sentRevisionsRef.current.clear();
      needsStoreResetRef.current = true;
      worker.terminate();
      setWorkerFailed(true);
    }
    return () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
  }, [request, useSync]);

  if (request === undefined) {
    return { renderedById: undefined, workerSettled: true };
  }
  if (useSync) {
    return { renderedById: sync, workerSettled: true };
  }
  return {
    renderedById: asyncState?.map,
    workerSettled: asyncState?.request === request,
  };
}

function getOrComputeRevision(
  entry: RenderWorkerFileInput,
  cache: Map<string, CachedRevisionEntry>,
): string {
  const draft = entry.draft;
  const contentEpoch = entry.contentEpoch ?? 0;
  const prev = cache.get(draft.workspaceRelPath);
  if (
    prev !== undefined &&
    prev.contentEpoch === contentEpoch &&
    prev.content === draft.content &&
    prev.outlineText === draft.outlineText &&
    prev.diffText === draft.diffText &&
    prev.diffBaseText === draft.diffBaseText &&
    prev.diffBaseRef === draft.diffBaseRef &&
    prev.diffHasHunks === draft.diffHasHunks &&
    prev.rangeSlices === draft.rangeSlices &&
    prev.hasMetadata === (draft.metadata !== undefined) &&
    prev.totalLines === draft.metadata?.totalLines &&
    prev.linesDeferred === draft.metadata?.linesDeferred
  ) {
    return prev.revision;
  }
  const revision = computeFilePayloadRevision(draft, contentEpoch);
  cache.set(draft.workspaceRelPath, {
    contentEpoch,
    content: draft.content,
    outlineText: draft.outlineText,
    diffText: draft.diffText,
    diffBaseText: draft.diffBaseText,
    diffBaseRef: draft.diffBaseRef,
    diffHasHunks: draft.diffHasHunks,
    rangeSlices: draft.rangeSlices,
    hasMetadata: draft.metadata !== undefined,
    totalLines: draft.metadata?.totalLines,
    linesDeferred: draft.metadata?.linesDeferred,
    revision,
  });
  return revision;
}

function buildDeltaRequest(
  seq: number,
  request: RenderWorkerRequest,
  sentRevisions: ReadonlyMap<string, string>,
  revisionCache: Map<string, CachedRevisionEntry>,
  resetStore: boolean,
): { delta: RenderDeltaRequest; nextRevisions: Map<string, string> } {
  const activeMap = new Map<string, RenderWorkerFileInput>();
  if (request.activeFiles !== undefined) {
    for (const file of request.activeFiles) {
      activeMap.set(file.draft.workspaceRelPath, file);
    }
  } else {
    for (const doc of request.documents) {
      for (const file of doc.files) {
        activeMap.set(file.draft.workspaceRelPath, file);
      }
    }
  }

  const nextRevisions = new Map<string, string>();
  const upserts: WorkerFilePayloadPatch[] = [];
  for (const [path, file] of activeMap) {
    const rev = getOrComputeRevision(file, revisionCache);
    nextRevisions.set(path, rev);
    if (resetStore || sentRevisions.get(path) !== rev) {
      upserts.push(extractFilePayloadPatch(file.draft, rev));
    }
  }

  const removedPaths: string[] = [];
  for (const prevPath of sentRevisions.keys()) {
    if (!nextRevisions.has(prevPath)) {
      removedPaths.push(prevPath);
      revisionCache.delete(prevPath);
    }
  }

  const documents: LightweightDocumentDescriptor[] = request.documents.map(
    (doc) => {
      const fileDescriptors = doc.files.map((file) => {
        const rev =
          nextRevisions.get(file.draft.workspaceRelPath) ??
          getOrComputeRevision(file, revisionCache);
        return buildLightweightDescriptor(
          file.draft,
          doc.meta.customRootRelToWorkspace,
          rev,
        );
      });
      return {
        id: doc.id,
        fingerprint: computeDocumentFingerprint(
          doc.meta,
          fileDescriptors,
          request.redactOptions,
          request.scrubReplacements,
        ),
        meta: doc.meta,
        files: fileDescriptors,
      };
    },
  );

  return {
    delta: {
      type: 'RENDER_DELTA',
      seq,
      ...(resetStore ? { resetStore: true } : {}),
      upserts,
      removedPaths,
      redactOptions: request.redactOptions,
      ...(request.scrubReplacements !== undefined
        ? { scrubReplacements: request.scrubReplacements }
        : {}),
      documents,
    },
    nextRevisions,
  };
}

function toMap(
  rendered: readonly RenderedDocumentOutput[],
): Map<string, GeneratedMarkdown> {
  return new Map(rendered.map((item) => [item.id, item.result]));
}

/** `null` means construction failed and every later render stays on the synchronous path. */
let workerInstance: Worker | null | undefined;

function sharedWorker(): Worker | undefined {
  if (typeof Worker === 'undefined' || workerInstance === null) {
    return undefined;
  }
  if (workerInstance === undefined) {
    try {
      workerInstance = new RenderWorker();
    } catch {
      workerInstance = null;
      return undefined;
    }
  }
  return workerInstance;
}
