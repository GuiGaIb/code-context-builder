import { describe, expect, it } from 'vitest';
import { suggestMarkdownFileName } from '../src/format';
import { parseYamlPreset, serializeYamlPreset } from '../src/yamlPreset';
import {
  PRESET_STATE_KEY,
  PresetStore,
  parsePresetSnapshot,
  parseSessionSyncPayload,
  readSharedPresetDocument,
  selectSavedSharedPresetPath,
  writeSharedPresetDocument,
  type PresetMemento,
  type SharedPresetFiles,
} from '../src/presetStore';
import type { ContextPreset, PresetSnapshot } from '../src/protocol';

const UPDATED = '2026-11-25T08:00:00.000Z';

const snapshot: PresetSnapshot = {
  documentTitle: 'Auth Flow',
  documentPreamble: '  Trace the login bug.\r\n',
  customRoot: 'src',
  files: [
    {
      workspaceRelPath: 'src/app.ts',
      mode: 'ranges',
      prependedFileText: 'Handler',
      ranges: [{ spec: ' L1:4 ', prependedText: 'entry' }, { spec: 'L15' }],
    },
    {
      workspaceRelPath: 'src/notes.md',
      mode: 'description',
      sensitive: true,
      description: 'Secrets omitted.',
    },
  ],
};

class MemoryMemento implements PresetMemento {
  readonly values = new Map<string, unknown>();

  get(key: string): unknown {
    return this.values.get(key);
  }

  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

class MemoryFiles implements SharedPresetFiles {
  readonly entries = new Map<string, string>();
  writes = 0;
  deletes = 0;

  async listFiles(): Promise<readonly string[]> {
    return [...this.entries.keys()];
  }

  async readText(workspaceRelPath: string): Promise<string | undefined> {
    return this.entries.get(workspaceRelPath);
  }

  async writeText(workspaceRelPath: string, text: string): Promise<void> {
    this.entries.set(workspaceRelPath, text);
    this.writes += 1;
  }

  async deleteFile(workspaceRelPath: string): Promise<void> {
    this.entries.delete(workspaceRelPath);
    this.deletes += 1;
  }
}

function store(
  memento = new MemoryMemento(),
  files = new MemoryFiles(),
): {
  store: PresetStore;
  memento: MemoryMemento;
  files: MemoryFiles;
} {
  return {
    store: new PresetStore(memento, files, { now: () => UPDATED }),
    memento,
    files,
  };
}

describe('suggestMarkdownFileName', () => {
  it('slugifies a document title and falls back when the name is empty or unsafe', () => {
    expect(suggestMarkdownFileName('Auth Flow')).toBe('auth-flow.md');
    expect(suggestMarkdownFileName('code-context.md')).toBe('code-context.md');
    expect(suggestMarkdownFileName('Notes.MARKDOWN')).toBe('notes.markdown');
    expect(suggestMarkdownFileName('../secret.md')).toBe('secret.md');
    expect(suggestMarkdownFileName('')).toBe('code-context.md');
    expect(suggestMarkdownFileName('...')).toBe('code-context.md');
  });
});

describe('preset documents', () => {
  it('round-trips a legacy shared document and a webview snapshot', () => {
    const parsed = parsePresetSnapshot(snapshot);
    expect(parsed?.documentPreamble).toBe('Trace the login bug.');
    expect(parsed?.files[0]?.ranges?.[0]).toEqual({
      spec: 'L1:4',
      prependedText: 'entry',
    });

    const written = writeSharedPresetDocument([
      {
        name: 'Auth',
        scope: 'local',
        documentTitle: 'Auth Flow',
        documentPreamble: 'Trace the login bug.',
        customRoot: 'src',
        files: parsed?.files ?? [],
        updatedAt: UPDATED,
      },
    ]);
    expect(written.endsWith('\n')).toBe(true);
    const read = readSharedPresetDocument(written);
    expect(read.malformed).toBe(false);
    expect(read.presets).toEqual([
      {
        name: 'Auth',
        scope: 'shared',
        documentTitle: 'Auth Flow',
        documentPreamble: 'Trace the login bug.',
        customRoot: 'src',
        files: parsed?.files ?? [],
        updatedAt: UPDATED,
      },
    ]);
  });

  it('rejects snapshots that escape the workspace or repeat a path', () => {
    expect(
      parsePresetSnapshot({ ...snapshot, customRoot: '../outside' }),
    ).toBeUndefined();
    expect(
      parsePresetSnapshot({
        ...snapshot,
        files: [snapshot.files[0], { ...snapshot.files[0] }],
      }),
    ).toBeUndefined();
    expect(
      parsePresetSnapshot({
        ...snapshot,
        files: [{ workspaceRelPath: '.git/config', mode: 'full' }],
      }),
    ).toBeUndefined();
  });

  it('preserves a non-empty ownerFolderKey and ignores blank or non-string values', () => {
    expect(
      parsePresetSnapshot({
        ...snapshot,
        ownerFolderKey: ' file:///api ',
      })?.ownerFolderKey,
    ).toBe('file:///api');
    expect(
      parsePresetSnapshot({ ...snapshot, ownerFolderKey: '   ' })
        ?.ownerFolderKey,
    ).toBeUndefined();
    expect(
      parsePresetSnapshot({ ...snapshot, ownerFolderKey: 12 })?.ownerFolderKey,
    ).toBeUndefined();
  });

  it('keeps valid presets when a legacy shared file has invalid entries', () => {
    const read = readSharedPresetDocument(
      JSON.stringify([
        { name: 'Broken' },
        {
          name: 'Kept',
          documentTitle: 'Kept',
          customRoot: 'src',
          files: [
            { workspaceRelPath: 'src/app.ts', mode: 'full' },
            { workspaceRelPath: '../nope', mode: 'full' },
          ],
          updatedAt: UPDATED,
        },
        {
          name: 'Kept',
          documentTitle: 'Later',
          customRoot: '',
          files: [],
          updatedAt: UPDATED,
        },
      ]),
    );
    expect(read.malformed).toBe(true);
    expect(read.presets.map((preset) => preset.name)).toEqual(['Kept']);
    expect(read.presets[0]?.documentTitle).toBe('Later');
    expect(read.presets[0]?.files).toEqual([]);
  });

  it('treats invalid JSON and a non-array document as malformed and empty', () => {
    expect(readSharedPresetDocument('{')).toEqual({
      presets: [],
      malformed: true,
    });
    expect(readSharedPresetDocument('null')).toEqual({
      presets: [],
      malformed: true,
    });
    expect(readSharedPresetDocument('{"presets":[]}')).toEqual({
      presets: [],
      malformed: true,
    });
    expect(readSharedPresetDocument('[]')).toEqual({
      presets: [],
      malformed: false,
    });
  });

  it('drops sensitive false from stored presets and keeps it on a live session', () => {
    const file = {
      workspaceRelPath: '.env',
      mode: 'full' as const,
      sensitive: false,
    };
    const read = readSharedPresetDocument(
      JSON.stringify([
        {
          name: 'Review',
          documentTitle: 'Review',
          customRoot: '',
          updatedAt: UPDATED,
          files: [file],
        },
      ]),
    );
    expect(read.presets[0]?.files[0]?.sensitive).toBeUndefined();
    expect(
      parsePresetSnapshot({
        documentTitle: 'Review',
        customRoot: '',
        files: [file],
      })?.files[0]?.sensitive,
    ).toBeUndefined();
    expect(
      parseSessionSyncPayload({
        documentTitle: 'Review',
        customRoot: '',
        totalSizeAck: false,
        files: [{ ...file, sizeWarningAck: false, gitignoreAck: false }],
      })?.files[0]?.sensitive,
    ).toBe(false);
  });
});

describe('PresetStore', () => {
  it('saves local and shared *.ctx.yaml presets, then deletes one scope without touching the other', async () => {
    const harness = store();
    await harness.store.save('local', ' Auth ', snapshot);
    await harness.store.save('shared', 'API', {
      documentTitle: 'API',
      customRoot: '',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    });

    const loaded = await harness.store.load();
    expect(loaded.malformed).toBe(false);
    expect(
      loaded.presets.map((preset) => `${preset.scope}:${preset.name}`),
    ).toEqual(['local:Auth', 'shared:API']);
    expect(loaded.presets[0]).toMatchObject({
      documentPreamble: 'Trace the login bug.',
      customRoot: 'src',
      updatedAt: UPDATED,
    });
    expect(loaded.presets[1]?.filePath).toBe(
      '.code-context/presets/api.ctx.yaml',
    );

    const storedLocal = harness.memento.values.get(
      PRESET_STATE_KEY,
    ) as ContextPreset[];
    expect(storedLocal.map((preset) => preset.scope)).toEqual(['local']);
    const yamlText = harness.files.entries.get(
      '.code-context/presets/api.ctx.yaml',
    );
    expect(yamlText).toBeDefined();
    expect(
      parseYamlPreset(yamlText ?? '', { scope: 'shared' }).preset?.name,
    ).toBe('API');

    const afterDelete = await harness.store.delete('shared', 'API');
    expect(afterDelete.map((preset) => preset.name)).toEqual(['Auth']);
    expect(harness.files.entries.size).toBe(0);
    expect(harness.files.deletes).toBe(1);
  });

  it('replaces local presets and updates existing shared YAML presets in place', async () => {
    const harness = store();
    await harness.store.save('local', 'Auth', snapshot);
    const replaced = await harness.store.save('local', 'Auth', {
      documentTitle: 'Auth v2',
      customRoot: '',
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'full' }],
    });
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.documentTitle).toBe('Auth v2');

    harness.files.entries.set(
      'apps/web/presets/custom-name.ctx.yaml',
      'version: 1\nname: Web Auth\nmode: standalone\ncustomRoot: ""\ndocumentTitle: Web Auth\nfiles:\n  - path: README.md\n    mode: full\n',
    );
    await harness.store.save('shared', 'Web Auth', {
      documentTitle: 'Web Auth v2',
      customRoot: '',
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'full' }],
    });
    expect(
      harness.files.entries.has('apps/web/presets/custom-name.ctx.yaml'),
    ).toBe(true);
    expect(
      harness.files.entries.has('.code-context/presets/web-auth.ctx.yaml'),
    ).toBe(false);
    const reloaded = await harness.store.load();
    expect(reloaded.presets[1]?.documentTitle).toBe('Web Auth v2');
  });

  it('keeps valid YAML presets when another .ctx.yaml file is malformed and never clobbers malformed files', async () => {
    const harness = store();
    harness.files.entries.set(
      '.code-context/presets/auth.ctx.yaml',
      ':\n  - [invalid',
    );
    const loaded = await harness.store.load();
    expect(loaded).toEqual({ presets: [], malformed: true });

    await harness.store.save('shared', 'Auth', snapshot);
    expect(
      harness.files.entries.get('.code-context/presets/auth.ctx.yaml'),
    ).toBe(':\n  - [invalid');
    expect(
      harness.files.entries.has('.code-context/presets/auth-2.ctx.yaml'),
    ).toBe(true);
    const reloaded = await harness.store.load();
    expect(reloaded.malformed).toBe(true);
    expect(reloaded.presets.map((preset) => preset.name)).toEqual(['Auth']);
  });

  it('treats an empty preset directory as an empty store', async () => {
    const harness = store();
    await expect(harness.store.load()).resolves.toEqual({
      presets: [],
      malformed: false,
    });
    await harness.store.save('shared', 'Auth', snapshot);
    expect(harness.files.writes).toBe(1);
    expect(
      harness.files.entries.get('.code-context/presets/auth.ctx.yaml'),
    ).toContain('name: Auth');
  });

  it('serializes concurrent shared saves and rejects a duplicate name', async () => {
    class SlowFiles extends MemoryFiles {
      override async readText(path: string): Promise<string | undefined> {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return super.readText(path);
      }
    }
    const files = new SlowFiles();
    const harness = store(new MemoryMemento(), files);
    const snap = (title: string): PresetSnapshot => ({
      documentTitle: title,
      customRoot: '',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    });
    await Promise.all([
      harness.store.save('shared', 'Alpha', snap('Alpha'), {
        overwrite: false,
      }),
      harness.store.save('shared', 'Beta', snap('Beta'), { overwrite: false }),
    ]);
    const loaded = await harness.store.load();
    expect(loaded.presets.map((preset) => preset.name)).toEqual([
      'Alpha',
      'Beta',
    ]);
    expect(files.writes).toBe(2);

    const results = await Promise.allSettled([
      harness.store.save('shared', 'Same', snap('Same'), { overwrite: false }),
      harness.store.save('shared', 'Same', snap('Same'), { overwrite: false }),
    ]);
    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]?.status).toBe('rejected');
  });

  it('keeps same-named shared presets in different directories and updates one file', async () => {
    const harness = store();
    const yaml = (title: string, filePath: string): string =>
      serializeYamlPreset({
        name: 'Auth',
        scope: 'shared',
        documentTitle: title,
        customRoot: '',
        files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
        updatedAt: UPDATED,
        filePath,
      });
    harness.files.entries.set(
      'apps/api/presets/auth.ctx.yaml',
      yaml('API Auth', 'apps/api/presets/auth.ctx.yaml'),
    );
    harness.files.entries.set(
      'apps/web/presets/auth.ctx.yaml',
      yaml('Web Auth', 'apps/web/presets/auth.ctx.yaml'),
    );

    const loaded = await harness.store.load();
    expect(loaded.malformed).toBe(false);
    expect(loaded.presets.map((preset) => preset.filePath).sort()).toEqual([
      'apps/api/presets/auth.ctx.yaml',
      'apps/web/presets/auth.ctx.yaml',
    ]);

    const updated: PresetSnapshot = {
      documentTitle: 'API Auth v2',
      customRoot: '',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    };
    await harness.store.save('shared', 'Auth', updated, {
      filePath: 'apps/api/presets/auth.ctx.yaml',
      overwrite: true,
    });
    expect(
      harness.files.entries.get('apps/web/presets/auth.ctx.yaml'),
    ).toContain('Web Auth');
    expect(
      harness.files.entries.get('apps/api/presets/auth.ctx.yaml'),
    ).toContain('API Auth v2');

    await harness.store.delete(
      'shared',
      'Auth',
      'apps/api/presets/auth.ctx.yaml',
    );
    expect(harness.files.entries.has('apps/api/presets/auth.ctx.yaml')).toBe(
      false,
    );
    expect(harness.files.entries.has('apps/web/presets/auth.ctx.yaml')).toBe(
      true,
    );
  });

  it('refuses to overwrite an explicit path unless overwrite is set, and never replaces a different preset name', async () => {
    const harness = store();
    const yaml = (name: string): string =>
      serializeYamlPreset({
        name,
        scope: 'shared',
        documentTitle: name,
        customRoot: '',
        files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
        updatedAt: UPDATED,
      });
    harness.files.entries.set('notes/other.ctx.yaml', yaml('Other'));
    const snap: PresetSnapshot = {
      documentTitle: 'Auth',
      customRoot: '',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    };
    const before = harness.files.entries.get('notes/other.ctx.yaml');

    await expect(
      harness.store.save('shared', 'Auth', snap, {
        filePath: 'notes/other.ctx.yaml',
        overwrite: false,
      }),
    ).rejects.toThrow(/not "Auth"/);
    await expect(
      harness.store.save('shared', 'Auth', snap, {
        filePath: 'notes/other.ctx.yaml',
        overwrite: true,
      }),
    ).rejects.toThrow(/not "Auth"/);
    expect(harness.files.entries.get('notes/other.ctx.yaml')).toBe(before);
    await expect(
      harness.store.delete('shared', 'Auth', 'notes/other.ctx.yaml'),
    ).rejects.toThrow(/not "Auth"/);
    expect(harness.files.entries.has('notes/other.ctx.yaml')).toBe(true);

    harness.files.entries.set('notes/auth.ctx.yaml', yaml('Auth'));
    await expect(
      harness.store.save('shared', 'Auth', snap, {
        filePath: 'notes/auth.ctx.yaml',
        overwrite: false,
      }),
    ).rejects.toThrow(/already exists/);
    expect(harness.files.entries.get('notes/auth.ctx.yaml')).toContain(
      'name: Auth',
    );

    harness.files.entries.set('notes/junk.ctx.yaml', 'not a preset');
    await expect(
      harness.store.save('shared', 'Auth', snap, {
        filePath: 'notes/junk.ctx.yaml',
        overwrite: true,
      }),
    ).rejects.toThrow(/is not a preset/);
    expect(harness.files.entries.get('notes/junk.ctx.yaml')).toBe(
      'not a preset',
    );

    await harness.store.save('shared', 'Fresh', snap, {
      filePath: 'notes/fresh.ctx.yaml',
    });
    expect(harness.files.entries.get('notes/fresh.ctx.yaml')).toContain(
      'name: Fresh',
    );
    await harness.store.delete('shared', 'Fresh', 'notes/missing.ctx.yaml');
    expect(harness.files.deletes).toBe(0);
    await harness.store.delete('shared', 'Fresh', 'notes/fresh.ctx.yaml');
    expect(harness.files.entries.has('notes/fresh.ctx.yaml')).toBe(false);
  });
});

describe('selectSavedSharedPresetPath', () => {
  const preset = (filePath: string, updatedAt: string): ContextPreset => ({
    name: 'Auth',
    scope: 'shared',
    documentTitle: 'Auth',
    customRoot: '',
    files: [],
    filePath,
    updatedAt,
  });

  it('binds a new same-name preset to the file that was just created', () => {
    const previous = new Map<string, string>([
      ['docs/auth.ctx.yaml', '2026-01-01T00:00:00.000Z'],
    ]);
    const saved = [
      preset('docs/auth.ctx.yaml', '2026-01-01T00:00:00.000Z'),
      preset(
        'web/.code-context/presets/auth.ctx.yaml',
        '2026-06-01T00:00:00.000Z',
      ),
    ];
    expect(
      selectSavedSharedPresetPath(saved, 'Auth', undefined, previous),
    ).toBe('web/.code-context/presets/auth.ctx.yaml');
  });

  it('keeps an explicit file path when another directory has the same name', () => {
    const previous = new Map<string, string>([
      ['docs/auth.ctx.yaml', '2026-01-01T00:00:00.000Z'],
      ['web/.code-context/presets/auth.ctx.yaml', '2026-02-01T00:00:00.000Z'],
    ]);
    const saved = [
      preset('docs/auth.ctx.yaml', '2026-01-01T00:00:00.000Z'),
      preset(
        'web/.code-context/presets/auth.ctx.yaml',
        '2026-06-01T00:00:00.000Z',
      ),
    ];
    expect(
      selectSavedSharedPresetPath(
        saved,
        'Auth',
        'web/.code-context/presets/auth.ctx.yaml',
        previous,
      ),
    ).toBe('web/.code-context/presets/auth.ctx.yaml');
  });
});
