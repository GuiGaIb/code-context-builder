import * as vscode from 'vscode';
import { DEFAULT_SNAPSHOTS_DIRECTORY } from '@ccb/core/config';
import {
  batchExportIndexFileName,
  batchExportPartFileName,
  splitSnapshotIndexFileName,
  splitSnapshotPartFileName,
  stampSnapshotContent,
  uniqueSplitSnapshotFolderRelPath,
  uniqueStandaloneSnapshotRelPath,
  type SnapshotMetadata,
} from '@ccb/core/snapshotFormat';
import {
  renderIndexForSplitBundle,
  type SplitBundleResult,
} from '@ccb/node-core/splitBundler';
import type { OutputFormat } from '@ccb/core/types';
import { scrubLabel, type CompiledScrubber } from '@ccb/core/nameScrubber';
import type { CompiledRedactor } from '@ccb/core/secretRedactor';
import { estimateTokens } from '@ccb/core/tokenEstimator';
import { recordEgress } from './egressLogger';
import { readHeadCommitInfo } from './gitIntegration';
import { joinWorkspaceRelPath } from './vscodeWorkspaceFs';

const encoder = new TextEncoder();

export interface CrystallizeStandaloneInput {
  kind: 'standalone';
  content: string;
  format: OutputFormat;
  title: string;
  presetName?: string;
  snapshotsDir?: string;
  now?: Date;
  /** Applied to the snapshot filename and metadata header when client/name scrubbing is active. */
  scrubber?: CompiledScrubber;
  /** Secret matches already applied to `content`. Omitted counts as zero. */
  redactedMatchCount?: number;
  /** Override workspace label recorded in the egress audit log (e.g. "All Workspaces (2)"). Defaults to folder.name. */
  workspaceLabel?: string;
}

export interface CrystallizeSplitInput {
  kind: 'split';
  bundle: SplitBundleResult;
  presetName?: string;
  snapshotsDir?: string;
  now?: Date;
  /** Applied to the snapshot folder, part filenames, and metadata header when scrubbing is active. */
  scrubber?: CompiledScrubber;
  /** Applied to regenerated `00-index` prose before scrubbing. */
  redactor?: CompiledRedactor;
  /** Override workspace label recorded in the egress audit log (e.g. "All Workspaces (2)"). Defaults to folder.name. */
  workspaceLabel?: string;
}

export type CrystallizeInput =
  | CrystallizeStandaloneInput
  | CrystallizeSplitInput;

export interface WrittenExportFile {
  uri: vscode.Uri;
  fileName: string;
  bytes: number;
  estimatedTokens: number;
}

export interface CrystallizeResult {
  writtenFiles: WrittenExportFile[];
  metadata: SnapshotMetadata;
}

export interface BatchExportResult {
  cancelled: boolean;
  targetDirectory?: vscode.Uri;
  writtenFiles: WrittenExportFile[];
}

export async function crystallizeSnapshot(
  folder: vscode.WorkspaceFolder,
  input: CrystallizeInput,
): Promise<CrystallizeResult> {
  const now = input.now ?? new Date();
  const git = await readHeadCommitInfo(folder);
  const scrubber = input.scrubber;
  const presetName =
    input.presetName === undefined
      ? undefined
      : scrubLabel(scrubber, input.presetName);
  const title = scrubLabel(
    scrubber,
    input.kind === 'standalone' ? input.title : input.bundle.parentTitle,
  );
  const metadata: SnapshotMetadata = {
    preset: presetName,
    title,
    gitRef: git.ref === undefined ? undefined : scrubLabel(scrubber, git.ref),
    gitSha: git.shortSha ?? git.sha,
    createdAt: now.toISOString(),
  };

  const snapshotsDir = input.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIRECTORY;

  const exists = (relPath: string): Promise<boolean> =>
    uriExists(joinWorkspaceRelPath(folder.uri, relPath));

  if (input.kind === 'standalone') {
    const relPath = await uniqueStandaloneSnapshotRelPath(
      snapshotsDir,
      presetName?.trim() || title,
      input.format,
      now,
      exists,
    );
    const targetUri = joinWorkspaceRelPath(folder.uri, relPath);
    const parentUri = vscode.Uri.joinPath(targetUri, '..');
    await vscode.workspace.fs.createDirectory(parentUri);
    const stamped = stampSnapshotContent(input.content, input.format, metadata);
    const bytes = encoder.encode(stamped);
    const tokens = estimateTokens(stamped);
    await vscode.workspace.fs.writeFile(targetUri, bytes);
    recordEgress({
      workspace: input.workspaceLabel ?? folder.name,
      action: 'snapshot',
      format: input.format,
      files: 1,
      bytes: bytes.byteLength,
      estimatedTokens: tokens,
      content: stamped,
      redactedMatchCount: input.redactedMatchCount ?? 0,
    });
    return {
      metadata,
      writtenFiles: [
        {
          uri: targetUri,
          fileName: relPath.split('/').pop() ?? relPath,
          bytes: bytes.byteLength,
          estimatedTokens: tokens,
        },
      ],
    };
  }

  const folderRelPath = await uniqueSplitSnapshotFolderRelPath(
    snapshotsDir,
    presetName?.trim() || title,
    now,
    exists,
  );
  const folderUri = joinWorkspaceRelPath(folder.uri, folderRelPath);
  await vscode.workspace.fs.createDirectory(folderUri);

  const writtenFiles: WrittenExportFile[] = [];
  const writtenText: string[] = [];
  let indexRedactedMatchCount = 0;
  const okParts = input.bundle.parts.filter(
    (part) => part.ok && part.markdown !== undefined,
  );

  if (okParts.length > 0) {
    const indexFileName = splitSnapshotIndexFileName(input.bundle.outputFormat);
    const indexRendered = renderIndexForSplitBundle(
      {
        ...input.bundle,
        parts: okParts.map((part) => ({
          ...part,
          suggestedFileName: splitSnapshotPartFileName(
            part.partIndex,
            scrubLabel(scrubber, part.id),
            input.bundle.outputFormat,
          ),
        })),
      },
      (partIndex, partId) =>
        splitSnapshotPartFileName(partIndex, partId, input.bundle.outputFormat),
      scrubber,
      input.redactor,
    );
    indexRedactedMatchCount = indexRendered.redactedMatchCount ?? 0;
    const indexUri = vscode.Uri.joinPath(folderUri, indexFileName);
    const stampedIndex = stampSnapshotContent(
      indexRendered.content,
      input.bundle.outputFormat,
      metadata,
    );
    const indexBytes = encoder.encode(stampedIndex);
    await vscode.workspace.fs.writeFile(indexUri, indexBytes);
    writtenText.push(stampedIndex);
    writtenFiles.push({
      uri: indexUri,
      fileName: indexFileName,
      bytes: indexBytes.byteLength,
      estimatedTokens: estimateTokens(stampedIndex),
    });
  }

  for (const part of okParts) {
    const fileName = splitSnapshotPartFileName(
      part.partIndex,
      scrubLabel(scrubber, part.id),
      input.bundle.outputFormat,
    );
    const fileUri = vscode.Uri.joinPath(folderUri, fileName);
    const stamped = stampSnapshotContent(
      part.markdown!,
      input.bundle.outputFormat,
      metadata,
    );
    const bytes = encoder.encode(stamped);
    await vscode.workspace.fs.writeFile(fileUri, bytes);
    writtenText.push(stamped);
    writtenFiles.push({
      uri: fileUri,
      fileName,
      bytes: bytes.byteLength,
      estimatedTokens: estimateTokens(stamped),
    });
  }

  const totalBytes = writtenFiles.reduce((sum, file) => sum + file.bytes, 0);
  recordEgress({
    workspace: input.workspaceLabel ?? folder.name,
    action: 'snapshot',
    format: input.bundle.outputFormat,
    files: input.bundle.totalFileCount,
    bytes: totalBytes,
    estimatedTokens: writtenFiles.reduce(
      (sum, file) => sum + file.estimatedTokens,
      0,
    ),
    content: writtenText.join('\n'),
    redactedMatchCount:
      input.bundle.totalRedactedMatchCount + indexRedactedMatchCount,
  });

  return { metadata, writtenFiles };
}

export async function batchExportSplitBundle(
  folder: vscode.WorkspaceFolder,
  bundle: SplitBundleResult,
  options: {
    defaultDirectoryUri?: vscode.Uri;
    snapshotsDir?: string;
    scrubber?: CompiledScrubber;
    redactor?: CompiledRedactor;
    /** Override workspace label recorded in the egress audit log (e.g. "All Workspaces (2)"). Defaults to folder.name. */
    workspaceLabel?: string;
  } = {},
): Promise<BatchExportResult> {
  const defaultUri =
    options.defaultDirectoryUri ??
    joinWorkspaceRelPath(
      folder.uri,
      options.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIRECTORY,
    );

  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri,
    openLabel: 'Export All Parts Here',
    title: 'Select Destination Folder for Split Context Parts',
  });
  const targetDir = picked?.[0];
  if (targetDir === undefined) {
    return { cancelled: true, writtenFiles: [] };
  }

  await vscode.workspace.fs.createDirectory(targetDir);

  const okParts = bundle.parts.filter(
    (part) => part.ok && part.markdown !== undefined,
  );
  const planned: { fileName: string; uri: vscode.Uri; content: string }[] = [];

  if (okParts.length > 0) {
    const indexFileName =
      bundle.indexSuggestedFileName ||
      batchExportIndexFileName(bundle.parentTitle, bundle.outputFormat);
    const indexContent =
      bundle.indexContent ??
      renderIndexForSplitBundle(
        { ...bundle, parts: okParts },
        (partIndex, partId) => {
          const matched = okParts.find((part) => part.partIndex === partIndex);
          return (
            matched?.suggestedFileName ||
            batchExportPartFileName(
              bundle.parentTitle,
              partIndex,
              partId,
              bundle.outputFormat,
            )
          );
        },
        options.scrubber,
        options.redactor,
      ).content;
    planned.push({
      fileName: indexFileName,
      uri: vscode.Uri.joinPath(targetDir, indexFileName),
      content: indexContent,
    });
  }

  for (const part of okParts) {
    const fileName =
      part.suggestedFileName ||
      batchExportPartFileName(
        bundle.parentTitle,
        part.partIndex,
        part.id,
        bundle.outputFormat,
      );
    planned.push({
      fileName,
      uri: vscode.Uri.joinPath(targetDir, fileName),
      content: part.markdown ?? '',
    });
  }

  const collisions: string[] = [];
  for (const entry of planned) {
    if (await uriExists(entry.uri)) {
      collisions.push(entry.fileName);
    }
  }

  if (collisions.length > 0) {
    const answer = await vscode.window.showWarningMessage(
      `Overwrite ${collisions.length} existing file(s) in ${targetDir.fsPath}? (${collisions.slice(0, 3).join(', ')})`,
      { modal: true },
      'Overwrite',
    );
    if (answer !== 'Overwrite') {
      return { cancelled: true, targetDirectory: targetDir, writtenFiles: [] };
    }
  }

  const writtenFiles: WrittenExportFile[] = [];
  const writtenText: string[] = [];
  for (const entry of planned) {
    const bytes = encoder.encode(entry.content);
    await vscode.workspace.fs.writeFile(entry.uri, bytes);
    writtenText.push(entry.content);
    writtenFiles.push({
      uri: entry.uri,
      fileName: entry.fileName,
      bytes: bytes.byteLength,
      estimatedTokens: estimateTokens(entry.content),
    });
  }

  const totalBytes = writtenFiles.reduce((sum, file) => sum + file.bytes, 0);
  recordEgress({
    workspace: options.workspaceLabel ?? folder.name,
    action: 'batch-export',
    format: bundle.outputFormat,
    files: bundle.totalFileCount,
    bytes: totalBytes,
    estimatedTokens: writtenFiles.reduce(
      (sum, file) => sum + file.estimatedTokens,
      0,
    ),
    content: writtenText.join('\n'),
    redactedMatchCount: bundle.totalRedactedMatchCount,
  });

  return {
    cancelled: false,
    targetDirectory: targetDir,
    writtenFiles,
  };
}

async function uriExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
