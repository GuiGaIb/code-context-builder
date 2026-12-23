import { useCallback, useEffect, useReducer, useRef } from 'react';
import { limitsFromConfig } from '@ccb/core/config';
import { maxInspectTextBytes } from '@ccb/core/fileInspector';
import {
  contentSliceAnchors,
  needsDiffBase,
  needsOutline,
  pendingContentRequest,
} from '@ccb/core/outputState';
import type {
  BatchExportSplitPayload,
  ContextPreset,
  CopyStats,
  CrystallizeSnapshotPayload,
  FileContentSliceRequestItem,
  FileDiffBaseRequestItem,
  FileOutlineRequestItem,
  PresetScope,
  PresetSnapshot,
  SaveDescriptionsToKbPayload,
} from '@ccb/core/protocol';
import { post } from '../vscode';
import { isHostMessage } from './hostMessage';
import { sessionSyncPayload } from './presetSnapshot';
import {
  initialState,
  reducer,
  resolvedPresetRoot,
  type BuilderAction,
  type BuilderState,
} from './reducer';

const SESSION_SYNC_MS = 200;

export interface BuilderApi {
  state: BuilderState;
  dispatch: (action: BuilderAction) => void;
  pickRoot: () => void;
  resetRoot: () => void;
  openFile: (workspaceRelPath: string) => void;
  copyMarkdown: (markdown: string, stats: CopyStats) => void;
  saveMarkdown: (
    markdown: string,
    suggestedName: string,
    stats: CopyStats,
    outputFormat: 'markdown' | 'xml',
  ) => void;
  selectOpenTabs: () => void;
  selectGitChanges: () => void;
  pickGitRef: () => void;
  pickRelatedFiles: (workspaceRelPath: string) => void;
  requestFullContent: (workspaceRelPath: string) => void;
  savePreset: (snapshot: PresetSnapshot) => void;
  updatePreset: (
    name: string,
    scope: PresetScope,
    snapshot: PresetSnapshot,
    filePath?: string,
  ) => void;
  deletePreset: (
    name: string,
    scope: ContextPreset['scope'],
    filePath?: string,
  ) => void;
  applyPreset: (preset: ContextPreset) => void;
  copyMcpConfig: () => void;
  crystallizeSnapshot: (payload: CrystallizeSnapshotPayload) => void;
  batchExportSplit: (payload: BatchExportSplitPayload) => void;
  migrateLegacyPresets: () => void;
  setWorkspaceScope: (scopeId: string) => void;
  openSettings: () => void;
  requestKnowledgeBases: () => void;
  saveDescriptionsToKb: (payload: SaveDescriptionsToKbPayload) => void;
}

export function useBuilder(): BuilderApi {
  const [state, dispatch] = useReducer(reducer, initialState);
  const filesRef = useRef(state.files);
  const treeRef = useRef(state.tree);
  const configRef = useRef(state.config);
  const metaSent = useRef(new Map<string, number>());
  const contentRequests = useRef(new RequestTracker());
  const diffRequests = useRef(new RequestTracker());
  const outlineRequests = useRef(new RequestTracker());
  const peekSent = useRef(new Map<string, number>());
  const failedPeekPaths = useRef(new Set<string>());
  const peekInflight = useRef(new Set<string>());
  filesRef.current = state.files;
  treeRef.current = state.tree;
  configRef.current = state.config;

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (!isHostMessage(event.data)) {
        return;
      }
      const message = event.data;
      if (message.type === 'FILE_DATA_RESULT') {
        const payload = message.payload.filter((item) => {
          const file = filesRef.current.find(
            (entry) => entry.draft.workspaceRelPath === item.workspaceRelPath,
          );
          if (file === undefined) {
            return false;
          }
          if (item.epoch !== undefined) {
            return item.epoch === file.epoch;
          }
          return metaSent.current.get(item.workspaceRelPath) === file.epoch;
        });
        dispatch({ type: 'host', message: { ...message, payload } });
        return;
      }
      if (
        message.type === 'HOST_ERROR' &&
        message.workspaceRelPath !== undefined
      ) {
        const failedPath = message.workspaceRelPath;
        if (peekInflight.current.has(failedPath)) {
          peekInflight.current.delete(failedPath);
          peekSent.current.delete(failedPath);
          failedPeekPaths.current.add(failedPath);
        } else {
          contentRequests.current.noteFailure(failedPath);
          diffRequests.current.noteFailure(failedPath);
        }
      }
      if (message.type === 'FILE_SLICE_RESULT') {
        const file = filesRef.current.find(
          (entry) => entry.draft.workspaceRelPath === message.workspaceRelPath,
        );
        if (message.purpose === 'peek') {
          if (
            file === undefined ||
            peekSent.current.get(message.workspaceRelPath) !== file.epoch
          ) {
            return;
          }
          failedPeekPaths.current.delete(message.workspaceRelPath);
          peekInflight.current.delete(message.workspaceRelPath);
          dispatch({ type: 'host', message });
          return;
        }
        const sent = contentRequests.current.sent.get(message.workspaceRelPath);
        if (
          file === undefined ||
          sent !== contentTokenFor(file.epoch, message, sent)
        ) {
          return;
        }
        contentRequests.current.clearFailure(message.workspaceRelPath);
        failedPeekPaths.current.delete(message.workspaceRelPath);
        peekInflight.current.delete(message.workspaceRelPath);
      }
      if (message.type === 'FILE_SLICE_RESULTS') {
        const items = message.items.filter((item) =>
          acceptContentResult(
            item,
            filesRef.current,
            contentRequests.current,
            failedPeekPaths.current,
            peekInflight.current,
          ),
        );
        if (items.length === 0) {
          return;
        }
        dispatch({ type: 'host', message: { ...message, items } });
        return;
      }
      if (message.type === 'FILE_DIFF_BASE_RESULT') {
        if (message.error !== undefined) {
          diffRequests.current.noteFailure(message.workspaceRelPath);
        } else {
          diffRequests.current.clearFailure(message.workspaceRelPath);
        }
      }
      if (message.type === 'FILE_DIFF_BASE_RESULTS') {
        const items = message.items.filter((item) =>
          diffRequests.current.accept(
            item.workspaceRelPath,
            item.token,
            item.error,
          ),
        );
        if (items.length === 0) {
          return;
        }
        dispatch({ type: 'host', message: { ...message, items } });
        return;
      }
      if (message.type === 'FILE_OUTLINE_RESULTS') {
        const items = message.items.filter((item) =>
          outlineRequests.current.accept(
            item.workspaceRelPath,
            item.token,
            item.error,
          ),
        );
        if (items.length === 0) {
          return;
        }
        dispatch({ type: 'host', message: { ...message, items } });
        return;
      }
      if (message.type === 'GIT_STATE_CHANGED') {
        diffRequests.current.clear();
      }
      dispatch({ type: 'host', message });
    };
    window.addEventListener('message', onMessage);
    post({ type: 'READY' });
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, []);

  useEffect(() => {
    const live = new Set(
      state.files.map((file) => file.draft.workspaceRelPath),
    );
    for (const path of metaSent.current.keys()) {
      if (!live.has(path)) {
        metaSent.current.delete(path);
      }
    }
    contentRequests.current.prune(live);
    diffRequests.current.prune(live);
    outlineRequests.current.prune(live);
    pruneMap(peekSent.current, live);
    pruneSet(failedPeekPaths.current, live);
    pruneSet(peekInflight.current, live);

    const pendingMeta: string[] = [];
    const epochs: Record<string, number> = {};
    for (const file of state.files) {
      if (file.metaEpoch === file.epoch) {
        continue;
      }
      const path = file.draft.workspaceRelPath;
      if (metaSent.current.get(path) === file.epoch) {
        continue;
      }
      metaSent.current.set(path, file.epoch);
      pendingMeta.push(path);
      epochs[path] = file.epoch;
    }
    if (pendingMeta.length > 0) {
      post({
        type: 'LOAD_FILE_METADATA',
        workspaceRelPaths: pendingMeta,
        epochs,
      });
    }

    const limits = limitsFromConfig(state.config);
    const contentItems: FileContentSliceRequestItem[] = [];
    const diffItems: FileDiffBaseRequestItem[] = [];
    const outlineItems: FileOutlineRequestItem[] = [];
    for (const file of state.files) {
      if (file.metaEpoch !== file.epoch || file.draft.metadata === undefined) {
        continue;
      }
      const request = pendingContentRequest(file.draft, limits);
      if (request !== undefined && file.contentEpoch !== file.epoch) {
        const path = file.draft.workspaceRelPath;
        const anchors =
          request.ranges === undefined ? [] : contentSliceAnchors(file.draft);
        const token =
          request.ranges === undefined
            ? String(file.epoch)
            : `${file.epoch}:${request.ranges.map((range) => `${range.start}-${range.end}`).join(',')}|${anchors.map((item) => `${item.start}-${item.end}:${item.anchor.sliceHash}`).join(',')}`;
        const signature = contentSignature(
          token,
          file.draft.mode,
          file.draft.sensitive,
          state.gitDiffBaseRef,
        );
        if (
          contentRequests.current.claim(
            path,
            token,
            signature,
            file.draft.readError,
          )
        ) {
          const purpose = file.draft.mode === 'diff' ? 'diff' : 'full';
          const includeSensitive = !file.draft.sensitive;
          contentItems.push({
            workspaceRelPath: path,
            ...(request.ranges !== undefined ? { ranges: request.ranges } : {}),
            ...(anchors.length > 0 ? { anchors } : {}),
            purpose,
            includeSensitive,
            token,
          });
        }
      }
      if (needsDiffBase(file.draft)) {
        const path = file.draft.workspaceRelPath;
        const ref = state.gitDiffBaseRef ?? 'HEAD';
        const token = `${file.epoch}:${ref}`;
        const signature = `${token}|${file.draft.sensitive ? '1' : '0'}`;
        const diffError =
          file.draft.mode === 'diff' ? file.draft.diffReadError : undefined;
        if (diffRequests.current.claim(path, token, signature, diffError)) {
          diffItems.push({
            workspaceRelPath: path,
            ref,
            includeSensitive: !file.draft.sensitive,
            token,
          });
        }
      }
      if (needsOutline(file.draft)) {
        const path = file.draft.workspaceRelPath;
        const token = String(file.epoch);
        const signature = `${token}|${file.draft.sensitive ? '1' : '0'}`;
        const outlineError =
          file.draft.mode === 'outline'
            ? file.draft.outlineReadError
            : undefined;
        if (
          outlineRequests.current.claim(path, token, signature, outlineError)
        ) {
          outlineItems.push({
            workspaceRelPath: path,
            includeSensitive: !file.draft.sensitive,
            token,
          });
        }
      }
    }
    if (contentItems.length > 0) {
      post({ type: 'GET_FILE_CONTENT_SLICES', items: contentItems });
    }
    if (diffItems.length > 0) {
      post({ type: 'GET_FILE_DIFF_BASES', items: diffItems });
    }
    if (outlineItems.length > 0) {
      post({ type: 'GET_FILE_OUTLINES', items: outlineItems });
    }
  }, [state.config, state.files, state.gitDiffBaseRef]);

  useEffect(() => {
    if (!state.booted) {
      return;
    }
    const timer = setTimeout(() => {
      post({
        type: 'SYNC_SESSION_STATE',
        snapshot: sessionSyncPayload({
          mode: state.presetMode,
          documentTitle: state.documentTitle,
          documentPreamble: state.documentPreamble,
          taskTemplateId: state.taskTemplateId,
          taskCustomText: state.taskCustomText,
          scrubReplacements: state.scrubReplacements,
          customRoot: state.customRoot,
          totalSizeAck: state.totalSizeAck,
          gitDiffBaseRef: state.gitDiffBaseRef,
          activePresetName: state.activePresetName,
          activePresetScope: state.activePresetScope,
          activePresetFilePath: state.activePresetFilePath,
          outputFormat: state.outputFormat,
          telemetry: state.telemetry,
          files: state.files.map((file) => file.draft),
          parts: state.parts,
          targetPartMaxKB: state.targetPartMaxKB,
        }),
      });
    }, SESSION_SYNC_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [
    state.booted,
    state.presetMode,
    state.documentTitle,
    state.documentPreamble,
    state.taskTemplateId,
    state.taskCustomText,
    state.scrubReplacements,
    state.customRoot,
    state.totalSizeAck,
    state.gitDiffBaseRef,
    state.activePresetName,
    state.activePresetScope,
    state.activePresetFilePath,
    state.outputFormat,
    state.telemetry,
    state.files,
    state.parts,
    state.targetPartMaxKB,
  ]);

  useEffect(() => {
    if (!state.copied) {
      return;
    }
    const timer = setTimeout(() => {
      dispatch({ type: 'clear-copied' });
    }, 1600);
    return () => {
      clearTimeout(timer);
    };
  }, [state.copied]);

  useEffect(() => {
    if (!state.saved) {
      return;
    }
    const timer = setTimeout(() => {
      dispatch({ type: 'clear-saved' });
    }, 1600);
    return () => {
      clearTimeout(timer);
    };
  }, [state.saved]);

  useEffect(() => {
    if (state.toast === undefined) {
      return;
    }
    const timer = setTimeout(() => {
      dispatch({ type: 'dismiss-toast' });
    }, 4000);
    return () => {
      clearTimeout(timer);
    };
  }, [state.toast]);

  const pickRoot = useCallback(() => {
    post({ type: 'PICK_CUSTOM_ROOT' });
  }, []);
  const resetRoot = useCallback(() => {
    post({ type: 'SET_CUSTOM_ROOT', workspaceRelDir: '' });
  }, []);
  const openFile = useCallback((workspaceRelPath: string) => {
    post({ type: 'OPEN_FILE_IN_EDITOR', workspaceRelPath });
  }, []);
  const copyMarkdown = useCallback((markdown: string, stats: CopyStats) => {
    post({ type: 'COPY_TO_CLIPBOARD', markdown, stats });
  }, []);
  const saveMarkdown = useCallback(
    (
      markdown: string,
      suggestedName: string,
      stats: CopyStats,
      outputFormat: 'markdown' | 'xml',
    ) => {
      post({
        type: 'SAVE_TO_FILE',
        markdown,
        suggestedName,
        stats,
        outputFormat,
      });
    },
    [],
  );
  const selectOpenTabs = useCallback(() => {
    post({ type: 'SELECT_OPEN_TABS' });
  }, []);
  const selectGitChanges = useCallback(() => {
    post({ type: 'SELECT_GIT_CHANGES' });
  }, []);
  const pickGitRef = useCallback(() => {
    post({ type: 'PICK_GIT_REF_SELECTION' });
  }, []);
  const pickRelatedFiles = useCallback((workspaceRelPath: string) => {
    post({ type: 'PICK_RELATED_FILES', workspaceRelPath });
  }, []);
  const requestFullContent = useCallback((workspaceRelPath: string) => {
    const file = filesRef.current.find(
      (entry) => entry.draft.workspaceRelPath === workspaceRelPath,
    );
    if (
      file === undefined ||
      file.draft.metadata === undefined ||
      file.draft.sensitive ||
      file.draft.content !== undefined ||
      file.draft.peekContent !== undefined ||
      file.draft.metadata.byteSize >
        maxInspectTextBytes(configRef.current.fileHardLimitKB)
    ) {
      return;
    }
    if (
      failedPeekPaths.current.has(workspaceRelPath) ||
      file.draft.readError !== undefined
    ) {
      peekSent.current.delete(workspaceRelPath);
      failedPeekPaths.current.delete(workspaceRelPath);
    }
    if (peekSent.current.get(workspaceRelPath) === file.epoch) {
      return;
    }
    peekSent.current.set(workspaceRelPath, file.epoch);
    peekInflight.current.add(workspaceRelPath);
    post({
      type: 'GET_FILE_CONTENT_SLICE',
      workspaceRelPath,
      purpose: 'peek',
      includeSensitive: !file.draft.sensitive,
    });
  }, []);
  const savePreset = useCallback((snapshot: PresetSnapshot) => {
    post({ type: 'PROMPT_SAVE_PRESET', snapshot });
  }, []);
  const updatePreset = useCallback(
    (
      name: string,
      scope: PresetScope,
      snapshot: PresetSnapshot,
      filePath?: string,
    ) => {
      post({
        type: 'UPDATE_PRESET',
        name,
        scope,
        snapshot,
        ...(filePath !== undefined ? { filePath } : {}),
      });
    },
    [],
  );
  const deletePreset = useCallback(
    (name: string, scope: ContextPreset['scope'], filePath?: string) => {
      post({
        type: 'DELETE_PRESET',
        name,
        scope,
        ...(filePath !== undefined ? { filePath } : {}),
      });
    },
    [],
  );
  const applyPreset = useCallback((preset: ContextPreset) => {
    dispatch({ type: 'apply-preset', preset });
    post({
      type: 'SET_CUSTOM_ROOT',
      workspaceRelDir: resolvedPresetRoot(treeRef.current, preset.customRoot),
    });
  }, []);
  const copyMcpConfig = useCallback(() => {
    post({ type: 'COPY_MCP_CONFIG' });
  }, []);
  const crystallizeSnapshot = useCallback(
    (payload: CrystallizeSnapshotPayload) => {
      post({ type: 'CRYSTALLIZE_SNAPSHOT', payload });
    },
    [],
  );
  const batchExportSplit = useCallback((payload: BatchExportSplitPayload) => {
    post({ type: 'BATCH_EXPORT_SPLIT', payload });
  }, []);
  const migrateLegacyPresets = useCallback(() => {
    post({ type: 'MIGRATE_LEGACY_PRESETS' });
  }, []);

  const setWorkspaceScope = useCallback((scopeId: string) => {
    post({ type: 'SET_WORKSPACE_SCOPE', scopeId });
  }, []);

  const openSettings = useCallback(() => {
    post({ type: 'OPEN_SETTINGS_UI' });
  }, []);

  const requestKnowledgeBases = useCallback(() => {
    post({ type: 'REQUEST_KNOWLEDGE_BASES' });
  }, []);

  const saveDescriptionsToKb = useCallback(
    (payload: SaveDescriptionsToKbPayload) => {
      post({ type: 'SAVE_DESCRIPTIONS_TO_KB', payload });
    },
    [],
  );

  return {
    state,
    dispatch,
    pickRoot,
    resetRoot,
    openFile,
    copyMarkdown,
    saveMarkdown,
    selectOpenTabs,
    selectGitChanges,
    pickGitRef,
    pickRelatedFiles,
    requestFullContent,
    savePreset,
    updatePreset,
    deletePreset,
    applyPreset,
    copyMcpConfig,
    crystallizeSnapshot,
    batchExportSplit,
    migrateLegacyPresets,
    setWorkspaceScope,
    openSettings,
    requestKnowledgeBases,
    saveDescriptionsToKb,
  };
}

class RequestTracker {
  readonly sent = new Map<string, string>();
  readonly sig = new Map<string, string>();
  readonly failed = new Map<string, string>();

  prune(live: ReadonlySet<string>): void {
    pruneMap(this.sent, live);
    pruneMap(this.sig, live);
    pruneMap(this.failed, live);
  }

  clear(): void {
    this.sent.clear();
    this.sig.clear();
    this.failed.clear();
  }

  claim(
    path: string,
    token: string,
    signature: string,
    error: string | undefined,
  ): boolean {
    const failedSignature = this.failed.get(path);
    const blocked = failedSignature === signature && error !== undefined;
    const retryCleared = failedSignature === signature && error === undefined;
    if (
      blocked ||
      (!retryCleared &&
        this.sent.get(path) === token &&
        this.sig.get(path) === signature)
    ) {
      return false;
    }
    this.failed.delete(path);
    this.sig.set(path, signature);
    this.sent.set(path, token);
    return true;
  }

  noteFailure(path: string): void {
    const signature = this.sig.get(path);
    if (signature !== undefined) {
      this.failed.set(path, signature);
    }
  }

  clearFailure(path: string): void {
    this.failed.delete(path);
  }

  accept(path: string, token: string, error: string | undefined): boolean {
    if (this.sent.get(path) !== token) {
      return false;
    }
    if (error !== undefined) {
      this.noteFailure(path);
    } else {
      this.clearFailure(path);
    }
    return true;
  }
}

function pruneMap<V>(map: Map<string, V>, live: ReadonlySet<string>): void {
  for (const path of map.keys()) {
    if (!live.has(path)) {
      map.delete(path);
    }
  }
}

function pruneSet(set: Set<string>, live: ReadonlySet<string>): void {
  for (const path of set) {
    if (!live.has(path)) {
      set.delete(path);
    }
  }
}

function contentSignature(
  token: string,
  mode: string,
  sensitive: boolean,
  gitDiffBaseRef: string | undefined,
): string {
  const ref = mode === 'diff' ? (gitDiffBaseRef ?? 'HEAD') : '';
  return `${token}|${mode}|${sensitive ? '1' : '0'}|${ref}`;
}

function acceptContentResult(
  item: { workspaceRelPath: string; token: string; error?: string },
  files: BuilderState['files'],
  tracker: RequestTracker,
  failedPeekPaths: Set<string>,
  peekInflight: Set<string>,
): boolean {
  const file = files.find(
    (entry) => entry.draft.workspaceRelPath === item.workspaceRelPath,
  );
  if (
    file === undefined ||
    !tracker.accept(item.workspaceRelPath, item.token, item.error)
  ) {
    return false;
  }
  if (item.error === undefined) {
    failedPeekPaths.delete(item.workspaceRelPath);
    peekInflight.delete(item.workspaceRelPath);
  }
  return true;
}

function contentTokenFor(
  epoch: number,
  message: {
    content?: string;
    slices?: readonly { start: number; end: number }[];
  },
  sent?: string,
): string {
  if (message.slices !== undefined) {
    const prefix = `${epoch}:${message.slices.map((slice) => `${slice.start}-${slice.end}`).join(',')}`;
    if (
      sent !== undefined &&
      (sent === prefix || sent.startsWith(`${prefix}|`))
    ) {
      return sent;
    }
    return prefix;
  }
  return String(epoch);
}
