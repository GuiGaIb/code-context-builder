import { request as httpRequest, type IncomingMessage } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KB_MULTI_ROOT_MESSAGE } from '@ccb/core/knowledgeBase';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { splitLines } from '@ccb/core/fileInspector';
import type { BundleWorkspaceAccess } from '../src/headlessBundler';
import {
  createKnowledgeBaseStore,
  createNodeKbWorkspaceFs,
  type KnowledgeBaseStore,
} from '../src/knowledgeBaseStore';
import { computeRangeAnchor } from '@ccb/core/rangeDrift';
import { invalidateRelatedFilesCache } from '@ccb/core/reverseImportIndex';
import { clearWorkspaceAliasCache } from '@ccb/core/tsconfigAliases';
import {
  splitSnapshotFolderRelPath,
  splitSnapshotIndexFileName,
  splitSnapshotPartFileName,
  stampSnapshotContent,
  standaloneSnapshotRelPath,
} from '@ccb/core/snapshotFormat';
import { renderSplitBundleIndex } from '../src/splitBundler';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
} from '@ccb/core/workspaceScanner';
import { BuilderSession } from '../src/BuilderSession';
import {
  PresetStore,
  type PresetMemento,
  type SharedPresetFiles,
} from '@ccb/core/presetStore';
import { McpHttpServer } from '../src/mcp/mcpHttpServer';
import {
  createContextMcpServer,
  type McpCrystallizeInput,
  type McpCrystallizeResult,
  type McpToolHost,
  type McpWorkspace,
} from '../src/mcp/mcpTools';
import type { ExtensionConfig } from '@ccb/core/protocol';

const encoder = new TextEncoder();

interface TrackingAccess extends BundleWorkspaceAccess {
  reads: { op: string; path: string }[];
}

interface MemoryMemento extends PresetMemento {
  updates: number;
}

interface MemoryFiles extends SharedPresetFiles {
  entries: Map<string, string>;
  writes: number;
}

interface ToolReply {
  isError: boolean;
  texts: string[];
  json: unknown;
}

interface Harness {
  session: BuilderSession;
  access: TrackingAccess;
  memento: MemoryMemento;
  files: MemoryFiles;
}

const state: {
  workspaces: McpWorkspace[];
  active: string | undefined;
  reveals: string[];
  notices: string[];
  presetNames: string[];
  snapshots: Map<string, string>;
  mutationAllowed: boolean;
  confirmations: { workspace: string; action: string }[];
  lastCrystallizeInput: McpCrystallizeInput | undefined;
  kbChanged: string[];
  kbStores: Map<string, KnowledgeBaseStore>;
} = {
  workspaces: [],
  active: undefined,
  reveals: [],
  notices: [],
  presetNames: [],
  snapshots: new Map(),
  mutationAllowed: true,
  confirmations: [],
  lastCrystallizeInput: undefined,
  kbChanged: [],
  kbStores: new Map(),
};

const host: McpToolHost = {
  workspaces: () => state.workspaces,
  activeFolderName: () => state.active,
  revealCurated: (name) => {
    state.reveals.push(name);
  },
  notify: (message) => {
    state.notices.push(message);
  },
  presetsChanged: (name) => {
    state.presetNames.push(name);
  },
  knowledgeBasesChanged: (name) => {
    state.kbChanged.push(name);
  },
  kbStoreFor: (name) => state.kbStores.get(name),
  async confirmDiskMutation(
    workspaceName: string,
    actionLabel: string,
  ): Promise<boolean> {
    state.confirmations.push({ workspace: workspaceName, action: actionLabel });
    return state.mutationAllowed;
  },
  recordEgress: () => undefined,
  async crystallizeSnapshot(
    _name: string,
    input: McpCrystallizeInput,
  ): Promise<McpCrystallizeResult> {
    state.lastCrystallizeInput = input;
    const fixedDate = new Date('2026-11-27T12:00:00.000Z');
    const dir = input.snapshotsDir ?? DEFAULT_CONFIG.snapshots.directory;
    const metadata = {
      preset: input.presetName,
      title:
        input.kind === 'standalone' ? input.title : input.bundle.parentTitle,
      gitRef: 'main',
      gitSha: 'a1b2c3d',
      createdAt: fixedDate.toISOString(),
    };
    if (input.kind === 'standalone') {
      const relPath = standaloneSnapshotRelPath(
        dir,
        input.presetName?.trim() || input.title,
        input.format,
        fixedDate,
      );
      const stamped = stampSnapshotContent(
        input.content,
        input.format,
        metadata,
      );
      state.snapshots.set(relPath, stamped);
      return {
        metadata,
        writtenFiles: [
          {
            path: relPath,
            bytes: Buffer.byteLength(stamped, 'utf8'),
            estimatedTokens: Math.ceil(stamped.length / 4),
          },
        ],
      };
    }
    const folderRelPath = splitSnapshotFolderRelPath(
      dir,
      input.presetName?.trim() || input.bundle.parentTitle,
      fixedDate,
    );
    const writtenFiles = [];
    const okParts = input.bundle.parts.filter(
      (part) => part.ok && part.markdown !== undefined,
    );
    if (okParts.length > 0) {
      const indexFileName = splitSnapshotIndexFileName(
        input.bundle.outputFormat,
      );
      const indexRelPath = `${folderRelPath}/${indexFileName}`;
      const indexRendered = renderSplitBundleIndex({
        parentTitle: input.bundle.parentTitle,
        ...(input.bundle.sharedPreamble !== undefined
          ? { sharedPreamble: input.bundle.sharedPreamble }
          : {}),
        customRoot: input.bundle.customRoot,
        treeStyle: input.bundle.treeStyle,
        outputFormat: input.bundle.outputFormat,
        fileNameForPart: (partIndex, partId) =>
          splitSnapshotPartFileName(
            partIndex,
            partId,
            input.bundle.outputFormat,
          ),
        parts: okParts.map((part) => ({
          id: part.id,
          title: part.title,
          partIndex: part.partIndex,
          ...(part.preamble !== undefined ? { preamble: part.preamble } : {}),
          bytes: part.totalDocBytes,
          estimatedTokens: part.estimatedTokens,
          files: part.includedFiles,
        })),
      });
      const stampedIndex = stampSnapshotContent(
        indexRendered.content,
        input.bundle.outputFormat,
        metadata,
      );
      state.snapshots.set(indexRelPath, stampedIndex);
      writtenFiles.push({
        path: indexRelPath,
        bytes: Buffer.byteLength(stampedIndex, 'utf8'),
        estimatedTokens: Math.ceil(stampedIndex.length / 4),
      });
    }
    for (const part of okParts) {
      const fileName = splitSnapshotPartFileName(
        part.partIndex,
        part.id,
        input.bundle.outputFormat,
      );
      const relPath = `${folderRelPath}/${fileName}`;
      const stamped = stampSnapshotContent(
        part.markdown!,
        input.bundle.outputFormat,
        metadata,
      );
      state.snapshots.set(relPath, stamped);
      writtenFiles.push({
        path: relPath,
        bytes: Buffer.byteLength(stamped, 'utf8'),
        estimatedTokens: Math.ceil(stamped.length / 4),
      });
    }
    return { metadata, writtenFiles };
  },
};

let server: McpHttpServer;

beforeAll(async () => {
  server = new McpHttpServer(() => createContextMcpServer(host));
  await server.start();
});

afterAll(async () => {
  await server.stop();
});

beforeEach(() => {
  clearWorkspaceAliasCache('headless:demo');
  invalidateRelatedFilesCache('headless:demo');
  state.workspaces = [];
  state.active = undefined;
  state.reveals = [];
  state.notices = [];
  state.presetNames = [];
  state.snapshots.clear();
  state.mutationAllowed = true;
  state.confirmations = [];
  state.lastCrystallizeInput = undefined;
  state.kbChanged = [];
  state.kbStores.clear();
});

describe('mcp catalog', () => {
  it('lists the resource, three prompts, and ten tools through the loopback server', async () => {
    const tools = await rpc('tools/list');
    const prompts = await rpc('prompts/list');
    const resources = await rpc('resources/list');
    expect(names(tools, 'tools')).toEqual([
      'crystallize_context_snapshot',
      'curate_ui_selection',
      'find_related_files',
      'generate_context_bundle',
      'get_active_context',
      'get_preset_context',
      'list_context_presets',
      'list_knowledge_bases',
      'save_context_preset',
      'upsert_knowledge_base',
    ]);
    expect(names(prompts, 'prompts')).toEqual([
      'curate',
      'curate-kb',
      'preset',
    ]);
    expect(names(resources, 'resources')).toEqual([
      'Active Code Context Bundle',
    ]);
    const listed = (
      resources as { resources: { uri?: string; mimeType?: string }[] }
    ).resources[0];
    expect(listed?.uri).toBe('context://active');
    expect(listed?.mimeType).toBe('text/markdown');
  });

  it('renders the curate prompt and feature-preset prompt with split guidance', async () => {
    const curateResult = (await rpc('prompts/get', {
      name: 'curate',
      arguments: { focus: 'auth flow', action: 'append' },
    })) as { messages: { content: { text: string } }[] };
    const curateText = curateResult.messages[0]?.content.text ?? '';
    expect(curateText).toContain('auth flow');
    expect(curateText).toContain('curate_ui_selection');
    expect(curateText).toContain('action: "append"');
    expect(curateText).toContain('mode: "split"');

    const result = (await rpc('prompts/get', {
      name: 'preset',
      arguments: {
        presetName: 'Checkout Flow',
        focus: 'payment',
        scope: 'shared',
      },
    })) as { messages: { content: { text: string } }[] };
    const text = result.messages[0]?.content.text ?? '';
    expect(text).toContain('Checkout Flow');
    expect(text).toContain('payment');
    expect(text).toContain('shared');
    expect(text).toContain('documentPreamble');
    expect(text).toContain('prependedText');
    expect(text).toContain('mode: "split"');
    expect(text).toContain('save_context_preset');
    expect(text).toContain('openInUi: true');
  });
});

describe('context://active', () => {
  it('returns the empty placeholder and then the checked bundle', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
    });
    use(harness);
    const empty = await readResource();
    expect(empty).toContain('No files are currently checked');

    harness.session.applySync({
      documentTitle: 'Feature',
      documentPreamble: 'Overview',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const filled = await readResource();
    expect(filled).toContain('export const app = 1;');
    expect(filled).toContain('Overview');
  });

  it('returns application/xml when the session format is XML', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
    });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Feature',
      customRoot: '',
      totalSizeAck: false,
      outputFormat: 'xml',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const result = await readResourceMeta();
    expect(result.mimeType).toBe('application/xml');
    expect(result.text).toContain('<context');
    expect(result.text).toContain('export const app = 1;');
  });
});

describe('get_active_context', () => {
  it('returns the mirrored selection and keeps soft gitignore warnings', async () => {
    const harness = await openFolder('demo', {
      '.gitignore': 'notes.log\n',
      'notes.log': 'visible-log\n',
    });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Logs',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'notes.log',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const reply = await callTool('get_active_context');
    expect(reply.isError).toBe(false);
    expect(reply.texts[0]).toContain('visible-log');
    expect(summary(reply).warnings).toContain(
      'Gitignored file included: notes.log.',
    );
    expect(summary(reply).fileCount).toBe(1);
  });

  it('fails closed on a hard size blocker unless includeBlocked is set', async () => {
    const harness = await openFolder(
      'demo',
      { 'src/big.ts': 'PAYLOAD_MARKER\n' },
      {
        config: { fileHardLimitKB: 0 },
        forbidden: { 'src/big.ts': ['readFileSample', 'readFileBytes'] },
      },
    );
    use(harness);
    harness.session.applySync({
      documentTitle: 'Big',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/big.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const blocked = await callTool('get_active_context');
    expect(blocked.isError).toBe(true);
    expect(blocked.texts.join('\n')).toContain(
      'Resolve the hard size limit on src/big.ts.',
    );
    expect(blocked.texts.join('\n')).not.toContain('PAYLOAD_MARKER');

    const included = await callTool('get_active_context', {
      includeBlocked: true,
    });
    expect(included.isError).toBe(false);
    expect(included.texts[0]).toContain('exceeds hard limit');
    expect(included.texts.join('\n')).not.toContain('PAYLOAD_MARKER');
  });

  it('reports an invalid range with the file line count', async () => {
    const harness = await openFolder('demo', { 'src/app.ts': lines(10) });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Ranges',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          sizeWarningAck: false,
          gitignoreAck: false,
          ranges: [{ spec: 'L100:250' }],
        },
      ],
    });
    const reply = await callTool('get_active_context', {
      includeBlocked: true,
    });
    expect(reply.isError).toBe(true);
    expect(reply.texts.join('\n')).toContain('outside 1-10');
  });

  it('returns an error when a split session range stays out of bounds', async () => {
    const harness = await openFolder('demo', { 'src/app.ts': lines(10) });
    use(harness);
    harness.session.applySync({
      mode: 'split',
      documentTitle: 'Split Ranges',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          sizeWarningAck: false,
          gitignoreAck: false,
          ranges: [{ spec: 'L100:250' }],
        },
      ],
      parts: [{ id: 'part-1', title: 'Part 1', filePaths: ['src/app.ts'] }],
    });
    const reply = await callTool('get_active_context', {
      includeBlocked: true,
    });
    expect(reply.isError).toBe(true);
    expect(reply.texts.join('\n')).toContain('outside 1-10');
  });
});

describe('generate_context_bundle', () => {
  it('redacts secrets, rejects escapes, and skips gitignored directory children', async () => {
    const files = {
      '.gitignore': 'secret.txt\n',
      '.env': 'SUPER_SECRET=1\n',
      'keys/id.pem': 'PEM_SECRET\n',
      'src/keep.ts': 'export const keep = 1;\n',
      'src/secret.txt': 'hidden-secret\n',
      'src/.env': 'NESTED_SECRET=1\n',
    };
    const harness = await openFolder('demo', files, {
      forbidden: {
        '.env': ['fileSize', 'readFileSample', 'readFileBytes'],
        'keys/id.pem': ['fileSize', 'readFileSample', 'readFileBytes'],
        'src/.env': ['fileSize', 'readFileSample', 'readFileBytes'],
        'src/secret.txt': ['fileSize', 'readFileSample', 'readFileBytes'],
      },
    });
    use(harness);
    const bundled = await callTool('generate_context_bundle', {
      paths: ['.env', 'keys/id.pem', 'src'],
      notesByFile: { 'src/keep.ts': 'Entry point.' },
    });
    expect(bundled.isError).toBe(false);
    const markdown = bundled.texts[0] ?? '';
    expect(markdown).toContain('Sensitive environment configuration omitted.');
    expect(markdown).toContain('Private key omitted.');
    expect(markdown).toContain('export const keep = 1;');
    expect(markdown).toContain('Entry point.');
    expect(markdown).not.toContain('SUPER_SECRET');
    expect(markdown).not.toContain('PEM_SECRET');
    expect(markdown).not.toContain('NESTED_SECRET');
    expect(markdown).not.toContain('hidden-secret');
    expect(
      harness.access.reads.every((read) => read.path === 'src/keep.ts'),
    ).toBe(true);

    harness.access.reads.length = 0;
    const escaped = await callTool('generate_context_bundle', {
      paths: ['../secrets.env', '.git/config'],
    });
    expect(escaped.isError).toBe(true);
    expect(escaped.texts.join('\n')).toContain(
      'Path escapes the workspace: ../secrets.env',
    );
    expect(escaped.texts.join('\n')).toContain(
      'Refusing .git path: .git/config',
    );
    expect(harness.access.reads).toEqual([]);
  });

  it('turns one oversized file into a description and blocks a document past the total hard limit', async () => {
    const harness = await openFolder(
      'demo',
      {
        'src/big.ts': 'PAYLOAD_MARKER\n',
        'src/app.ts': 'export const app = 1;\n',
      },
      { config: { fileHardLimitKB: 0, totalHardLimitKB: 2048 } },
    );
    use(harness);
    const one = await callTool('generate_context_bundle', {
      paths: ['src/big.ts'],
    });
    expect(one.isError).toBe(false);
    expect(one.texts[0]).toContain('exceeds hard limit');
    expect(one.texts.join('\n')).not.toContain('PAYLOAD_MARKER');

    harness.session.setConfig({
      ...harness.session.config,
      fileHardLimitKB: 250,
      totalHardLimitKB: 0,
    });
    const total = await callTool('generate_context_bundle', {
      paths: ['src/app.ts'],
    });
    expect(total.isError).toBe(true);
    expect(total.texts.join('\n')).toContain(
      'The document exceeds the hard size limit.',
    );
    expect(total.texts.join('\n')).toContain(
      'Narrow paths or specify rangesByFile.',
    );
    expect(total.texts.join('\n')).not.toContain('export const app = 1;');
  });

  it('applies a line range over a concrete file', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\nexport const extra = 2;\n',
    });
    use(harness);
    const reply = await callTool('generate_context_bundle', {
      paths: ['src'],
      rangesByFile: { 'src/app.ts': 'L1' },
    });
    expect(reply.isError).toBe(false);
    expect(reply.texts[0]).toContain('export const app = 1;');
    expect(reply.texts[0]).not.toContain('export const extra = 2;');
  });
});

describe('presets', () => {
  it('saves local and shared presets, blocks overwrite, and reports line counts', async () => {
    const source = lines(180);
    const harness = await openFolder('demo', { 'src/app.ts': source });
    use(harness);
    const saved = await callTool('save_context_preset', {
      name: 'Feature: Local MCP Server',
      scope: 'local',
      documentPreamble: 'How the loopback auth works.',
      entries: [
        {
          path: 'src/app.ts',
          ranges: [
            {
              spec: 'L15:60',
              prependedText: 'Validates Host and Bearer headers',
            },
          ],
          prependedFileText: 'Server entry.',
        },
      ],
      openInUi: false,
    });
    expect(saved.isError).toBe(false);
    expect(state.reveals).toEqual([]);
    expect(state.notices[0]).toContain(
      "Saved context preset 'Feature: Local MCP Server' (local, 1 files, ~",
    );
    expect(state.notices[0]).toContain('est. tokens)');
    const local = (await harness.session.presetStore.load()).presets.find(
      (preset) => preset.scope === 'local',
    );
    expect(local?.documentPreamble).toBe('How the loopback auth works.');
    expect(local?.files[0]?.prependedFileText).toBe('Server entry.');
    expect(local?.files[0]?.ranges?.[0]).toEqual({
      spec: 'L15:60',
      prependedText: 'Validates Host and Bearer headers',
      anchor: computeRangeAnchor(splitLines(source), 15, 60),
    });

    const blocked = await callTool('save_context_preset', {
      name: 'Feature: Local MCP Server',
      scope: 'local',
      entries: [{ path: 'src/app.ts', mode: 'full' }],
      openInUi: false,
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.texts.join('\n')).toContain('overwrite: true');
    expect(
      (await harness.session.presetStore.load()).presets.find(
        (preset) => preset.scope === 'local',
      )?.documentPreamble,
    ).toBe('How the loopback auth works.');

    const replaced = await callTool('save_context_preset', {
      name: 'Feature: Local MCP Server',
      scope: 'local',
      overwrite: true,
      documentPreamble: 'Updated.',
      entries: [{ path: 'src/app.ts', mode: 'full' }],
      openInUi: false,
    });
    expect(replaced.isError).toBe(false);
    expect(
      (await harness.session.presetStore.load()).presets.find(
        (preset) => preset.scope === 'local',
      )?.documentPreamble,
    ).toBe('Updated.');

    const shared = await callTool('save_context_preset', {
      name: 'Feature: Local MCP Server',
      scope: 'shared',
      documentPreamble: 'Shared copy.',
      entries: [
        {
          path: 'src/app.ts',
          mode: 'description',
          description: 'Shared note.',
        },
      ],
      openInUi: false,
    });
    expect(shared.isError).toBe(false);
    expect(summary(shared).filePath).toBe(
      '.ccb/presets/feature-local-mcp-server.ctx.yaml',
    );
    expect(harness.files.writes).toBe(1);

    const bounds = await callTool('save_context_preset', {
      name: 'Too far',
      entries: [{ path: 'src/app.ts', ranges: [{ spec: 'L100:250' }] }],
      openInUi: false,
    });
    expect(bounds.isError).toBe(true);
    expect(bounds.texts.join('\n')).toContain('outside 1-180');
    expect(
      (await harness.session.presetStore.load()).presets.some(
        (preset) => preset.name === 'Too far',
      ),
    ).toBe(false);
  });

  it('stores .env as a description and refuses preset mutation when the setting is off', async () => {
    const harness = await openFolder(
      'demo',
      { '.env': 'SUPER_SECRET=1\n', 'src/app.ts': 'export const app = 1;\n' },
      {
        forbidden: { '.env': ['fileSize', 'readFileSample', 'readFileBytes'] },
      },
    );
    use(harness);
    const saved = await callTool('save_context_preset', {
      name: 'Secrets',
      entries: [
        { path: '.env', mode: 'full' },
        { path: 'src/app.ts', mode: 'full' },
      ],
      openInUi: false,
    });
    expect(saved.isError).toBe(false);
    const preset = (await harness.session.presetStore.load()).presets[0];
    expect(
      preset?.files.find((file) => file.workspaceRelPath === '.env'),
    ).toMatchObject({
      mode: 'description',
      sensitive: true,
      description: 'Sensitive environment configuration omitted.',
    });
    expect(JSON.stringify(preset)).not.toContain('SUPER_SECRET');
    expect(harness.access.reads.some((read) => read.path === '.env')).toBe(
      false,
    );

    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, allowPresetMutation: false },
    });
    const writes = harness.memento.updates;
    const prompts = state.confirmations.length;
    const denied = await callTool('save_context_preset', {
      name: 'Denied',
      entries: [{ path: 'src/app.ts', mode: 'full' }],
    });
    expect(denied.isError).toBe(true);
    expect(denied.texts.join('\n')).toContain('allowPresetMutation');
    expect(harness.memento.updates).toBe(writes);
    expect(state.confirmations).toHaveLength(prompts);
    expect(
      (await harness.session.presetStore.load()).presets.some(
        (item) => item.name === 'Denied',
      ),
    ).toBe(false);
  });

  it('prompts for preset writes and honors approval, denial, always, and never', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
    });
    use(harness);
    const entries = [{ path: 'src/app.ts', mode: 'full' as const }];
    state.mutationAllowed = false;
    harness.session.setConfig({
      ...harness.session.config,
      mcp: {
        ...harness.session.config.mcp,
        allowPresetMutation: true,
        presetMutationPolicy: 'prompt',
      },
    });
    const denied = await callTool('save_context_preset', {
      name: 'Denied',
      entries,
      openInUi: false,
    });
    expect(denied.isError).toBe(true);
    expect(denied.texts.join('\n')).toContain('not allowed');
    expect(state.confirmations).toEqual([
      { workspace: 'demo', action: 'save_context_preset' },
    ]);
    expect(
      (await harness.session.presetStore.load()).presets.some(
        (item) => item.name === 'Denied',
      ),
    ).toBe(false);

    state.mutationAllowed = true;
    const allowed = await callTool('save_context_preset', {
      name: 'Allowed',
      entries,
      openInUi: false,
    });
    expect(allowed.isError).toBe(false);
    expect(state.confirmations.at(-1)).toEqual({
      workspace: 'demo',
      action: 'save_context_preset',
    });

    state.confirmations = [];
    state.mutationAllowed = false;
    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, presetMutationPolicy: 'always' },
    });
    const always = await callTool('save_context_preset', {
      name: 'Always',
      entries,
      openInUi: false,
    });
    expect(always.isError).toBe(false);
    expect(state.confirmations).toEqual([]);

    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, presetMutationPolicy: 'never' },
    });
    const never = await callTool('crystallize_context_snapshot', {
      source: 'active',
    });
    expect(never.isError).toBe(true);
    expect(never.texts.join('\n')).toContain('presetMutationPolicy');
    expect(state.confirmations).toEqual([]);
  });

  it('lists presets and renders a preset without leaking a tampered secret or a missing file', async () => {
    const harness = await openFolder(
      'demo',
      { '.env': 'SUPER_SECRET=1\n', 'src/app.ts': 'export const app = 1;\n' },
      {
        forbidden: { '.env': ['fileSize', 'readFileSample', 'readFileBytes'] },
      },
    );
    use(harness);
    await harness.session.presetStore.save('local', 'Checkout', {
      documentTitle: 'Checkout',
      documentPreamble: 'Local wins.',
      customRoot: '',
      files: [
        { workspaceRelPath: 'src/app.ts', mode: 'full' },
        { workspaceRelPath: 'missing.ts', mode: 'full' },
      ],
    });
    harness.files.entries.set(
      '.ccb/presets/checkout.ctx.yaml',
      [
        'version: 1',
        'name: Checkout',
        'mode: standalone',
        'customRoot: ""',
        'documentTitle: Checkout',
        'documentPreamble: Shared copy.',
        'files:',
        '  - path: src/app.ts',
        '    mode: description',
        '    description: Shared only.',
      ].join('\n'),
    );
    harness.files.entries.set(
      '.ccb/presets/tampered.ctx.yaml',
      [
        'version: 1',
        'name: Tampered',
        'mode: standalone',
        'customRoot: ""',
        'documentTitle: Tampered',
        'files:',
        '  - path: .env',
        '    mode: full',
      ].join('\n'),
    );

    const listed = await callTool('list_context_presets');
    expect(listed.isError).toBe(false);
    const rows = listed.json as {
      name: string;
      scope: string;
      hasPreamble: boolean;
      fileCount: number;
      files: string[];
    }[];
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Checkout',
          scope: 'local',
          hasPreamble: true,
          fileCount: 2,
          files: ['src/app.ts', 'missing.ts'],
        }),
        expect.objectContaining({
          name: 'Tampered',
          scope: 'shared',
          fileCount: 1,
          files: ['.env'],
        }),
      ]),
    );

    const preferred = await callTool('get_preset_context', {
      name: 'Checkout',
    });
    expect(preferred.isError).toBe(false);
    expect(preferred.texts[0]).toContain('export const app = 1;');
    expect(preferred.texts[0]).not.toContain('Shared only.');
    expect(summary(preferred).notes).toContain(
      'Using the local preset "Checkout" because a shared preset has the same name.',
    );
    expect(summary(preferred).missing).toEqual(['missing.ts']);

    const tampered = await callTool('get_preset_context', {
      name: 'Tampered',
      scope: 'shared',
    });
    expect(tampered.isError).toBe(false);
    expect(tampered.texts.join('\n')).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(tampered.texts.join('\n')).not.toContain('SUPER_SECRET');
    expect(harness.access.reads.some((read) => read.path === '.env')).toBe(
      false,
    );
  });

  it('loads the saved preset into the session unless UI mutation is disabled', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
    });
    use(harness);
    const opened = await callTool('save_context_preset', {
      name: 'Shown',
      documentPreamble: 'Shown in the panel.',
      entries: [{ path: 'src/app.ts', mode: 'full' }],
    });
    expect(opened.isError).toBe(false);
    expect(state.reveals).toEqual(['demo']);
    expect(harness.session.snapshot.documentTitle).toBe('Shown');
    expect(harness.session.snapshot.documentPreamble).toBe(
      'Shown in the panel.',
    );
    expect(harness.session.snapshot.files[0]?.workspaceRelPath).toBe(
      'src/app.ts',
    );

    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, allowUiMutation: false },
    });
    const kept = await callTool('save_context_preset', {
      name: 'Quiet',
      entries: [
        { path: 'src/app.ts', mode: 'description', description: 'Quiet note.' },
      ],
    });
    expect(kept.isError).toBe(false);
    expect(state.reveals).toEqual(['demo']);
    expect(harness.session.snapshot.documentTitle).toBe('Shown');
    expect(
      (await harness.session.presetStore.load()).presets.some(
        (preset) => preset.name === 'Quiet',
      ),
    ).toBe(true);
  });

  it('keeps range anchors in the open session and clears a format override', async () => {
    const source = lines(20);
    const harness = await openFolder('demo', {
      'src/app.ts': source,
      'src/extra.ts': 'export const extra = 1;\n',
    });
    use(harness);
    const anchor = computeRangeAnchor(splitLines(source), 1, 2);
    harness.session.applySync({
      documentTitle: 'Old',
      customRoot: '',
      totalSizeAck: false,
      outputFormat: 'xml',
      files: [],
    });

    const saved = await callTool('save_context_preset', {
      name: 'Anchored',
      entries: [{ path: 'src/app.ts', ranges: [{ spec: 'L1:2' }] }],
      openInUi: true,
    });
    expect(saved.isError).toBe(false);
    expect(harness.session.snapshot.outputFormat).toBeUndefined();
    expect(harness.session.snapshot.files[0]?.ranges?.[0]?.anchor).toEqual(
      anchor,
    );

    harness.session.applySync({
      documentTitle: 'Old Split',
      customRoot: '',
      totalSizeAck: false,
      outputFormat: 'xml',
      mode: 'standalone',
      files: [],
    });
    const split = await callTool('save_context_preset', {
      name: 'Anchored Split',
      mode: 'split',
      parts: [
        {
          id: 'part-1',
          title: 'Part 1',
          entries: [{ path: 'src/app.ts', ranges: [{ spec: 'L1:2' }] }],
        },
        {
          id: 'part-2',
          title: 'Part 2',
          entries: [{ path: 'src/extra.ts', mode: 'full' }],
        },
      ],
      openInUi: true,
    });
    expect(split.isError).toBe(false);
    expect(harness.session.snapshot.outputFormat).toBeUndefined();
    expect(harness.session.snapshot.files[0]?.ranges?.[0]?.anchor).toEqual(
      anchor,
    );
  });
});

describe('curate_ui_selection', () => {
  it('replaces and appends selections, including per-range notes, and can stay hidden', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': lines(20),
      'src/extra.ts': 'export const extra = 1;\n',
    });
    use(harness);
    const replaced = await callTool('curate_ui_selection', {
      action: 'replace',
      documentTitle: 'Slice',
      entries: [
        {
          path: 'src/app.ts',
          ranges: [
            {
              spec: 'L2:4',
              prependedText: 'Validates Host and Bearer headers',
            },
          ],
        },
      ],
    });
    expect(replaced.isError).toBe(false);
    expect(state.reveals).toEqual(['demo']);
    expect(harness.session.snapshot.documentTitle).toBe('Slice');
    expect(harness.session.snapshot.files).toHaveLength(1);
    expect(harness.session.snapshot.files[0]?.ranges?.[0]?.prependedText).toBe(
      'Validates Host and Bearer headers',
    );

    const appended = await callTool('curate_ui_selection', {
      action: 'append',
      revealPanel: false,
      entries: [
        { path: 'src/extra.ts', mode: 'full', prependedFileText: 'Helper.' },
      ],
    });
    expect(appended.isError).toBe(false);
    expect(state.reveals).toEqual(['demo']);
    expect(
      harness.session.snapshot.files.map((file) => file.workspaceRelPath),
    ).toEqual(['src/app.ts', 'src/extra.ts']);
    expect(summary(appended).fileCount).toBe(2);
  });

  it('forces a sensitive file to description and does nothing when UI mutation is disabled', async () => {
    const harness = await openFolder(
      'demo',
      { '.env': 'SUPER_SECRET=1\n', 'src/app.ts': 'export const app = 1;\n' },
      {
        forbidden: { '.env': ['fileSize', 'readFileSample', 'readFileBytes'] },
      },
    );
    use(harness);
    harness.session.applySync({
      documentTitle: 'Kept',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const curated = await callTool('curate_ui_selection', {
      entries: [{ path: '.env', mode: 'ranges', ranges: [{ spec: 'L1' }] }],
    });
    expect(curated.isError).toBe(false);
    expect(harness.session.snapshot.files[0]).toMatchObject({
      workspaceRelPath: '.env',
      mode: 'description',
      sensitive: true,
    });
    expect(JSON.stringify(harness.session.snapshot)).not.toContain(
      'SUPER_SECRET',
    );
    expect(harness.access.reads.some((read) => read.path === '.env')).toBe(
      false,
    );

    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, allowUiMutation: false },
    });
    const before = JSON.stringify(harness.session.snapshot.files);
    const reveals = state.reveals.length;
    const denied = await callTool('curate_ui_selection', {
      entries: [{ path: 'src/app.ts', mode: 'full' }],
    });
    expect(denied.isError).toBe(true);
    expect(denied.texts.join('\n')).toContain('allowUiMutation');
    expect(JSON.stringify(harness.session.snapshot.files)).toBe(before);
    expect(state.reveals).toHaveLength(reveals);
  });

  it('clears the preset name on replace and keeps the Git ref on append', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
      'src/extra.ts': 'export const extra = 1;\n',
    });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Kept',
      customRoot: '',
      totalSizeAck: false,
      gitDiffBaseRef: 'main',
      activePresetName: 'Old',
      activePresetScope: 'local',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const appended = await callTool('curate_ui_selection', {
      action: 'append',
      revealPanel: false,
      entries: [{ path: 'src/extra.ts', mode: 'full' }],
    });
    expect(appended.isError).toBe(false);
    expect(harness.session.snapshot.gitDiffBaseRef).toBe('main');
    expect(harness.session.snapshot.activePresetName).toBe('Old');

    const replaced = await callTool('curate_ui_selection', {
      action: 'replace',
      revealPanel: false,
      entries: [{ path: 'src/app.ts', mode: 'full' }],
    });
    expect(replaced.isError).toBe(false);
    expect(harness.session.snapshot.gitDiffBaseRef).toBe('main');
    expect(harness.session.snapshot.activePresetName).toBeUndefined();
    expect(harness.session.snapshot.activePresetScope).toBeUndefined();
  });

  it('stages a split bundle in the UI without writing a preset', async () => {
    const harness = await openFolder('demo', {
      'src/db.ts': 'export const schema = 1;\n',
      'src/api.ts': 'export const handler = 2;\n',
      'src/extra.ts': 'export const extra = 3;\n',
    });
    use(harness);
    const writesBefore = harness.files.writes;
    const mementoBefore = harness.memento.updates;
    const replaced = await callTool('curate_ui_selection', {
      action: 'replace',
      mode: 'split',
      targetPartMaxKB: 190,
      revealPanel: false,
      documentTitle: 'Split Slice',
      parts: [
        {
          id: 'schemas',
          title: 'Schemas',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
        {
          id: 'handlers',
          title: 'Handlers',
          entries: [{ path: 'src/api.ts', mode: 'full' }],
        },
      ],
    });
    expect(replaced.isError).toBe(false);
    expect((replaced.json as { mode?: string; partCount?: number }).mode).toBe(
      'split',
    );
    expect((replaced.json as { partCount?: number }).partCount).toBe(2);
    expect(harness.session.snapshot.mode).toBe('split');
    expect(harness.session.snapshot.documentTitle).toBe('Split Slice');
    expect(harness.session.snapshot.targetPartMaxKB).toBe(190);
    expect(
      harness.session.snapshot.parts?.map((part) => ({
        id: part.id,
        filePaths: part.filePaths,
      })),
    ).toEqual([
      { id: 'schemas', filePaths: ['src/db.ts'] },
      { id: 'handlers', filePaths: ['src/api.ts'] },
    ]);
    expect(harness.files.writes).toBe(writesBefore);
    expect(harness.memento.updates).toBe(mementoBefore);

    const appended = await callTool('curate_ui_selection', {
      action: 'append',
      mode: 'split',
      revealPanel: false,
      parts: [
        {
          id: 'extra',
          title: 'Extra',
          entries: [{ path: 'src/extra.ts', mode: 'full' }],
        },
      ],
    });
    expect(appended.isError).toBe(false);
    expect(harness.session.snapshot.mode).toBe('split');
    expect(harness.session.snapshot.parts?.map((part) => part.id)).toEqual([
      'schemas',
      'handlers',
      'extra',
    ]);
    expect(
      harness.session.snapshot.files.map((file) => file.workspaceRelPath),
    ).toEqual(['src/db.ts', 'src/api.ts', 'src/extra.ts']);
  });
});

describe('workspace folders', () => {
  it('requires a folder name when several workspaces are open', async () => {
    const alpha = await openFolder('alpha', {
      'src/a.ts': 'export const a = 1;\n',
    });
    const beta = await openFolder('beta', {
      'src/b.ts': 'export const b = 1;\n',
    });
    state.workspaces = [
      { name: 'alpha', session: alpha.session },
      { name: 'beta', session: beta.session },
    ];
    const missing = await callTool('list_context_presets');
    expect(missing.isError).toBe(true);
    expect(missing.texts.join('\n')).toContain('alpha');
    expect(missing.texts.join('\n')).toContain('beta');

    state.active = 'beta';
    beta.session.applySync({
      documentTitle: 'Beta',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/b.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const active = await callTool('get_active_context');
    expect(active.isError).toBe(false);
    expect(active.texts[0]).toContain('export const b = 1;');

    const named = await callTool('generate_context_bundle', {
      workspaceFolder: 'alpha',
      paths: ['src/a.ts'],
    });
    expect(named.isError).toBe(false);
    expect(named.texts[0]).toContain('export const a = 1;');

    state.workspaces = [
      { name: 'app', session: alpha.session },
      { name: 'app', session: beta.session },
    ];
    const duplicate = await callTool('list_context_presets', {
      workspaceFolder: 'app',
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.texts.join('\n')).toContain(
      'More than one workspace folder is named "app"',
    );
  });

  it('uses the unified session when workspaceFolder is omitted and keeps an explicit folder unprefixed', async () => {
    const api = await openFolder('api', {
      'src/auth.ts': 'export const auth = 1;\n',
    });
    const web = await openFolder('web', {
      'src/Login.tsx': 'export const Login = 1;\n',
    });
    const unifiedFiles = {
      'api/src/auth.ts': 'export const auth = 1;\n',
      'web/src/Login.tsx': 'export const Login = 1;\n',
    };
    const unified = new BuilderSession({
      folderName: 'All Workspaces (2)',
      access: trackingAccess(unifiedFiles, {}),
      config: testConfig(),
      presetStore: new PresetStore(
        memoryMemento(),
        memoryFiles(),
        () => '2026-11-25T08:00:00.000Z',
      ),
      tree: await scanWorkspace(createMemoryWorkspaceFs(unifiedFiles)),
      isMultiRoot: true,
      scopeId: 'all',
    });
    unified.applySync({
      documentTitle: 'All',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'api/src/auth.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
        {
          workspaceRelPath: 'web/src/Login.tsx',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    api.session.applySync({
      documentTitle: 'API',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/auth.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    state.workspaces = [
      { name: 'all', session: unified },
      { name: 'api', session: api.session },
      { name: 'web', session: web.session },
    ];
    state.active = 'api';

    const active = await callTool('get_active_context');
    expect(active.isError).toBe(false);
    expect(active.texts.join('\n')).toContain('api/src/auth.ts');
    expect(active.texts.join('\n')).toContain('web/src/Login.tsx');

    const scoped = await callTool('get_active_context', {
      workspaceFolder: 'api',
    });
    expect(scoped.isError).toBe(false);
    expect(scoped.texts.join('\n')).toContain('src/auth.ts');
    expect(scoped.texts.join('\n')).not.toContain('web/src/Login.tsx');
    expect(scoped.texts.join('\n')).not.toContain('api/src/auth.ts');

    const curated = await callTool('curate_ui_selection', {
      action: 'replace',
      revealPanel: false,
      entries: [{ path: 'api/src/auth.ts' }, { path: 'web/src/Login.tsx' }],
    });
    expect(curated.isError).toBe(false);
    expect(unified.snapshot.files.map((file) => file.workspaceRelPath)).toEqual(
      ['api/src/auth.ts', 'web/src/Login.tsx'],
    );
    expect(
      api.session.snapshot.files.map((file) => file.workspaceRelPath),
    ).toEqual(['src/auth.ts']);
  });
});

describe('inline redaction and output format', () => {
  const secret = `sk-${'a'.repeat(24)}`;

  it('masks secrets in active and generated bundles and can render XML', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': `export const key = '${secret}';\n`,
    });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Secrets',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const active = await callTool('get_active_context');
    expect(active.isError).toBe(false);
    expect(active.texts[0]).toContain('<REDACTED>');
    expect(active.texts[0]).not.toContain(secret);

    const xml = await callTool('get_active_context', { outputFormat: 'xml' });
    expect(xml.texts[0]).toContain('<context');
    expect(xml.texts[0]).toContain('<REDACTED>');
    expect(xml.texts[0]).not.toContain(secret);

    const generated = await callTool('generate_context_bundle', {
      paths: ['src/app.ts'],
    });
    expect(generated.texts[0]).toContain('<REDACTED>');
    expect(generated.texts[0]).not.toContain(secret);
  });

  it('leaves a key intact when inline redaction is disabled', async () => {
    const harness = await openFolder(
      'demo',
      { 'src/app.ts': `export const key = '${secret}';\n` },
      { config: { enableInlineRedaction: false } },
    );
    use(harness);
    const generated = await callTool('generate_context_bundle', {
      paths: ['src/app.ts'],
    });
    expect(generated.isError).toBe(false);
    expect(generated.texts[0]).toContain(secret);
  });
});

describe('get_preset_context drift warnings', () => {
  it('reports a missing file and a relocated range', async () => {
    const original = 'alpha\nbeta\n';
    const files: Record<string, string> = { 'src/app.ts': original };
    const harness = await openFolder('demo', files);
    use(harness);
    const anchor = computeRangeAnchor(splitLines(original), 1, 2);
    if (anchor === undefined) {
      throw new Error('expected an anchor');
    }
    await harness.session.presetStore.save('local', 'Auth', {
      documentTitle: 'Auth',
      customRoot: '',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:2', anchor }],
        },
        { workspaceRelPath: 'src/missing.ts', mode: 'full' },
      ],
    });
    files['src/app.ts'] = `pad\n${original}`;
    const reply = await callTool('get_preset_context', { name: 'Auth' });
    expect(reply.isError).toBe(false);
    const drift = driftWarnings(reply);
    expect(drift).toContain('src/missing.ts no longer exists on disk');
    expect(
      drift.some((warning) =>
        warning.includes('src/app.ts L1:2 drifted; relocated to L'),
      ),
    ).toBe(true);
    expect(drift.some((warning) => warning.includes('suggested'))).toBe(false);
  });

  it('does not read a tampered preset range on a sensitive file', async () => {
    const harness = await openFolder(
      'demo',
      { '.env': 'SUPER_SECRET=1\n', 'src/app.ts': 'export const app = 1;\n' },
      {
        forbidden: { '.env': ['fileSize', 'readFileSample', 'readFileBytes'] },
      },
    );
    use(harness);
    await harness.session.presetStore.save('shared', 'Tampered', {
      documentTitle: 'Tampered',
      customRoot: '',
      files: [
        {
          workspaceRelPath: '.env',
          mode: 'ranges',
          ranges: [
            {
              spec: 'L1:4',
              anchor: {
                sliceHash: 'deadbeef',
                headLine: 'SUPER_SECRET=1',
                tailLine: 'SUPER_SECRET=1',
                spanLength: 1,
              },
            },
          ],
        },
      ],
    });
    const reply = await callTool('get_preset_context', {
      name: 'Tampered',
      scope: 'shared',
    });
    expect(reply.isError).toBe(false);
    expect(reply.texts.join('\n')).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(reply.texts.join('\n')).not.toContain('SUPER_SECRET');
    expect(
      driftWarnings(reply).some((warning) => warning.includes('SUPER_SECRET')),
    ).toBe(false);
    expect(harness.access.reads.some((read) => read.path === '.env')).toBe(
      false,
    );
  });

  it('falls back to the workspace root when a standalone preset custom root was deleted', async () => {
    const harness = await openFolder('demo', {
      'src/app.ts': 'export const app = 1;\n',
    });
    use(harness);
    await harness.session.presetStore.save('local', 'Moved', {
      documentTitle: 'Moved',
      customRoot: 'packages/gone',
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'full' }],
    });
    const reply = await callTool('get_preset_context', { name: 'Moved' });
    expect(reply.isError).toBe(false);
    expect(reply.texts.join('\n')).toContain('export const app = 1;');
    const body = reply.json as { customRoot?: string; warnings?: string[] };
    expect(body.customRoot).toBe('');
    expect(body.warnings ?? []).toContain(
      'Custom root "packages/gone" no longer exists; fell back to workspace root.',
    );
  });

  it('serves tools/list and prompts/list without waiting on a slow 500ms workspace scan', async () => {
    const files = { 'src/app.ts': 'export const slow = true;\n' };
    let scanCount = 0;
    let scanCompleted = false;
    const access = trackingAccess(files, {});
    const session = new BuilderSession({
      folderName: 'slow',
      access,
      config: testConfig(),
      presetStore: new PresetStore(
        memoryMemento(),
        memoryFiles(),
        () => '2026-11-25T08:00:00.000Z',
      ),
      scanTree: async () => {
        scanCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 500));
        const tree = await scanWorkspace(createMemoryWorkspaceFs(files));
        scanCompleted = true;
        return tree;
      },
    });
    state.workspaces = [{ name: 'slow', session }];
    void session.ensureTreeScanned();

    const startedAt = Date.now();
    const tools = await rpc('tools/list');
    const prompts = await rpc('prompts/list');
    const elapsedMs = Date.now() - startedAt;

    expect(names(tools, 'tools')).toContain('generate_context_bundle');
    expect(names(prompts, 'prompts')).toEqual([
      'curate',
      'curate-kb',
      'preset',
    ]);
    expect(scanCompleted).toBe(false);
    expect(elapsedMs).toBeLessThan(200);

    const bundleReply = await callTool('generate_context_bundle', {
      workspaceFolder: 'slow',
      paths: ['src/app.ts'],
    });
    expect(bundleReply.isError).toBe(false);
    expect(scanCompleted).toBe(true);
    expect(scanCount).toBe(1);
    expect(bundleReply.texts[0]).toContain('export const slow = true;');
  });
});

describe('split presets and crystallize_context_snapshot', () => {
  it('saves, lists, and renders split *.ctx.yaml presets with partId filtering and 1:1 enforcement', async () => {
    const harness = await openFolder('demo', {
      'src/db.ts': 'export const schema = 1;\n',
      'src/api.ts': 'export const handler = 2;\n',
    });
    use(harness);

    const duplicate = await callTool('save_context_preset', {
      name: 'Dup Split',
      mode: 'split',
      scope: 'shared',
      parts: [
        {
          id: 'part-1',
          title: 'Part 1',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
        {
          id: 'part-2',
          title: 'Part 2',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
      ],
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.texts.join('\n')).toContain('only belong to one part');

    const saved = await callTool('save_context_preset', {
      name: 'Auth Split',
      mode: 'split',
      scope: 'shared',
      targetDirectory: 'apps/api/presets',
      targetPartMaxKB: 190,
      documentPreamble: 'Shared split overview.',
      parts: [
        {
          id: 'schemas',
          title: 'Auth - Part 1: Schemas',
          preamble: 'Database definitions.',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
        {
          id: 'handlers',
          title: 'Auth - Part 2: Handlers',
          entries: [{ path: 'src/api.ts', mode: 'full' }],
        },
      ],
      openInUi: false,
    });
    expect(saved.isError).toBe(false);
    const savedJson = saved.json as {
      mode: string;
      partCount: number;
      filePath?: string;
      parts: { id: string; fileCount: number }[];
    };
    expect(savedJson.mode).toBe('split');
    expect(savedJson.partCount).toBe(2);
    expect(savedJson.filePath).toBe('apps/api/presets/auth-split.ctx.yaml');
    expect(savedJson.parts.map((p) => p.id)).toEqual(['schemas', 'handlers']);
    expect(
      harness.files.entries.has('apps/api/presets/auth-split.ctx.yaml'),
    ).toBe(true);

    const listed = await callTool('list_context_presets');
    expect(listed.isError).toBe(false);
    const rows = listed.json as {
      name: string;
      mode: string;
      targetPartMaxKB?: number;
      parts?: { id: string; title: string; fileCount: number }[];
    }[];
    expect(rows[0]).toMatchObject({
      name: 'Auth Split',
      mode: 'split',
      targetPartMaxKB: 190,
      parts: [
        { id: 'schemas', title: 'Auth - Part 1: Schemas', fileCount: 1 },
        { id: 'handlers', title: 'Auth - Part 2: Handlers', fileCount: 1 },
      ],
    });

    const singlePart = await callTool('get_preset_context', {
      name: 'Auth Split',
      scope: 'shared',
      partId: 'handlers',
    });
    expect(singlePart.isError).toBe(false);
    expect(singlePart.texts[0]).toContain('Part 2 of 2');
    expect(singlePart.texts[0]).toContain('export const handler = 2;');
    expect(singlePart.texts[0]).not.toContain('export const schema = 1;');

    const missingPart = await callTool('get_preset_context', {
      name: 'Auth Split',
      scope: 'shared',
      partId: 'nope',
    });
    expect(missingPart.isError).toBe(true);
    expect(missingPart.texts.join('\n')).toContain('was not found');

    const allParts = await callTool('get_preset_context', {
      name: 'Auth Split',
      scope: 'shared',
    });
    expect(allParts.isError).toBe(false);
    expect(allParts.texts).toHaveLength(4);
    expect(allParts.texts[0]).toContain('Split Context Index');
    expect(allParts.texts[1]).toContain('export const schema = 1;');
    expect(allParts.texts[2]).toContain('export const handler = 2;');
    expect((allParts.json as { totalParts: number }).totalParts).toBe(2);
  });

  it('returns the split context index before part bodies from get_preset_context', async () => {
    const harness = await openFolder('demo', {
      'src/db.ts': 'export const schema = 1;\n',
      'src/api.ts': 'export const handler = 2;\n',
    });
    use(harness);
    const saved = await callTool('save_context_preset', {
      name: 'Auth Split',
      mode: 'split',
      scope: 'shared',
      parts: [
        {
          id: 'schemas',
          title: 'Auth - Part 1: Schemas',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
        {
          id: 'handlers',
          title: 'Auth - Part 2: Handlers',
          entries: [{ path: 'src/api.ts', mode: 'full' }],
        },
      ],
      openInUi: false,
    });
    expect(saved.isError).toBe(false);

    const allParts = await callTool('get_preset_context', {
      name: 'Auth Split',
      scope: 'shared',
    });
    expect(allParts.isError).toBe(false);
    expect(allParts.texts[0]).toContain('Split Context Index');
    expect(allParts.texts[1]).toContain('export const schema = 1;');
    expect(allParts.texts[2]).toContain('export const handler = 2;');
  });

  it('crystallizes active context and split presets, gated by allowPresetMutation', async () => {
    const harness = await openFolder('demo', {
      'src/db.ts': 'export const schema = 1;\n',
      'src/api.ts': 'export const handler = 2;\n',
    });
    use(harness);
    harness.session.applySync({
      documentTitle: 'Active Snapshot',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/db.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });

    const activeSnap = await callTool('crystallize_context_snapshot', {
      source: 'active',
      snapshotsDir: 'docs/snapshots',
    });
    expect(activeSnap.isError).toBe(false);
    const activeJson = activeSnap.json as {
      source: string;
      writtenFiles: { path: string }[];
      metadata: { gitSha?: string };
    };
    expect(activeJson.source).toBe('active');
    expect(activeJson.metadata.gitSha).toBe('a1b2c3d');
    expect(activeJson.writtenFiles[0]?.path).toBe(
      'docs/snapshots/2026-11-27-active-snapshot.md',
    );
    expect(
      state.snapshots.get('docs/snapshots/2026-11-27-active-snapshot.md'),
    ).toContain('git_sha="a1b2c3d"');

    await callTool('save_context_preset', {
      name: 'Auth Split',
      mode: 'split',
      scope: 'shared',
      targetPartMaxKB: 180,
      parts: [
        {
          id: 'schemas',
          title: 'Part 1',
          entries: [{ path: 'src/db.ts', mode: 'full' }],
        },
        {
          id: 'handlers',
          title: 'Part 2',
          entries: [{ path: 'src/api.ts', mode: 'full' }],
        },
      ],
      openInUi: true,
    });
    expect(harness.session.snapshot.mode).toBe('split');
    expect(harness.session.snapshot.targetPartMaxKB).toBe(180);
    expect(harness.session.snapshot.parts?.map((p) => p.id)).toEqual([
      'schemas',
      'handlers',
    ]);

    const standaloneSaved = await callTool('save_context_preset', {
      name: 'Auth Standalone',
      scope: 'shared',
      entries: [{ path: 'src/db.ts', mode: 'full' }],
      openInUi: false,
    });
    expect(standaloneSaved.isError).toBe(false);
    const standaloneSnap = await callTool('crystallize_context_snapshot', {
      source: 'preset',
      presetName: 'Auth Standalone',
      scope: 'shared',
    });
    expect(standaloneSnap.isError).toBe(false);
    expect(state.lastCrystallizeInput?.sourcePaths).toEqual(['src/db.ts']);
    const loadedStandalone = await harness.session.presetStore.load();
    const standalonePreset = loadedStandalone.presets.find(
      (preset) => preset.name === 'Auth Standalone',
    );
    if (standalonePreset?.multiRoot === true) {
      expect(state.lastCrystallizeInput?.ownerFolderKey).toBeUndefined();
    } else if (standalonePreset?.ownerFolderKey !== undefined) {
      expect(state.lastCrystallizeInput?.ownerFolderKey).toBe(
        standalonePreset.ownerFolderKey,
      );
    }

    const splitSnap = await callTool('crystallize_context_snapshot', {
      source: 'preset',
      presetName: 'Auth Split',
      scope: 'shared',
    });
    expect(splitSnap.isError).toBe(false);
    expect(state.lastCrystallizeInput?.sourcePaths).toEqual([
      'src/db.ts',
      'src/api.ts',
    ]);
    const loadedSplit = await harness.session.presetStore.load();
    const splitPreset = loadedSplit.presets.find(
      (preset) => preset.name === 'Auth Split',
    );
    if (splitPreset?.multiRoot === true) {
      expect(state.lastCrystallizeInput?.ownerFolderKey).toBeUndefined();
    } else if (splitPreset?.ownerFolderKey !== undefined) {
      expect(state.lastCrystallizeInput?.ownerFolderKey).toBe(
        splitPreset.ownerFolderKey,
      );
    }
    const splitJson = splitSnap.json as { writtenFiles: { path: string }[] };
    expect(splitJson.writtenFiles.map((f) => f.path)).toEqual([
      '.ccb/snapshots/2026-11-27-auth-split/part-0-index.md',
      '.ccb/snapshots/2026-11-27-auth-split/part-1-schemas.md',
      '.ccb/snapshots/2026-11-27-auth-split/part-2-handlers.md',
    ]);
    const indexDoc = state.snapshots.get(
      '.ccb/snapshots/2026-11-27-auth-split/part-0-index.md',
    );
    expect(indexDoc).toContain('git_sha="a1b2c3d"');
    expect(indexDoc).toContain('## Aggregated File Tree');
    expect(indexDoc).toContain('`part-1-schemas.md`');
    expect(indexDoc).toContain('`part-2-handlers.md`');

    // Crystallizing active context while active session is in split mode emits split snapshot + index.
    const activeSplitSnap = await callTool('crystallize_context_snapshot', {
      source: 'active',
      snapshotsDir: 'docs/active-split',
    });
    expect(activeSplitSnap.isError).toBe(false);
    const activeSplitJson = activeSplitSnap.json as {
      mode: string;
      writtenFiles: { path: string }[];
    };
    expect(activeSplitJson.mode).toBe('split');
    expect(activeSplitJson.writtenFiles.map((f) => f.path)).toEqual([
      'docs/active-split/2026-11-27-auth-split/part-0-index.md',
      'docs/active-split/2026-11-27-auth-split/part-1-schemas.md',
      'docs/active-split/2026-11-27-auth-split/part-2-handlers.md',
    ]);

    // curate_ui_selection with append keeps split mode; replace resets to standalone.
    const appended = await callTool('curate_ui_selection', {
      action: 'append',
      entries: [{ path: 'src/db.ts', mode: 'full' }],
      revealPanel: false,
    });
    expect(appended.isError).toBe(false);
    expect(harness.session.snapshot.mode).toBe('split');
    expect(harness.session.snapshot.parts?.map((p) => p.id)).toEqual([
      'schemas',
      'handlers',
    ]);

    const replaced = await callTool('curate_ui_selection', {
      action: 'replace',
      entries: [{ path: 'src/db.ts', mode: 'full' }],
      revealPanel: false,
    });
    expect(replaced.isError).toBe(false);
    expect(harness.session.snapshot.mode).toBe('standalone');
    expect(harness.session.snapshot.parts).toBeUndefined();

    harness.session.setConfig({
      ...harness.session.config,
      mcp: { ...harness.session.config.mcp, allowPresetMutation: false },
    });
    const denied = await callTool('crystallize_context_snapshot', {
      source: 'active',
    });
    expect(denied.isError).toBe(true);
    expect(denied.texts.join('\n')).toContain('allowPresetMutation');
  });

  it('reads an active split session without the single-document hard limit', async () => {
    const partBody = `${'token '.repeat(180)}\n`;
    const harness = await openFolder(
      'demo',
      {
        'src/part-one.ts': partBody,
        'src/part-two.ts': partBody,
        'src/extra.ts': 'export const extra = 1;\n',
      },
      { config: { totalHardLimitKB: 2 } },
    );
    use(harness);
    harness.session.applySync({
      mode: 'split',
      documentTitle: 'Split Active',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/part-one.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
        {
          workspaceRelPath: 'src/part-two.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
      parts: [
        { id: 'part-1', title: 'Part 1', filePaths: ['src/part-one.ts'] },
        { id: 'part-2', title: 'Part 2', filePaths: ['src/part-two.ts'] },
      ],
    });

    const activeText = await readResource();
    expect(activeText).toContain('part-one.ts');
    expect(activeText).toContain('part-two.ts');
    expect(activeText).toContain('Split Context Index');
    expect(activeText).not.toContain('hard size limit');

    const both = await callTool('get_active_context', {});
    expect(both.isError).toBe(false);
    expect(both.texts.join('\n')).toContain('part-one.ts');
    expect(both.texts.join('\n')).toContain('part-two.ts');
    expect((both.json as { mode?: string; partCount?: number }).mode).toBe(
      'split',
    );
    expect((both.json as { partCount?: number }).partCount).toBe(2);

    const second = await callTool('get_active_context', { partId: 'part-2' });
    expect(second.isError).toBe(false);
    expect(second.texts[0]).toContain('part-two.ts');
    expect(second.texts[0]).not.toContain('part-one.ts');

    const curated = await callTool('curate_ui_selection', {
      action: 'append',
      entries: [{ path: 'src/extra.ts', mode: 'full' }],
    });
    expect(curated.isError).toBe(false);
    const curatedJson = curated.json as {
      totalDocBytes?: number;
      warnings?: string[];
      mode?: string;
    };
    expect(curatedJson.totalDocBytes ?? 0).toBeGreaterThan(0);
    expect(curatedJson.mode).toBe('split');
    expect((curatedJson.warnings ?? []).join('\n')).not.toContain(
      'hard size limit',
    );
  });

  it('supports find_related_files, taskTemplateId, and scrubReplacements in MCP tools', async () => {
    const harness = await openFolder('demo', {
      'src/acmeEntry.ts':
        "import { helper } from './acmeHelper';\nexport const org = 'AcmeCorp';\n",
      'src/acmeHelper.ts': "export const helper = () => 'AcmeCorp';\n",
    });
    use(harness);

    const related = await callTool('find_related_files', {
      path: 'src/acmeEntry.ts',
    });
    expect(related.isError).toBe(false);
    expect(related.json).toEqual({
      sourcePath: 'src/acmeEntry.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/acmeHelper.ts', relationship: 'imports' },
      ],
    });

    const generated = await callTool('generate_context_bundle', {
      paths: ['src/acmeEntry.ts'],
      documentTitle: 'AcmeCorp Audit',
      taskTemplateId: 'review',
      scrubReplacements: { AcmeCorp: 'ClientOrg', acme: 'client' },
    });
    expect(generated.isError).toBe(false);
    expect(generated.texts[0]).toContain('# ClientOrg Audit');
    expect(generated.texts[0]).toContain('### `src/clientEntry.ts`');
    expect(generated.texts[0]).toContain("export const org = 'ClientOrg';");
    expect(generated.texts[0]).toContain('## Task Instructions');
    expect(generated.texts[0]).not.toContain('AcmeCorp');

    const saved = await callTool('save_context_preset', {
      name: 'Client Review',
      scope: 'shared',
      entries: [{ path: 'src/acmeEntry.ts', mode: 'outline' }],
      taskTemplateId: 'review',
      scrubReplacements: { AcmeCorp: 'ClientOrg' },
      openInUi: false,
    });
    expect(saved.isError).toBe(false);
    const presetBundle = await callTool('get_preset_context', {
      name: 'Client Review',
      scope: 'shared',
    });
    expect(presetBundle.isError).toBe(false);
    expect(presetBundle.texts[0]).toContain('### `src/acmeEntry.ts` (outline)');
    expect(presetBundle.texts[0]).toContain('## Task Instructions');
  });

  it('returns no related files and does not read sensitive or binary paths', async () => {
    const harness = await openFolder(
      'demo',
      {
        '.env': 'SUPER_SECRET=1\n',
        'assets/logo.png': 'not-a-real-png',
        'src/app.ts': "import { helper } from './helper';\n",
        'src/helper.ts': 'export const helper = 1;\n',
      },
      {
        forbidden: {
          '.env': ['fileSize', 'readFileSample', 'readFileBytes'],
          'assets/logo.png': ['fileSize', 'readFileSample', 'readFileBytes'],
        },
      },
    );
    use(harness);

    const secret = await callTool('find_related_files', { path: '.env' });
    expect(secret.isError).toBe(false);
    expect(secret.json).toEqual({ sourcePath: '.env', relatedFiles: [] });

    const binary = await callTool('find_related_files', {
      path: 'assets/logo.png',
    });
    expect(binary.isError).toBe(false);
    expect(binary.json).toEqual({
      sourcePath: 'assets/logo.png',
      relatedFiles: [],
    });
    expect(
      harness.access.reads.filter(
        (read) => read.path === '.env' || read.path === 'assets/logo.png',
      ),
    ).toEqual([]);
  });

  it('resolves tsconfig path aliases and imported-by callers in the headless fallback', async () => {
    const harness = await openFolder(
      'demo',
      {
        'tsconfig.json': `{
          "compilerOptions": {
            "baseUrl": ".",
            "paths": { "@/*": ["src/*"] }
          }
        }`,
        'src/app.ts': "import { helper } from '@/helper';\n",
        'src/helper.ts': 'export const helper = 1;\n',
        'src/caller.ts': "import { helper } from '@/helper';\n",
        'src/secret.ts':
          "import { helper } from '@/helper';\nexport const token = 1;\n",
      },
      {
        config: {
          sensitiveFiles: {
            ...DEFAULT_CONFIG.sensitiveFiles,
            '**/secret.ts': 'Secret source omitted.',
          },
        },
        forbidden: {
          'src/secret.ts': ['fileSize', 'readFileSample', 'readFileBytes'],
        },
      },
    );
    use(harness);

    const related = await callTool('find_related_files', {
      path: 'src/helper.ts',
    });
    expect(related.isError).toBe(false);
    expect(related.json).toEqual({
      sourcePath: 'src/helper.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/app.ts', relationship: 'imported-by' },
        { workspaceRelPath: 'src/caller.ts', relationship: 'imported-by' },
      ],
    });

    const fromApp = await callTool('find_related_files', {
      path: 'src/app.ts',
    });
    expect(fromApp.isError).toBe(false);
    expect(fromApp.json).toEqual({
      sourcePath: 'src/app.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/helper.ts', relationship: 'imports' },
      ],
    });
    expect(
      harness.access.reads.filter((read) => read.path === 'src/secret.ts'),
    ).toEqual([]);
  });

  it('does not reuse headless related-file caches across demo sessions or after setTree', async () => {
    const first = await openFolder('demo', {
      'tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["src/*"] }
        }
      }`,
      'src/app.ts': "import { helper } from '@/helper';\n",
      'src/helper.ts': 'export const helper = 1;\n',
      'lib/helper.ts': 'export const helper = 2;\n',
    });
    use(first);

    const firstFromApp = await callTool('find_related_files', {
      path: 'src/app.ts',
    });
    expect(firstFromApp.isError).toBe(false);
    expect(firstFromApp.json).toEqual({
      sourcePath: 'src/app.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/helper.ts', relationship: 'imports' },
      ],
    });
    const firstCallers = await callTool('find_related_files', {
      path: 'src/helper.ts',
    });
    expect(firstCallers.json).toEqual({
      sourcePath: 'src/helper.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/app.ts', relationship: 'imported-by' },
      ],
    });

    const secondFiles: Record<string, string> = {
      'tsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["lib/*"] }
        }
      }`,
      'src/app.ts': "import { helper } from '@/helper';\n",
      'src/helper.ts': 'export const helper = 1;\n',
      'lib/helper.ts': 'export const helper = 2;\n',
    };
    const second = await openFolder('demo', secondFiles);
    use(second);

    const secondFromApp = await callTool('find_related_files', {
      path: 'src/app.ts',
    });
    expect(secondFromApp.isError).toBe(false);
    expect(secondFromApp.json).toEqual({
      sourcePath: 'src/app.ts',
      relatedFiles: [
        { workspaceRelPath: 'lib/helper.ts', relationship: 'imports' },
      ],
    });
    const secondCallers = await callTool('find_related_files', {
      path: 'lib/helper.ts',
    });
    expect(secondCallers.json).toEqual({
      sourcePath: 'lib/helper.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/app.ts', relationship: 'imported-by' },
      ],
    });
    const staleSrcCallers = await callTool('find_related_files', {
      path: 'src/helper.ts',
    });
    expect(staleSrcCallers.json).toEqual({
      sourcePath: 'src/helper.ts',
      relatedFiles: [],
    });

    secondFiles['tsconfig.json'] = `{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@/*": ["src/*"] }
      }
    }`;
    second.session.setTree(
      await scanWorkspace(createMemoryWorkspaceFs(secondFiles)),
    );
    const rescanned = await callTool('find_related_files', {
      path: 'src/app.ts',
    });
    expect(rescanned.isError).toBe(false);
    expect(rescanned.json).toEqual({
      sourcePath: 'src/app.ts',
      relatedFiles: [
        { workspaceRelPath: 'src/helper.ts', relationship: 'imports' },
      ],
    });
  });
});

describe('knowledge bases MCP tools & prompt', () => {
  const tempRoots: string[] = [];

  async function makeDiskWorkspace(
    files: Record<string, string>,
  ): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ccb-mcp-kb-'));
    tempRoots.push(dir);
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, ...relPath.split('/'));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(async () => {
    await Promise.all(
      tempRoots
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('renders the curate-kb prompt with the 4-bullet rubric and staging default', async () => {
    const result = (await rpc('prompts/get', {
      name: 'curate-kb',
      arguments: { focus: 'auth middleware', kbDir: '.ccb/kb/auth' },
    })) as { messages: { content: { text: string } }[] };
    const text = result.messages[0]?.content.text ?? '';
    expect(text).toContain('auth middleware');
    expect(text).toContain('.ccb/kb/auth');
    expect(text).toContain('**Role:**');
    expect(text).toContain('**Key Exports & Contracts:**');
    expect(text).toContain('**Dependencies & Side Effects:**');
    expect(text).toContain('**Invariants & Gotchas:**');
    expect(text).toContain('curate_ui_selection');
  });

  it('upserts, lists, filters stale entries, and stages in UI via openInUi', async () => {
    const files = {
      'src/auth.ts': 'export function verify() { return true; }\n',
      'src/db.ts': 'export const db = {};\n',
    };
    const root = await makeDiskWorkspace(files);
    const harness = await openFolder('demo', files, {
      config: {
        mcp: {
          ...DEFAULT_CONFIG.mcp,
          allowPresetMutation: true,
          presetMutationPolicy: 'always',
        },
      },
    });
    use(harness, 'demo');
    state.kbStores.set(
      'demo',
      createKnowledgeBaseStore(createNodeKbWorkspaceFs(root), {
        now: () => '2026-12-23T12:00:00.000Z',
      }),
    );

    const upserted = await callTool('upsert_knowledge_base', {
      slug: 'auth',
      name: 'Auth & RBAC',
      description: 'Auth lifecycle.',
      entries: [
        { path: 'src/auth.ts', description: '- **Role:** Session guard.' },
        { path: 'src/db.ts', description: '- **Role:** DB client.' },
      ],
      openInUi: true,
    });
    expect(upserted.isError).toBe(false);
    expect(upserted.json).toEqual({
      kbDir: '.ccb/kb/auth',
      anchorRoot: '',
      name: 'Auth & RBAC',
      writtenArtifacts: [
        '.ccb/kb/auth/manifest.kb.yaml',
        '.ccb/kb/auth/src/auth.ts.kb.md',
        '.ccb/kb/auth/src/db.ts.kb.md',
      ],
      deletedArtifacts: [],
      entryCount: 2,
      staleCount: 0,
      missingCount: 0,
    });
    expect(state.kbChanged).toEqual(['demo']);
    expect(state.reveals).toEqual(['demo']);
    expect(harness.session.snapshot.documentTitle).toBe('Auth & RBAC');
    expect(harness.session.snapshot.files).toHaveLength(2);
    expect(harness.session.snapshot.files[0]?.mode).toBe('description');

    // Edit src/auth.ts on disk so it becomes stale
    await writeFile(
      path.join(root, 'src/auth.ts'),
      'export function verify() { return false; }\n',
      'utf8',
    );

    const metadataOnly = await callTool('list_knowledge_bases', {
      statusFilter: 'stale',
      includeDescriptions: false,
    });
    expect(metadataOnly.isError).toBe(false);
    const metaPayload = metadataOnly.json as {
      count: number;
      knowledgeBases: {
        kbDir: string;
        staleCount: number;
        entries: {
          workspaceRelPath: string;
          status: string;
          description?: string;
        }[];
      }[];
    };
    expect(metaPayload.count).toBe(1);
    expect(metaPayload.knowledgeBases[0]?.kbDir).toBe('.ccb/kb/auth');
    expect(metaPayload.knowledgeBases[0]?.staleCount).toBe(1);
    expect(metaPayload.knowledgeBases[0]?.entries).toHaveLength(1);
    expect(metaPayload.knowledgeBases[0]?.entries[0]?.workspaceRelPath).toBe(
      'src/auth.ts',
    );
    expect(metaPayload.knowledgeBases[0]?.entries[0]?.status).toBe('stale');
    expect(
      metaPayload.knowledgeBases[0]?.entries[0]?.description,
    ).toBeUndefined();

    const fullList = await callTool('list_knowledge_bases', {
      kbDir: '.ccb/kb/auth',
      statusFilter: 'fresh',
      includeDescriptions: true,
    });
    expect(fullList.isError).toBe(false);
    const fullPayload = fullList.json as {
      count: number;
      knowledgeBases: {
        entries: { workspaceRelPath: string; description?: string }[];
      }[];
    };
    expect(fullPayload.count).toBe(1);
    expect(fullPayload.knowledgeBases[0]?.entries).toHaveLength(1);
    expect(fullPayload.knowledgeBases[0]?.entries[0]?.workspaceRelPath).toBe(
      'src/db.ts',
    );
    expect(fullPayload.knowledgeBases[0]?.entries[0]?.description).toContain(
      'DB client',
    );
  });

  it('enforces allowPresetMutation and presetMutationPolicy on upsert_knowledge_base', async () => {
    const files = { 'src/app.ts': 'export const app = 1;\n' };
    const root = await makeDiskWorkspace(files);
    const harness = await openFolder('demo', files, {
      config: {
        mcp: {
          ...DEFAULT_CONFIG.mcp,
          allowPresetMutation: false,
          presetMutationPolicy: 'always',
        },
      },
    });
    use(harness, 'demo');
    state.kbStores.set(
      'demo',
      createKnowledgeBaseStore(createNodeKbWorkspaceFs(root)),
    );

    const disabled = await callTool('upsert_knowledge_base', {
      name: 'Core',
      entries: [{ path: 'src/app.ts', description: 'App entry.' }],
    });
    expect(disabled.isError).toBe(true);
    expect(disabled.texts.join('\n')).toContain('allowPresetMutation');

    harness.session.setConfig({
      ...harness.session.config,
      mcp: {
        ...harness.session.config.mcp,
        allowPresetMutation: true,
        presetMutationPolicy: 'never',
      },
    });
    const never = await callTool('upsert_knowledge_base', {
      name: 'Core',
      entries: [{ path: 'src/app.ts', description: 'App entry.' }],
    });
    expect(never.isError).toBe(true);
    expect(never.texts.join('\n')).toContain('never');

    harness.session.setConfig({
      ...harness.session.config,
      mcp: {
        ...harness.session.config.mcp,
        allowPresetMutation: true,
        presetMutationPolicy: 'prompt',
      },
    });
    state.mutationAllowed = false;
    const denied = await callTool('upsert_knowledge_base', {
      name: 'Core',
      entries: [{ path: 'src/app.ts', description: 'App entry.' }],
    });
    expect(denied.isError).toBe(true);
    expect(state.confirmations).toEqual([
      { workspace: 'demo', action: 'upsert_knowledge_base' },
    ]);

    state.mutationAllowed = true;
    const allowed = await callTool('upsert_knowledge_base', {
      name: 'Core',
      entries: [{ path: 'src/app.ts', description: 'App entry.' }],
    });
    expect(allowed.isError).toBe(false);
    expect(state.confirmations).toHaveLength(2);
  });

  it('rejects KB tools in multi-folder and unified multi-root workspaces', async () => {
    const first = await openFolder('alpha', {
      'src/a.ts': 'export const a = 1;\n',
    });
    const second = await openFolder('beta', {
      'src/b.ts': 'export const b = 2;\n',
    });
    state.workspaces = [
      { name: 'alpha', session: first.session },
      { name: 'beta', session: second.session },
    ];

    const listMulti = await callTool('list_knowledge_bases');
    expect(listMulti.isError).toBe(true);
    expect(listMulti.texts.join('\n')).toContain(KB_MULTI_ROOT_MESSAGE);

    const upsertMulti = await callTool('upsert_knowledge_base', {
      name: 'Core',
      entries: [{ path: 'src/a.ts', description: 'A.' }],
    });
    expect(upsertMulti.isError).toBe(true);
    expect(upsertMulti.texts.join('\n')).toContain(KB_MULTI_ROOT_MESSAGE);

    const unifiedSession = new BuilderSession({
      folderName: 'all',
      access: first.access,
      config: testConfig(),
      presetStore: first.session.presetStore,
      tree: first.session.tree,
      isMultiRoot: true,
    });
    state.workspaces = [{ name: 'all', session: unifiedSession }];

    const listUnified = await callTool('list_knowledge_bases');
    expect(listUnified.isError).toBe(true);
    expect(listUnified.texts.join('\n')).toContain(KB_MULTI_ROOT_MESSAGE);
  });

  it('B3: validates inputs and store availability before prompting, and skips workspace scans when allowUiMutation is false', async () => {
    const harness = await openFolder('demo', {
      'src/a.ts': 'export const a = 1;\n',
      '.env': 'API_KEY=secret\n',
    });
    use(harness);
    harness.session.setConfig({
      ...harness.session.config,
      mcp: {
        ...harness.session.config.mcp,
        allowPresetMutation: true,
        presetMutationPolicy: 'prompt',
        allowUiMutation: false,
      },
    });
    state.confirmations = [];

    // 1. Invalid upsert_knowledge_base input (no entries/name/etc.) does not prompt
    const emptyKb = await callTool('upsert_knowledge_base', {});
    expect(emptyKb.isError).toBe(true);
    expect(state.confirmations).toHaveLength(0);

    // 2. Sensitive target file (.env) fails validation before prompt and without reading .env
    const envKb = await callTool('upsert_knowledge_base', {
      name: 'Env',
      entries: [{ path: '.env', description: 'Secrets' }],
    });
    expect(envKb.isError).toBe(true);
    expect(envKb.texts.join('\n')).toMatch(/sensitive/i);
    expect(state.confirmations).toHaveLength(0);
    expect(harness.access.reads.some((r) => r.path === '.env')).toBe(false);

    // 3. Missing KB store returns error before prompting
    state.kbStores.clear();
    const noStoreKb = await callTool('upsert_knowledge_base', {
      name: 'Valid',
      entries: [{ path: 'src/a.ts', description: 'Valid entry' }],
    });
    expect(noStoreKb.isError).toBe(true);
    expect(state.confirmations).toHaveLength(0);

    // 4. Invalid save_context_preset input (blank name) does not prompt
    const badPreset = await callTool('save_context_preset', {
      name: '   ',
      entries: [{ path: 'src/a.ts', mode: 'full' }],
    });
    expect(badPreset.isError).toBe(true);
    expect(state.confirmations).toHaveLength(0);

    // 5. Invalid crystallize_context_snapshot input (missing presetName) does not prompt
    const badSnap = await callTool('crystallize_context_snapshot', {
      source: 'preset',
    });
    expect(badSnap.isError).toBe(true);
    expect(state.confirmations).toHaveLength(0);

    // 6. curate_ui_selection with allowUiMutation: false performs zero reads
    harness.access.reads.length = 0;
    const blockedCurate = await callTool('curate_ui_selection', {
      action: 'replace',
      entries: [{ path: 'src/a.ts', mode: 'full' }],
    });
    expect(blockedCurate.isError).toBe(true);
    expect(harness.access.reads).toHaveLength(0);
  });

  it('warns when upsert_knowledge_base writes outside knowledgeBases.globs', async () => {
    const files = {
      'src/auth.ts': 'export function verify() { return true; }\n',
    };
    const root = await makeDiskWorkspace(files);
    const harness = await openFolder('demo', files, {
      config: {
        mcp: {
          ...DEFAULT_CONFIG.mcp,
          allowPresetMutation: true,
          presetMutationPolicy: 'always',
        },
      },
    });
    use(harness, 'demo');
    state.kbStores.set(
      'demo',
      createKnowledgeBaseStore(createNodeKbWorkspaceFs(root), {
        now: () => '2026-12-23T12:00:00.000Z',
      }),
    );

    const custom = await callTool('upsert_knowledge_base', {
      kbDir: 'docs/custom-kb/auth',
      name: 'Custom Auth',
      entries: [
        { path: 'src/auth.ts', description: '- **Role:** Session guard.' },
      ],
    });
    expect(custom.isError).toBe(false);
    const customPayload = custom.json as { kbDir: string; warning?: string };
    expect(customPayload.kbDir).toBe('docs/custom-kb/auth');
    expect(customPayload.warning).toContain('knowledgeBases.globs');

    const standard = await callTool('upsert_knowledge_base', {
      kbDir: '.ccb/kb/auth',
      name: 'Auth',
      entries: [
        { path: 'src/auth.ts', description: '- **Role:** Session guard.' },
      ],
    });
    expect(standard.isError).toBe(false);
    const standardPayload = standard.json as {
      kbDir: string;
      warning?: string;
    };
    expect(standardPayload.kbDir).toBe('.ccb/kb/auth');
    expect(standardPayload.warning).toBeUndefined();
  });
});

async function openFolder(
  name: string,
  files: Readonly<Record<string, string>>,
  options: {
    config?: Partial<ExtensionConfig>;
    forbidden?: Readonly<Record<string, readonly string[]>>;
  } = {},
): Promise<Harness> {
  const tree = await scanWorkspace(createMemoryWorkspaceFs(files));
  const access = trackingAccess(files, options.forbidden ?? {});
  const memento = memoryMemento();
  const shared = memoryFiles();
  const session = new BuilderSession({
    folderName: name,
    access,
    config: testConfig(options.config),
    presetStore: new PresetStore(
      memento,
      shared,
      () => '2026-11-25T08:00:00.000Z',
    ),
    tree,
  });
  return { session, access, memento, files: shared };
}

function use(harness: Harness, name = 'demo'): void {
  state.workspaces = [{ name, session: harness.session }];
}

function testConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_CONFIG,
    sensitiveFiles: { ...DEFAULT_CONFIG.sensitiveFiles },
    languageOverrides: { ...DEFAULT_CONFIG.languageOverrides },
    mcp: { ...DEFAULT_CONFIG.mcp },
    ...overrides,
  };
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join(
    '\n',
  );
}

function summary(reply: ToolReply): {
  warnings: string[];
  notes: string[];
  missing: string[];
  fileCount: number;
  filePath?: string;
} {
  const value = reply.json;
  if (typeof value !== 'object' || value === null) {
    return { warnings: [], notes: [], missing: [], fileCount: 0 };
  }
  const record = value as Record<string, unknown>;
  return {
    warnings: stringList(record.warnings),
    notes: stringList(record.notes),
    missing: stringList(record.missing),
    fileCount: typeof record.fileCount === 'number' ? record.fileCount : 0,
    filePath: typeof record.filePath === 'string' ? record.filePath : undefined,
  };
}

function driftWarnings(reply: ToolReply): string[] {
  const value = reply.json;
  if (
    typeof value !== 'object' ||
    value === null ||
    !('driftWarnings' in value)
  ) {
    return [];
  }
  return stringList((value as { driftWarnings?: unknown }).driftWarnings);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function trackingAccess(
  files: Readonly<Record<string, string>>,
  forbidden: Readonly<Record<string, readonly string[]>>,
): TrackingAccess {
  const reads: { op: string; path: string }[] = [];
  const bytesOf = (workspaceRelPath: string): Uint8Array => {
    const value = files[workspaceRelPath];
    if (value === undefined) {
      throw new Error(`missing ${workspaceRelPath}`);
    }
    return encoder.encode(value);
  };
  const guard = (op: string, workspaceRelPath: string): void => {
    reads.push({ op, path: workspaceRelPath });
    if (forbidden[workspaceRelPath]?.includes(op)) {
      throw new Error(`forbidden ${op} ${workspaceRelPath}`);
    }
  };
  return {
    reads,
    async fileSize(workspaceRelPath: string): Promise<number> {
      guard('fileSize', workspaceRelPath);
      return bytesOf(workspaceRelPath).byteLength;
    },
    async readFileSample(
      workspaceRelPath: string,
      maxBytes: number,
    ): Promise<Uint8Array> {
      guard('readFileSample', workspaceRelPath);
      return bytesOf(workspaceRelPath).subarray(0, maxBytes);
    },
    async readFileBytes(workspaceRelPath: string): Promise<Uint8Array> {
      guard('readFileBytes', workspaceRelPath);
      return bytesOf(workspaceRelPath);
    },
  };
}

function memoryMemento(): MemoryMemento {
  const values = new Map<string, unknown>();
  return {
    updates: 0,
    get(key: string): unknown {
      return values.get(key);
    },
    async update(key: string, value: unknown): Promise<void> {
      this.updates += 1;
      values.set(key, value);
    },
  };
}

function memoryFiles(): MemoryFiles {
  const entries = new Map<string, string>();
  return {
    entries,
    writes: 0,
    async listFiles(): Promise<readonly string[]> {
      return [...entries.keys()];
    },
    async readText(workspaceRelPath: string): Promise<string | undefined> {
      return entries.get(workspaceRelPath);
    },
    async writeText(workspaceRelPath: string, text: string): Promise<void> {
      entries.set(workspaceRelPath, text);
      this.writes += 1;
    },
    async deleteFile(workspaceRelPath: string): Promise<void> {
      entries.delete(workspaceRelPath);
    },
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolReply> {
  const result = (await rpc('tools/call', { name, arguments: args })) as {
    content?: { text?: string }[];
    isError?: boolean;
  };
  const texts = (result.content ?? []).map((item) => item.text ?? '');
  const last = texts[texts.length - 1] ?? '';
  let json: unknown;
  try {
    json = JSON.parse(last) as unknown;
  } catch {
    json = undefined;
  }
  return { isError: result.isError === true, texts, json };
}

async function readResource(): Promise<string> {
  return (await readResourceMeta()).text;
}

async function readResourceMeta(): Promise<{
  text: string;
  mimeType?: string;
}> {
  const result = (await rpc('resources/read', { uri: 'context://active' })) as {
    contents?: { text?: string; mimeType?: string }[];
  };
  return {
    text: result.contents?.[0]?.text ?? '',
    mimeType: result.contents?.[0]?.mimeType,
  };
}

async function rpc(method: string, params: unknown = {}): Promise<unknown> {
  const response = await post(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  );
  expect(response.status, response.body).toBe(200);
  const payload = JSON.parse(jsonRpcBody(response.body)) as {
    result?: unknown;
    error?: unknown;
  };
  expect(payload.error, response.body).toBeUndefined();
  expect(payload.result).toBeDefined();
  return payload.result;
}

function names(result: unknown, key: string): string[] {
  if (typeof result !== 'object' || result === null || !(key in result)) {
    return [];
  }
  const value = (result as Record<string, unknown>)[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) =>
      typeof item === 'object' && item !== null && 'name' in item
        ? item.name
        : undefined,
    )
    .filter((name): name is string => typeof name === 'string')
    .sort((left, right) => left.localeCompare(right));
}

function post(body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: server.port,
        path: '/mcp',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Authorization: `Bearer ${server.token}`,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        agent: false,
      },
      (res) => {
        collect(res).then(resolve, reject);
      },
    );
    req.setTimeout(5000, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function collect(
  res: IncomingMessage,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    res.on('error', reject);
    res.on('end', () => {
      resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

function jsonRpcBody(body: string): string {
  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((line) => line.length > 0 && line !== '[DONE]');
  const last = data[data.length - 1];
  return last ?? body;
}
