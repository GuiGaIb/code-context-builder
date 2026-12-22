import * as vscode from 'vscode';
import {
  MULTI_ROOT_SCOPE_ID,
  MULTI_ROOT_SESSION_KEY,
  unifiedScopeLabel,
} from '@ccb/core/multiRootPaths';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';
import type { ExtensionConfig } from '@ccb/core/protocol';
import {
  getBuilderSession,
  getOrCreateBuilderSession,
  type BuilderSession,
} from '@ccb/node-core/BuilderSession';
import { selectActiveTargetKey, targetKeysWithFiles } from './activeTarget';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
} from './compositeWorkspaceFs';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';
import {
  UnifiedPresetStore,
  createUnifiedPresetStore,
} from './unifiedPresetStore';
import { workspaceFolderKey } from './vscodeWorkspaceFs';

export interface ActiveBuilderTarget {
  folder: vscode.WorkspaceFolder;
  session: BuilderSession;
}

/**
 * The open panel's folder, otherwise the only workspace folder,
 * otherwise the only session that has selected files.
 */
export function resolveActiveBuilderTarget(): ActiveBuilderTarget | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const panelKey = ContextBuilderPanel.activeSessionKey();
  const key = selectActiveTargetKey({
    folderKeys: sessionKeys(folders),
    ...(panelKey !== undefined ? { panelKey } : {}),
    fileCount: (folderKey) => {
      const session = getBuilderSession(folderKey);
      return session === undefined ? undefined : session.snapshot.files.length;
    },
  });
  return targetForKey(folders, key);
}

/** Workspace folders whose saved session has at least one selected file. */
export function builderTargetsWithFiles(): ActiveBuilderTarget[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const keys = targetKeysWithFiles(sessionKeys(folders), (folderKey) => {
    const session = getBuilderSession(folderKey);
    return session === undefined ? undefined : session.snapshot.files.length;
  });
  return keys.flatMap((key) => {
    const target = targetForKey(folders, key);
    return target === undefined ? [] : [target];
  });
}

function sessionKeys(folders: readonly vscode.WorkspaceFolder[]): string[] {
  const keys = folders.map((folder) => workspaceFolderKey(folder.uri));
  if (getBuilderSession(MULTI_ROOT_SESSION_KEY) !== undefined) {
    keys.unshift(MULTI_ROOT_SESSION_KEY);
  }
  return keys;
}

function targetForKey(
  folders: readonly vscode.WorkspaceFolder[],
  key: string | undefined,
): ActiveBuilderTarget | undefined {
  if (key === undefined) {
    return undefined;
  }
  if (key === MULTI_ROOT_SESSION_KEY) {
    const session = getBuilderSession(MULTI_ROOT_SESSION_KEY);
    const folder = folders[0];
    if (session === undefined || folder === undefined) {
      return undefined;
    }
    return { folder, session };
  }
  const folder = folders.find((entry) => workspaceFolderKey(entry.uri) === key);
  const session = getBuilderSession(key);
  if (folder === undefined || session === undefined) {
    return undefined;
  }
  return { folder, session };
}

/** Bind or refresh the unified multi-root builder session. Callers pass the config they already hold. */
export function ensureUnifiedBuilderSession(
  workspaceState: vscode.Memento,
  folders: readonly vscode.WorkspaceFolder[],
  config: ExtensionConfig,
): BuilderSession {
  const mounted = mountWorkspaceFolders(folders);
  const composite = new CompositeWorkspaceAccess(mounted);
  const label = unifiedScopeLabel(mounted.length);
  const scanTree = (): Promise<WorkspaceNode> =>
    composite
      .scanCompositeTree({ skipIgnoredDirectories: config.respectGitignore })
      .then((scanned) => scanned.tree);
  const session = getOrCreateBuilderSession(MULTI_ROOT_SESSION_KEY, {
    folderName: label,
    access: composite,
    config,
    presetStore: createUnifiedPresetStore(workspaceState, mounted),
    isMultiRoot: true,
    scopeId: MULTI_ROOT_SCOPE_ID,
    scanTree,
  });
  session.bindWorkspace({ folderName: label, access: composite, scanTree });
  if (session.presetStore instanceof UnifiedPresetStore) {
    session.presetStore.setRoots(mounted);
  }
  return session;
}

/** One folder when the window has a single root. Otherwise the workspace-folder picker. */
export async function pickWorkspaceFolder(
  emptyMessage: string,
): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (folders === undefined || folders.length === 0) {
    void vscode.window.showErrorMessage(emptyMessage);
    return undefined;
  }
  const only = folders[0];
  if (folders.length === 1 && only !== undefined) {
    return only;
  }
  return vscode.window.showWorkspaceFolderPick();
}
