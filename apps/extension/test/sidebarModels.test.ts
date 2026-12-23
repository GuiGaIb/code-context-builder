import { describe, expect, it } from 'vitest';
import { KB_MULTI_ROOT_MESSAGE } from '@ccb/core/knowledgeBase';
import type {
  ActiveSessionSnapshot,
  ContextPreset,
  KnowledgeBaseSummary,
} from '@ccb/core/protocol';
import {
  projectActiveContextTree,
  projectKnowledgeBasesTree,
  projectPresetsTree,
  type ActivePartNode,
  type PresetsSectionNode,
  type PresetDirectoryNode,
  type PresetItemNode,
  type PresetsTreeNode,
  type SnapshotFolderNode,
  type WorkspaceFolderNode,
} from '../src/sidebar/sidebarModels';

function makeSnapshot(
  overrides: Partial<ActiveSessionSnapshot> = {},
): ActiveSessionSnapshot {
  return {
    documentTitle: 'Code Context',
    documentPreamble: '',
    customRoot: '',
    totalSizeAck: false,
    files: [],
    isPanelOpen: false,
    updatedAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('projectActiveContextTree', () => {
  it('returns an empty prompt when no workspace is open', () => {
    const view = projectActiveContextTree({ hasWorkspace: false });
    expect(view.description).toBeUndefined();
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({
      kind: 'empty',
      label: 'Open a workspace folder',
      contextValue: 'active.empty',
    });
  });

  it('returns an Open Builder empty node when no files are checked', () => {
    const view = projectActiveContextTree({
      hasWorkspace: true,
      folderKey: 'file:///repo',
      folderName: 'repo',
      snapshot: makeSnapshot(),
    });
    expect(view.description).toBeUndefined();
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({
      kind: 'empty',
      label: 'No files selected',
      commandId: 'codeContextBuilder.open',
    });
  });

  it('projects checked files with mode badges, icons, and telemetry summary', () => {
    const view = projectActiveContextTree({
      hasWorkspace: true,
      folderKey: 'file:///repo',
      folderName: 'repo',
      snapshot: makeSnapshot({
        activePresetName: 'Auth Flow',
        telemetry: {
          totalDocBytes: 8400,
          estimatedTokens: 2100,
          redactedMatchCount: 0,
          hasSoftWarning: false,
        },
        files: [
          {
            workspaceRelPath: 'src/auth/login.ts',
            mode: 'full',
            sizeWarningAck: false,
            gitignoreAck: false,
          },
          {
            workspaceRelPath: 'src/auth/session.ts',
            mode: 'ranges',
            ranges: [{ spec: 'L12:40' }, { spec: 'L55:70' }],
            sizeWarningAck: false,
            gitignoreAck: false,
          },
          {
            workspaceRelPath: 'src/auth/middleware.ts',
            mode: 'diff',
            sizeWarningAck: false,
            gitignoreAck: false,
          },
          {
            workspaceRelPath: '.env',
            mode: 'description',
            sensitive: true,
            description: 'Environment omitted',
            sizeWarningAck: false,
            gitignoreAck: false,
          },
        ],
      }),
    });

    expect(view.description).toBe('4 files · ~2.1k tok · Auth Flow');
    expect(view.nodes).toHaveLength(4);
    expect(view.nodes[0]).toMatchObject({
      kind: 'file',
      label: 'login.ts',
      description: '[Full] · src/auth',
      iconId: 'file',
      contextValue: 'active.file',
    });
    expect(view.nodes[1]).toMatchObject({
      label: 'session.ts',
      description: '[L12:40, L55:70] · src/auth',
      iconId: 'list-selection',
    });
    expect(view.nodes[2]).toMatchObject({
      label: 'middleware.ts',
      description: '[Diff] · src/auth',
      iconId: 'diff',
    });
    expect(view.nodes[3]).toMatchObject({
      label: '.env',
      description: '[Desc]',
      iconId: 'shield',
    });
  });

  it('projects hierarchical ActivePartNode items when the active session is in split mode', () => {
    const view = projectActiveContextTree({
      hasWorkspace: true,
      folderKey: 'file:///repo',
      folderName: 'repo',
      snapshot: makeSnapshot({
        mode: 'split',
        activePresetName: 'Repo Split',
        files: [
          {
            workspaceRelPath: 'src/core/a.ts',
            mode: 'full',
            sizeWarningAck: false,
            gitignoreAck: false,
          },
          {
            workspaceRelPath: 'src/core/b.ts',
            mode: 'ranges',
            ranges: [{ spec: 'L1:5' }],
            sizeWarningAck: false,
            gitignoreAck: false,
          },
          {
            workspaceRelPath: 'src/host/c.ts',
            mode: 'diff',
            sizeWarningAck: false,
            gitignoreAck: false,
          },
        ],
        parts: [
          {
            id: 'src-core',
            title: 'Core',
            preamble: 'Core modules',
            filePaths: ['src/core/a.ts', 'src/core/b.ts'],
          },
          { id: 'src-host', title: 'Host', filePaths: ['src/host/c.ts'] },
        ],
      }),
    });

    expect(view.description).toBe('3 files · 2 parts · Repo Split');
    expect(view.nodes).toHaveLength(2);
    const part1 = view.nodes[0] as ActivePartNode;
    const part2 = view.nodes[1] as ActivePartNode;
    expect(part1.kind).toBe('part');
    expect(part1.label).toBe('Part 1: Core');
    expect(part1.description).toBe('2 files');
    expect(part1.children.map((c) => c.workspaceRelPath)).toEqual([
      'src/core/a.ts',
      'src/core/b.ts',
    ]);
    expect(part2.kind).toBe('part');
    expect(part2.label).toBe('Part 2: Host');
    expect(part2.description).toBe('1 file');
    expect(part2.children.map((c) => c.workspaceRelPath)).toEqual([
      'src/host/c.ts',
    ]);
  });
});

describe('projectPresetsTree', () => {
  const sharedStandalone: ContextPreset = {
    name: 'Core API',
    scope: 'shared',
    mode: 'standalone',
    filePath: '.code-context/presets/core-api.ctx.yaml',
    documentTitle: 'Core API',
    customRoot: '',
    files: [{ workspaceRelPath: 'src/index.ts', mode: 'full' }],
    updatedAt: '2026-11-27T00:00:00.000Z',
  };

  const sharedSplit: ContextPreset = {
    name: 'Auth Architecture',
    scope: 'shared',
    mode: 'split',
    filePath: 'apps/api/presets/auth.ctx.yaml',
    documentTitle: 'Auth Architecture',
    customRoot: '',
    targetPartMaxKB: 190,
    files: [
      { workspaceRelPath: 'packages/db/schema.prisma', mode: 'full' },
      { workspaceRelPath: 'apps/api/login.ts', mode: 'full' },
    ],
    parts: [
      {
        id: 'schemas',
        title: 'Schemas & DB',
        files: [
          { workspaceRelPath: 'packages/db/schema.prisma', mode: 'full' },
        ],
      },
      {
        id: 'controllers',
        title: 'Controllers',
        files: [{ workspaceRelPath: 'apps/api/login.ts', mode: 'full' }],
      },
    ],
    updatedAt: '2026-11-27T00:00:00.000Z',
  };

  const localPreset: ContextPreset = {
    name: 'Scratch',
    scope: 'local',
    mode: 'standalone',
    documentTitle: 'Scratch',
    customRoot: '',
    files: [{ workspaceRelPath: 'src/tmp.ts', mode: 'full' }],
    updatedAt: '2026-11-27T00:00:00.000Z',
  };

  it('returns an empty node when no workspace folders are open', () => {
    const nodes = projectPresetsTree([]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: 'empty',
      label: 'Open a workspace folder',
    });
  });

  it('groups shared presets by directory, expands split parts, lists local presets and snapshots, and shows legacy banner', () => {
    const nodes = projectPresetsTree([
      {
        folderKey: 'file:///repo',
        folderName: 'repo',
        presets: [sharedStandalone, sharedSplit, localPreset],
        hasLegacyJson: true,
        snapshots: [
          {
            kind: 'file',
            name: '2026-11-27-core-api.md',
            workspaceRelPath: '.code-context/snapshots/2026-11-27-core-api.md',
          },
          {
            kind: 'folder',
            name: '2026-11-27-auth-architecture',
            workspaceRelPath:
              '.code-context/snapshots/2026-11-27-auth-architecture',
            children: [
              {
                kind: 'file',
                name: 'part-1-schemas.md',
                workspaceRelPath:
                  '.code-context/snapshots/2026-11-27-auth-architecture/part-1-schemas.md',
              },
              {
                kind: 'file',
                name: 'part-2-controllers.md',
                workspaceRelPath:
                  '.code-context/snapshots/2026-11-27-auth-architecture/part-2-controllers.md',
              },
            ],
          },
        ],
      },
    ]);

    expect(nodes[0]).toMatchObject({
      kind: 'legacy-migration',
      contextValue: 'legacy.migration',
    });

    const sharedSection = nodes[1] as PresetsSectionNode;
    expect(sharedSection.sectionKind).toBe('shared');
    expect(sharedSection.children).toHaveLength(2);

    const defaultDir = sharedSection.children[0] as PresetDirectoryNode;
    expect(defaultDir.label).toBe('.code-context/presets');
    expect((defaultDir.children[0] as PresetItemNode).contextValue).toBe(
      'preset.standalone',
    );

    const apiDir = sharedSection.children[1] as PresetDirectoryNode;
    expect(apiDir.label).toBe('apps/api/presets');
    const splitNode = apiDir.children[0] as PresetItemNode;
    expect(splitNode.contextValue).toBe('preset.split');
    expect(splitNode.description).toBe('2 parts · 2 files · <= 190 KB');
    expect(splitNode.children).toHaveLength(2);
    expect(splitNode.children[0]).toMatchObject({
      kind: 'preset-part',
      label: 'Part 1: Schemas & DB',
      contextValue: 'preset.part',
    });

    const localSection = nodes[2] as PresetsSectionNode;
    expect(localSection.sectionKind).toBe('local');
    expect((localSection.children[0] as PresetItemNode).contextValue).toBe(
      'preset.local',
    );

    const snapshotsSection = nodes[3] as PresetsSectionNode;
    expect(snapshotsSection.sectionKind).toBe('snapshots');
    expect(snapshotsSection.children).toHaveLength(2);
    expect(snapshotsSection.children[0]).toMatchObject({
      kind: 'snapshot-file',
      label: '2026-11-27-core-api.md',
    });
    const splitFolder = snapshotsSection.children[1] as SnapshotFolderNode;
    expect(splitFolder.kind).toBe('snapshot-folder');
    expect(splitFolder.children).toHaveLength(2);
  });

  it('wraps sections in workspace-folder nodes for multi-root workspaces', () => {
    const nodes = projectPresetsTree([
      {
        folderKey: 'file:///app-a',
        folderName: 'app-a',
        presets: [sharedStandalone],
        snapshots: [],
        hasLegacyJson: false,
      },
      {
        folderKey: 'file:///app-b',
        folderName: 'app-b',
        presets: [],
        snapshots: [],
        hasLegacyJson: false,
      },
    ]);

    expect(nodes).toHaveLength(2);
    const first = nodes[0] as WorkspaceFolderNode;
    expect(first.kind).toBe('workspace-folder');
    expect(first.label).toBe('app-a');
    expect(first.description).toBe('1 presets · 0 snapshots');
    expect(first.children).toHaveLength(3);
  });

  it('assigns unique tree IDs to same-named shared presets and their parts across directories', () => {
    const apiSplit: ContextPreset = {
      ...sharedSplit,
      name: 'Auth',
      filePath: 'apps/api/presets/auth.ctx.yaml',
    };
    const webSplit: ContextPreset = {
      ...sharedSplit,
      name: 'Auth',
      filePath: 'apps/web/presets/auth.ctx.yaml',
    };

    const nodes = projectPresetsTree([
      {
        folderKey: 'file:///repo',
        folderName: 'repo',
        presets: [apiSplit, webSplit],
        snapshots: [],
        hasLegacyJson: false,
      },
    ]);

    const ids: string[] = [];
    const visit = (items: readonly PresetsTreeNode[]): void => {
      for (const item of items) {
        ids.push(item.id);
        if ('children' in item && Array.isArray(item.children)) {
          visit(item.children as readonly PresetsTreeNode[]);
        }
      }
    };
    visit(nodes);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(
      'preset:file:///repo:shared:apps/api/presets/auth.ctx.yaml',
    );
    expect(ids).toContain(
      'preset:file:///repo:shared:apps/web/presets/auth.ctx.yaml',
    );
    expect(ids).toContain(
      'part:file:///repo:shared:apps/api/presets/auth.ctx.yaml:schemas',
    );
    expect(ids).toContain(
      'part:file:///repo:shared:apps/web/presets/auth.ctx.yaml:schemas',
    );
  });

  it('shows a legacy .code-context directory migration row beside the JSON migrator', () => {
    const nodes = projectPresetsTree([
      {
        folderKey: 'file:///repo',
        folderName: 'repo',
        presets: [],
        snapshots: [],
        hasLegacyJson: true,
        hasLegacyCodeContextDir: true,
      },
    ]);
    expect(nodes[0]).toMatchObject({
      kind: 'legacy-migration',
      contextValue: 'legacy.migration',
    });
    expect(nodes[1]).toMatchObject({
      kind: 'legacy-ccb-dir-migration',
      contextValue: 'legacy-ccb-dir-migration',
      label: 'Move Legacy .code-context Folder to .ccb',
    });
  });
});

describe('projectKnowledgeBasesTree', () => {
  const rootKb: KnowledgeBaseSummary = {
    id: '.ccb/kb/auth',
    slug: 'auth',
    kbDir: '.ccb/kb/auth',
    anchorRoot: '',
    name: 'Auth & RBAC',
    description: 'Authentication lifecycle.',
    entryCount: 2,
    staleCount: 1,
    missingCount: 1,
    entries: [
      {
        targetPath: 'src/auth/index.ts',
        workspaceRelPath: 'src/auth/index.ts',
        artifactRelPath: '.ccb/kb/auth/src/auth/index.ts.kb.md',
        description: '- **Role:** Auth middleware.',
        status: 'stale',
        sourceBytes: 120,
        currentBytes: 140,
      },
      {
        targetPath: 'src/auth/session.ts',
        workspaceRelPath: 'src/auth/session.ts',
        artifactRelPath: '.ccb/kb/auth/src/auth/session.ts.kb.md',
        description: '- **Role:** Session store.',
        status: 'missing_target',
      },
    ],
  };

  const nestedKb: KnowledgeBaseSummary = {
    id: 'apps/app-a/.ccb/kb/default',
    slug: 'default',
    kbDir: 'apps/app-a/.ccb/kb/default',
    anchorRoot: 'apps/app-a',
    name: 'App A',
    entryCount: 1,
    staleCount: 0,
    missingCount: 0,
    entries: [
      {
        targetPath: 'src/main.ts',
        workspaceRelPath: 'apps/app-a/src/main.ts',
        artifactRelPath: 'apps/app-a/.ccb/kb/default/src/main.ts.kb.md',
        description: '- **Role:** App entrypoint.',
        status: 'fresh',
      },
    ],
  };

  it('asks for a workspace folder when none is open', () => {
    const nodes = projectKnowledgeBasesTree({ folderCount: 0, kbs: [] });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: 'kb-empty',
      label: 'Open a workspace folder',
      contextValue: 'kb.empty',
    });
  });

  it('disables Knowledge Bases in multi-root workspaces', () => {
    const nodes = projectKnowledgeBasesTree({
      folderCount: 2,
      folderKey: 'file:///app-a',
      kbs: [rootKb],
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: 'kb-unsupported',
      label: KB_MULTI_ROOT_MESSAGE,
      contextValue: 'kb.unsupported',
    });
  });

  it('shows an empty-state hint when no Knowledge Bases exist', () => {
    const nodes = projectKnowledgeBasesTree({
      folderCount: 1,
      folderKey: 'file:///repo',
      kbs: [],
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: 'kb-empty',
      label: 'No Knowledge Bases found (.ccb/kb/)',
      contextValue: 'kb.empty',
    });
    expect(nodes[0]?.tooltip).toContain('/ccb-curate-kb');
  });

  it('projects single-root KBs with stale and missing badges', () => {
    const nodes = projectKnowledgeBasesTree({
      folderCount: 1,
      folderKey: 'file:///repo',
      kbs: [rootKb],
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: 'kb-root',
      label: 'Auth & RBAC',
      description: '.ccb/kb/auth · 2 files · 1 stale · 1 missing',
      warning: true,
      contextValue: 'kb.root',
    });
    const root = nodes[0];
    expect(root?.kind).toBe('kb-root');
    if (root?.kind !== 'kb-root') {
      return;
    }
    expect(root.children).toHaveLength(2);
    expect(root.children[0]).toMatchObject({
      kind: 'kb-entry',
      label: 'src/auth/index.ts',
      description: '[Stale]',
      contextValue: 'kb.entry',
      artifactRelPath: '.ccb/kb/auth/src/auth/index.ts.kb.md',
    });
    expect(root.children[1]).toMatchObject({
      label: 'src/auth/session.ts',
      description: '[Missing]',
    });
  });

  it('projects Nx sub-project KBs with portable targetPath labels', () => {
    const nodes = projectKnowledgeBasesTree({
      folderCount: 1,
      folderKey: 'file:///repo',
      kbs: [nestedKb],
    });
    expect(nodes[0]).toMatchObject({
      kind: 'kb-root',
      label: 'App A',
      description: 'apps/app-a/.ccb/kb/default · 1 file',
      warning: false,
    });
    const root = nodes[0];
    expect(root?.kind).toBe('kb-root');
    if (root?.kind !== 'kb-root') {
      return;
    }
    expect(root.children[0]).toMatchObject({
      label: 'src/main.ts',
      description: '[Fresh]',
      workspaceRelPath: 'apps/app-a/src/main.ts',
    });
  });
});
