import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import type { BundleWorkspaceAccess } from '../src/headlessBundler';
import {
  BuilderSession,
  curatedSelectionFromSnapshot,
} from '../src/BuilderSession';
import {
  parseSessionSyncPayload,
  PresetStore,
  type PresetMemento,
  type SharedPresetFiles,
} from '@ccb/core/presetStore';

const access: BundleWorkspaceAccess = {
  async readFileBytes(): Promise<Uint8Array> {
    return new Uint8Array();
  },
  async readFileSample(): Promise<Uint8Array> {
    return new Uint8Array();
  },
  async fileSize(): Promise<number> {
    return 0;
  },
};

function openSession(): BuilderSession {
  const memento: PresetMemento = {
    get(): unknown {
      return undefined;
    },
    async update(): Promise<void> {
      return undefined;
    },
  };
  const files: SharedPresetFiles = {
    async listFiles(): Promise<readonly string[]> {
      return [];
    },
    async readText(): Promise<string | undefined> {
      return undefined;
    },
    async writeText(): Promise<void> {
      return undefined;
    },
    async deleteFile(): Promise<void> {
      return undefined;
    },
  };
  const session = new BuilderSession({
    folderName: 'demo',
    access,
    config: DEFAULT_CONFIG,
    presetStore: new PresetStore(
      memento,
      files,
      () => '2026-11-27T00:00:00.000Z',
    ),
    tree: {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [],
    },
  });
  session.setPanelOpen(true);
  return session;
}

describe('BuilderSession.seedPaths', () => {
  it('replaces a split preset session with a fresh standalone selection', () => {
    const session = openSession();
    session.applySync({
      mode: 'split',
      documentTitle: 'Architecture',
      documentPreamble: 'Shared context',
      customRoot: 'src',
      totalSizeAck: true,
      targetPartMaxKB: 120,
      gitDiffBaseRef: 'main',
      outputFormat: 'xml',
      activePresetName: 'Arch Split',
      activePresetScope: 'shared',
      activePresetFilePath: 'presets/arch.ctx.yaml',
      telemetry: {
        totalDocBytes: 10,
        estimatedTokens: 3,
        redactedMatchCount: 0,
        hasSoftWarning: false,
      },
      files: [
        {
          workspaceRelPath: 'README.md',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
      parts: [{ id: 'api-part', title: 'Part 1', filePaths: ['README.md'] }],
    });

    session.seedPaths(['src/app.ts']);
    const snapshot = session.snapshot;

    expect(snapshot.isPanelOpen).toBe(true);
    expect(snapshot.documentTitle).toBe(DEFAULT_CONFIG.documentTitle);
    expect(snapshot.documentPreamble).toBe('');
    expect(snapshot.customRoot).toBe('');
    expect(snapshot.totalSizeAck).toBe(false);
    expect(snapshot.mode).toBeUndefined();
    expect(snapshot.parts).toBeUndefined();
    expect(snapshot.targetPartMaxKB).toBeUndefined();
    expect(snapshot.gitDiffBaseRef).toBeUndefined();
    expect(snapshot.outputFormat).toBeUndefined();
    expect(snapshot.activePresetName).toBeUndefined();
    expect(snapshot.activePresetScope).toBeUndefined();
    expect(snapshot.activePresetFilePath).toBeUndefined();
    expect(snapshot.telemetry).toBeUndefined();
    expect(snapshot.files).toEqual([
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'full',
        sizeWarningAck: false,
        gitignoreAck: false,
      },
    ]);
  });
});

describe('BuilderSession.applySync', () => {
  it('restores split parts and the part size target from a session sync payload', () => {
    const parsed = parseSessionSyncPayload({
      mode: 'split',
      documentTitle: 'Architecture',
      documentPreamble: 'Shared overview.',
      customRoot: '',
      totalSizeAck: false,
      targetPartMaxKB: 180,
      scrubReplacements: null,
      activePresetScope: null,
      activePresetFilePath: null,
      files: [
        {
          workspaceRelPath: 'src/core/a.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
        {
          workspaceRelPath: 'src/host/b.ts',
          mode: 'full',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
      parts: [
        {
          id: 'src-core',
          title: 'Part 1: Core',
          preamble: 'Core layer.',
          filePaths: ['src/core/a.ts'],
        },
        { id: 'src-host', title: 'Part 2: Host', filePaths: ['src/host/b.ts'] },
      ],
    });
    expect(parsed).toBeDefined();

    const session = new BuilderSession({
      folderName: 'demo',
      config: DEFAULT_CONFIG,
      presetStore: new PresetStore(
        { get: () => undefined, update: () => Promise.resolve() },
        {
          listFiles: () => Promise.resolve([]),
          readText: () => Promise.resolve(undefined),
          writeText: () => Promise.resolve(),
          deleteFile: () => Promise.resolve(),
        },
      ),
      access: {
        fileSize: () => Promise.resolve(0),
        readFileSample: () => Promise.resolve(new Uint8Array()),
        readFileBytes: () => Promise.resolve(new Uint8Array()),
      },
    });
    session.applySync(parsed!);
    const restored = curatedSelectionFromSnapshot(session.snapshot);
    expect(restored.mode).toBe('split');
    expect(restored.targetPartMaxKB).toBe(180);
    expect(restored.parts).toEqual([
      {
        id: 'src-core',
        title: 'Part 1: Core',
        preamble: 'Core layer.',
        filePaths: ['src/core/a.ts'],
      },
      { id: 'src-host', title: 'Part 2: Host', filePaths: ['src/host/b.ts'] },
    ]);
  });
});
