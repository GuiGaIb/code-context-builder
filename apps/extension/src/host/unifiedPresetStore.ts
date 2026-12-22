import * as vscode from 'vscode';
import {
  detectSingleRootSelection,
  prepareUnifiedSnapshotForSave,
  projectPresetToUnifiedView,
} from '@ccb/core/multiRootPaths';
import type {
  ContextPreset,
  PresetScope,
  PresetSnapshot,
} from '@ccb/core/protocol';
import type { MountedWorkspaceRoot } from './compositeWorkspaceFs';
import { PresetStore, type PresetRead } from '@ccb/core/presetStore';
import { createFolderPresetStore } from './vscodePresetStore';

interface UnifiedRoot extends MountedWorkspaceRoot {
  store: PresetStore;
}

/**
 * Preset store for the unified multi-root session.
 * Shared presets are loaded from every mounted folder and projected into `<alias>/...` paths.
 * A selection that stays inside one folder is saved back as a portable preset.
 */
export class UnifiedPresetStore extends PresetStore {
  private roots: UnifiedRoot[] = [];
  private aliasSet = new Set<string>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly state: vscode.Memento,
    roots: readonly MountedWorkspaceRoot[],
  ) {
    const first = roots[0]?.folder;
    super(
      {
        get: (key) => state.get(key),
        update: (key, value) => state.update(key, value),
      },
      {
        async listFiles() {
          return [];
        },
        async readText() {
          return undefined;
        },
        async writeText() {
          return undefined;
        },
        async deleteFile() {
          return undefined;
        },
      },
    );
    if (first === undefined) {
      return;
    }
    this.setRoots(roots);
  }

  setRoots(roots: readonly MountedWorkspaceRoot[]): void {
    this.roots = roots.map((root) => ({
      ...root,
      store: createFolderPresetStore(this.state, root.folder),
    }));
    this.aliasSet = new Set(roots.map((root) => root.alias));
  }

  override invalidate(): void {
    for (const root of this.roots) {
      root.store.invalidate();
    }
  }

  override load(): Promise<PresetRead> {
    return this.enqueue(() => this.loadUnified());
  }

  override save(
    scope: PresetScope,
    name: string,
    snapshot: PresetSnapshot,
    options?: {
      overwrite?: boolean;
      targetDirectory?: string;
      filePath?: string;
      ownerFolderKey?: string;
    },
  ): Promise<ContextPreset[]> {
    return this.enqueue(async () => {
      const prepared = prepareUnifiedSnapshotForSave(snapshot, this.aliasSet);
      const root = await this.rootForSave(
        scope,
        prepared.multiRoot,
        prepared.targetAlias,
        options,
      );
      if (root === undefined) {
        throw new Error('Preset save cancelled.');
      }
      const stored: PresetSnapshot = {
        ...prepared.normalizedSnapshot,
        ...(prepared.multiRoot ? { multiRoot: true } : {}),
        ...(!prepared.multiRoot && prepared.targetAlias !== undefined
          ? { ownerAlias: prepared.targetAlias, ownerFolderKey: root.folderKey }
          : {}),
      };
      await root.store.save(scope, name, stored, options);
      return (await this.loadUnified()).presets;
    });
  }

  override delete(
    scope: PresetScope,
    name: string,
    filePath?: string,
  ): Promise<ContextPreset[]> {
    return this.enqueue(async () => {
      if (scope === 'local') {
        const root = this.roots[0];
        if (root !== undefined) {
          await root.store.delete(scope, name, filePath);
        }
        return (await this.loadUnified()).presets;
      }
      const matches = await this.rootsWithSharedName(name, filePath);
      for (const root of matches) {
        await root.store.delete(scope, name, filePath);
      }
      return (await this.loadUnified()).presets;
    });
  }

  private async loadUnified(): Promise<PresetRead> {
    let malformed = false;
    let local: ContextPreset[] = [];
    const shared: ContextPreset[] = [];
    let sawLocal = false;
    for (const root of this.roots) {
      const loaded = await root.store.load();
      malformed = malformed || loaded.malformed;
      if (!sawLocal) {
        sawLocal = true;
        local = loaded.presets
          .filter((preset) => preset.scope === 'local')
          .map((preset) => projectLocal(preset));
      }
      for (const preset of loaded.presets) {
        if (preset.scope !== 'shared') {
          continue;
        }
        const withOwner: ContextPreset = {
          ...preset,
          ownerFolderKey: root.folderKey,
          ownerAlias: root.alias,
        };
        const projected = projectPresetToUnifiedView(withOwner, root.alias);
        shared.push({
          ...projected,
          ownerFolderKey: root.folderKey,
          ownerAlias: root.alias,
        });
      }
    }
    return { presets: [...local, ...shared], malformed };
  }

  private async rootForSave(
    scope: PresetScope,
    multiRoot: boolean,
    targetAlias: string | undefined,
    options: { filePath?: string; ownerFolderKey?: string } | undefined,
  ): Promise<UnifiedRoot | undefined> {
    if (!multiRoot && targetAlias !== undefined) {
      return this.roots.find((root) => root.alias === targetAlias);
    }
    if (scope === 'local') {
      return this.roots[0];
    }
    const owned = this.rootByKey(options?.ownerFolderKey);
    if (owned !== undefined && options?.filePath !== undefined) {
      return owned;
    }
    if (options?.filePath !== undefined) {
      const matches = await this.rootsWithSharedFile(options.filePath);
      if (matches.length === 1) {
        return matches[0];
      }
    }
    const picked = await pickHostFolder(
      this.roots,
      'Select which workspace folder should store this multi-root preset (.code-context/presets/)',
    );
    return picked === undefined
      ? undefined
      : this.roots.find((root) => root.folderKey === picked.folderKey);
  }

  private rootByKey(folderKey: string | undefined): UnifiedRoot | undefined {
    if (folderKey === undefined || folderKey === '') {
      return undefined;
    }
    return this.roots.find((root) => root.folderKey === folderKey);
  }

  private async rootsWithSharedName(
    name: string,
    filePath: string | undefined,
  ): Promise<UnifiedRoot[]> {
    const matches: UnifiedRoot[] = [];
    for (const root of this.roots) {
      const loaded = await root.store.load();
      const hit = loaded.presets.some(
        (preset) =>
          preset.scope === 'shared' &&
          preset.name === name &&
          (filePath === undefined ||
            filePath === '' ||
            preset.filePath === filePath),
      );
      if (hit) {
        matches.push(root);
      }
    }
    return matches;
  }

  private async rootsWithSharedFile(filePath: string): Promise<UnifiedRoot[]> {
    const matches: UnifiedRoot[] = [];
    for (const root of this.roots) {
      const loaded = await root.store.load();
      if (
        loaded.presets.some(
          (preset) => preset.scope === 'shared' && preset.filePath === filePath,
        )
      ) {
        matches.push(root);
      }
    }
    return matches;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function createUnifiedPresetStore(
  state: vscode.Memento,
  roots: readonly MountedWorkspaceRoot[],
): UnifiedPresetStore {
  return new UnifiedPresetStore(state, roots);
}

/**
 * Folder that should receive a unified snapshot.
 * A selection that lives in one mounted root uses that folder.
 * A cross-root or empty selection asks. A cancelled pick returns `undefined`.
 * `fallback` is used only when a single-root alias is no longer mounted.
 */
export async function resolveSnapshotHostFolder(
  mounted: readonly MountedWorkspaceRoot[],
  paths: readonly string[],
  placeHolder: string,
  fallback?: vscode.WorkspaceFolder,
): Promise<vscode.WorkspaceFolder | undefined> {
  const detected = detectSingleRootSelection(
    paths,
    new Set(mounted.map((root) => root.alias)),
  );
  if (detected.kind === 'single') {
    return (
      mounted.find((root) => root.alias === detected.alias)?.folder ?? fallback
    );
  }
  const picked = await pickHostFolder(mounted, placeHolder);
  return picked?.folder;
}

/** Ask which open folder should host a cross-root preset or snapshot. */
export async function pickHostFolder(
  roots: readonly MountedWorkspaceRoot[],
  placeHolder: string,
): Promise<MountedWorkspaceRoot | undefined> {
  const picked = await vscode.window.showQuickPick(
    roots.map((root) => ({
      label: root.folder.name,
      description: root.alias,
      folderKey: root.folderKey,
    })),
    { placeHolder },
  );
  if (picked === undefined) {
    return undefined;
  }
  return roots.find((root) => root.folderKey === picked.folderKey);
}

function projectLocal(preset: ContextPreset): ContextPreset {
  if (
    preset.multiRoot === true ||
    preset.ownerAlias === undefined ||
    preset.ownerAlias === ''
  ) {
    return preset;
  }
  const projected = projectPresetToUnifiedView(preset, preset.ownerAlias);
  return {
    ...projected,
    ...(preset.ownerFolderKey !== undefined
      ? { ownerFolderKey: preset.ownerFolderKey }
      : {}),
  };
}
