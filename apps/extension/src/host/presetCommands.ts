import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import { redactorFor } from '@ccb/core/config';
import {
  compileScrubber,
  effectiveScrubReplacements,
  scrubLabel,
  type CompiledScrubber,
} from '@ccb/core/nameScrubber';
import {
  formatByteSize,
  formatTokenEstimate,
  suggestOutputFileName,
} from '@ccb/core/format';
import {
  builderTargetsWithFiles,
  ensureUnifiedBuilderSession,
  pickWorkspaceFolder,
  resolveActiveBuilderTarget,
  type ActiveBuilderTarget,
} from './activeSession';
import { toWorkspaceRelative } from '@ccb/core/paths';
import { findWorkspaceNode } from '@ccb/core/selection';
import {
  type SplitBundlePartResult,
  type SplitBundleResult,
} from '@ccb/node-core/splitBundler';
import type { OutputFormat } from '@ccb/core/types';
import { parseYamlPreset, presetNameFromFilePath } from '@ccb/core/yamlPreset';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';
import type {
  ContextPreset,
  SavedPresetFile,
  SessionSyncFile,
  SessionSyncPart,
  SessionSyncPayload,
} from '@ccb/core/protocol';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
} from './compositeWorkspaceFs';
import {
  getOrCreateBuilderSession,
  type BuilderSession,
} from '@ccb/node-core/BuilderSession';
import { decideCopy } from './copyDecision';
import { recordEgress } from './egressLogger';
import { readExtensionConfig } from './extensionConfig';
import {
  batchExportSplitBundle,
  crystallizeSnapshot,
} from './snapshotExporter';
import { resolveSnapshotHostFolder } from './unifiedPresetStore';
import { createFolderPresetStore } from './vscodePresetStore';
import {
  createVscodeWorkspaceFs,
  workspaceFolderKey,
  workspacePathFromUri,
  workspaceUriForRelPath,
} from './vscodeWorkspaceFs';

export interface PresetCommandItem {
  folder?: vscode.WorkspaceFolder;
  folderKey?: string;
  preset?: ContextPreset;
  partId?: string;
  part?: { id: string };
  uri?: vscode.Uri;
  workspaceRelPath?: string;
}

export type PresetCommandTarget = vscode.Uri | PresetCommandItem | undefined;

interface ResolvedPresetTarget {
  folder: vscode.WorkspaceFolder;
  preset: ContextPreset;
  partId?: string;
}

export function ensureFolderSession(
  context: vscode.ExtensionContext,
  folder: vscode.WorkspaceFolder,
): BuilderSession {
  const key = workspaceFolderKey(folder.uri);
  const access = createVscodeWorkspaceFs(folder);
  return getOrCreateBuilderSession(key, {
    folderName: folder.name,
    access,
    config: readExtensionConfig(),
    presetStore: createFolderPresetStore(context.workspaceState, folder),
  });
}

function useUnifiedForPreset(preset: ContextPreset): boolean {
  return (
    preset.multiRoot === true &&
    (vscode.workspace.workspaceFolders?.length ?? 0) >= 2
  );
}

function ensureUnifiedFolderSession(
  context: vscode.ExtensionContext,
): BuilderSession {
  return ensureUnifiedBuilderSession(
    context.workspaceState,
    vscode.workspace.workspaceFolders ?? [],
    readExtensionConfig(),
  );
}

function ensureSessionForPreset(
  context: vscode.ExtensionContext,
  folder: vscode.WorkspaceFolder,
  preset: ContextPreset,
): { session: BuilderSession; unified: boolean } {
  if (useUnifiedForPreset(preset)) {
    return { session: ensureUnifiedFolderSession(context), unified: true };
  }
  return { session: ensureFolderSession(context, folder), unified: false };
}

export async function openPresetFileCommand(
  context: vscode.ExtensionContext,
  target?: PresetCommandTarget,
): Promise<void> {
  const resolved = await resolvePresetTarget(
    context,
    target,
    'Apply Preset in Context Builder',
  );
  if (resolved === undefined) {
    return;
  }
  const { session, unified } = ensureSessionForPreset(
    context,
    resolved.folder,
    resolved.preset,
  );
  await session.ensureTreeScanned();
  applyPresetToSession(session, resolved.preset);
  if (unified) {
    ContextBuilderPanel.openAndApplyUnifiedSession(context);
  } else {
    ContextBuilderPanel.openAndApplySession(context, resolved.folder);
  }
}

export async function copyPresetBundleCommand(
  context: vscode.ExtensionContext,
  target?: PresetCommandTarget,
): Promise<void> {
  const resolved = await resolvePresetTarget(
    context,
    target,
    'Copy Preset Context Bundle',
  );
  if (resolved === undefined) {
    return;
  }
  const { session } = ensureSessionForPreset(
    context,
    resolved.folder,
    resolved.preset,
  );
  await session.ensureTreeScanned();
  if (resolved.preset.mode === 'split') {
    const splitResult = await session.bundleSavedSplitPreset(resolved.preset);
    const selectedPart = await pickSplitPartToCopy(
      resolved.folder,
      splitResult,
      resolved.partId,
      session.config.snapshots.directory,
      session.folderName,
    );
    if (selectedPart === undefined) {
      return;
    }
    if (!selectedPart.ok || selectedPart.markdown === undefined) {
      void vscode.window.showErrorMessage(
        formatFailureMessage(selectedPart.errors, selectedPart.copyBlockers),
      );
      return;
    }
    await vscode.env.clipboard.writeText(selectedPart.markdown);
    recordEgress({
      workspace: session.folderName,
      action: 'clipboard',
      format: splitResult.outputFormat,
      files: selectedPart.fileCount,
      bytes: selectedPart.totalDocBytes,
      estimatedTokens: selectedPart.estimatedTokens,
      content: selectedPart.markdown,
      redactedMatchCount: selectedPart.redactedMatchCount,
    });
    const files =
      selectedPart.fileCount === 1
        ? '1 file'
        : `${selectedPart.fileCount} files`;
    void vscode.window.showInformationMessage(
      `Copied "${selectedPart.title}" (${files}, ${formatByteSize(selectedPart.totalDocBytes)}, ~${formatTokenEstimate(selectedPart.estimatedTokens)} est. tokens)`,
    );
    return;
  }

  const result = await session.bundleSavedPreset(resolved.preset);
  if (!result.ok || result.markdown === undefined) {
    void vscode.window.showErrorMessage(
      formatFailureMessage(result.errors, result.copyBlockers),
    );
    return;
  }
  await vscode.env.clipboard.writeText(result.markdown);
  recordEgress({
    workspace: session.folderName,
    action: 'clipboard',
    format: resolved.preset.outputFormat ?? session.config.outputFormat,
    files: result.fileCount,
    bytes: result.totalDocBytes,
    estimatedTokens: result.estimatedTokens,
    content: result.markdown,
    redactedMatchCount: result.redactedMatchCount,
  });
  const files = result.fileCount === 1 ? '1 file' : `${result.fileCount} files`;
  void vscode.window.showInformationMessage(
    `Copied "${resolved.preset.name}" (${files}, ${formatByteSize(result.totalDocBytes)}, ~${formatTokenEstimate(result.estimatedTokens)} est. tokens)`,
  );
}

export async function exportPresetFilesCommand(
  context: vscode.ExtensionContext,
  target?: PresetCommandTarget,
): Promise<void> {
  const resolved = await resolvePresetTarget(
    context,
    target,
    'Export Preset Bundle',
  );
  if (resolved === undefined) {
    return;
  }
  const { session } = ensureSessionForPreset(
    context,
    resolved.folder,
    resolved.preset,
  );
  await session.ensureTreeScanned();
  if (resolved.preset.mode === 'split') {
    const splitResult = await session.bundleSavedSplitPreset(resolved.preset);
    if (!splitResult.ok) {
      void vscode.window.showErrorMessage(
        formatFailureMessage(splitResult.errors, splitResult.copyBlockers),
      );
      return;
    }
    const exported = await batchExportSplitBundle(
      resolved.folder,
      splitResult,
      {
        snapshotsDir: session.config.snapshots.directory,
        workspaceLabel: session.folderName,
      },
    );
    if (exported.cancelled) {
      return;
    }
    const totalBytes = exported.writtenFiles.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    void vscode.window.showInformationMessage(
      `Exported ${splitResult.parts.length} part(s) + index for "${resolved.preset.name}" (${formatByteSize(totalBytes)}).`,
    );
    return;
  }

  const result = await session.bundleSavedPreset(resolved.preset);
  if (!result.ok || result.markdown === undefined) {
    void vscode.window.showErrorMessage(
      formatFailureMessage(result.errors, result.copyBlockers),
    );
    return;
  }
  const format: OutputFormat =
    resolved.preset.outputFormat ?? session.config.outputFormat;
  const scrubber = sessionScrubber(session, resolved.preset.scrubReplacements);
  const suggestedName = suggestOutputFileName(
    scrubLabel(scrubber, resolved.preset.name || resolved.preset.documentTitle),
    format,
  );
  const targetUri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.joinPath(resolved.folder.uri, suggestedName),
    filters:
      format === 'xml' ? { XML: ['xml'] } : { Markdown: ['md', 'markdown'] },
    title: `Export "${resolved.preset.name}"`,
  });
  if (targetUri === undefined) {
    return;
  }
  await vscode.workspace.fs.writeFile(
    targetUri,
    Buffer.from(result.markdown, 'utf8'),
  );
  recordEgress({
    workspace: session.folderName,
    action: 'save',
    format,
    files: result.fileCount,
    bytes: result.totalDocBytes,
    estimatedTokens: result.estimatedTokens,
    content: result.markdown,
    redactedMatchCount: result.redactedMatchCount,
  });
  const choice = await vscode.window.showInformationMessage(
    `Exported "${resolved.preset.name}" (${formatByteSize(result.totalDocBytes)}).`,
    'Open File',
  );
  if (choice === 'Open File') {
    await vscode.window.showTextDocument(targetUri);
  }
}

export async function crystallizeActiveContextCommand(
  context: vscode.ExtensionContext,
  target?: PresetCommandItem,
): Promise<void> {
  const active = await resolveActiveTarget(
    context,
    target === undefined ? undefined : resolveItemFolder(target),
  );
  if (active === undefined) {
    return;
  }
  const fileCount = active.session.snapshot.files.length;
  if (fileCount === 0) {
    const choice = await vscode.window.showInformationMessage(
      'No files are currently checked in Code Context Builder.',
      'Open Context Builder',
    );
    if (choice === 'Open Context Builder') {
      await vscode.commands.executeCommand('codeContextBuilder.open');
    }
    return;
  }

  try {
    await active.session.refreshClosedTree();
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : 'Workspace scan failed.';
    void vscode.window.showWarningMessage(
      `Code Context Builder could not rescan the workspace. ${detail}`,
    );
  }

  const snapshot = active.session.snapshot;
  const hostFolder = await snapshotHostFolder(active);
  if (hostFolder === undefined) {
    return;
  }
  if (snapshot.mode === 'split' && (snapshot.parts?.length ?? 0) > 0) {
    const splitResult = await active.session.bundleActiveSplit();
    if (!splitResult.ok) {
      const firstIssue =
        splitResult.copyBlockers[0] ??
        splitResult.errors[0] ??
        'Could not build split context bundle.';
      void vscode.window.showWarningMessage(firstIssue);
      ContextBuilderPanel.revealIssues(
        context,
        active.folder,
        active.session.isMultiRoot,
      );
      return;
    }
    const redactor = redactorFor(active.session.config);
    const crystallized = await crystallizeSnapshot(hostFolder, {
      kind: 'split',
      bundle: splitResult,
      presetName: snapshot.activePresetName,
      snapshotsDir: active.session.config.snapshots.directory,
      workspaceLabel: active.session.isMultiRoot
        ? active.session.folderName
        : active.folder.name,
      ...(redactor !== undefined ? { redactor } : {}),
      ...sessionScrubField(active.session, snapshot.scrubReplacements),
    });
    const totalBytes = crystallized.writtenFiles.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    await notifyCrystallized(
      crystallized.writtenFiles[0]?.uri,
      crystallized.writtenFiles.length,
      totalBytes,
      splitResult.parts.length,
    );
    return;
  }

  const result = await active.session.bundleActive();
  const decision = decideCopy({
    hasWorkspace: true,
    fileCount,
    bundle: result,
  });
  if (decision.kind === 'blocked') {
    void vscode.window.showWarningMessage(decision.message);
    ContextBuilderPanel.revealIssues(
      context,
      active.folder,
      active.session.isMultiRoot,
    );
    return;
  }
  if (decision.kind !== 'copied') {
    return;
  }

  const format =
    active.session.snapshot.outputFormat ?? active.session.config.outputFormat;
  const crystallized = await crystallizeSnapshot(hostFolder, {
    kind: 'standalone',
    content: decision.markdown,
    format,
    title: active.session.snapshot.documentTitle,
    presetName: active.session.snapshot.activePresetName,
    snapshotsDir: active.session.config.snapshots.directory,
    redactedMatchCount: result.redactedMatchCount,
    workspaceLabel: active.session.isMultiRoot
      ? active.session.folderName
      : active.folder.name,
    ...sessionScrubField(
      active.session,
      active.session.snapshot.scrubReplacements,
    ),
  });
  await notifyCrystallized(
    crystallized.writtenFiles[0]?.uri,
    crystallized.writtenFiles.length,
    decision.totalDocBytes,
  );
}

export async function crystallizePresetSnapshotCommand(
  context: vscode.ExtensionContext,
  target?: PresetCommandTarget,
): Promise<void> {
  const resolved = await resolvePresetTarget(
    context,
    target,
    'Crystallize Preset Snapshot',
  );
  if (resolved === undefined) {
    return;
  }
  const { session } = ensureSessionForPreset(
    context,
    resolved.folder,
    resolved.preset,
  );
  await session.ensureTreeScanned();
  if (resolved.preset.mode === 'split') {
    const splitResult = await session.bundleSavedSplitPreset(resolved.preset);
    if (!splitResult.ok) {
      void vscode.window.showErrorMessage(
        formatFailureMessage(splitResult.errors, splitResult.copyBlockers),
      );
      return;
    }
    const redactor = redactorFor(session.config);
    const crystallized = await crystallizeSnapshot(resolved.folder, {
      kind: 'split',
      bundle: splitResult,
      presetName: resolved.preset.name,
      snapshotsDir: session.config.snapshots.directory,
      workspaceLabel: session.folderName,
      ...(redactor !== undefined ? { redactor } : {}),
      ...sessionScrubField(session, resolved.preset.scrubReplacements),
    });
    const totalBytes = crystallized.writtenFiles.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    await notifyCrystallized(
      crystallized.writtenFiles[0]?.uri,
      crystallized.writtenFiles.length,
      totalBytes,
      splitResult.parts.length,
    );
    return;
  }

  const result = await session.bundleSavedPreset(resolved.preset);
  if (!result.ok || result.markdown === undefined) {
    void vscode.window.showErrorMessage(
      formatFailureMessage(result.errors, result.copyBlockers),
    );
    return;
  }
  const crystallized = await crystallizeSnapshot(resolved.folder, {
    kind: 'standalone',
    content: result.markdown,
    format: resolved.preset.outputFormat ?? session.config.outputFormat,
    title: resolved.preset.documentTitle,
    presetName: resolved.preset.name,
    snapshotsDir: session.config.snapshots.directory,
    redactedMatchCount: result.redactedMatchCount,
    workspaceLabel: session.folderName,
    ...sessionScrubField(session, resolved.preset.scrubReplacements),
  });
  await notifyCrystallized(
    crystallized.writtenFiles[0]?.uri,
    crystallized.writtenFiles.length,
    result.totalDocBytes,
  );
}

export async function clearActiveContextCommand(
  target?: PresetCommandItem,
): Promise<void> {
  const active = await resolveExistingActiveTarget(
    target === undefined ? undefined : resolveItemFolder(target),
  );
  if (active === undefined || active.session.snapshot.files.length === 0) {
    return;
  }
  active.session.applySync({
    mode: 'standalone',
    documentTitle: active.session.config.documentTitle,
    documentPreamble: '',
    taskTemplateId: 'none',
    taskCustomText: '',
    scrubReplacements: null,
    customRoot: '',
    totalSizeAck: false,
    files: [],
    outputFormat: null,
    activePresetName: '',
    activePresetScope: null,
    activePresetFilePath: null,
  });
  ContextBuilderPanel.syncOpenPanel(active.folder, active.session.isMultiRoot);
}

export async function openPresetYamlCommand(
  target?: PresetCommandTarget,
): Promise<void> {
  const uri = resolvePresetUri(target);
  if (uri === undefined) {
    void vscode.window.showErrorMessage(
      'Only file-backed *.ctx.yaml presets can be opened in the editor.',
    );
    return;
  }
  await vscode.window.showTextDocument(uri);
}

export async function openSnapshotFileCommand(
  target?: PresetCommandTarget,
): Promise<void> {
  if (target instanceof vscode.Uri) {
    await vscode.window.showTextDocument(target);
    return;
  }
  if (target === undefined) {
    return;
  }
  if (target.uri !== undefined) {
    await vscode.window.showTextDocument(target.uri);
    return;
  }
  const folder = resolveItemFolder(target);
  if (folder !== undefined && target.workspaceRelPath !== undefined) {
    await vscode.window.showTextDocument(
      workspaceUriForRelPath(folder, target.workspaceRelPath),
    );
  }
}

export async function openActiveFileCommand(
  target?: PresetCommandItem,
): Promise<void> {
  const active = resolveActiveBuilderTarget();
  const workspaceRelPath = target?.workspaceRelPath;
  if (workspaceRelPath !== undefined && active?.session.isMultiRoot === true) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const resolved = new CompositeWorkspaceAccess(
      mountWorkspaceFolders(folders),
    ).resolveCompositePath(workspaceRelPath);
    if (resolved !== undefined) {
      await vscode.window.showTextDocument(resolved.uri, { preview: true });
      return;
    }
  }
  const fromPanel =
    workspaceRelPath === undefined
      ? undefined
      : ContextBuilderPanel.resolveOpenUri(workspaceRelPath);
  if (fromPanel !== undefined && ContextBuilderPanel.isUnifiedOpen()) {
    await vscode.window.showTextDocument(fromPanel, { preview: true });
    return;
  }
  const folder = target === undefined ? undefined : resolveItemFolder(target);
  if (folder === undefined || target?.workspaceRelPath === undefined) {
    return;
  }
  await vscode.window.showTextDocument(
    workspaceUriForRelPath(folder, target.workspaceRelPath),
    { preview: true },
  );
}

function applyPresetToSession(
  session: BuilderSession,
  preset: ContextPreset,
): void {
  const isSplit = preset.mode === 'split' && (preset.parts?.length ?? 0) > 0;
  const sourceFiles = isSplit
    ? (preset.parts ?? []).flatMap((part) => part.files)
    : preset.files;
  const seen = new Set<string>();
  const files: SessionSyncFile[] = [];
  for (const entry of sourceFiles) {
    if (seen.has(entry.workspaceRelPath)) {
      continue;
    }
    seen.add(entry.workspaceRelPath);
    files.push(toSessionSyncFile(entry));
  }

  let parts: SessionSyncPart[] | undefined;
  if (isSplit) {
    const assigned = new Set<string>();
    parts = (preset.parts ?? []).map((part) => {
      const filePaths: string[] = [];
      for (const entry of part.files) {
        if (assigned.has(entry.workspaceRelPath)) {
          continue;
        }
        assigned.add(entry.workspaceRelPath);
        filePaths.push(entry.workspaceRelPath);
      }
      return {
        id: part.id,
        title: part.title,
        ...(part.preamble !== undefined && part.preamble.trim() !== ''
          ? { preamble: part.preamble }
          : {}),
        ...(part.pinned === true ? { pinned: true } : {}),
        filePaths,
      };
    });
  }

  const normalizedRoot = toWorkspaceRelative(preset.customRoot) ?? '';
  const rootNode =
    normalizedRoot === ''
      ? undefined
      : findWorkspaceNode(session.tree, normalizedRoot);
  const resolvedRoot =
    rootNode !== undefined && rootNode.kind === 'directory'
      ? normalizedRoot
      : '';

  const synced: SessionSyncPayload = {
    mode: isSplit ? 'split' : 'standalone',
    documentTitle: preset.documentTitle,
    documentPreamble: preset.documentPreamble ?? '',
    taskTemplateId: preset.taskTemplateId ?? 'none',
    taskCustomText: preset.taskCustomText ?? '',
    scrubReplacements: preset.scrubReplacements
      ? { ...preset.scrubReplacements }
      : null,
    customRoot: resolvedRoot,
    totalSizeAck: false,
    files,
    ...(parts !== undefined ? { parts } : {}),
    ...(preset.targetPartMaxKB !== undefined
      ? { targetPartMaxKB: preset.targetPartMaxKB }
      : {}),
    outputFormat: preset.outputFormat ?? null,
    activePresetName: preset.name,
    activePresetScope: preset.scope,
    activePresetFilePath:
      preset.scope === 'shared' ? (preset.filePath ?? null) : null,
  };
  session.applySync(synced);
}

function toSessionSyncFile(entry: SavedPresetFile): SessionSyncFile {
  const file: SessionSyncFile = {
    workspaceRelPath: entry.workspaceRelPath,
    mode: entry.mode,
    sizeWarningAck: false,
    gitignoreAck: false,
  };
  if (entry.sensitive !== undefined) {
    file.sensitive = entry.sensitive;
  }
  if (entry.description !== undefined) {
    file.description = entry.description;
  }
  if (entry.prependedFileText !== undefined) {
    file.prependedFileText = entry.prependedFileText;
  }
  if (entry.ranges !== undefined) {
    file.ranges = entry.ranges.map((range) => ({
      spec: range.spec,
      ...(range.prependedText !== undefined
        ? { prependedText: range.prependedText }
        : {}),
      ...(range.anchor !== undefined ? { anchor: { ...range.anchor } } : {}),
    }));
  }
  return file;
}

function sessionScrubber(
  session: BuilderSession,
  override: Readonly<Record<string, string>> | undefined,
): CompiledScrubber | undefined {
  return compileScrubber(
    effectiveScrubReplacements(override, session.config.scrubReplacements),
  );
}

function sessionScrubField(
  session: BuilderSession,
  override: Readonly<Record<string, string>> | undefined,
): { scrubber?: CompiledScrubber } {
  const scrubber = sessionScrubber(session, override);
  return scrubber === undefined ? {} : { scrubber };
}

export async function pickSplitPartToCopy(
  folder: vscode.WorkspaceFolder,
  splitResult: SplitBundleResult,
  requestedPartId: string | undefined,
  snapshotsDir: string,
  workspaceLabel = folder.name,
): Promise<SplitBundlePartResult | undefined> {
  if (requestedPartId !== undefined) {
    const matched = splitResult.parts.find(
      (part) => part.id === requestedPartId,
    );
    if (matched === undefined) {
      void vscode.window.showErrorMessage(
        `Part "${requestedPartId}" was not found in "${splitResult.parentTitle}".`,
      );
    }
    return matched;
  }
  if (splitResult.parts.length === 1) {
    return splitResult.parts[0];
  }
  if (splitResult.parts.length === 0) {
    void vscode.window.showErrorMessage(
      formatFailureMessage(splitResult.errors, splitResult.copyBlockers),
    );
    return undefined;
  }

  type PartPickItem =
    | (vscode.QuickPickItem & { kindType: 'part'; part: SplitBundlePartResult })
    | (vscode.QuickPickItem & { kindType: 'exportAll' });
  const items: PartPickItem[] = splitResult.parts.map((part) => ({
    kindType: 'part',
    part,
    label: `Part ${part.partIndex}: ${part.title}`,
    description: part.ok
      ? `${part.fileCount} files · ${formatByteSize(part.totalDocBytes)} · ~${formatTokenEstimate(part.estimatedTokens)} est. tokens`
      : 'Has errors or blockers',
  }));
  items.push({
    kindType: 'exportAll',
    label: `Export All ${splitResult.parts.length} Parts to Folder...`,
    description: 'Write every split part as a separate file',
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: `Split Preset: ${splitResult.parentTitle}`,
    placeHolder: 'Choose a split part to copy to the clipboard',
  });
  if (picked === undefined) {
    return undefined;
  }
  if (picked.kindType === 'exportAll') {
    const exported = await batchExportSplitBundle(folder, splitResult, {
      snapshotsDir,
      workspaceLabel,
    });
    if (!exported.cancelled) {
      void vscode.window.showInformationMessage(
        `Exported ${splitResult.parts.length} part(s) + index.`,
      );
    }
    return undefined;
  }
  return picked.part;
}

async function resolvePresetTarget(
  context: vscode.ExtensionContext,
  target: PresetCommandTarget,
  quickPickTitle: string,
): Promise<ResolvedPresetTarget | undefined> {
  if (target instanceof vscode.Uri) {
    return readPresetFromUri(target);
  }
  if (target !== undefined) {
    if (target.preset !== undefined) {
      const folder = resolveItemFolder(target);
      const partId = target.partId ?? target.part?.id;
      if (folder !== undefined) {
        return {
          folder,
          preset: target.preset,
          ...(partId !== undefined ? { partId } : {}),
        };
      }
    }
    if (target.uri !== undefined) {
      return readPresetFromUri(target.uri);
    }
  }

  const folder = await pickWorkspaceFolder(
    'Open a workspace folder before using Code Context Builder.',
  );
  if (folder === undefined) {
    return undefined;
  }
  const session = ensureFolderSession(context, folder);
  const loaded = await session.presetStore.load();
  if (loaded.presets.length === 0) {
    void vscode.window.showInformationMessage(
      `No presets found in "${folder.name}".`,
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    loaded.presets.map((preset) => ({
      label: preset.name,
      description:
        preset.mode === 'split'
          ? `${preset.scope} · split (${preset.parts?.length ?? 0} parts)`
          : `${preset.scope} · ${preset.files.length} files`,
      preset,
    })),
    { title: quickPickTitle, placeHolder: 'Select a preset' },
  );
  if (picked === undefined) {
    return undefined;
  }
  return { folder, preset: picked.preset };
}

async function readPresetFromUri(
  uri: vscode.Uri,
): Promise<ResolvedPresetTarget | undefined> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder === undefined) {
    void vscode.window.showErrorMessage(
      'That preset file is not inside an open workspace folder.',
    );
    return undefined;
  }
  const relPath = workspacePathFromUri(folder, uri);
  if (relPath === undefined || relPath === '') {
    void vscode.window.showErrorMessage(
      'Could not resolve preset path inside the workspace folder.',
    );
    return undefined;
  }
  let rawText: string;
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    rawText = Buffer.from(bytes).toString('utf8');
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : 'Could not read preset file.',
    );
    return undefined;
  }
  const parsed = parseYamlPreset(rawText, {
    scope: 'shared',
    filePath: relPath,
    fallbackName: presetNameFromFilePath(relPath),
  });
  if (parsed.preset === undefined) {
    void vscode.window.showErrorMessage(
      `Could not parse preset YAML in ${relPath}.`,
    );
    return undefined;
  }
  if (parsed.malformed) {
    void vscode.window.showWarningMessage(
      `Some entries in ${relPath} were malformed and skipped.`,
    );
  }
  return { folder, preset: parsed.preset };
}

function resolvePresetUri(target: PresetCommandTarget): vscode.Uri | undefined {
  if (target instanceof vscode.Uri) {
    return target;
  }
  if (target === undefined) {
    return undefined;
  }
  if (target.uri !== undefined) {
    return target.uri;
  }
  const folder = resolveItemFolder(target);
  if (
    folder !== undefined &&
    target.preset?.scope === 'shared' &&
    target.preset.filePath !== undefined
  ) {
    return workspaceUriForRelPath(folder, target.preset.filePath);
  }
  return undefined;
}

function resolveItemFolder(
  item: PresetCommandItem,
): vscode.WorkspaceFolder | undefined {
  if (item.folder !== undefined) {
    return item.folder;
  }
  if (item.folderKey === undefined) {
    return undefined;
  }
  return (vscode.workspace.workspaceFolders ?? []).find(
    (folder) => workspaceFolderKey(folder.uri) === item.folderKey,
  );
}

async function resolveActiveTarget(
  context: vscode.ExtensionContext,
  explicitFolder?: vscode.WorkspaceFolder,
): Promise<ActiveBuilderTarget | undefined> {
  if (explicitFolder !== undefined) {
    return {
      folder: explicitFolder,
      session: ensureFolderSession(context, explicitFolder),
    };
  }
  const active = resolveActiveBuilderTarget();
  if (active !== undefined) {
    return active;
  }
  const choices = builderTargetsWithFiles();
  if (choices.length >= 2) {
    const picked = await vscode.window.showQuickPick(
      choices.map((choice) => ({
        label: choice.folder.name,
        description: `${choice.session.snapshot.files.length} files`,
        choice,
      })),
      {
        title: 'Code Context Builder',
        placeHolder: 'Select a workspace folder',
      },
    );
    return picked?.choice;
  }
  const folder = await pickWorkspaceFolder(
    'Open a workspace folder before using Code Context Builder.',
  );
  if (folder === undefined) {
    return undefined;
  }
  return { folder, session: ensureFolderSession(context, folder) };
}

async function resolveExistingActiveTarget(
  explicitFolder?: vscode.WorkspaceFolder,
): Promise<ActiveBuilderTarget | undefined> {
  if (explicitFolder !== undefined) {
    const active = resolveActiveBuilderTarget();
    if (
      active !== undefined &&
      workspaceFolderKey(active.folder.uri) ===
        workspaceFolderKey(explicitFolder.uri)
    ) {
      return active;
    }
    return builderTargetsWithFiles().find(
      (entry) =>
        workspaceFolderKey(entry.folder.uri) ===
        workspaceFolderKey(explicitFolder.uri),
    );
  }
  const active = resolveActiveBuilderTarget();
  if (active !== undefined) {
    return active;
  }
  const choices = builderTargetsWithFiles();
  if (choices.length === 1) {
    return choices[0];
  }
  if (choices.length >= 2) {
    const picked = await vscode.window.showQuickPick(
      choices.map((choice) => ({
        label: choice.folder.name,
        description: `${choice.session.snapshot.files.length} files`,
        choice,
      })),
      {
        title: 'Clear Active Context',
        placeHolder: 'Select a workspace folder to clear',
      },
    );
    return picked?.choice;
  }
  return undefined;
}

async function snapshotHostFolder(
  active: ActiveBuilderTarget,
): Promise<vscode.WorkspaceFolder | undefined> {
  if (!active.session.isMultiRoot) {
    return active.folder;
  }
  const mounted = mountWorkspaceFolders(
    vscode.workspace.workspaceFolders ?? [],
  );
  const paths = active.session.snapshot.files.map(
    (file) => file.workspaceRelPath,
  );
  return resolveSnapshotHostFolder(
    mounted,
    paths,
    'Select workspace folder to store crystallized multi-root snapshot',
  );
}

async function notifyCrystallized(
  firstUri: vscode.Uri | undefined,
  fileCount: number,
  totalBytes: number,
  splitPartCount?: number,
): Promise<void> {
  const label =
    splitPartCount !== undefined
      ? `Crystallized ${splitPartCount} snapshot part(s) + index`
      : fileCount === 1
        ? 'Crystallized snapshot'
        : `Crystallized ${fileCount} snapshot files`;
  if (firstUri === undefined) {
    void vscode.window.showInformationMessage(
      `${label} (${formatByteSize(totalBytes)}).`,
    );
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `${label} (${formatByteSize(totalBytes)}).`,
    'Open Snapshot',
  );
  if (choice === 'Open Snapshot') {
    await vscode.window.showTextDocument(firstUri);
  }
}

function formatFailureMessage(
  errors: readonly string[],
  blockers: readonly string[],
): string {
  const all = [...errors, ...blockers];
  return all.length > 0 ? all[0]! : 'Could not build context bundle.';
}
