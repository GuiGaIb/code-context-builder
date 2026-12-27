import * as vscode from 'vscode';
import { formatByteSize, formatTokenEstimate } from '@ccb/core/format';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';
import {
  builderTargetsWithFiles,
  resolveActiveBuilderTarget,
  type ActiveBuilderTarget,
} from './activeSession';
import { decideCopy } from './copyDecision';
import { recordEgress } from './egressLogger';
import { pickSplitPartToCopy } from './presetCommands';

const OPEN_BUILDER = 'Open Context Builder';

/** Re-read the active selection and copy a fresh bundle. Hard errors open Issues Only. */
export async function copyActiveContext(
  context: vscode.ExtensionContext,
): Promise<void> {
  const hasWorkspace = (vscode.workspace.workspaceFolders ?? []).length > 0;
  if (!hasWorkspace) {
    void vscode.window.showErrorMessage(
      decideCopy({ hasWorkspace: false, fileCount: 0 }).message,
    );
    return;
  }
  const active = await resolveCopyTarget();
  const fileCount = active?.session.snapshot.files.length ?? 0;
  if (active === undefined || fileCount === 0) {
    const choice = await vscode.window.showInformationMessage(
      decideCopy({ hasWorkspace: true, fileCount: 0 }).message,
      OPEN_BUILDER,
    );
    if (choice === OPEN_BUILDER) {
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
    const selectedPart = await pickSplitPartToCopy(
      active.folder,
      splitResult,
      undefined,
      active.session.config.snapshots.directory,
      active.session.isMultiRoot
        ? active.session.folderName
        : active.folder.name,
    );
    if (selectedPart === undefined) {
      return;
    }
    if (!selectedPart.ok || selectedPart.markdown === undefined) {
      const firstIssue =
        selectedPart.copyBlockers[0] ??
        selectedPart.errors[0] ??
        'Could not build split part.';
      void vscode.window.showWarningMessage(firstIssue);
      ContextBuilderPanel.revealIssues(
        context,
        active.folder,
        active.session.isMultiRoot,
      );
      return;
    }
    await vscode.env.clipboard.writeText(selectedPart.markdown);
    recordEgress({
      workspace: active.session.isMultiRoot
        ? active.session.folderName
        : active.folder.name,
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
      `Re-copied fresh "${selectedPart.title}" (${files}, ${formatByteSize(selectedPart.totalDocBytes)}, ~${formatTokenEstimate(selectedPart.estimatedTokens)} est. tokens)`,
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

  await vscode.env.clipboard.writeText(decision.markdown);
  recordEgress({
    workspace: active.session.isMultiRoot
      ? active.session.folderName
      : active.folder.name,
    action: 'clipboard',
    format: snapshot.outputFormat ?? active.session.config.outputFormat,
    files: decision.fileCount,
    bytes: decision.totalDocBytes,
    estimatedTokens: decision.estimatedTokens,
    content: decision.markdown,
    redactedMatchCount: result.redactedMatchCount,
  });
  const files =
    decision.fileCount === 1 ? '1 file' : `${decision.fileCount} files`;
  void vscode.window.showInformationMessage(
    `Re-copied fresh Code Context (${files}, ${formatByteSize(decision.totalDocBytes)}, ~${formatTokenEstimate(decision.estimatedTokens)} est. tokens)`,
  );
}

async function resolveCopyTarget(): Promise<ActiveBuilderTarget | undefined> {
  const active = resolveActiveBuilderTarget();
  if (active !== undefined) {
    return active;
  }
  const choices = builderTargetsWithFiles();
  if (choices.length < 2) {
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    choices.map((choice) => ({
      label: choice.folder.name,
      description: `${choice.session.snapshot.files.length} files`,
      choice,
    })),
    {
      title: 'Copy Code Context',
      placeHolder: 'Which workspace folder should be copied?',
    },
  );
  return picked?.choice;
}
