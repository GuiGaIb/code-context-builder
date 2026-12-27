import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
  batchExportIndexFileName,
  batchExportPartFileName,
  formatPartSuffix,
  splitSnapshotFolderRelPath,
  splitSnapshotIndexFileName,
  splitSnapshotPartFileName,
  standaloneSnapshotRelPath,
  stampSnapshotContent,
  uniqueSplitSnapshotFolderRelPath,
  uniqueStandaloneSnapshotRelPath,
} from '@ccb/core/snapshotFormat';
import { compileScrubber } from '@ccb/core/nameScrubber';
import { compileRedactor } from '@ccb/core/secretRedactor';
import type {
  SplitBundlePartResult,
  SplitBundleResult,
} from '@ccb/node-core/splitBundler';
import {
  batchExportSplitBundle,
  crystallizeSnapshot,
} from '../src/host/snapshotExporter';

const fsState = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  dirs: new Set<string>(),
}));

const uiState = vi.hoisted(() => ({
  pickedDir: undefined as
    | { scheme: string; authority: string; path: string }
    | undefined,
}));

const gitState = vi.hoisted(() => ({
  info: { available: false } as {
    available: boolean;
    ref?: string;
    sha?: string;
    shortSha?: string;
  },
}));

const egressCalls = vi.hoisted(() => ({
  items: [] as Array<{ redactedMatchCount?: number; workspace?: string }>,
}));

vi.mock('../src/host/gitIntegration', () => ({
  readHeadCommitInfo: async () => gitState.info,
}));

vi.mock('../src/host/egressLogger', () => ({
  recordEgress: (input: {
    redactedMatchCount?: number;
    workspace?: string;
  }) => {
    egressCalls.items.push(input);
  },
}));

vi.mock('vscode', () => {
  function joinPath(
    base: { scheme?: string; authority?: string; path: string },
    ...segments: string[]
  ) {
    const path = [
      base.path.replace(/\/+$/, ''),
      ...segments.filter((segment) => segment.length > 0),
    ].join('/');
    return {
      scheme: base.scheme ?? 'file',
      authority: base.authority ?? '',
      path,
    };
  }
  return {
    Uri: { joinPath },
    extensions: { getExtension: () => undefined },
    window: {
      async showOpenDialog() {
        return uiState.pickedDir === undefined
          ? undefined
          : [uiState.pickedDir];
      },
      async showWarningMessage() {
        return undefined;
      },
    },
    workspace: {
      fs: {
        async stat(uri: { path: string }) {
          if (fsState.files.has(uri.path) || fsState.dirs.has(uri.path)) {
            return { type: fsState.dirs.has(uri.path) ? 2 : 1 };
          }
          throw new Error(`ENOENT ${uri.path}`);
        },
        async createDirectory(uri: { path: string }) {
          fsState.dirs.add(uri.path);
        },
        async writeFile(uri: { path: string }, bytes: Uint8Array) {
          fsState.files.set(uri.path, bytes);
        },
      },
    },
  };
});

describe('snapshotFormat', () => {
  const fixedDate = new Date('2026-11-27T12:34:56.000Z');

  it('stamps Markdown snapshots with an HTML metadata comment', () => {
    const stamped = stampSnapshotContent('# Auth Flow\n\nBody\n', 'markdown', {
      preset: 'Auth Flow',
      gitRef: 'main',
      gitSha: 'a1b2c3d',
      createdAt: '2026-11-27T12:34:56.000Z',
    });

    expect(stamped).toBe(
      '<!-- code-context-snapshot: preset="Auth Flow" git_ref="main" git_sha="a1b2c3d" created_at="2026-11-27T12:34:56.000Z" -->\n# Auth Flow\n\nBody\n',
    );
  });

  it('stamps XML snapshots on the root <context> tag with escaped attributes', () => {
    const xml =
      '<context title="Core &amp; Utils">\n<file_tree>\n</file_tree>\n</context>\n';
    const stamped = stampSnapshotContent(xml, 'xml', {
      preset: 'Core & "Utils"',
      gitRef: 'feat/v0.3',
      gitSha: 'deadbeef',
      createdAt: '2026-11-27T12:34:56.000Z',
    });

    expect(stamped).toContain(
      '<context title="Core &amp; Utils" snapshot_preset="Core &amp; &quot;Utils&quot;" snapshot_ref="feat/v0.3" snapshot_sha="deadbeef" created_at="2026-11-27T12:34:56.000Z">',
    );
  });

  it('builds deterministic standalone, split, and batch export paths', () => {
    expect(
      standaloneSnapshotRelPath(
        '.code-context/snapshots',
        'Auth Flow',
        'markdown',
        fixedDate,
      ),
    ).toBe('.code-context/snapshots/2026-11-27-auth-flow.md');
    expect(
      standaloneSnapshotRelPath(
        '.code-context/snapshots/',
        'Auth Flow',
        'xml',
        fixedDate,
      ),
    ).toBe('.code-context/snapshots/2026-11-27-auth-flow.xml');
    expect(
      splitSnapshotFolderRelPath(
        '.code-context/snapshots',
        'Auth Architecture',
        fixedDate,
      ),
    ).toBe('.code-context/snapshots/2026-11-27-auth-architecture');
    expect(splitSnapshotIndexFileName('markdown')).toBe('part-0-index.md');
    expect(splitSnapshotIndexFileName('xml')).toBe('part-0-index.xml');
    expect(batchExportIndexFileName('Auth Architecture', 'markdown')).toBe(
      'auth-architecture-part-0-index.md',
    );
    expect(batchExportIndexFileName('Auth Architecture', 'xml')).toBe(
      'auth-architecture-part-0-index.xml',
    );
    expect(splitSnapshotPartFileName(1, 'schemas-and-db', 'markdown')).toBe(
      'part-1-schemas-and-db.md',
    );
    expect(
      batchExportPartFileName('Auth Architecture', 2, 'controllers', 'xml'),
    ).toBe('auth-architecture-part-2-controllers.xml');
  });

  it('de-duplicates redundant part-N prefixes in part filenames', () => {
    expect(formatPartSuffix(1, 'part-1')).toBe('part-1');
    expect(formatPartSuffix(1, 'part-1-src-core')).toBe('part-1-src-core');
    expect(formatPartSuffix(2, 'src-core')).toBe('part-2-src-core');
    expect(
      batchExportPartFileName('Code Context', 1, 'part-1', 'markdown'),
    ).toBe('code-context-part-1.md');
    expect(
      batchExportPartFileName('Code Context', 1, 'part-1-src-core', 'markdown'),
    ).toBe('code-context-part-1-src-core.md');
    expect(splitSnapshotPartFileName(1, 'part-1-src-core', 'markdown')).toBe(
      'part-1-src-core.md',
    );
  });

  it('stamps XML <context_index> root tags with snapshot attributes', () => {
    const xml =
      '<context_index title="Auth" total_parts="2" total_files="5">\n</context_index>\n';
    const stamped = stampSnapshotContent(xml, 'xml', {
      preset: 'Auth',
      gitRef: 'main',
      gitSha: 'abc1234',
      createdAt: '2026-11-27T12:34:56.000Z',
    });
    expect(stamped).toContain(
      '<context_index title="Auth" total_parts="2" total_files="5" snapshot_preset="Auth" snapshot_ref="main" snapshot_sha="abc1234" created_at="2026-11-27T12:34:56.000Z">',
    );
  });

  it('keeps the unsuffixed path free and allocates -2, -3 afterwards', async () => {
    const occupied = new Set<string>();
    const exists = async (relPath: string): Promise<boolean> =>
      occupied.has(relPath);
    const date = new Date('2026-11-27T12:00:00.000Z');
    const first = await uniqueStandaloneSnapshotRelPath(
      '.code-context/snapshots',
      'Auth Flow',
      'markdown',
      date,
      exists,
    );
    expect(first).toBe('.code-context/snapshots/2026-11-27-auth-flow.md');
    occupied.add(first);
    const second = await uniqueStandaloneSnapshotRelPath(
      '.code-context/snapshots',
      'Auth Flow',
      'markdown',
      date,
      exists,
    );
    expect(second).toBe('.code-context/snapshots/2026-11-27-auth-flow-2.md');
    occupied.add(second);
    occupied.add('.code-context/snapshots/2026-11-27-auth-flow-3.md');
    const fourth = await uniqueStandaloneSnapshotRelPath(
      '.code-context/snapshots',
      'Auth Flow',
      'markdown',
      date,
      exists,
    );
    expect(fourth).toBe('.code-context/snapshots/2026-11-27-auth-flow-4.md');

    const folder = await uniqueSplitSnapshotFolderRelPath(
      '.code-context/snapshots',
      'Auth Architecture',
      date,
      exists,
    );
    expect(folder).toBe('.code-context/snapshots/2026-11-27-auth-architecture');
  });
});

describe('crystallizeSnapshot same-day disambiguation', () => {
  const fixedDate = new Date('2026-11-27T12:00:00.000Z');
  const folder = {
    uri: { scheme: 'file', authority: '', path: '/ws' },
    name: 'ws',
    index: 0,
  } as vscode.WorkspaceFolder;

  beforeEach(() => {
    fsState.files.clear();
    fsState.dirs.clear();
    uiState.pickedDir = undefined;
    gitState.info = { available: false };
    egressCalls.items.length = 0;
  });

  it('writes a second standalone snapshot beside the first', async () => {
    const first = await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Auth Flow\n\nFirst\n',
      format: 'markdown',
      title: 'Auth Flow',
      presetName: 'Auth Flow',
      now: fixedDate,
    });
    const second = await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Auth Flow\n\nSecond\n',
      format: 'markdown',
      title: 'Auth Flow',
      presetName: 'Auth Flow',
      now: fixedDate,
    });

    expect(first.writtenFiles[0]?.fileName).toBe('2026-11-27-auth-flow.md');
    expect(second.writtenFiles[0]?.fileName).toBe('2026-11-27-auth-flow-2.md');
    const firstBody = fsState.files.get(
      '/ws/.ccb/snapshots/2026-11-27-auth-flow.md',
    );
    const secondBody = fsState.files.get(
      '/ws/.ccb/snapshots/2026-11-27-auth-flow-2.md',
    );
    expect(new TextDecoder().decode(firstBody)).toContain('First');
    expect(new TextDecoder().decode(secondBody)).toContain('Second');
  });

  it('leaves an earlier split snapshot folder intact when the part count shrinks', async () => {
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'Auth Architecture',
      now: fixedDate,
      bundle: splitBundle('Auth Architecture', [
        'schemas',
        'handlers',
        'models',
      ]),
    });
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'Auth Architecture',
      now: fixedDate,
      bundle: splitBundle('Auth Architecture', ['schemas', 'handlers']),
    });

    const paths = [...fsState.files.keys()].sort();
    expect(paths).toEqual([
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture-2/part-0-index.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture-2/part-1-schemas.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture-2/part-2-handlers.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture/part-0-index.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture/part-1-schemas.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture/part-2-handlers.md',
      '/ws/.ccb/snapshots/2026-11-27-auth-architecture/part-3-models.md',
    ]);
  });

  it('scrubs preset and title out of the snapshot filename and metadata header', async () => {
    const scrubber = compileScrubber({ AcmeCorp: 'ClientOrg' });
    const result = await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# ClientOrg Audit\n',
      format: 'markdown',
      title: 'AcmeCorp Audit',
      presetName: 'AcmeCorp Flow',
      scrubber,
      now: fixedDate,
    });
    expect(result.metadata.preset).toBe('ClientOrg Flow');
    expect(result.metadata.title).toBe('ClientOrg Audit');
    expect(result.writtenFiles[0]?.fileName).toBe(
      '2026-11-27-clientorg-flow.md',
    );
    const body = new TextDecoder().decode(
      fsState.files.get('/ws/.ccb/snapshots/2026-11-27-clientorg-flow.md'),
    );
    expect(body).toContain('preset="ClientOrg Flow"');
    expect(body).not.toContain('AcmeCorp');
  });

  it('scrubs the split snapshot folder and index title', async () => {
    const scrubber = compileScrubber({ AcmeCorp: 'ClientOrg' });
    const result = await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'AcmeCorp Architecture',
      scrubber,
      now: fixedDate,
      bundle: splitBundle('AcmeCorp Architecture', ['schemas']),
    });
    expect(result.metadata.preset).toBe('ClientOrg Architecture');
    expect(result.metadata.title).toBe('ClientOrg Architecture');
    const indexPath =
      '/ws/.ccb/snapshots/2026-11-27-clientorg-architecture/part-0-index.md';
    const body = new TextDecoder().decode(fsState.files.get(indexPath));
    expect(body).toContain('# ClientOrg Architecture — Split Context Index');
    expect(body).toContain('preset="ClientOrg Architecture"');
    expect(body).not.toContain('AcmeCorp');
  });

  it('writes batch export files from the scrubbed suggested names', async () => {
    uiState.pickedDir = { scheme: 'file', authority: '', path: '/export' };
    const bundle = splitBundle('AcmeCorp Architecture', ['db']);
    bundle.indexSuggestedFileName = 'clientorg-architecture-part-0-index.md';
    bundle.indexContent = 'See `clientorg-architecture-part-1-db.md`\n';
    bundle.parts[0]!.suggestedFileName = 'clientorg-architecture-part-1-db.md';
    const exported = await batchExportSplitBundle(folder, bundle);
    expect(exported.cancelled).toBe(false);
    expect(exported.writtenFiles.map((file) => file.fileName).sort()).toEqual([
      'clientorg-architecture-part-0-index.md',
      'clientorg-architecture-part-1-db.md',
    ]);
    const index = fsState.files.get(
      '/export/clientorg-architecture-part-0-index.md',
    );
    expect(new TextDecoder().decode(index)).toContain(
      'clientorg-architecture-part-1-db.md',
    );
    expect(
      [...fsState.files.keys()].some((path) =>
        path.toLowerCase().includes('acmecorp'),
      ),
    ).toBe(false);
  });

  it('includes task instructions in the split index for markdown and xml', async () => {
    const instructions = 'Review the auth flow.';
    const markdown = splitBundle('Auth Architecture', ['schemas']);
    markdown.taskInstructions = instructions;
    markdown.taskTemplateId = 'review';
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'Auth Architecture',
      now: fixedDate,
      bundle: markdown,
    });
    const markdownIndex = new TextDecoder().decode(
      fsState.files.get(
        '/ws/.ccb/snapshots/2026-11-27-auth-architecture/part-0-index.md',
      ),
    );
    expect(markdownIndex).toContain('## Task Instructions');
    expect(markdownIndex).toContain(instructions);

    const xml = splitBundle('Auth Architecture', ['schemas']);
    xml.outputFormat = 'xml';
    xml.taskInstructions = instructions;
    xml.taskTemplateId = 'review';
    xml.parts = xml.parts.map((part) => ({ ...part, outputFormat: 'xml' }));
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'Auth Architecture XML',
      now: fixedDate,
      bundle: xml,
    });
    const xmlIndex = new TextDecoder().decode(
      fsState.files.get(
        '/ws/.ccb/snapshots/2026-11-27-auth-architecture-xml/part-0-index.xml',
      ),
    );
    expect(xmlIndex).toContain('<task_instructions template="review">');
    expect(xmlIndex).toContain(instructions);
  });

  it('scrubs the git ref once and does not chain replacement rules', async () => {
    gitState.info = {
      available: true,
      ref: 'feat/AcmeCorp-sso',
      sha: 'abc1234def',
      shortSha: 'abc1234',
    };
    const scrubber = compileScrubber({
      AcmeCorp: 'Foo',
      Foo: 'Bar',
      Bar: 'Baz',
    });
    const markdown = await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Audit\n',
      format: 'markdown',
      title: 'Audit',
      scrubber,
      now: fixedDate,
    });
    expect(markdown.metadata.gitRef).toBe('feat/Foo-sso');
    const markdownBody = new TextDecoder().decode(
      fsState.files.get('/ws/.ccb/snapshots/2026-11-27-audit.md'),
    );
    expect(markdownBody).toContain('git_ref="feat/Foo-sso"');
    expect(markdownBody).not.toContain('AcmeCorp');
    expect(markdownBody).not.toContain('feat/Bar-sso');
    expect(markdownBody).not.toContain('feat/Baz-sso');

    const xml = await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '<context title="Audit">\n</context>\n',
      format: 'xml',
      title: 'Audit XML',
      scrubber,
      now: fixedDate,
    });
    expect(xml.metadata.gitRef).toBe('feat/Foo-sso');
    const xmlBody = new TextDecoder().decode(
      fsState.files.get('/ws/.ccb/snapshots/2026-11-27-audit-xml.xml'),
    );
    expect(xmlBody).toContain('snapshot_ref="feat/Foo-sso"');
    expect(xmlBody).not.toContain('feat/Baz-sso');
  });

  it('forwards standalone redacted match counts and defaults a missing count to zero', async () => {
    await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Counted\n',
      format: 'markdown',
      title: 'Counted',
      redactedMatchCount: 4,
      now: fixedDate,
    });
    expect(egressCalls.items.at(-1)?.redactedMatchCount).toBe(4);

    await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Plain\n',
      format: 'markdown',
      title: 'Plain',
      now: new Date('2026-11-28T12:00:00.000Z'),
    });
    expect(egressCalls.items.at(-1)?.redactedMatchCount).toBe(0);
  });

  it('redacts secrets in a split snapshot index before scrubbing', async () => {
    const token = ['sk-', 'a'.repeat(20)].join('');
    const bearer = ['Bear', 'er ', 't'.repeat(24)].join('');
    const redactor = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    });
    const scrubber = compileScrubber({ AcmeCorp: 'ClientOrg' });
    const markdown = splitBundle('AcmeCorp Architecture', ['schemas']);
    markdown.sharedPreamble = `Overview ${token} for AcmeCorp`;
    markdown.taskInstructions = `Handle ${bearer}`;
    markdown.parts[0]!.preamble = `Part ${token}`;
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'AcmeCorp Architecture',
      now: fixedDate,
      bundle: markdown,
      redactor,
      scrubber,
    });
    const markdownIndex = new TextDecoder().decode(
      fsState.files.get(
        '/ws/.ccb/snapshots/2026-11-27-clientorg-architecture/part-0-index.md',
      ),
    );
    expect(markdownIndex).toContain('<REDACTED>');
    expect(markdownIndex).toContain('ClientOrg');
    expect(markdownIndex).not.toContain(token);
    expect(markdownIndex).not.toContain(bearer);
    expect(markdownIndex).not.toContain('AcmeCorp');

    const xml = splitBundle('AcmeCorp Architecture', ['schemas']);
    xml.outputFormat = 'xml';
    xml.sharedPreamble = `Overview ${token} for AcmeCorp`;
    xml.taskInstructions = `Handle ${bearer}`;
    xml.parts = xml.parts.map((part) => ({
      ...part,
      outputFormat: 'xml',
      preamble: `Part ${token}`,
    }));
    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'AcmeCorp Architecture XML',
      now: fixedDate,
      bundle: xml,
      redactor,
      scrubber,
    });
    const xmlIndex = new TextDecoder().decode(
      fsState.files.get(
        '/ws/.ccb/snapshots/2026-11-27-clientorg-architecture-xml/part-0-index.xml',
      ),
    );
    expect(xmlIndex).toContain('&lt;REDACTED&gt;');
    expect(xmlIndex).not.toContain(token);
    expect(xmlIndex).not.toContain('AcmeCorp');
  });

  it('records a unified workspace label when one is provided', async () => {
    await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Unified\n',
      format: 'markdown',
      title: 'Unified',
      workspaceLabel: 'All Workspaces (2)',
      now: fixedDate,
    });
    expect(egressCalls.items.at(-1)?.workspace).toBe('All Workspaces (2)');

    await crystallizeSnapshot(folder, {
      kind: 'split',
      presetName: 'Unified Split',
      workspaceLabel: 'All Workspaces (2)',
      now: fixedDate,
      bundle: splitBundle('Unified Split', ['schemas']),
    });
    expect(egressCalls.items.at(-1)?.workspace).toBe('All Workspaces (2)');

    uiState.pickedDir = { scheme: 'file', authority: '', path: '/export' };
    await batchExportSplitBundle(
      folder,
      splitBundle('Unified Export', ['db']),
      { workspaceLabel: 'All Workspaces (2)' },
    );
    expect(egressCalls.items.at(-1)?.workspace).toBe('All Workspaces (2)');

    await crystallizeSnapshot(folder, {
      kind: 'standalone',
      content: '# Default\n',
      format: 'markdown',
      title: 'Default Label',
      now: new Date('2026-11-28T12:00:00.000Z'),
    });
    expect(egressCalls.items.at(-1)?.workspace).toBe('ws');
  });
});

function splitBundle(
  parentTitle: string,
  partIds: readonly string[],
): SplitBundleResult {
  const parts: SplitBundlePartResult[] = partIds.map((id, index) => ({
    ok: true,
    markdown: `# ${id}\n`,
    fileCount: 0,
    totalDocBytes: 12,
    estimatedTokens: 3,
    customRoot: '',
    warnings: [],
    copyBlockers: [],
    errors: [],
    redactedMatchCount: 0,
    id,
    title: id,
    partIndex: index + 1,
    totalParts: partIds.length,
    includedFiles: [],
    suggestedFileName: `part-${index + 1}-${id}.md`,
    exceedsTargetMaxKB: false,
  }));
  return {
    ok: true,
    outputFormat: 'markdown',
    parentTitle,
    treeStyle: 'ascii',
    customRoot: '',
    parts,
    indexSuggestedFileName: 'part-0-index.md',
    totalFileCount: 0,
    totalDocBytes: parts.reduce((sum, part) => sum + part.totalDocBytes, 0),
    totalEstimatedTokens: parts.reduce(
      (sum, part) => sum + part.estimatedTokens,
      0,
    ),
    totalRedactedMatchCount: 0,
    warnings: [],
    copyBlockers: [],
    errors: [],
  };
}
