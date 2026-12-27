import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { limitsFromConfig, redactorFor } from '@ccb/core/config';
import { BYTES_PER_KB, normalizeTrimmedText } from '@ccb/core/fileInspector';
import {
  classifyTotalLimit,
  generateMarkdown,
} from '@ccb/core/markdownGenerator';
import {
  compileScrubber,
  effectiveScrubReplacements,
} from '@ccb/core/nameScrubber';
import {
  copyBlockers,
  draftHasIssue,
  fileLimitState,
  modeAllowed,
  orderInspectorDrafts,
  rangeRelocation,
  toMarkdownDocument,
  unackedWarningCount,
  type FileDraft,
  type FileLimitView,
} from '@ccb/core/outputState';
import { resolveTaskInstructions } from '@ccb/core/taskTemplates';
import { isPresetDirty } from '@ccb/core/presetDirty';
import { toDisplayRelPath } from '@ccb/core/treeRenderer';
import { projectVisibleRows } from '@ccb/core/visibleTree';
import type {
  GeneratedMarkdown,
  LimitLevel,
  OutputFormat,
  OutputMode,
  SizeLimits,
  SplitPartMeta,
} from '@ccb/core/types';
import { buildDocumentMeta } from './worker/renderJob';
import { useRenderWorker } from './worker/useRenderWorker';
import type {
  ContextPreset,
  RenderedSplitPartPayload,
  SessionTelemetry,
} from '@ccb/core/protocol';
import { AppHeader } from './components/AppHeader';
import {
  hasSavableKbDescriptions,
  KnowledgeBaseModal,
  type KnowledgeBaseModalMode,
} from './components/KnowledgeBaseModal';
import { FileConfigCard, cardId } from './components/FileConfigCard';
import { FileTree } from './components/FileTree';
import { MarkdownPreview } from './components/MarkdownPreview';
import {
  SplitPartsBar,
  type SplitPartSummary,
} from './components/SplitPartsBar';
import { StatusBar } from './components/StatusBar';
import { TooltipProvider } from './components/ui/Tooltip';
import { presetSnapshot } from './state/presetSnapshot';
import type { TrackedFile } from './state/reducer';
import { useBuilder } from './state/useBuilder';

export function App() {
  const api = useBuilder();
  const { state, dispatch } = api;
  const limits = useMemo(() => limitsFromConfig(state.config), [state.config]);
  const outputFormat = resolvedOutputFormat(
    state.outputFormat,
    state.config.outputFormat,
  );
  const redactor = useMemo(() => redactorFor(state.config), [state.config]);
  const effectiveScrub = useMemo(
    () =>
      effectiveScrubReplacements(
        state.scrubReplacements,
        state.config.scrubReplacements,
      ),
    [state.scrubReplacements, state.config.scrubReplacements],
  );
  const scrubber = useMemo(
    () => compileScrubber(effectiveScrub),
    [effectiveScrub],
  );
  const taskInstructions = useMemo(
    () => resolveTaskInstructions(state.taskTemplateId, state.taskCustomText),
    [state.taskTemplateId, state.taskCustomText],
  );
  const documentOptions = useMemo(
    () => ({
      customRoot: state.customRoot,
      documentTitle: state.documentTitle,
      documentPreamble: state.documentPreamble,
      taskInstructions,
      taskTemplateId: state.taskTemplateId,
      treeStyle: state.config.treeStyle,
      outputFormat,
    }),
    [
      state.customRoot,
      state.documentTitle,
      state.documentPreamble,
      taskInstructions,
      state.taskTemplateId,
      state.config.treeStyle,
      outputFormat,
    ],
  );

  const drafts = useMemo(
    () => state.files.map((file) => file.draft),
    [state.files],
  );
  const draftMap = useMemo(() => {
    const map = new Map<string, FileDraft>();
    for (const draft of drafts) {
      map.set(draft.workspaceRelPath, draft);
    }
    return map;
  }, [drafts]);

  const currentSnapshotObj = useMemo(
    () =>
      presetSnapshot({
        mode: state.presetMode,
        documentTitle: state.documentTitle,
        documentPreamble: state.documentPreamble,
        taskTemplateId: state.taskTemplateId,
        taskCustomText: state.taskCustomText,
        scrubReplacements: state.scrubReplacements,
        customRoot: state.customRoot,
        outputFormat: state.outputFormat,
        files: drafts,
        parts: state.parts,
        targetPartMaxKB: state.targetPartMaxKB,
      }),
    [
      drafts,
      state.presetMode,
      state.documentTitle,
      state.documentPreamble,
      state.taskTemplateId,
      state.taskCustomText,
      state.scrubReplacements,
      state.customRoot,
      state.outputFormat,
      state.parts,
      state.targetPartMaxKB,
    ],
  );
  const appliedPreset = useMemo(() => {
    if (!state.activePresetName || !state.activePresetScope) {
      return undefined;
    }
    return state.presets.find((preset) => {
      if (
        preset.scope !== state.activePresetScope ||
        preset.name !== state.activePresetName
      ) {
        return false;
      }
      if (preset.scope === 'shared' && state.activePresetFilePath) {
        if (preset.filePath !== state.activePresetFilePath) {
          return false;
        }
      }
      return (
        state.activePresetOwnerFolderKey === undefined ||
        preset.ownerFolderKey === state.activePresetOwnerFolderKey
      );
    });
  }, [
    state.presets,
    state.activePresetName,
    state.activePresetScope,
    state.activePresetFilePath,
    state.activePresetOwnerFolderKey,
  ]);
  const presetDirty = useMemo(
    () =>
      isPresetDirty(
        appliedPreset,
        currentSnapshotObj,
        state.config.outputFormat,
      ),
    [appliedPreset, currentSnapshotObj, state.config.outputFormat],
  );

  const previewRequest = useMemo(
    () => ({
      files: state.files,
      parts: state.parts,
      presetMode: state.presetMode,
      documentOptions,
      redactor,
      scrubber,
      scrubReplacements: effectiveScrub,
      redactOptions: {
        enableInlineRedaction: state.config.enableInlineRedaction,
        builtInRedactPatterns: state.config.builtInRedactPatterns,
        redactStrictness: state.config.redactStrictness,
        redactPatterns: state.config.redactPatterns,
      },
    }),
    [
      documentOptions,
      effectiveScrub,
      redactor,
      scrubber,
      state.config.builtInRedactPatterns,
      state.config.enableInlineRedaction,
      state.config.redactStrictness,
      state.config.redactPatterns,
      state.files,
      state.parts,
      state.presetMode,
    ],
  );
  const deferredPreview = useDebounced(previewRequest, 150);

  const deferredFileMap = useMemo(() => {
    const map = new Map<string, TrackedFile>();
    for (const file of deferredPreview.files) {
      map.set(file.draft.workspaceRelPath, file);
    }
    return map;
  }, [deferredPreview.files]);

  const workerRequest = useMemo(() => {
    if (deferredPreview.presetMode !== 'split') {
      return {
        redactOptions: deferredPreview.redactOptions,
        scrubReplacements: deferredPreview.scrubReplacements,
        activeFiles: deferredPreview.files,
        documents: [
          {
            id: 'standalone',
            meta: buildDocumentMeta(deferredPreview.documentOptions),
            files: deferredPreview.files,
          },
        ],
      };
    }
    const totalParts = deferredPreview.parts.length;
    const sharedPreamble = normalizeTrimmedText(
      deferredPreview.documentOptions.documentPreamble,
    );
    return {
      redactOptions: deferredPreview.redactOptions,
      scrubReplacements: deferredPreview.scrubReplacements,
      activeFiles: deferredPreview.files,
      documents: deferredPreview.parts.map((part, index) => ({
        id: part.id,
        meta: buildDocumentMeta({
          ...deferredPreview.documentOptions,
          documentTitle: part.title,
          documentPreamble: part.preamble,
          taskInstructions:
            index === totalParts - 1
              ? deferredPreview.documentOptions.taskInstructions
              : undefined,
          taskTemplateId:
            index === totalParts - 1
              ? deferredPreview.documentOptions.taskTemplateId
              : undefined,
          splitPartMeta: {
            partIndex: index + 1,
            totalParts,
            parentTitle: deferredPreview.documentOptions.documentTitle,
            ...(sharedPreamble !== '' ? { sharedPreamble } : {}),
          },
        }),
        files: part.filePaths
          .map((path) => deferredFileMap.get(path))
          .filter((file): file is TrackedFile => file !== undefined),
      })),
    };
  }, [deferredFileMap, deferredPreview]);
  const { renderedById, workerSettled } = useRenderWorker(workerRequest);
  const previewSettled = deferredPreview === previewRequest && workerSettled;

  const standaloneGenerated = useMemo(() => {
    if (deferredPreview.presetMode === 'split') {
      return EMPTY_GENERATED;
    }
    return renderedById?.get('standalone') ?? EMPTY_GENERATED;
  }, [deferredPreview.presetMode, renderedById]);

  const splitPartDocs = useMemo(() => {
    if (deferredPreview.presetMode !== 'split') {
      return [];
    }
    return deferredPreview.parts.map((part) => {
      const partDrafts = part.filePaths
        .map((path) => deferredFileMap.get(path)?.draft)
        .filter((draft): draft is FileDraft => draft !== undefined);
      return {
        id: part.id,
        title: part.title,
        preamble: part.preamble,
        fileCount: partDrafts.length,
        generated: renderedById?.get(part.id) ?? EMPTY_GENERATED,
      };
    });
  }, [deferredFileMap, deferredPreview, renderedById]);

  const splitPartById = useMemo(() => {
    const map = new Map<string, GeneratedMarkdown>();
    for (const entry of splitPartDocs) {
      map.set(entry.id, entry.generated);
    }
    return map;
  }, [splitPartDocs]);

  const activePart = useMemo(() => {
    if (state.presetMode !== 'split') {
      return undefined;
    }
    return (
      state.parts.find((part) => part.id === state.activePartId) ??
      state.parts[0]
    );
  }, [state.activePartId, state.parts, state.presetMode]);

  const activeSplitDoc = useMemo(() => {
    if (state.presetMode !== 'split') {
      return undefined;
    }
    return (
      splitPartDocs.find((entry) => entry.id === activePart?.id) ??
      splitPartDocs[0]
    );
  }, [activePart?.id, splitPartDocs, state.presetMode]);

  const activeGenerated =
    state.presetMode === 'split'
      ? (activeSplitDoc?.generated ?? standaloneGenerated)
      : standaloneGenerated;

  const activeDrafts = useMemo(() => {
    if (state.presetMode !== 'split' || activePart === undefined) {
      return drafts;
    }
    return activePart.filePaths
      .map((path) => draftMap.get(path))
      .filter((draft): draft is FileDraft => draft !== undefined);
  }, [activePart, draftMap, drafts, state.presetMode]);

  const partTitleByPath = useMemo(() => {
    const map = new Map<string, string>();
    if (state.presetMode !== 'split') {
      return map;
    }
    for (const part of state.parts) {
      for (const path of part.filePaths) {
        map.set(path, part.title);
      }
    }
    return map;
  }, [state.parts, state.presetMode]);

  const allSelectedFilesPinned = useMemo(() => {
    if (state.presetMode !== 'split' || drafts.length === 0) {
      return false;
    }
    const pinnedPaths = new Set<string>();
    for (const part of state.parts) {
      if (part.pinned !== true) {
        continue;
      }
      for (const path of part.filePaths) {
        pinnedPaths.add(path);
      }
    }
    return drafts.every((draft) => pinnedPaths.has(draft.workspaceRelPath));
  }, [drafts, state.parts, state.presetMode]);

  const splitPartSummaries: SplitPartSummary[] = useMemo(() => {
    const byId = new Map(
      splitPartDocs.map((entry) => [entry.id, entry.generated.totalDocBytes]),
    );
    return state.parts.map((part) => ({
      id: part.id,
      title: part.title,
      preamble: part.preamble,
      ...(part.pinned ? { pinned: true } : {}),
      fileCount: part.filePaths.length,
      docBytes: byId.get(part.id) ?? 0,
    }));
  }, [splitPartDocs, state.parts]);

  const totalLevel = classifyTotalLimit(
    activeGenerated.totalDocBytes,
    limits.totalSoftLimitKB,
    limits.totalHardLimitKB,
  );
  const worstSplitTotalLevel = useMemo(
    () =>
      worstLimitLevel(
        splitPartDocs.map((entry) =>
          classifyTotalLimit(
            entry.generated.totalDocBytes,
            limits.totalSoftLimitKB,
            limits.totalHardLimitKB,
          ),
        ),
      ),
    [limits.totalHardLimitKB, limits.totalSoftLimitKB, splitPartDocs],
  );
  const effectiveBatchTotalLevel =
    state.presetMode === 'split' ? worstSplitTotalLevel : totalLevel;
  const totalView = useMemo(
    () => ({ level: totalLevel, acknowledged: state.totalSizeAck }),
    [totalLevel, state.totalSizeAck],
  );
  const effectiveTotalView = useMemo(
    () => ({
      level: effectiveBatchTotalLevel,
      acknowledged: state.totalSizeAck,
    }),
    [effectiveBatchTotalLevel, state.totalSizeAck],
  );
  const blockers = useMemo(
    () =>
      copyBlockers(
        activeDrafts,
        limits,
        state.config.respectGitignore,
        totalView,
      ),
    [activeDrafts, limits, state.config.respectGitignore, totalView],
  );

  const splitBatchBlockers = useMemo(() => {
    if (state.presetMode !== 'split') {
      return blockers;
    }
    if (state.parts.length === 0) {
      return [{ message: 'Add at least one part.' }];
    }
    const collected: { message: string }[] = [];
    for (const part of state.parts) {
      const pDrafts = part.filePaths
        .map((path) => draftMap.get(path))
        .filter((draft): draft is FileDraft => draft !== undefined);
      if (pDrafts.length === 0) {
        collected.push({ message: `Part "${part.title}" has no files.` });
        continue;
      }
      const docBytes = splitPartById.get(part.id)?.totalDocBytes ?? 0;
      const pLevel = classifyTotalLimit(
        docBytes,
        limits.totalSoftLimitKB,
        limits.totalHardLimitKB,
      );
      const pBlockers = copyBlockers(
        pDrafts,
        limits,
        state.config.respectGitignore,
        {
          level: pLevel,
          acknowledged: state.totalSizeAck,
        },
      );
      for (const item of pBlockers) {
        collected.push({ message: `[${part.title}] ${item.message}` });
      }
    }
    return collected;
  }, [
    blockers,
    draftMap,
    limits,
    splitPartById,
    state.config.respectGitignore,
    state.parts,
    state.presetMode,
    state.totalSizeAck,
  ]);

  const warningCount = useMemo(
    () =>
      unackedWarningCount(
        drafts,
        limits,
        state.config.respectGitignore,
        effectiveTotalView,
      ),
    [drafts, effectiveTotalView, limits, state.config.respectGitignore],
  );
  const prevExpandedRef = useRef<ReadonlySet<string>>(new Set());
  const expandedSet = useMemo(() => {
    const prev = prevExpandedRef.current;
    if (
      prev.size === state.expanded.length &&
      state.expanded.every((path) => prev.has(path))
    ) {
      return prev;
    }
    const next = new Set(state.expanded);
    prevExpandedRef.current = next;
    return next;
  }, [state.expanded]);
  const rows = useMemo(
    () =>
      projectVisibleRows(
        state.tree,
        state.customRoot,
        expandedSet,
        state.filter,
      ),
    [expandedSet, state.tree, state.customRoot, state.filter],
  );
  const prevSelectedRef = useRef<ReadonlySet<string>>(new Set());
  const limitViewCache = useRef(new Map<string, FileLimitView>());
  const selected = useMemo(() => {
    const prev = prevSelectedRef.current;
    if (
      prev.size === drafts.length &&
      drafts.every((draft) => prev.has(draft.workspaceRelPath))
    ) {
      return prev;
    }
    const next = new Set(drafts.map((draft) => draft.workspaceRelPath));
    prevSelectedRef.current = next;
    return next;
  }, [drafts]);
  const filtered = useMemo(
    () =>
      state.issuesOnly
        ? activeDrafts.filter((draft) =>
            draftHasIssue(draft, limits, state.config.respectGitignore),
          )
        : activeDrafts,
    [activeDrafts, limits, state.config.respectGitignore, state.issuesOnly],
  );
  const shown = useMemo(
    () =>
      orderInspectorDrafts(
        filtered,
        state.customRoot,
        state.inspectorSort,
        limits,
      ),
    [filtered, limits, state.customRoot, state.inspectorSort],
  );
  const limitByPath = useMemo(() => {
    const previous = limitViewCache.current;
    const map = new Map<string, FileLimitView>();
    for (const draft of drafts) {
      const next = fileLimitState(draft, limits);
      const cached = previous.get(draft.workspaceRelPath);
      const view =
        cached !== undefined &&
        cached.effectiveBytes === next.effectiveBytes &&
        cached.level === next.level
          ? cached
          : next;
      map.set(draft.workspaceRelPath, view);
    }
    limitViewCache.current = map;
    return map;
  }, [drafts, limits]);
  const availableParts = useMemo(
    () =>
      state.presetMode === 'split'
        ? state.parts.map((part) => ({ id: part.id, title: part.title }))
        : undefined,
    [state.parts, state.presetMode],
  );
  const totalPayloadBytes = useMemo(
    () =>
      activeDrafts.reduce(
        (sum, draft) =>
          sum + (limitByPath.get(draft.workspaceRelPath)?.effectiveBytes ?? 0),
        0,
      ),
    [activeDrafts, limitByPath],
  );
  const redactedByPath = useMemo(() => {
    const map = new Map<
      string,
      (typeof activeGenerated.redactedMatchesByFile)[number]
    >();
    for (const entry of activeGenerated.redactedMatchesByFile) {
      map.set(entry.displayRelPath, entry);
    }
    return map;
  }, [activeGenerated.redactedMatchesByFile]);
  const canSetDiff = useMemo(
    () =>
      state.gitAvailable &&
      drafts.some((draft) => modeAllowed(draft, 'diff', state.gitAvailable)),
    [drafts, state.gitAvailable],
  );
  const diffRef = state.gitDiffBaseRef?.trim();
  const diffTitle = `vs ${diffRef !== undefined && diffRef.length > 0 ? diffRef : 'HEAD'}`;
  const onFilter = useCallback(
    (filter: string) => dispatch({ type: 'set-filter', filter }),
    [dispatch],
  );
  const onExpandAll = useCallback(
    () => dispatch({ type: 'expand-all' }),
    [dispatch],
  );
  const onCollapseAll = useCallback(
    () => dispatch({ type: 'collapse-all' }),
    [dispatch],
  );
  const onSelectVisible = useCallback(
    () => dispatch({ type: 'select-visible' }),
    [dispatch],
  );
  const onSetSelectedDiff = useCallback(
    () => dispatch({ type: 'set-selected-diff' }),
    [dispatch],
  );
  const onClearSelection = useCallback(
    () => dispatch({ type: 'clear-selection' }),
    [dispatch],
  );
  const onToggleFile = useCallback(
    (path: string) => dispatch({ type: 'toggle-file', path }),
    [dispatch],
  );
  const onToggleFolder = useCallback(
    (path: string) => dispatch({ type: 'toggle-folder', path }),
    [dispatch],
  );
  const onToggleExpand = useCallback(
    (path: string) => dispatch({ type: 'toggle-expand', path }),
    [dispatch],
  );
  const onFocusPath = useCallback(
    (path: string) => dispatch({ type: 'focus', path }),
    [dispatch],
  );
  const onAllow = useCallback(
    (path: string) => dispatch({ type: 'ack-size', path }),
    [dispatch],
  );
  const onUncheck = useCallback(
    (path: string) => dispatch({ type: 'uncheck', path }),
    [dispatch],
  );
  const onMode = useCallback(
    (path: string, mode: OutputMode) =>
      dispatch({ type: 'set-mode', path, mode }),
    [dispatch],
  );
  const onSensitive = useCallback(
    (path: string, sensitive: boolean) =>
      dispatch({ type: 'set-sensitive', path, sensitive }),
    [dispatch],
  );
  const onDescription = useCallback(
    (path: string, description: string) =>
      dispatch({ type: 'set-description', path, description }),
    [dispatch],
  );
  const onPrepended = useCallback(
    (path: string, text: string) =>
      dispatch({ type: 'set-prepended', path, text }),
    [dispatch],
  );
  const onRanges = useCallback(
    (path: string, rows: FileDraft['rangeRows']) =>
      dispatch({ type: 'set-range-rows', path, rows }),
    [dispatch],
  );
  const onMergeRanges = useCallback(
    (path: string) => dispatch({ type: 'merge-ranges', path }),
    [dispatch],
  );
  const onAckGitignore = useCallback(
    (path: string) => dispatch({ type: 'ack-gitignore', path }),
    [dispatch],
  );
  const onAckDrift = useCallback(
    (path: string) => dispatch({ type: 'ack-drift', path }),
    [dispatch],
  );
  const onSkip = useCallback(
    (path: string) => dispatch({ type: 'skip-message', path }),
    [dispatch],
  );
  const onResetSensitive = useCallback(
    (path: string) => dispatch({ type: 'reset-sensitive', path }),
    [dispatch],
  );
  const onRelocate = useCallback(
    (path: string, rowId: string) =>
      dispatch({ type: 'relink-drifted-range', path, rowId }),
    [dispatch],
  );
  const onMoveToPart = useCallback(
    (path: string, targetPartId: string) =>
      dispatch({ type: 'move-file-to-part', path, targetPartId }),
    [dispatch],
  );

  const hasRelocation = useMemo(
    () =>
      activeDrafts.some((draft) =>
        draft.rangeRows.some((row) => rangeRelocation(row.drift) !== undefined),
      ),
    [activeDrafts],
  );
  const issueCount = useMemo(
    () =>
      activeDrafts.filter((draft) =>
        draftHasIssue(draft, limits, state.config.respectGitignore),
      ).length,
    [activeDrafts, limits, state.config.respectGitignore],
  );
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [kbModal, setKbModal] = useState<
    { mode: KnowledgeBaseModalMode; kbDir?: string } | undefined
  >(undefined);
  const showTotalSoftAck =
    totalLevel === 'soft' || effectiveBatchTotalLevel === 'soft';

  useEffect(() => {
    if (
      previewSettled &&
      effectiveBatchTotalLevel === 'hard' &&
      state.totalSizeAck
    ) {
      dispatch({ type: 'set-total-ack', value: false });
    }
  }, [dispatch, effectiveBatchTotalLevel, previewSettled, state.totalSizeAck]);

  useEffect(() => {
    const aggregateBytes =
      state.presetMode === 'split'
        ? splitPartDocs.reduce(
            (sum, entry) => sum + entry.generated.totalDocBytes,
            0,
          )
        : standaloneGenerated.totalDocBytes;
    const aggregateTokens =
      state.presetMode === 'split'
        ? splitPartDocs.reduce(
            (sum, entry) => sum + entry.generated.estimatedTokens,
            0,
          )
        : standaloneGenerated.estimatedTokens;
    const aggregateRedacted =
      state.presetMode === 'split'
        ? splitPartDocs.reduce(
            (sum, entry) => sum + entry.generated.redactedMatchCount,
            0,
          )
        : standaloneGenerated.redactedMatchCount;
    const activeBlockers =
      state.presetMode === 'split' ? splitBatchBlockers : blockers;
    const hard = activeBlockers.find(
      (blocker) =>
        !isSoftBlocker(blocker.message) && !isTransientBlocker(blocker.message),
    );
    const telemetry: SessionTelemetry = {
      totalDocBytes: aggregateBytes,
      estimatedTokens: aggregateTokens,
      redactedMatchCount: aggregateRedacted,
      hasSoftWarning: activeBlockers.some((blocker) =>
        isSoftBlocker(blocker.message),
      ),
      ...(hard !== undefined ? { blocker: hard.message } : {}),
    };
    dispatch({ type: 'set-telemetry', telemetry });
  }, [
    blockers,
    dispatch,
    splitBatchBlockers,
    splitPartDocs,
    standaloneGenerated,
    state.presetMode,
  ]);

  useEffect(() => {
    if (state.focusedPath === undefined || state.rightTab !== 'configure') {
      return;
    }
    document
      .getElementById(cardId(state.focusedPath))
      ?.scrollIntoView({ block: 'nearest' });
  }, [state.focusedPath, state.focusSeq, state.rightTab, shown.length]);

  if (!state.booted) {
    return (
      <main className="builder">
        <p className="waiting">Waiting for the extension host…</p>
      </main>
    );
  }

  const rootLabel =
    state.customRoot === '' ? 'Workspace Root (.)' : state.customRoot;
  const copyReason =
    blockers[0]?.message ??
    (outputFormat === 'xml'
      ? 'Copy to clipboard'
      : 'Copy Markdown to clipboard');
  const batchReason =
    splitBatchBlockers[0]?.message ?? `Export all ${state.parts.length} parts`;
  const currentSnapshot = () => currentSnapshotObj;
  const handleApplyPreset = (preset: ContextPreset): void => {
    api.applyPreset(preset);
    if ((preset.documentPreamble ?? '').trim().length > 0) {
      setOverviewOpen(true);
    }
  };

  const buildRenderedSplitParts = ():
    | RenderedSplitPartPayload[]
    | undefined => {
    if (state.parts.length === 0) {
      return undefined;
    }
    const sharedPreamble = normalizeTrimmedText(
      documentOptions.documentPreamble,
    );
    const totalParts = state.parts.length;
    const renderedParts: RenderedSplitPartPayload[] = [];
    for (const [index, part] of state.parts.entries()) {
      const partDrafts = part.filePaths
        .map((path) => draftMap.get(path))
        .filter((draft): draft is FileDraft => draft !== undefined);
      if (partDrafts.length === 0) {
        return undefined;
      }
      const isFinalPart = index === totalParts - 1;
      const doc = toMarkdownDocument(partDrafts, {
        ...documentOptions,
        documentTitle: part.title,
        documentPreamble: part.preamble,
        taskInstructions: isFinalPart
          ? documentOptions.taskInstructions
          : undefined,
        taskTemplateId: isFinalPart
          ? documentOptions.taskTemplateId
          : undefined,
        splitPartMeta: {
          partIndex: index + 1,
          totalParts,
          parentTitle: state.documentTitle,
          ...(sharedPreamble !== '' ? { sharedPreamble } : {}),
        },
      });
      const settled = previewSettled ? splitPartById.get(part.id) : undefined;
      const rendered = settled ?? generateMarkdown(doc, redactor, scrubber);
      const partLevel = classifyTotalLimit(
        rendered.totalDocBytes,
        limits.totalSoftLimitKB,
        limits.totalHardLimitKB,
      );
      if (
        copyBlockers(partDrafts, limits, state.config.respectGitignore, {
          level: partLevel,
          acknowledged: state.totalSizeAck,
        }).length > 0
      ) {
        return undefined;
      }
      const trimmedPartPreamble = normalizeTrimmedText(part.preamble);
      renderedParts.push({
        id: part.id,
        title: part.title,
        partIndex: index + 1,
        ...(trimmedPartPreamble !== ''
          ? { preamble: trimmedPartPreamble }
          : {}),
        includedFiles: doc.files.map((file) => ({
          displayRelPath:
            scrubber !== undefined
              ? scrubber.scrubPath(file.displayRelPath)
              : file.displayRelPath,
          mode: file.mode,
        })),
        content: rendered.markdown,
        fileCount: partDrafts.length,
        bytes: rendered.totalDocBytes,
        tokens: rendered.estimatedTokens,
        redactedMatchCount: rendered.redactedMatchCount,
      });
    }
    return renderedParts;
  };

  const handleCopy = (): void => {
    if (state.presetMode === 'split' && activePart !== undefined) {
      const sharedPreamble = normalizeTrimmedText(
        documentOptions.documentPreamble,
      );
      const activeIndex = state.parts.findIndex(
        (part) => part.id === activePart.id,
      );
      const isFinalPart = activeIndex === state.parts.length - 1;
      const splitPartMeta: SplitPartMeta = {
        partIndex: activeIndex >= 0 ? activeIndex + 1 : 1,
        totalParts: state.parts.length,
        parentTitle: state.documentTitle,
        ...(sharedPreamble !== '' ? { sharedPreamble } : {}),
      };
      const current = renderCurrent(
        activeDrafts,
        {
          ...documentOptions,
          documentTitle: activePart.title,
          documentPreamble: activePart.preamble,
          taskInstructions: isFinalPart
            ? documentOptions.taskInstructions
            : undefined,
          taskTemplateId: isFinalPart
            ? documentOptions.taskTemplateId
            : undefined,
          splitPartMeta,
        },
        redactor,
        scrubber,
        limits,
        state.config.respectGitignore,
        state.totalSizeAck,
        previewSettled ? activeSplitDoc?.generated : undefined,
      );
      if (current === undefined) {
        return;
      }
      api.copyMarkdown(current.markdown, {
        bytes: current.totalDocBytes,
        tokens: current.estimatedTokens,
        fileCount: activeDrafts.length,
        redactedMatchCount: current.redactedMatchCount,
      });
      return;
    }
    const current = renderCurrent(
      activeDrafts,
      documentOptions,
      redactor,
      scrubber,
      limits,
      state.config.respectGitignore,
      state.totalSizeAck,
      previewSettled && state.presetMode !== 'split'
        ? standaloneGenerated
        : undefined,
    );
    if (current === undefined) {
      return;
    }
    api.copyMarkdown(current.markdown, {
      bytes: current.totalDocBytes,
      tokens: current.estimatedTokens,
      fileCount: activeDrafts.length,
      redactedMatchCount: current.redactedMatchCount,
    });
  };

  return (
    <TooltipProvider>
      <main className={`builder show-${state.narrowTab}`}>
        {state.hostError !== undefined ? (
          <div className="banner banner-error banner-page" role="alert">
            <span>{state.hostError}</span>
            <button
              type="button"
              onClick={() => dispatch({ type: 'dismiss-error' })}
            >
              Dismiss
            </button>
          </div>
        ) : null}
        {state.toast !== undefined ? (
          <div className="banner banner-info banner-page" role="status">
            <span>{state.toast}</span>
            <button
              type="button"
              onClick={() => dispatch({ type: 'dismiss-toast' })}
            >
              Dismiss
            </button>
          </div>
        ) : null}

        <AppHeader
          title={state.documentTitle}
          preamble={state.documentPreamble}
          taskTemplateId={state.taskTemplateId}
          taskCustomText={state.taskCustomText}
          scrubReplacements={effectiveScrub ?? EMPTY_SCRUB}
          workspaceScrubReplacements={state.config.scrubReplacements}
          overviewOpen={overviewOpen}
          onOverviewOpenChange={setOverviewOpen}
          presetMode={state.presetMode}
          partCount={state.parts.length}
          presets={state.presets}
          canSavePreset={drafts.length > 0}
          activePresetName={state.activePresetName}
          activePresetScope={state.activePresetScope}
          presetDirty={presetDirty}
          outputFormat={outputFormat}
          targetPartMaxKB={state.targetPartMaxKB}
          onTitle={(title) => dispatch({ type: 'set-title', title })}
          onPreamble={(preamble) =>
            dispatch({ type: 'set-preamble', preamble })
          }
          onTaskTemplate={(templateId) =>
            dispatch({ type: 'set-task-template', templateId })
          }
          onTaskCustomText={(text) =>
            dispatch({ type: 'set-task-custom-text', text })
          }
          onScrubReplacements={(replacements) =>
            dispatch({ type: 'set-scrub-replacements', replacements })
          }
          onPresetMode={(mode) => dispatch({ type: 'set-preset-mode', mode })}
          onFormat={(format) => dispatch({ type: 'set-output-format', format })}
          onTargetPartMaxKB={(value) =>
            dispatch({ type: 'set-target-part-max-kb', value })
          }
          onApplyPreset={handleApplyPreset}
          onRevertPreset={
            appliedPreset ? () => handleApplyPreset(appliedPreset) : undefined
          }
          onUpdatePreset={() => {
            const name = state.activePresetName?.trim() ?? '';
            const scope = state.activePresetScope;
            if (name === '' || scope === undefined) {
              return;
            }
            api.updatePreset(
              name,
              scope,
              {
                ...currentSnapshot(),
                ...(state.activePresetOwnerFolderKey !== undefined
                  ? { ownerFolderKey: state.activePresetOwnerFolderKey }
                  : {}),
              },
              state.activePresetFilePath,
            );
          }}
          onSavePresetAs={() => api.savePreset(currentSnapshot())}
          onDeleteActivePreset={() => {
            const name = state.activePresetName?.trim() ?? '';
            const scope = state.activePresetScope;
            if (name === '' || scope === undefined) {
              return;
            }
            api.deletePreset(name, scope, state.activePresetFilePath);
          }}
          onMigrateLegacy={api.migrateLegacyPresets}
          onOpenSettings={api.openSettings}
          workspaceScopes={state.workspaceScopes}
          activeWorkspaceScopeId={state.activeWorkspaceScopeId}
          onSelectWorkspaceScope={api.setWorkspaceScope}
          kbSupported={state.kbSupported}
          knowledgeBases={state.knowledgeBases}
          canSaveKbDescriptions={hasSavableKbDescriptions(
            drafts,
            state.config.sensitiveFiles,
          )}
          onApplyKbSummaries={(kbDir) => {
            api.requestKnowledgeBases();
            setKbModal({
              mode: 'apply',
              ...(kbDir !== undefined ? { kbDir } : {}),
            });
          }}
          onSaveKbDescriptions={() => {
            api.requestKnowledgeBases();
            setKbModal({ mode: 'save' });
          }}
        />

        {kbModal !== undefined ? (
          <KnowledgeBaseModal
            mode={kbModal.mode}
            initialKbDir={kbModal.kbDir}
            knowledgeBases={state.knowledgeBases}
            drafts={drafts}
            tree={state.tree}
            customRoot={state.customRoot}
            limits={limits}
            documentTitle={state.documentTitle}
            documentPreamble={state.documentPreamble}
            defaultDocumentTitle={state.config.documentTitle}
            sensitiveFiles={state.config.sensitiveFiles}
            onClose={() => setKbModal(undefined)}
            onApply={(entries, addUnselected) => {
              dispatch({
                type: 'APPLY_KB_DESCRIPTIONS',
                entries,
                addUnselected,
              });
              setKbModal(undefined);
            }}
            onSave={(payload) => {
              api.saveDescriptionsToKb(payload);
              setKbModal(undefined);
            }}
          />
        ) : null}

        {state.presetMode === 'split' ? (
          <SplitPartsBar
            parts={splitPartSummaries}
            activePartId={activePart?.id ?? ''}
            targetPartMaxKB={state.targetPartMaxKB}
            canAutoPack={drafts.length > 0 && !allSelectedFilesPinned}
            autoPackBlockedReason={
              allSelectedFilesPinned
                ? 'All selected files are in pinned parts. Unpin a part or select more files to auto-pack.'
                : undefined
            }
            onSelectPart={(partId) =>
              dispatch({ type: 'set-active-part', partId })
            }
            onAddPart={() => dispatch({ type: 'add-part' })}
            onAutoPack={(strategy) =>
              dispatch({ type: 'auto-pack-parts', strategy })
            }
            onTogglePinPart={(partId) =>
              dispatch({ type: 'toggle-pin-part', partId })
            }
            onUpdatePart={(partId, patch) =>
              dispatch({ type: 'update-part', partId, ...patch })
            }
            onDeletePart={(partId) => dispatch({ type: 'delete-part', partId })}
          />
        ) : null}

        <div className="narrow-tabs" role="tablist">
          <button
            type="button"
            aria-selected={state.narrowTab === 'tree'}
            onClick={() => dispatch({ type: 'set-narrow-tab', tab: 'tree' })}
          >
            Files
          </button>
          <button
            type="button"
            aria-selected={state.narrowTab === 'inspector'}
            onClick={() =>
              dispatch({ type: 'set-narrow-tab', tab: 'inspector' })
            }
          >
            Inspector
          </button>
        </div>

        <div className="panes">
          <FileTree
            rows={rows}
            tree={state.tree}
            drafts={draftMap}
            selected={selected}
            focusedPath={state.focusedPath}
            customRoot={state.customRoot}
            rootLabel={rootLabel}
            filter={state.filter}
            canSetDiff={canSetDiff}
            diffTitle={diffTitle}
            respectGitignore={state.config.respectGitignore}
            limitsByPath={limitByPath}
            onFilter={onFilter}
            onPickRoot={api.pickRoot}
            onResetRoot={api.resetRoot}
            onExpandAll={onExpandAll}
            onCollapseAll={onCollapseAll}
            onSelectVisible={onSelectVisible}
            onSelectOpenTabs={api.selectOpenTabs}
            onSelectGitChanges={api.selectGitChanges}
            onPickGitRef={api.pickGitRef}
            onSetSelectedDiff={onSetSelectedDiff}
            onClearSelection={onClearSelection}
            onToggleFile={onToggleFile}
            onToggleFolder={onToggleFolder}
            onToggleExpand={onToggleExpand}
            onFocus={onFocusPath}
            onAllow={onAllow}
          />

          <section className="pane pane-inspector" aria-label="Selected files">
            <div className="inspector-tabs" role="tablist">
              <button
                type="button"
                aria-selected={state.rightTab === 'configure'}
                onClick={() =>
                  dispatch({ type: 'set-right-tab', tab: 'configure' })
                }
              >
                {state.presetMode === 'split' && activePart !== undefined
                  ? `Part Files (${activeDrafts.length})`
                  : `Configure Selected (${activeDrafts.length})`}
              </button>
              <button
                type="button"
                className={state.issuesOnly ? 'pressed' : ''}
                aria-pressed={state.issuesOnly}
                onClick={() => {
                  dispatch({
                    type: 'set-issues-only',
                    value: !state.issuesOnly,
                  });
                  dispatch({ type: 'set-right-tab', tab: 'configure' });
                }}
              >
                Issues Only ({issueCount})
              </button>
              <button
                type="button"
                aria-selected={state.rightTab === 'preview'}
                onClick={() =>
                  dispatch({ type: 'set-right-tab', tab: 'preview' })
                }
              >
                {outputFormat === 'xml'
                  ? 'Live Output Preview'
                  : 'Live Markdown Preview'}
              </button>
              {state.rightTab === 'configure' ? (
                <div
                  className="sort-toggle segmented"
                  role="group"
                  aria-label="Inspector sort"
                >
                  <span className="format-label">Sort:</span>
                  <button
                    type="button"
                    aria-pressed={state.inspectorSort === 'tree'}
                    onClick={() =>
                      dispatch({ type: 'set-inspector-sort', sort: 'tree' })
                    }
                  >
                    Tree Order
                  </button>
                  <button
                    type="button"
                    aria-pressed={state.inspectorSort === 'size-desc'}
                    onClick={() =>
                      dispatch({
                        type: 'set-inspector-sort',
                        sort: 'size-desc',
                      })
                    }
                  >
                    Largest First
                  </button>
                </div>
              ) : null}
            </div>

            {state.rightTab === 'preview' ? (
              <MarkdownPreview
                markdown={activeGenerated.markdown}
                label={
                  outputFormat === 'xml' ? 'XML preview' : 'Markdown preview'
                }
                onCopy={handleCopy}
                copyDisabled={blockers.length > 0}
                copyReason={copyReason}
                copied={state.copied}
              />
            ) : (
              <div className="cards">
                {state.missingPresetPaths.length > 0 ? (
                  <div className="banner banner-warning" role="status">
                    {state.missingPresetPaths.map((path) => (
                      <span key={path}>
                        <code>{path}</code> no longer exists on disk
                      </span>
                    ))}
                    <button
                      type="button"
                      title="Hide these warnings. Update Preset to drop the missing paths from the saved preset."
                      onClick={() =>
                        dispatch({ type: 'clear-missing-presets' })
                      }
                    >
                      Remove Missing
                    </button>
                    <button
                      type="button"
                      disabled={
                        (state.activePresetName?.trim() ?? '') === '' ||
                        state.activePresetScope === undefined ||
                        drafts.length === 0
                      }
                      title="Save the current selection over the applied preset"
                      onClick={() => {
                        const name = state.activePresetName?.trim() ?? '';
                        const scope = state.activePresetScope;
                        if (name === '' || scope === undefined) {
                          return;
                        }
                        api.updatePreset(
                          name,
                          scope,
                          {
                            ...currentSnapshot(),
                            ...(state.activePresetOwnerFolderKey !== undefined
                              ? {
                                  ownerFolderKey:
                                    state.activePresetOwnerFolderKey,
                                }
                              : {}),
                          },
                          state.activePresetFilePath,
                        );
                      }}
                    >
                      Update Preset
                    </button>
                  </div>
                ) : null}

                {hasRelocation ? (
                  <div className="banner banner-warning" role="status">
                    <span>Some saved ranges no longer match the file.</span>
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'relink-all-drifted' })}
                    >
                      Relocate All Drifted Ranges
                    </button>
                  </div>
                ) : null}

                {shown.length === 0 ? (
                  <p className="empty">
                    {state.issuesOnly
                      ? 'No warnings or errors.'
                      : state.presetMode === 'split'
                        ? 'Select files from the tree or move files into this part.'
                        : 'Select files from the tree.'}
                  </p>
                ) : (
                  shown.map((draft) => {
                    const limitView = limitByPath.get(draft.workspaceRelPath);
                    const redactionEntry = redactedByPath.get(
                      scrubbedDisplayPath(
                        draft.workspaceRelPath,
                        state.customRoot,
                        scrubber,
                      ),
                    );
                    return (
                      <FileConfigCard
                        key={draft.workspaceRelPath}
                        draft={draft}
                        customRoot={state.customRoot}
                        limits={limits}
                        limitView={limitView}
                        respectGitignore={state.config.respectGitignore}
                        isFocused={state.focusedPath === draft.workspaceRelPath}
                        focusSeq={state.focusSeq}
                        splitPartTitle={partTitleByPath.get(
                          draft.workspaceRelPath,
                        )}
                        availableParts={availableParts}
                        activePartId={activePart?.id}
                        onMoveToPart={
                          state.presetMode === 'split'
                            ? onMoveToPart
                            : undefined
                        }
                        onUncheck={onUncheck}
                        onMode={onMode}
                        onSensitive={onSensitive}
                        onDescription={onDescription}
                        onPrepended={onPrepended}
                        onRanges={onRanges}
                        onMergeRanges={onMergeRanges}
                        onAckSize={onAllow}
                        onAckGitignore={onAckGitignore}
                        onAckDrift={onAckDrift}
                        onSkip={onSkip}
                        onResetSensitive={onResetSensitive}
                        onOpenFile={api.openFile}
                        onPickRelated={api.pickRelatedFiles}
                        gitAvailable={state.gitAvailable}
                        onRelocate={onRelocate}
                        onRequestContent={api.requestFullContent}
                        sharePercent={sharePercent(
                          draft,
                          limits,
                          activeDrafts.length,
                          totalPayloadBytes,
                          limitView?.effectiveBytes,
                        )}
                        redactedMatchCount={
                          redactionEntry?.redactedMatchCount ?? 0
                        }
                        redactionOccurrences={redactionEntry?.occurrences}
                      />
                    );
                  })
                )}
              </div>
            )}
          </section>
        </div>

        <StatusBar
          presetMode={state.presetMode}
          partCount={state.parts.length}
          fileCount={activeDrafts.length}
          totalBytes={activeGenerated.totalDocBytes}
          softBytes={limits.totalSoftLimitKB * BYTES_PER_KB}
          hardBytes={limits.totalHardLimitKB * BYTES_PER_KB}
          tokens={activeGenerated.estimatedTokens}
          level={totalLevel}
          showTotalSoftAck={showTotalSoftAck}
          totalAck={state.totalSizeAck}
          warningCount={warningCount}
          copied={state.copied}
          saved={state.saved}
          copyDisabled={blockers.length > 0}
          copyReason={copyReason}
          batchDisabled={splitBatchBlockers.length > 0}
          batchReason={batchReason}
          mcpActive={state.mcpActive && state.config.mcp.enabled}
          outputFormat={outputFormat}
          redactedMatchCount={activeGenerated.redactedMatchCount}
          redactedMatchesByFile={activeGenerated.redactedMatchesByFile}
          onCopyMcpConfig={api.copyMcpConfig}
          onSuppressAll={() =>
            dispatch({
              type: 'suppress-all',
              totalLevel: effectiveBatchTotalLevel,
            })
          }
          onTotalAck={(value) => dispatch({ type: 'set-total-ack', value })}
          onSave={() => {
            const current = renderCurrent(
              activeDrafts,
              documentOptions,
              redactor,
              scrubber,
              limits,
              state.config.respectGitignore,
              state.totalSizeAck,
              previewSettled && state.presetMode !== 'split'
                ? standaloneGenerated
                : undefined,
            );
            if (current === undefined) {
              return;
            }
            const suggestedTitle =
              scrubber !== undefined
                ? scrubber.scrubText(state.documentTitle).text
                : state.documentTitle;
            api.saveMarkdown(
              current.markdown,
              suggestedTitle,
              {
                bytes: current.totalDocBytes,
                tokens: current.estimatedTokens,
                fileCount: activeDrafts.length,
                redactedMatchCount: current.redactedMatchCount,
              },
              outputFormat,
            );
          }}
          onCrystallize={() => {
            const presetLabel = state.activePresetName?.trim();
            const presetName =
              presetLabel === undefined || presetLabel === ''
                ? undefined
                : presetLabel;
            const exportMeta = {
              taskTemplateId: state.taskTemplateId,
              taskCustomText: state.taskCustomText,
              scrubReplacements:
                state.scrubReplacements !== undefined
                  ? { ...state.scrubReplacements }
                  : null,
            };
            if (state.presetMode === 'split') {
              const parts = buildRenderedSplitParts();
              if (parts === undefined) {
                return;
              }
              const sharedPreamble = normalizeTrimmedText(
                documentOptions.documentPreamble,
              );
              api.crystallizeSnapshot({
                kind: 'split',
                parentTitle: state.documentTitle,
                ...(sharedPreamble !== '' ? { sharedPreamble } : {}),
                treeStyle: state.config.treeStyle,
                format: outputFormat,
                customRoot: state.customRoot,
                ...(presetName !== undefined ? { presetName } : {}),
                parts,
                ...exportMeta,
              });
              return;
            }
            const current = renderCurrent(
              activeDrafts,
              documentOptions,
              redactor,
              scrubber,
              limits,
              state.config.respectGitignore,
              state.totalSizeAck,
              previewSettled ? standaloneGenerated : undefined,
            );
            if (current === undefined) {
              return;
            }
            api.crystallizeSnapshot({
              kind: 'standalone',
              content: current.markdown,
              format: outputFormat,
              title: state.documentTitle,
              ...(presetName !== undefined ? { presetName } : {}),
              redactedMatchCount: current.redactedMatchCount,
              ...exportMeta,
            });
          }}
          onBatchExportSplit={() => {
            const parts = buildRenderedSplitParts();
            if (parts === undefined) {
              return;
            }
            const sharedPreamble = normalizeTrimmedText(
              documentOptions.documentPreamble,
            );
            api.batchExportSplit({
              parentTitle: state.documentTitle,
              ...(sharedPreamble !== '' ? { sharedPreamble } : {}),
              treeStyle: state.config.treeStyle,
              format: outputFormat,
              customRoot: state.customRoot,
              parts,
              taskTemplateId: state.taskTemplateId,
              taskCustomText: state.taskCustomText,
              scrubReplacements:
                state.scrubReplacements !== undefined
                  ? { ...state.scrubReplacements }
                  : null,
            });
          }}
          onCopy={handleCopy}
        />
      </main>
    </TooltipProvider>
  );
}

function useDebounced<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delay);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delay]);
  return debounced;
}

function resolvedOutputFormat(
  format: OutputFormat | null | undefined,
  fallback: OutputFormat,
): OutputFormat {
  return format === 'markdown' || format === 'xml' ? format : fallback;
}

function sharePercent(
  draft: FileDraft,
  limits: SizeLimits,
  fileCount: number,
  totalPayloadBytes: number,
  knownBytes?: number,
): number {
  if (fileCount <= 1 || totalPayloadBytes <= 0) {
    return 0;
  }
  const bytes = knownBytes ?? fileLimitState(draft, limits).effectiveBytes;
  return Math.round((bytes / totalPayloadBytes) * 100);
}

function isTransientBlocker(message: string): boolean {
  return message === 'File contents are still loading.';
}

function isSoftBlocker(message: string): boolean {
  return (
    message.includes('size warning') ||
    message.includes('.gitignore warning') ||
    message.includes('drifted line range')
  );
}

function scrubbedDisplayPath(
  workspaceRelPath: string,
  customRoot: string,
  scrubber: ReturnType<typeof compileScrubber>,
): string {
  const display =
    toDisplayRelPath(workspaceRelPath, customRoot) ?? workspaceRelPath;
  return scrubber !== undefined ? scrubber.scrubPath(display) : display;
}

function renderCurrent(
  drafts: readonly FileDraft[],
  documentOptions: {
    customRoot: string;
    documentTitle: string;
    documentPreamble: string;
    taskInstructions?: string;
    taskTemplateId?: string;
    treeStyle: 'unicode' | 'ascii';
    outputFormat: OutputFormat;
    splitPartMeta?: SplitPartMeta;
  },
  redactor: ReturnType<typeof redactorFor>,
  scrubber: ReturnType<typeof compileScrubber>,
  limits: SizeLimits,
  respectGitignore: boolean,
  totalSizeAck: boolean,
  settled?: GeneratedMarkdown,
): GeneratedMarkdown | undefined {
  const markdown =
    settled ??
    generateMarkdown(
      toMarkdownDocument(drafts, documentOptions),
      redactor,
      scrubber,
    );
  const level = classifyTotalLimit(
    markdown.totalDocBytes,
    limits.totalSoftLimitKB,
    limits.totalHardLimitKB,
  );
  if (
    copyBlockers(drafts, limits, respectGitignore, {
      level,
      acknowledged: totalSizeAck,
    }).length > 0
  ) {
    return undefined;
  }
  return markdown;
}

const EMPTY_SCRUB: Readonly<Record<string, string>> = {};

const EMPTY_GENERATED: GeneratedMarkdown = {
  markdown: '',
  totalDocBytes: 0,
  estimatedTokens: 0,
  redactedMatchCount: 0,
  redactedMatchesByFile: [],
};

function worstLimitLevel(levels: readonly LimitLevel[]): LimitLevel {
  if (levels.includes('hard')) {
    return 'hard';
  }
  if (levels.includes('soft')) {
    return 'soft';
  }
  return 'ok';
}
