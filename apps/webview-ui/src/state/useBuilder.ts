import { useCallback, useEffect, useReducer, useRef } from 'react';
import type {
  BatchExportSplitPayload,
  ContextPreset,
  CopyStats,
  CrystallizeSnapshotPayload,
  PresetScope,
  PresetSnapshot,
  SaveDescriptionsToKbPayload,
} from '@ccb/core/protocol';
import { post } from '../vscode';
import { BuilderRequestCoordinator } from './builderRequests';
import { isHostMessage } from './hostMessage';
import { sessionSyncPayload } from './presetSnapshot';
import {
  initialState,
  reducer,
  resolvedPresetRoot,
  type BuilderAction,
  type BuilderState,
} from './reducer';

export { BuilderRequestCoordinator } from './builderRequests';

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
  const coordinatorRef = useRef<BuilderRequestCoordinator | null>(null);
  if (coordinatorRef.current === null) {
    coordinatorRef.current = new BuilderRequestCoordinator();
  }
  const coordinator = coordinatorRef.current;
  filesRef.current = state.files;
  treeRef.current = state.tree;
  configRef.current = state.config;

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (!isHostMessage(event.data)) {
        return;
      }
      const accepted = coordinator.receiveHostMessage(
        event.data,
        filesRef.current,
      );
      if (accepted === undefined) {
        return;
      }
      dispatch({ type: 'host', message: accepted });
    };
    window.addEventListener('message', onMessage);
    post({ type: 'READY' });
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [coordinator]);

  useEffect(() => {
    for (const message of coordinator.collectRequests(state)) {
      post(message);
    }
  }, [coordinator, state.config, state.files, state.gitDiffBaseRef]);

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
  const requestFullContent = useCallback(
    (workspaceRelPath: string) => {
      const request = coordinator.createPeekRequest(
        workspaceRelPath,
        filesRef.current,
        configRef.current,
      );
      if (request !== undefined) {
        post(request);
      }
    },
    [coordinator],
  );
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
