import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import type {
  FileMetadata,
  HostToWebviewMessage,
  KnowledgeBaseSummary,
  WorkspaceTreeNode,
} from '@ccb/core/protocol';
import { initialState, reducer, type BuilderState } from '../src/state/reducer';

const tree: WorkspaceTreeNode = {
  name: '',
  workspaceRelPath: '',
  kind: 'directory',
  ignored: false,
  children: [
    {
      name: 'src',
      workspaceRelPath: 'src',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'app.ts',
          workspaceRelPath: 'src/app.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'one.ts',
          workspaceRelPath: 'src/one.ts',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'util.ts',
          workspaceRelPath: 'src/util.ts',
          kind: 'file',
          ignored: false,
        },
      ],
    },
    {
      name: 'README.md',
      workspaceRelPath: 'README.md',
      kind: 'file',
      ignored: false,
    },
  ],
};

const knowledgeBases: KnowledgeBaseSummary[] = [
  {
    id: 'default',
    slug: 'default',
    kbDir: '.ccb/kb/default',
    anchorRoot: '',
    name: 'Default',
    entryCount: 2,
    staleCount: 1,
    missingCount: 0,
    entries: [
      {
        targetPath: 'src/app.ts',
        workspaceRelPath: 'src/app.ts',
        artifactRelPath: '.ccb/kb/default/src/app.ts.kb.md',
        description: 'Application entrypoint.',
        status: 'stale',
        currentBytes: 1200,
      },
      {
        targetPath: 'src/util.ts',
        workspaceRelPath: 'src/util.ts',
        artifactRelPath: '.ccb/kb/default/src/util.ts.kb.md',
        description: 'Shared helpers.',
        status: 'fresh',
        currentBytes: 400,
      },
    ],
  },
];

function boot(customRoot = ''): BuilderState {
  return host(initialState, {
    type: 'INIT_STATE',
    config: DEFAULT_CONFIG,
    workspaceTree: tree,
    initialSelectedPaths: [],
    customRoot,
    presets: [],
    kbSupported: true,
    knowledgeBases,
  });
}

function host(
  state: BuilderState,
  message: HostToWebviewMessage,
): BuilderState {
  return reducer(state, { type: 'host', message });
}

function facts(
  workspaceRelPath: string,
  extra: Partial<FileMetadata> = {},
): FileMetadata {
  return {
    workspaceRelPath,
    byteSize: 120,
    isBinary: false,
    totalLines: 20,
    languageId: 'typescript',
    ignored: false,
    ...extra,
  };
}

function draft(state: BuilderState, path: string) {
  return state.files.find((file) => file.draft.workspaceRelPath === path)
    ?.draft;
}

describe('Knowledge Base reducer', () => {
  it('hydrates INIT_STATE and KNOWLEDGE_BASES_UPDATED into builder state', () => {
    let state = boot();
    expect(state.kbSupported).toBe(true);
    expect(state.knowledgeBases).toEqual(knowledgeBases);

    state = host(state, {
      type: 'KNOWLEDGE_BASES_UPDATED',
      kbSupported: false,
      knowledgeBases: [],
    });
    expect(state.kbSupported).toBe(false);
    expect(state.knowledgeBases).toEqual([]);

    state = host(state, {
      type: 'SESSION_META',
      kbSupported: true,
      knowledgeBases,
    });
    expect(state.kbSupported).toBe(true);
    expect(state.knowledgeBases).toEqual(knowledgeBases);
  });

  it('overlays selected full and ranges drafts without changing unchecked files', () => {
    let state = boot();
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, { type: 'toggle-file', path: 'src/one.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [facts('src/app.ts'), facts('src/one.ts', { totalLines: 40 })],
    });
    state = reducer(state, {
      type: 'set-mode',
      path: 'src/one.ts',
      mode: 'ranges',
    });
    state = reducer(state, {
      type: 'set-range-rows',
      path: 'src/one.ts',
      rows: [{ id: 'r1', spec: 'L1:10', prependedText: '' }],
    });

    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        {
          workspaceRelPath: 'src/app.ts',
          description: 'Application entrypoint.',
        },
      ],
      addUnselected: false,
    });

    const app = draft(state, 'src/app.ts');
    const one = draft(state, 'src/one.ts');
    expect(app?.mode).toBe('description');
    expect(app?.description).toBe('Application entrypoint.');
    expect(app?.descriptionEdited).toBe(true);
    expect(one?.mode).toBe('ranges');
    expect(one?.descriptionEdited).toBe(false);
    expect(state.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
      'src/one.ts',
    ]);
  });

  it('adds unselected Knowledge Base files in standalone mode when requested', () => {
    let state = boot();
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });

    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        {
          workspaceRelPath: 'src/app.ts',
          description: 'Application entrypoint.',
        },
        { workspaceRelPath: 'src/util.ts', description: 'Shared helpers.' },
        { workspaceRelPath: 'missing.ts', description: 'Should be skipped.' },
      ],
      addUnselected: true,
    });

    expect(state.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
      'src/util.ts',
    ]);
    expect(draft(state, 'src/app.ts')?.mode).toBe('description');
    expect(draft(state, 'src/util.ts')?.description).toBe('Shared helpers.');
    expect(draft(state, 'src/util.ts')?.descriptionEdited).toBe(true);
  });

  it('assigns newly added Knowledge Base files to the active split part', () => {
    let state = boot();
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, { type: 'set-preset-mode', mode: 'split' });
    state = reducer(state, { type: 'add-part' });
    const activePartId = state.activePartId;

    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        { workspaceRelPath: 'src/util.ts', description: 'Shared helpers.' },
      ],
      addUnselected: true,
    });

    expect(draft(state, 'src/util.ts')?.mode).toBe('description');
    const active = state.parts.find((part) => part.id === activePartId);
    expect(active?.filePaths).toContain('src/util.ts');
    expect(
      state.parts
        .filter((part) => part.id !== activePartId)
        .every((part) => !part.filePaths.includes('src/util.ts')),
    ).toBe(true);
  });

  it('does not add unselected files when addUnselected is false', () => {
    let state = boot();
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        { workspaceRelPath: 'src/util.ts', description: 'Shared helpers.' },
      ],
      addUnselected: false,
    });
    expect(state.files.map((file) => file.draft.workspaceRelPath)).toEqual([
      'src/app.ts',
    ]);
    expect(draft(state, 'src/app.ts')?.mode).toBe('full');
  });

  it('B4: overlay never modifies a sensitive file description', () => {
    let state = boot();
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('src/app.ts', {
          sensitiveMessage: 'Sensitive file omitted.',
        }),
      ],
    });
    expect(draft(state, 'src/app.ts')?.sensitive).toBe(true);
    expect(draft(state, 'src/app.ts')?.description).toBe(
      'Sensitive file omitted.',
    );

    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        { workspaceRelPath: 'src/app.ts', description: 'Overwritten by KB' },
      ],
      addUnselected: false,
    });
    expect(draft(state, 'src/app.ts')?.description).toBe(
      'Sensitive file omitted.',
    );
  });

  it('applies opted-out sensitive drafts and skips protected or unselected sensitive files', () => {
    const sensitiveTree: WorkspaceTreeNode = {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: '.env.example',
          workspaceRelPath: '.env.example',
          kind: 'file',
          ignored: false,
        },
        {
          name: '.env.production',
          workspaceRelPath: '.env.production',
          kind: 'file',
          ignored: false,
        },
        {
          name: 'src',
          workspaceRelPath: 'src',
          kind: 'directory',
          ignored: false,
          children: [
            {
              name: 'app.ts',
              workspaceRelPath: 'src/app.ts',
              kind: 'file',
              ignored: false,
            },
          ],
        },
      ],
    };

    let state = host(initialState, {
      type: 'INIT_STATE',
      config: DEFAULT_CONFIG,
      workspaceTree: sensitiveTree,
      initialSelectedPaths: [],
      customRoot: '',
      presets: [],
      kbSupported: true,
      knowledgeBases,
    });

    state = reducer(state, { type: 'toggle-file', path: '.env.example' });
    state = reducer(state, { type: 'toggle-file', path: 'src/app.ts' });
    state = host(state, {
      type: 'FILE_DATA_RESULT',
      payload: [
        facts('.env.example', {
          sensitiveMessage: 'Sensitive environment configuration omitted.',
        }),
        facts('src/app.ts', {
          sensitiveMessage: 'Sensitive file omitted.',
        }),
      ],
    });
    state = reducer(state, {
      type: 'set-sensitive',
      path: '.env.example',
      sensitive: false,
    });
    expect(draft(state, '.env.example')?.sensitive).toBe(false);
    expect(draft(state, '.env.example')?.sensitiveManual).toBe(true);
    expect(draft(state, 'src/app.ts')?.sensitive).toBe(true);

    state = reducer(state, {
      type: 'APPLY_KB_DESCRIPTIONS',
      entries: [
        {
          workspaceRelPath: '.env.example',
          description: 'Documented environment template.',
        },
        {
          workspaceRelPath: 'src/app.ts',
          description: 'Should stay protected.',
        },
        {
          workspaceRelPath: '.env.production',
          description: 'Must not add unselected secrets.',
        },
      ],
      addUnselected: true,
    });

    expect(draft(state, '.env.example')?.mode).toBe('description');
    expect(draft(state, '.env.example')?.description).toBe(
      'Documented environment template.',
    );
    expect(draft(state, 'src/app.ts')?.description).toBe(
      'Sensitive file omitted.',
    );
    expect(draft(state, '.env.production')).toBeUndefined();
  });
});
