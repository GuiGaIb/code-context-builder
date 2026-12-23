import { formatStatusTokenEstimate } from '@ccb/core/format';
import { KB_MULTI_ROOT_MESSAGE } from '@ccb/core/knowledgeBase';
import {
  comparePathSegments,
  fileBasename,
  fileDirname,
} from '@ccb/core/paths';
import type {
  ActiveSessionSnapshot,
  ContextPreset,
  KbEntryStatus,
  KnowledgeBaseSummary,
  PresetPart,
  SessionSyncFile,
} from '@ccb/core/protocol';

export interface ActiveContextModelInput {
  hasWorkspace: boolean;
  folderKey?: string;
  folderName?: string;
  snapshot?: ActiveSessionSnapshot;
}

export interface ActiveEmptyNode {
  id: string;
  kind: 'empty';
  label: string;
  description?: string;
  tooltip: string;
  contextValue: 'active.empty';
  commandId?: string;
}

export interface ActiveFileNode {
  id: string;
  kind: 'file';
  folderKey: string;
  workspaceRelPath: string;
  label: string;
  description: string;
  tooltip: string;
  modeBadge: string;
  iconId:
    | 'file'
    | 'list-selection'
    | 'diff'
    | 'note'
    | 'shield'
    | 'symbol-structure';
  contextValue: 'active.file';
}

export interface ActivePartNode {
  id: string;
  kind: 'part';
  folderKey: string;
  partId: string;
  partIndex: number;
  label: string;
  description: string;
  tooltip: string;
  children: ActiveFileNode[];
  contextValue: 'active.part';
}

export type ActiveTreeNode = ActiveEmptyNode | ActivePartNode | ActiveFileNode;

export interface ActiveContextViewModel {
  description?: string;
  nodes: ActiveTreeNode[];
}

export interface SnapshotDiskEntry {
  kind: 'file' | 'folder';
  name: string;
  workspaceRelPath: string;
  children?: SnapshotDiskEntry[];
}

export interface PresetsFolderInput {
  folderKey: string;
  folderName: string;
  presets: readonly ContextPreset[];
  snapshots: readonly SnapshotDiskEntry[];
  hasLegacyJson: boolean;
  hasLegacyCodeContextDir?: boolean;
  presetsMalformed?: boolean;
}

export interface WorkspaceFolderNode {
  id: string;
  kind: 'workspace-folder';
  folderKey: string;
  label: string;
  description?: string;
  contextValue: 'workspace.folder';
  children: PresetsTreeNode[];
}

export interface LegacyMigrationNode {
  id: string;
  kind: 'legacy-migration';
  folderKey: string;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'legacy.migration';
}

export interface LegacyCcbDirMigrationNode {
  id: string;
  kind: 'legacy-ccb-dir-migration';
  folderKey: string;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'legacy-ccb-dir-migration';
}

export interface PresetsSectionNode {
  id: string;
  kind: 'section';
  sectionKind: 'shared' | 'local' | 'snapshots';
  folderKey: string;
  label: string;
  description: string;
  contextValue: 'presets.section';
  defaultExpanded: boolean;
  children: PresetsTreeNode[];
}

export interface PresetDirectoryNode {
  id: string;
  kind: 'preset-directory';
  folderKey: string;
  directory: string;
  label: string;
  description: string;
  contextValue: 'presets.directory';
  children: PresetsTreeNode[];
}

export interface PresetItemNode {
  id: string;
  kind: 'preset';
  folderKey: string;
  preset: ContextPreset;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'preset.standalone' | 'preset.split' | 'preset.local';
  children: PresetPartNode[];
}

export interface PresetPartNode {
  id: string;
  kind: 'preset-part';
  folderKey: string;
  preset: ContextPreset;
  part: PresetPart;
  partIndex: number;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'preset.part';
}

export interface SnapshotFolderNode {
  id: string;
  kind: 'snapshot-folder';
  folderKey: string;
  workspaceRelPath: string;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'snapshot.folder';
  children: SnapshotFileNode[];
}

export interface SnapshotFileNode {
  id: string;
  kind: 'snapshot-file';
  folderKey: string;
  workspaceRelPath: string;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'snapshot.file';
}

export interface PresetsEmptyNode {
  id: string;
  kind: 'empty';
  label: string;
  tooltip: string;
  contextValue: 'presets.empty';
}

export type PresetsTreeNode =
  | WorkspaceFolderNode
  | LegacyMigrationNode
  | LegacyCcbDirMigrationNode
  | PresetsSectionNode
  | PresetDirectoryNode
  | PresetItemNode
  | PresetPartNode
  | SnapshotFolderNode
  | SnapshotFileNode
  | PresetsEmptyNode;

export interface KnowledgeBasesTreeInput {
  folderCount: number;
  folderKey?: string;
  kbs: readonly KnowledgeBaseSummary[];
}

export interface KbUnsupportedNode {
  id: string;
  kind: 'kb-unsupported';
  label: string;
  tooltip: string;
  contextValue: 'kb.unsupported';
}

export interface KbEmptyNode {
  id: string;
  kind: 'kb-empty';
  label: string;
  tooltip: string;
  contextValue: 'kb.empty';
}

export interface KbRootNode {
  id: string;
  kind: 'kb-root';
  folderKey: string;
  kbDir: string;
  kb: KnowledgeBaseSummary;
  label: string;
  description: string;
  tooltip: string;
  warning: boolean;
  contextValue: 'kb.root';
  children: KbEntryNode[];
}

export interface KbEntryNode {
  id: string;
  kind: 'kb-entry';
  folderKey: string;
  kbDir: string;
  targetPath: string;
  workspaceRelPath: string;
  artifactRelPath: string;
  status: KbEntryStatus;
  label: string;
  description: string;
  tooltip: string;
  contextValue: 'kb.entry';
}

export type KbTreeNode =
  | KbUnsupportedNode
  | KbEmptyNode
  | KbRootNode
  | KbEntryNode;

export function projectActiveContextTree(
  input: ActiveContextModelInput,
): ActiveContextViewModel {
  if (!input.hasWorkspace || input.folderKey === undefined) {
    return {
      nodes: [
        {
          id: 'active:no-workspace',
          kind: 'empty',
          label: 'Open a workspace folder',
          tooltip: 'Open a folder to start building a Code Context bundle.',
          contextValue: 'active.empty',
        },
      ],
    };
  }

  const snapshot = input.snapshot;
  const files = snapshot?.files ?? [];
  if (files.length === 0) {
    return {
      nodes: [
        {
          id: `active:${input.folderKey}:empty`,
          kind: 'empty',
          label: 'No files selected',
          description: 'Open Builder',
          tooltip: 'Click to open Code Context Builder and select files.',
          contextValue: 'active.empty',
          commandId: 'codeContextBuilder.open',
        },
      ],
    };
  }

  const folderKey = input.folderKey;
  const isSplit =
    snapshot?.mode === 'split' && (snapshot.parts?.length ?? 0) > 0;
  let nodes: ActiveTreeNode[];
  const descParts: string[] = [fileCountText(files.length)];

  if (isSplit) {
    const filesByPath = new Map(
      files.map((file) => [file.workspaceRelPath, file]),
    );
    const splitParts = snapshot!.parts!;
    nodes = splitParts.map((part, index) => {
      const partIndex = index + 1;
      const children = part.filePaths
        .map((path) => filesByPath.get(path))
        .filter((file): file is SessionSyncFile => file !== undefined)
        .map((file) => activeFileNode(folderKey, file));
      const tooltipLines = [
        `Part ${partIndex}: ${part.title}`,
        `Files: ${children.length}`,
      ];
      if (part.preamble !== undefined && part.preamble.trim() !== '') {
        tooltipLines.push('', part.preamble.trim());
      }
      return {
        id: `active:${folderKey}:part:${part.id}`,
        kind: 'part',
        folderKey,
        partId: part.id,
        partIndex,
        label: `Part ${partIndex}: ${part.title}`,
        description: fileCountText(children.length),
        tooltip: tooltipLines.join('\n'),
        children,
        contextValue: 'active.part',
      };
    });
    descParts.push(
      `${splitParts.length} ${splitParts.length === 1 ? 'part' : 'parts'}`,
    );
  } else {
    nodes = files.map((file) => activeFileNode(folderKey, file));
  }

  if (snapshot?.telemetry !== undefined) {
    descParts.push(
      `${formatStatusTokenEstimate(snapshot.telemetry.estimatedTokens)} tok`,
    );
  }
  if (
    snapshot?.activePresetName !== undefined &&
    snapshot.activePresetName.trim() !== ''
  ) {
    descParts.push(snapshot.activePresetName.trim());
  }

  return {
    description: descParts.join(' · '),
    nodes,
  };
}

export function projectPresetsTree(
  folders: readonly PresetsFolderInput[],
): PresetsTreeNode[] {
  if (folders.length === 0) {
    return [
      {
        id: 'presets:no-workspace',
        kind: 'empty',
        label: 'Open a workspace folder',
        tooltip: 'Open a folder to browse *.ctx.yaml presets and snapshots.',
        contextValue: 'presets.empty',
      },
    ];
  }

  if (folders.length === 1) {
    return projectFolderChildren(folders[0]!);
  }

  return folders.map((folder) => {
    const presetCount = folder.presets.length;
    const snapshotCount = folder.snapshots.length;
    return {
      id: `folder:${folder.folderKey}`,
      kind: 'workspace-folder',
      folderKey: folder.folderKey,
      label: folder.folderName,
      description: `${presetCount} presets · ${snapshotCount} snapshots`,
      contextValue: 'workspace.folder',
      children: projectFolderChildren(folder),
    };
  });
}

function projectFolderChildren(folder: PresetsFolderInput): PresetsTreeNode[] {
  const nodes: PresetsTreeNode[] = [];
  if (folder.hasLegacyJson) {
    nodes.push({
      id: `legacy:${folder.folderKey}`,
      kind: 'legacy-migration',
      folderKey: folder.folderKey,
      label: 'Migrate Legacy Presets (.json -> *.ctx.yaml)',
      description: 'Click to migrate',
      tooltip:
        'Convert .vscode/code-context-presets.json into .ccb/presets/*.ctx.yaml files.',
      contextValue: 'legacy.migration',
    });
  }
  if (folder.hasLegacyCodeContextDir === true) {
    nodes.push({
      id: `legacy-ccb:${folder.folderKey}`,
      kind: 'legacy-ccb-dir-migration',
      folderKey: folder.folderKey,
      label: 'Move Legacy .code-context Folder to .ccb',
      description: 'Click to migrate',
      tooltip:
        'Move .code-context/presets and .code-context/snapshots into .ccb/presets and .ccb/snapshots.',
      contextValue: 'legacy-ccb-dir-migration',
    });
  }

  const sharedPresets = folder.presets.filter(
    (preset) => preset.scope === 'shared',
  );
  const localPresets = folder.presets.filter(
    (preset) => preset.scope === 'local',
  );

  nodes.push(
    buildSharedSection(
      folder.folderKey,
      sharedPresets,
      folder.presetsMalformed === true,
    ),
  );
  nodes.push(buildLocalSection(folder.folderKey, localPresets));
  nodes.push(buildSnapshotsSection(folder.folderKey, folder.snapshots));
  return nodes;
}

function buildSharedSection(
  folderKey: string,
  sharedPresets: readonly ContextPreset[],
  malformed: boolean,
): PresetsSectionNode {
  const byDir = new Map<string, ContextPreset[]>();
  for (const preset of sharedPresets) {
    const dir = fileDirname(preset.filePath);
    const list = byDir.get(dir) ?? [];
    list.push(preset);
    byDir.set(dir, list);
  }

  const sortedDirs = [...byDir.keys()].sort((a, b) =>
    comparePathSegments(a, b),
  );
  const children: PresetsTreeNode[] =
    sortedDirs.length === 0
      ? [
          {
            id: `shared:${folderKey}:empty`,
            kind: 'empty',
            label: 'No *.ctx.yaml presets yet',
            tooltip:
              'Save a shared preset from Code Context Builder to create a .ctx.yaml file.',
            contextValue: 'presets.empty',
          },
        ]
      : sortedDirs.map((dir) => {
          const items = (byDir.get(dir) ?? []).map((preset) =>
            presetNode(folderKey, preset),
          );
          return {
            id: `dir:${folderKey}:${dir}`,
            kind: 'preset-directory',
            folderKey,
            directory: dir,
            label: dir === '' ? '.' : dir,
            description: `${items.length}`,
            contextValue: 'presets.directory',
            children: items,
          };
        });

  return {
    id: `section:${folderKey}:shared`,
    kind: 'section',
    sectionKind: 'shared',
    folderKey,
    label: 'Shared Presets',
    description: malformed
      ? `${sharedPresets.length} (warnings)`
      : `${sharedPresets.length}`,
    contextValue: 'presets.section',
    defaultExpanded: true,
    children,
  };
}

function buildLocalSection(
  folderKey: string,
  localPresets: readonly ContextPreset[],
): PresetsSectionNode {
  const children: PresetsTreeNode[] =
    localPresets.length === 0
      ? [
          {
            id: `local:${folderKey}:empty`,
            kind: 'empty',
            label: 'No local presets',
            tooltip: 'Private presets are stored in VS Code workspace state.',
            contextValue: 'presets.empty',
          },
        ]
      : localPresets.map((preset) => presetNode(folderKey, preset));

  return {
    id: `section:${folderKey}:local`,
    kind: 'section',
    sectionKind: 'local',
    folderKey,
    label: 'Local Presets',
    description: `${localPresets.length}`,
    contextValue: 'presets.section',
    defaultExpanded: localPresets.length > 0,
    children,
  };
}

function buildSnapshotsSection(
  folderKey: string,
  snapshots: readonly SnapshotDiskEntry[],
): PresetsSectionNode {
  const sorted = [...snapshots].sort((a, b) => b.name.localeCompare(a.name));
  const children: PresetsTreeNode[] =
    sorted.length === 0
      ? [
          {
            id: `snapshots:${folderKey}:empty`,
            kind: 'empty',
            label: 'No crystallized snapshots',
            tooltip:
              'Use Crystallize Snapshot to save an immutable Git-stamped bundle.',
            contextValue: 'presets.empty',
          },
        ]
      : sorted.map((entry) => snapshotNode(folderKey, entry));

  return {
    id: `section:${folderKey}:snapshots`,
    kind: 'section',
    sectionKind: 'snapshots',
    folderKey,
    label: 'Snapshots',
    description: `${snapshots.length}`,
    contextValue: 'presets.section',
    defaultExpanded: snapshots.length > 0,
    children,
  };
}

function presetNode(folderKey: string, preset: ContextPreset): PresetItemNode {
  const isSplit = preset.mode === 'split';
  const parts = isSplit ? (preset.parts ?? []) : [];
  const identity =
    preset.scope === 'shared' && preset.filePath !== undefined
      ? preset.filePath
      : preset.name;
  const partNodes: PresetPartNode[] = parts.map((part, index) => ({
    id: `part:${folderKey}:${preset.scope}:${identity}:${part.id}`,
    kind: 'preset-part',
    folderKey,
    preset,
    part,
    partIndex: index + 1,
    label: `Part ${index + 1}: ${part.title}`,
    description: fileCountText(part.files.length),
    tooltip: buildPartTooltip(preset, part, index + 1),
    contextValue: 'preset.part',
  }));

  let contextValue: PresetItemNode['contextValue'];
  if (preset.scope === 'local') {
    contextValue = 'preset.local';
  } else if (isSplit) {
    contextValue = 'preset.split';
  } else {
    contextValue = 'preset.standalone';
  }

  const descParts: string[] = [];
  if (isSplit) {
    descParts.push(`${parts.length} ${parts.length === 1 ? 'part' : 'parts'}`);
  }
  descParts.push(fileCountText(preset.files.length));
  if (isSplit && preset.targetPartMaxKB !== undefined) {
    descParts.push(`<= ${preset.targetPartMaxKB} KB`);
  }

  return {
    id: `preset:${folderKey}:${preset.scope}:${identity}`,
    kind: 'preset',
    folderKey,
    preset,
    label: preset.name,
    description: descParts.join(' · '),
    tooltip: buildPresetTooltip(preset),
    contextValue,
    children: partNodes,
  };
}

function snapshotNode(
  folderKey: string,
  entry: SnapshotDiskEntry,
): SnapshotFolderNode | SnapshotFileNode {
  if (entry.kind === 'folder') {
    const childFiles = (entry.children ?? [])
      .filter((child) => child.kind === 'file')
      .sort((a, b) => comparePathSegments(a.name, b.name))
      .map((child) => snapshotFileNode(folderKey, child));
    return {
      id: `snapshot-dir:${folderKey}:${entry.workspaceRelPath}`,
      kind: 'snapshot-folder',
      folderKey,
      workspaceRelPath: entry.workspaceRelPath,
      label: entry.name,
      description: `${childFiles.length} ${childFiles.length === 1 ? 'part' : 'parts'}`,
      tooltip: entry.workspaceRelPath,
      contextValue: 'snapshot.folder',
      children: childFiles,
    };
  }
  return snapshotFileNode(folderKey, entry);
}

function snapshotFileNode(
  folderKey: string,
  entry: SnapshotDiskEntry,
): SnapshotFileNode {
  return {
    id: `snapshot-file:${folderKey}:${entry.workspaceRelPath}`,
    kind: 'snapshot-file',
    folderKey,
    workspaceRelPath: entry.workspaceRelPath,
    label: entry.name,
    description: entry.name.endsWith('.xml') ? 'XML' : 'MD',
    tooltip: entry.workspaceRelPath,
    contextValue: 'snapshot.file',
  };
}

function activeFileNode(
  folderKey: string,
  file: SessionSyncFile,
): ActiveFileNode {
  const modeBadge = formatModeBadge(file);
  const dir = fileDirname(file.workspaceRelPath);
  const descParts = [modeBadge];
  if (dir !== '') {
    descParts.push(dir);
  }
  const iconId = pickActiveFileIcon(file);

  const tooltipLines = [file.workspaceRelPath, `Mode: ${modeBadge}`];
  if (file.sensitive === true) {
    tooltipLines.push('Marked sensitive');
  }
  if (
    file.prependedFileText !== undefined &&
    file.prependedFileText.trim() !== ''
  ) {
    tooltipLines.push(`Note: ${file.prependedFileText.trim()}`);
  }
  if (file.description !== undefined && file.description.trim() !== '') {
    tooltipLines.push(`Description: ${file.description.trim()}`);
  }

  return {
    id: `active:${folderKey}:${file.workspaceRelPath}`,
    kind: 'file',
    folderKey,
    workspaceRelPath: file.workspaceRelPath,
    label: fileBasename(file.workspaceRelPath),
    description: descParts.join(' · '),
    tooltip: tooltipLines.join('\n'),
    modeBadge,
    iconId,
    contextValue: 'active.file',
  };
}

function formatModeBadge(file: SessionSyncFile): string {
  switch (file.mode) {
    case 'full':
      return '[Full]';
    case 'outline':
      return '[Outline]';
    case 'diff':
      return '[Diff]';
    case 'description':
      return '[Desc]';
    case 'ranges': {
      const specs = (file.ranges ?? [])
        .map((range) => range.spec.trim())
        .filter((spec) => spec !== '');
      if (specs.length === 0) {
        return '[Ranges]';
      }
      if (specs.length <= 2) {
        return `[${specs.join(', ')}]`;
      }
      return `[${specs[0]}, +${specs.length - 1}]`;
    }
  }
}

function pickActiveFileIcon(file: SessionSyncFile): ActiveFileNode['iconId'] {
  if (file.sensitive === true) {
    return 'shield';
  }
  switch (file.mode) {
    case 'ranges':
      return 'list-selection';
    case 'outline':
      return 'symbol-structure';
    case 'diff':
      return 'diff';
    case 'description':
      return 'note';
    case 'full':
      return 'file';
  }
}

function buildPresetTooltip(preset: ContextPreset): string {
  const lines = [preset.name];
  if (preset.filePath !== undefined) {
    lines.push(`File: ${preset.filePath}`);
  } else {
    lines.push('Scope: Local (workspaceState)');
  }
  lines.push(`Mode: ${preset.mode ?? 'standalone'}`);
  if (
    preset.documentPreamble !== undefined &&
    preset.documentPreamble.trim() !== ''
  ) {
    lines.push('', preset.documentPreamble.trim());
  }
  return lines.join('\n');
}

function buildPartTooltip(
  preset: ContextPreset,
  part: PresetPart,
  partIndex: number,
): string {
  const lines = [
    `${preset.name} — Part ${partIndex}: ${part.title}`,
    `Files: ${part.files.length}`,
  ];
  if (part.preamble !== undefined && part.preamble.trim() !== '') {
    lines.push('', part.preamble.trim());
  }
  return lines.join('\n');
}

function fileCountText(count: number): string {
  return count === 1 ? '1 file' : `${count} files`;
}

export function projectKnowledgeBasesTree(
  input: KnowledgeBasesTreeInput,
): KbTreeNode[] {
  if (input.folderCount > 1) {
    return [
      {
        id: 'kb:unsupported',
        kind: 'kb-unsupported',
        label: KB_MULTI_ROOT_MESSAGE,
        tooltip:
          'Open a single-folder workspace to browse and apply Knowledge Bases.',
        contextValue: 'kb.unsupported',
      },
    ];
  }

  if (input.folderCount === 0 || input.folderKey === undefined) {
    return [
      {
        id: 'kb:no-workspace',
        kind: 'kb-empty',
        label: 'Open a workspace folder',
        tooltip: 'Open a folder to browse Knowledge Bases (.ccb/kb/).',
        contextValue: 'kb.empty',
      },
    ];
  }

  if (input.kbs.length === 0) {
    return [
      {
        id: 'kb:empty',
        kind: 'kb-empty',
        label: 'No Knowledge Bases found (.ccb/kb/)',
        tooltip:
          'Run /ccb-curate-kb or use Save Descriptions to KB... in Code Context Builder to create a Knowledge Base.',
        contextValue: 'kb.empty',
      },
    ];
  }

  const folderKey = input.folderKey;
  return input.kbs.map((kb) => kbRootNode(folderKey, kb));
}

function kbRootNode(folderKey: string, kb: KnowledgeBaseSummary): KbRootNode {
  const descParts = [`${kb.kbDir} · ${fileCountText(kb.entryCount)}`];
  if (kb.staleCount > 0) {
    descParts.push(`${kb.staleCount} stale`);
  }
  if (kb.missingCount > 0) {
    descParts.push(`${kb.missingCount} missing`);
  }
  const tooltipLines = [kb.name, `Directory: ${kb.kbDir}`];
  if (kb.anchorRoot !== '') {
    tooltipLines.push(`Anchor: ${kb.anchorRoot}`);
  }
  if (kb.description !== undefined && kb.description.trim() !== '') {
    tooltipLines.push('', kb.description.trim());
  }
  if (kb.malformed === true) {
    tooltipLines.push('', 'Some Knowledge Base files could not be parsed.');
  }

  return {
    id: `kb:${folderKey}:${kb.kbDir}`,
    kind: 'kb-root',
    folderKey,
    kbDir: kb.kbDir,
    kb,
    label: kb.name,
    description: descParts.join(' · '),
    tooltip: tooltipLines.join('\n'),
    warning: kb.staleCount > 0 || kb.missingCount > 0,
    contextValue: 'kb.root',
    children: kb.entries.map((entry) => kbEntryNode(folderKey, kb, entry)),
  };
}

function kbEntryNode(
  folderKey: string,
  kb: KnowledgeBaseSummary,
  entry: KnowledgeBaseSummary['entries'][number],
): KbEntryNode {
  const statusBadge =
    entry.status === 'stale'
      ? '[Stale]'
      : entry.status === 'missing_target'
        ? '[Missing]'
        : '[Fresh]';
  const tooltipLines = [
    entry.workspaceRelPath,
    `Artifact: ${entry.artifactRelPath}`,
    `Status: ${statusBadge}`,
  ];
  if (entry.description.trim() !== '') {
    tooltipLines.push('', entry.description.trim());
  }
  return {
    id: `kb-entry:${folderKey}:${kb.kbDir}:${entry.targetPath}`,
    kind: 'kb-entry',
    folderKey,
    kbDir: kb.kbDir,
    targetPath: entry.targetPath,
    workspaceRelPath: entry.workspaceRelPath,
    artifactRelPath: entry.artifactRelPath,
    status: entry.status,
    label: entry.targetPath,
    description: statusBadge,
    tooltip: tooltipLines.join('\n'),
    contextValue: 'kb.entry',
  };
}
