import * as vscode from 'vscode';
import { KB_MANIFEST_FILENAME } from '@ccb/core/knowledgeBase';
import { isGitInternalPath, toWorkspaceRelative } from '@ccb/core/paths';
import type {
  KnowledgeBaseSummary,
  SessionSyncFile,
  SessionSyncPayload,
} from '@ccb/core/protocol';
import { ensureFolderSession } from './presetCommands';
import {
  createFolderKnowledgeBaseStore,
  emitKnowledgeBasesChanged,
  kbDirFromManifestUri,
} from './vscodeKbWorkspaceFs';
import {
  workspacePathFromUri,
  workspaceUriForRelPath,
} from './vscodeWorkspaceFs';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';
import type { KbEntryNode, KbRootNode } from '../sidebar/sidebarModels';

const KB_MULTI_ROOT =
  'Knowledge Bases require a single-folder workspace in v0.6.0.';

export type KbCommandTarget =
  | vscode.Uri
  | KbRootNode
  | KbEntryNode
  | {
      folder?: vscode.WorkspaceFolder;
      folderKey?: string;
      kbDir?: string;
      workspaceRelPath?: string;
      artifactRelPath?: string;
      uri?: vscode.Uri;
    }
  | undefined;

interface ResolvedKbTarget {
  folder: vscode.WorkspaceFolder;
  kb: KnowledgeBaseSummary;
}

export async function refreshKnowledgeBasesCommand(): Promise<void> {
  emitKnowledgeBasesChanged();
}

export async function loadKbInBuilderCommand(
  context: vscode.ExtensionContext,
  target?: KbCommandTarget,
): Promise<void> {
  const resolved = await resolveKbTarget(
    target,
    'Load Knowledge Base in Builder',
  );
  if (resolved === undefined) {
    return;
  }
  await stageKnowledgeBase(context, resolved.folder, resolved.kb, 'replace');
}

export async function applyKbToActiveContextCommand(
  context: vscode.ExtensionContext,
  target?: KbCommandTarget,
): Promise<void> {
  const resolved = await resolveKbTarget(
    target,
    'Apply Knowledge Base Summaries to Active Context',
  );
  if (resolved === undefined) {
    return;
  }
  const session = ensureFolderSession(context, resolved.folder);
  if (session.snapshot.files.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      `Active Context is empty. Load all files from "${resolved.kb.name}" instead?`,
      'Load Knowledge Base',
      'Cancel',
    );
    if (choice === 'Load Knowledge Base') {
      await stageKnowledgeBase(
        context,
        resolved.folder,
        resolved.kb,
        'replace',
      );
    }
    return;
  }
  await stageKnowledgeBase(context, resolved.folder, resolved.kb, 'overlay');
}

export async function openKbManifestCommand(
  target?: KbCommandTarget,
): Promise<void> {
  const resolved = await resolveKbTarget(target, 'Open manifest.kb.yaml');
  if (resolved === undefined) {
    return;
  }
  await vscode.window.showTextDocument(
    workspaceUriForRelPath(
      resolved.folder,
      `${resolved.kb.kbDir}/${KB_MANIFEST_FILENAME}`,
    ),
    { preview: true },
  );
}

export async function openKbTargetFileCommand(
  target?: KbCommandTarget,
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length !== 1) {
    void vscode.window.showErrorMessage(KB_MULTI_ROOT);
    return;
  }
  const folder = folders[0];
  if (folder === undefined) {
    void vscode.window.showErrorMessage(KB_MULTI_ROOT);
    return;
  }
  const workspaceRelPath = entryPathFromTarget(folder, target);
  if (workspaceRelPath === undefined) {
    void vscode.window.showErrorMessage(
      'Open Target Source File needs a Knowledge Base entry.',
    );
    return;
  }
  try {
    await vscode.window.showTextDocument(
      workspaceUriForRelPath(folder, workspaceRelPath),
      { preview: true },
    );
  } catch {
    void vscode.window.showErrorMessage(
      `Target source file not found: ${workspaceRelPath}`,
    );
  }
}

async function stageKnowledgeBase(
  context: vscode.ExtensionContext,
  folder: vscode.WorkspaceFolder,
  kb: KnowledgeBaseSummary,
  mode: 'replace' | 'overlay',
): Promise<void> {
  const session = ensureFolderSession(context, folder);
  await session.ensureTreeScanned();
  const usable = kb.entries.filter(
    (entry) => entry.status !== 'missing_target',
  );
  if (usable.length === 0) {
    void vscode.window.showWarningMessage(
      `Knowledge Base "${kb.name}" has no readable target files.`,
    );
    return;
  }

  if (mode === 'replace') {
    await session.ensurePathsInTree(
      usable.map((entry) => entry.workspaceRelPath),
    );
  }

  const current = session.snapshot;
  let files: SessionSyncFile[];
  if (mode === 'replace') {
    files = usable.map((entry) => ({
      workspaceRelPath: entry.workspaceRelPath,
      mode: 'description' as const,
      description: entry.description,
      sizeWarningAck: false,
      gitignoreAck: false,
    }));
  } else {
    const byPath = new Map(
      usable.map((entry) => [entry.workspaceRelPath, entry]),
    );
    let matched = 0;
    files = current.files.map((file) => {
      const entry = byPath.get(file.workspaceRelPath);
      if (entry === undefined) {
        return file;
      }
      matched += 1;
      return {
        ...file,
        mode: 'description' as const,
        description: entry.description,
      };
    });
    if (matched === 0) {
      const choice = await vscode.window.showInformationMessage(
        `No Active Context files match "${kb.name}". Load all Knowledge Base files instead?`,
        'Load Knowledge Base',
        'Cancel',
      );
      if (choice === 'Load Knowledge Base') {
        await stageKnowledgeBase(context, folder, kb, 'replace');
      }
      return;
    }
  }

  const payload: SessionSyncPayload = {
    mode: mode === 'replace' ? 'standalone' : current.mode,
    documentTitle: mode === 'replace' ? kb.name : current.documentTitle,
    documentPreamble:
      mode === 'replace' ? (kb.description ?? '') : current.documentPreamble,
    ...(mode === 'overlay' && current.taskTemplateId !== undefined
      ? { taskTemplateId: current.taskTemplateId }
      : {}),
    ...(mode === 'overlay' && current.taskCustomText !== undefined
      ? { taskCustomText: current.taskCustomText }
      : {}),
    ...(mode === 'overlay' && current.scrubReplacements !== undefined
      ? { scrubReplacements: current.scrubReplacements }
      : {}),
    customRoot: mode === 'replace' ? '' : current.customRoot,
    totalSizeAck: false,
    files,
    ...(mode === 'overlay' && current.parts !== undefined
      ? { parts: current.parts }
      : {}),
    ...(current.targetPartMaxKB !== undefined
      ? { targetPartMaxKB: current.targetPartMaxKB }
      : {}),
    ...(current.gitDiffBaseRef !== undefined
      ? { gitDiffBaseRef: current.gitDiffBaseRef }
      : {}),
    outputFormat: current.outputFormat ?? null,
    activePresetName: mode === 'replace' ? '' : current.activePresetName,
    activePresetScope: mode === 'replace' ? null : current.activePresetScope,
    activePresetFilePath:
      mode === 'replace' ? null : (current.activePresetFilePath ?? null),
  };
  session.applySync(payload);
  ContextBuilderPanel.openAndApplySession(context, folder);
  void vscode.window.showInformationMessage(
    mode === 'replace'
      ? `Loaded ${files.length} Knowledge Base summar${files.length === 1 ? 'y' : 'ies'} from "${kb.name}".`
      : `Applied Knowledge Base summaries to matching Active Context files from "${kb.name}".`,
  );
}

async function resolveKbTarget(
  target: KbCommandTarget,
  title: string,
): Promise<ResolvedKbTarget | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length !== 1) {
    void vscode.window.showErrorMessage(
      folders.length === 0
        ? 'Open a workspace folder before using Knowledge Bases.'
        : KB_MULTI_ROOT,
    );
    return undefined;
  }
  const folder = folders[0];
  if (folder === undefined) {
    void vscode.window.showErrorMessage(
      'Open a workspace folder before using Knowledge Bases.',
    );
    return undefined;
  }
  const store = createFolderKnowledgeBaseStore(folder);

  const kbDir = kbDirFromTarget(folder, target);
  if (kbDir !== undefined) {
    const kb = await store.get(kbDir);
    if (kb === undefined) {
      void vscode.window.showErrorMessage(
        `Knowledge Base not found at ${kbDir}.`,
      );
      return undefined;
    }
    return { folder, kb };
  }

  const discovered = await store.discover();
  if (discovered.length === 0) {
    void vscode.window.showInformationMessage(
      'No Knowledge Bases found (.ccb/kb/).',
    );
    return undefined;
  }
  const only = discovered[0];
  if (discovered.length === 1 && only !== undefined) {
    return { folder, kb: only };
  }
  const picked = await vscode.window.showQuickPick(
    discovered.map((kb) => ({
      label: kb.name,
      description: `${kb.kbDir} · ${kb.entryCount} files`,
      kb,
    })),
    { title, placeHolder: 'Select a Knowledge Base' },
  );
  return picked === undefined ? undefined : { folder, kb: picked.kb };
}

function kbDirFromTarget(
  folder: vscode.WorkspaceFolder,
  target: KbCommandTarget,
): string | undefined {
  if (target === undefined) {
    return undefined;
  }
  if (target instanceof vscode.Uri) {
    return kbDirFromUri(folder, target);
  }
  if ('kind' in target && target.kind === 'kb-root') {
    return target.kbDir;
  }
  if ('kind' in target && target.kind === 'kb-entry') {
    return target.kbDir;
  }
  if ('kbDir' in target && typeof target.kbDir === 'string') {
    return toWorkspaceRelative(target.kbDir);
  }
  if ('uri' in target && target.uri instanceof vscode.Uri) {
    return kbDirFromUri(folder, target.uri);
  }
  return undefined;
}

function kbDirFromUri(
  folder: vscode.WorkspaceFolder,
  uri: vscode.Uri,
): string | undefined {
  const fromManifest = kbDirFromManifestUri(folder, uri);
  if (fromManifest !== undefined) {
    return fromManifest;
  }
  const relative = workspacePathFromUri(folder, uri);
  if (relative === undefined || relative === '') {
    return undefined;
  }
  if (relative.endsWith('.kb.md')) {
    const match = /^((?:.+?\/)?\.ccb\/kb\/[^/]+)\//.exec(relative);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

function entryPathFromTarget(
  folder: vscode.WorkspaceFolder,
  target: KbCommandTarget,
): string | undefined {
  if (target === undefined) {
    return undefined;
  }
  if ('kind' in target && target.kind === 'kb-entry') {
    return target.workspaceRelPath;
  }
  if (
    typeof target === 'object' &&
    !(target instanceof vscode.Uri) &&
    'workspaceRelPath' in target &&
    typeof target.workspaceRelPath === 'string'
  ) {
    const relative = toWorkspaceRelative(target.workspaceRelPath);
    if (
      relative !== undefined &&
      relative !== '' &&
      !isGitInternalPath(relative)
    ) {
      return relative;
    }
  }
  if (target instanceof vscode.Uri) {
    return workspacePathFromUri(folder, target);
  }
  return undefined;
}
