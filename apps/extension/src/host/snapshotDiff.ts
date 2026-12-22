import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import { scanSnapshotsDirectory } from '../sidebar/PresetsTreeProvider';
import type { SnapshotDiskEntry } from '../sidebar/sidebarModels';
import { resolveActiveBuilderTarget } from './activeSession';
import {
  ensureFolderSession,
  type PresetCommandTarget,
} from './presetCommands';
import type { BuilderSession } from '@ccb/node-core/BuilderSession';
import {
  SNAPSHOT_DIFF_SCHEME,
  combineActiveSplitBundle,
  combineSplitSnapshotParts,
  flattenComparableSnapshots,
  formatSnapshotDiffTitle,
  type SnapshotPartContent,
} from './snapshotDiffModel';
import {
  workspaceFolderKey,
  workspacePathFromUri,
  workspaceUriForRelPath,
} from './vscodeWorkspaceFs';

const MAX_DIFF_DOCUMENTS = 24;

export class SnapshotDiffContentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly documents = new Map<string, string>();
  private counter = 0;

  registerDocument(fileName: string, content: string): vscode.Uri {
    this.counter += 1;
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '-');
    const uri = vscode.Uri.parse(
      `${SNAPSHOT_DIFF_SCHEME}:/${this.counter}/${safeName}`,
    );
    this.documents.set(uri.toString(), content);
    if (this.documents.size > MAX_DIFF_DOCUMENTS) {
      const oldest = this.documents.keys().next().value;
      if (oldest !== undefined) {
        this.documents.delete(oldest);
      }
    }
    this.emitter.fire(uri);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.documents.get(uri.toString()) ?? '';
  }

  dispose(): void {
    this.documents.clear();
    this.emitter.dispose();
  }
}

export async function compareSnapshotCommand(
  context: vscode.ExtensionContext,
  provider: SnapshotDiffContentProvider,
  target?: PresetCommandTarget,
): Promise<void> {
  const resolved = await resolveLeftSnapshot(context, target);
  if (resolved === undefined) {
    return;
  }
  const { folder, left } = resolved;
  const folderSession = ensureFolderSession(context, folder);
  const activeTarget = resolveActiveBuilderTarget();
  const activeSession =
    activeTarget !== undefined && activeTarget.session.snapshot.files.length > 0
      ? activeTarget.session
      : folderSession;
  const snapshots = await scanSnapshotsDirectory(
    folder,
    folderSession.config.snapshots.directory,
  );
  const otherSnapshots = flattenComparableSnapshots(
    snapshots,
    left.workspaceRelPath,
  );

  type ComparePickItem =
    | (vscode.QuickPickItem & { targetKind: 'active' })
    | (vscode.QuickPickItem & {
        targetKind: 'snapshot';
        entry: SnapshotDiskEntry;
      });

  const items: ComparePickItem[] = [
    {
      targetKind: 'active',
      label: '$(files) Current Active Context',
      description: `${activeSession.snapshot.files.length} file(s) currently selected in ${activeSession.folderName}`,
    },
    ...otherSnapshots.map((entry) => ({
      targetKind: 'snapshot' as const,
      entry,
      label:
        entry.kind === 'folder'
          ? `$(archive) ${entry.name}/`
          : `$(file) ${entry.name}`,
      description:
        entry.kind === 'folder'
          ? `Split snapshot (${entry.children?.length ?? 0} files)`
          : entry.workspaceRelPath,
    })),
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: `Compare Snapshot: ${left.name}`,
    placeHolder: 'Choose what to compare against this snapshot',
  });
  if (picked === undefined) {
    return;
  }

  const leftUri = await materializeSnapshotEntryUri(folder, provider, left);
  if (leftUri === undefined) {
    return;
  }

  if (picked.targetKind === 'active') {
    const activeBuilt = await materializeActiveContextUri(
      activeSession,
      provider,
    );
    if (activeBuilt === undefined) {
      return;
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      leftUri,
      activeBuilt.uri,
      formatSnapshotDiffTitle(left.name, 'Active Context'),
    );
    return;
  }

  const rightUri = await materializeSnapshotEntryUri(
    folder,
    provider,
    picked.entry,
  );
  if (rightUri === undefined) {
    return;
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    leftUri,
    rightUri,
    formatSnapshotDiffTitle(left.name, picked.entry.name),
  );
}

async function resolveLeftSnapshot(
  context: vscode.ExtensionContext,
  target: PresetCommandTarget,
): Promise<
  { folder: vscode.WorkspaceFolder; left: SnapshotDiskEntry } | undefined
> {
  if (target instanceof vscode.Uri) {
    const folder = vscode.workspace.getWorkspaceFolder(target);
    if (folder === undefined) {
      return undefined;
    }
    const session = ensureFolderSession(context, folder);
    const snapshots = await scanSnapshotsDirectory(
      folder,
      session.config.snapshots.directory,
    );
    const matched = findEntryByUri(folder, snapshots, target);
    if (matched !== undefined) {
      return { folder, left: matched };
    }
    const relPath = workspacePathFromUri(folder, target);
    if (relPath === undefined || relPath === '') {
      void vscode.window.showErrorMessage(
        'That snapshot is outside the workspace folder.',
      );
      return undefined;
    }
    const name = target.path.split('/').pop() ?? 'snapshot';
    return { folder, left: { kind: 'file', name, workspaceRelPath: relPath } };
  }

  if (target !== undefined && target.workspaceRelPath !== undefined) {
    const folder = resolveTargetFolder(target);
    if (folder === undefined) {
      return undefined;
    }
    const session = ensureFolderSession(context, folder);
    const snapshots = await scanSnapshotsDirectory(
      folder,
      session.config.snapshots.directory,
    );
    const matched = findEntryByPath(snapshots, target.workspaceRelPath);
    if (matched !== undefined) {
      return { folder, left: matched };
    }
    const name =
      target.workspaceRelPath.split('/').pop() ?? target.workspaceRelPath;
    return {
      folder,
      left: { kind: 'file', name, workspaceRelPath: target.workspaceRelPath },
    };
  }

  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showErrorMessage(
      'Open a workspace folder before comparing snapshots.',
    );
    return undefined;
  }
  const folder =
    folders.length === 1
      ? folders[0]!
      : await vscode.window.showWorkspaceFolderPick();
  if (folder === undefined) {
    return undefined;
  }
  const session = ensureFolderSession(context, folder);
  const snapshots = await scanSnapshotsDirectory(
    folder,
    session.config.snapshots.directory,
  );
  if (snapshots.length === 0) {
    void vscode.window.showInformationMessage(
      `No crystallized snapshots found in "${folder.name}".`,
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    flattenComparableSnapshots(snapshots).map((entry) => ({
      label: entry.kind === 'folder' ? `${entry.name}/` : entry.name,
      description: entry.workspaceRelPath,
      entry,
    })),
    { title: 'Select Snapshot to Compare', placeHolder: 'Choose a snapshot' },
  );
  if (picked === undefined) {
    return undefined;
  }
  return { folder, left: picked.entry };
}

function findEntryByUri(
  folder: vscode.WorkspaceFolder,
  entries: readonly SnapshotDiskEntry[],
  uri: vscode.Uri,
): SnapshotDiskEntry | undefined {
  for (const entry of entries) {
    if (
      workspaceUriForRelPath(folder, entry.workspaceRelPath).toString() ===
      uri.toString()
    ) {
      return entry;
    }
    if (entry.children !== undefined) {
      const child = findEntryByUri(folder, entry.children, uri);
      if (child !== undefined) {
        return child;
      }
    }
  }
  return undefined;
}

function findEntryByPath(
  entries: readonly SnapshotDiskEntry[],
  workspaceRelPath: string,
): SnapshotDiskEntry | undefined {
  for (const entry of entries) {
    if (entry.workspaceRelPath === workspaceRelPath) {
      return entry;
    }
    if (entry.children !== undefined) {
      const child = findEntryByPath(entry.children, workspaceRelPath);
      if (child !== undefined) {
        return child;
      }
    }
  }
  return undefined;
}

function resolveTargetFolder(
  target: Exclude<PresetCommandTarget, vscode.Uri | undefined>,
): vscode.WorkspaceFolder | undefined {
  if (target.folder !== undefined) {
    return target.folder;
  }
  if (target.folderKey === undefined) {
    return undefined;
  }
  return (vscode.workspace.workspaceFolders ?? []).find(
    (folder) => workspaceFolderKey(folder.uri) === target.folderKey,
  );
}

async function materializeSnapshotEntryUri(
  folder: vscode.WorkspaceFolder,
  provider: SnapshotDiffContentProvider,
  entry: SnapshotDiskEntry,
): Promise<vscode.Uri | undefined> {
  if (entry.kind === 'file') {
    return workspaceUriForRelPath(folder, entry.workspaceRelPath);
  }
  const children = entry.children ?? [];
  if (children.length === 0) {
    void vscode.window.showWarningMessage(
      `Snapshot folder "${entry.name}" contains no readable files.`,
    );
    return undefined;
  }
  const parts: SnapshotPartContent[] = [];
  for (const child of children) {
    try {
      const bytes = await vscode.workspace.fs.readFile(
        workspaceUriForRelPath(folder, child.workspaceRelPath),
      );
      parts.push({
        name: child.name,
        content: Buffer.from(bytes).toString('utf8'),
      });
    } catch {
      // Skip unreadable parts while preserving remaining files.
    }
  }
  const combined = combineSplitSnapshotParts(parts);
  const ext = children.some((child) =>
    child.name.toLowerCase().endsWith('.xml'),
  )
    ? 'xml'
    : 'md';
  return provider.registerDocument(`${entry.name}.${ext}`, combined);
}

async function materializeActiveContextUri(
  session: BuilderSession,
  provider: SnapshotDiffContentProvider,
): Promise<{ uri: vscode.Uri } | undefined> {
  if (session.snapshot.files.length === 0) {
    void vscode.window.showInformationMessage(
      'No files are currently checked in Code Context Builder.',
    );
    return undefined;
  }
  try {
    await session.refreshClosedTree();
  } catch {
    // Best-effort refresh before diffing.
  }
  const format = session.snapshot.outputFormat ?? session.config.outputFormat;
  const ext = format === 'xml' ? 'xml' : 'md';
  if (
    session.snapshot.mode === 'split' &&
    (session.snapshot.parts?.length ?? 0) > 0
  ) {
    const split = await session.bundleActiveSplit();
    if (!split.ok) {
      const detail =
        split.copyBlockers[0] ??
        split.errors[0] ??
        'Could not build active split context.';
      void vscode.window.showWarningMessage(detail);
      return undefined;
    }
    return {
      uri: provider.registerDocument(
        `active-context.${ext}`,
        combineActiveSplitBundle(split),
      ),
    };
  }
  const active = await session.bundleActive();
  if (!active.ok || active.markdown === undefined) {
    const detail =
      active.copyBlockers[0] ??
      active.errors[0] ??
      'Could not build active context.';
    void vscode.window.showWarningMessage(detail);
    return undefined;
  }
  return {
    uri: provider.registerDocument(`active-context.${ext}`, active.markdown),
  };
}
