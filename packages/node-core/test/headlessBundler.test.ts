import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { splitLines, utf8ByteLength } from '@ccb/core/fileInspector';
import {
  buildBundle,
  validateEntries,
  type BundleWorkspaceAccess,
} from '../src/headlessBundler';
import { buildSplitBundle } from '../src/splitBundler';
import {
  attachRangeAnchors,
  readAnchorText,
  relocateSavedRanges,
} from '@ccb/core/presetAnchors';
import {
  computeRangeAnchor,
  evaluateRangeDrift,
  scanLines,
} from '@ccb/core/rangeDrift';
import { generateMarkdown } from '@ccb/core/markdownGenerator';
import { compileRedactor } from '@ccb/core/secretRedactor';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
  type WorkspaceNode,
} from '@ccb/core/workspaceScanner';
import { createNodeWorkspaceFs } from '../src/nodeWorkspaceFs';
import {
  BuilderSession,
  curatedSelectionFromSnapshot,
  resetBuilderSessionsForTests,
} from '../src/BuilderSession';
import {
  PresetStore,
  type PresetMemento,
  type SharedPresetFiles,
} from '@ccb/core/presetStore';
import type { ExtensionConfig } from '@ccb/core/protocol';

const encoder = new TextEncoder();

interface TrackingAccess extends BundleWorkspaceAccess {
  reads: { op: string; path: string }[];
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join(
    '\n',
  );
}

function trackingAccess(
  files: Readonly<Record<string, string | Uint8Array>>,
  forbidden: Readonly<Record<string, readonly string[]>> = {},
): TrackingAccess {
  const reads: { op: string; path: string }[] = [];
  const bytesOf = (workspaceRelPath: string): Uint8Array => {
    const value = files[workspaceRelPath];
    if (value === undefined) {
      throw new Error(`missing ${workspaceRelPath}`);
    }
    return typeof value === 'string' ? encoder.encode(value) : value;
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

async function scanned(
  files: Readonly<Record<string, string | null>>,
): Promise<WorkspaceNode> {
  return scanWorkspace(createMemoryWorkspaceFs(files));
}

function config(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_CONFIG,
    sensitiveFiles: { ...DEFAULT_CONFIG.sensitiveFiles },
    ...overrides,
  };
}

const noBodyReads = ['fileSize', 'readFileSample', 'readFileBytes'] as const;

describe('headless bundler redaction', () => {
  it('marks sensitive files redacted in XML without reading them', async () => {
    const files = {
      '.env': 'SUPER_SECRET=1\n',
      'src/app.ts': 'export const app = 1;\n',
    };
    const tree = await scanned(files);
    const access = trackingAccess(files, { '.env': noBodyReads });
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      outputFormat: 'xml',
      files: [
        { workspaceRelPath: '.env', mode: 'full' },
        { workspaceRelPath: 'src/app.ts', mode: 'full' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain(
      '<file path=".env" mode="description" redacted="true">',
    );
    expect(result.markdown).toContain('export const app = 1;');
    expect(result.markdown).not.toContain('SUPER_SECRET');
  });

  it('never emits .env or .pem contents for full or ranges requests', async () => {
    const files = {
      '.env': 'SUPER_SECRET=1\n',
      'keys/id.pem': '-----BEGIN PRIVATE KEY-----\nPEM_SECRET\n',
      '.env.local': 'LOCAL_SECRET=1\n',
      'src/app.ts': 'export const app = 1;\n',
    };
    const tree = await scanned(files);
    const access = trackingAccess(files, {
      '.env': noBodyReads,
      'keys/id.pem': noBodyReads,
      '.env.local': noBodyReads,
    });

    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        { workspaceRelPath: '.env', mode: 'full' },
        {
          workspaceRelPath: 'keys/id.pem',
          mode: 'ranges',
          ranges: [{ spec: 'L1:4' }],
        },
        {
          workspaceRelPath: '.env.local',
          mode: 'full',
          description: 'Agent note only.',
        },
        { workspaceRelPath: 'src/app.ts', mode: 'full' },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.markdown).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(result.markdown).toContain('Private key omitted.');
    expect(result.markdown).toContain('Agent note only.');
    expect(result.markdown).toContain('export const app = 1;');
    expect(result.markdown).not.toContain('SUPER_SECRET');
    expect(result.markdown).not.toContain('PEM_SECRET');
    expect(result.markdown).not.toContain('LOCAL_SECRET');
    expect(access.reads.length).toBeGreaterThan(0);
    expect(access.reads.every((read) => read.path === 'src/app.ts')).toBe(true);
  });

  it('rejects workspace escapes and .git paths without reading them', async () => {
    const files = { 'keep.ts': 'export const keep = 1;\n' };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        { workspaceRelPath: '../secrets.env', mode: 'full' },
        {
          workspaceRelPath: '.git/config',
          mode: 'ranges',
          ranges: [{ spec: 'L1' }],
        },
        { workspaceRelPath: 'foo/../../etc/passwd', mode: 'full' },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.markdown).toBeUndefined();
    expect(result.errors.join('\n')).toContain(
      'Path escapes the workspace: ../secrets.env',
    );
    expect(result.errors.join('\n')).toContain(
      'Refusing .git path: .git/config',
    );
    expect(access.reads).toEqual([]);
  });

  it('reports the real line count for an out-of-bounds range', async () => {
    const files = { 'src/app.ts': lines(180) };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    const validated = await validateEntries(access, tree, config(), {
      entries: [
        {
          path: 'src/app.ts',
          ranges: [{ spec: 'L100:250', prependedText: 'too far' }],
        },
      ],
    });
    expect(validated.ok).toBe(false);
    expect(validated.errors.join('\n')).toContain(
      'Range "L100:250" is outside 1-180.',
    );

    const bundled = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L100:250' }],
        },
      ],
    });
    expect(bundled.ok).toBe(false);
    expect(bundled.markdown).toBeUndefined();
    expect(bundled.errors.join('\n')).toContain('outside 1-180');
  });

  it('expands a directory without gitignored children and still redacts secrets', async () => {
    const files = {
      '.gitignore': 'secret.txt\n',
      'src/keep.ts': 'export const keep = 1;\n',
      'src/secret.txt': 'hidden-secret\n',
      'src/.env': 'SUPER_SECRET=1\n',
    };
    const tree = await scanned(files);
    const access = trackingAccess(files, {
      'src/.env': noBodyReads,
      'src/secret.txt': noBodyReads,
    });
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src', mode: 'full' }],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('export const keep = 1;');
    expect(result.markdown).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(result.markdown).not.toContain('hidden-secret');
    expect(result.markdown).not.toContain('SUPER_SECRET');
    expect(
      access.reads.some(
        (read) => read.path === 'src/secret.txt' || read.path === 'src/.env',
      ),
    ).toBe(false);
  });

  it('turns a single oversized file into a skip description and blocks the active session', async () => {
    const files = { 'src/big.ts': 'PAYLOAD_MARKER\n' };
    const tree = await scanned(files);
    const limits = config({ fileHardLimitKB: 0, totalHardLimitKB: 2048 });
    const statelessAccess = trackingAccess(files, {
      'src/big.ts': ['readFileSample', 'readFileBytes'],
    });
    const stateless = await buildBundle(statelessAccess, tree, limits, {
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/big.ts', mode: 'full' }],
    });
    expect(stateless.ok).toBe(true);
    expect(stateless.markdown).toContain('exceeds hard limit');
    expect(stateless.markdown).not.toContain('PAYLOAD_MARKER');

    const activeAccess = trackingAccess(files, {
      'src/big.ts': ['readFileSample', 'readFileBytes'],
    });
    const active = await buildBundle(activeAccess, tree, limits, {
      policy: 'active',
      files: [{ workspaceRelPath: 'src/big.ts', mode: 'full' }],
    });
    expect(active.ok).toBe(false);
    expect(active.markdown).toBeUndefined();
    expect(active.copyBlockers).toEqual([
      'Resolve the hard size limit on src/big.ts.',
    ]);
  });

  it('returns no markdown when the document exceeds the total hard limit', async () => {
    const files = { 'src/app.ts': 'export const app = 1;\n' };
    const tree = await scanned(files);
    const result = await buildBundle(
      trackingAccess(files),
      tree,
      config({ totalHardLimitKB: 0 }),
      {
        policy: 'stateless',
        files: [{ workspaceRelPath: 'src/app.ts', mode: 'full' }],
      },
    );
    expect(result.ok).toBe(false);
    expect(result.markdown).toBeUndefined();
    expect(result.copyBlockers).toEqual([
      'The document exceeds the hard size limit.',
    ]);
  });

  it('omits binary payloads discovered by extension or a null byte', async () => {
    const files = {
      'assets/icon.png': 'PNG_SECRET',
      'data/blob.dat': encoder.encode('prefix\0BLOB_SECRET'),
    };
    const tree = await scanned({
      'assets/icon.png': 'PNG_SECRET',
      'data/blob.dat': 'prefix',
    });
    const access = trackingAccess(files, {
      'assets/icon.png': noBodyReads,
      'data/blob.dat': ['readFileBytes'],
    });
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        { workspaceRelPath: 'assets/icon.png', mode: 'full' },
        { workspaceRelPath: 'data/blob.dat', mode: 'full' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('_Binary file omitted_');
    expect(result.markdown).not.toContain('PNG_SECRET');
    expect(result.markdown).not.toContain('BLOB_SECRET');
  });

  it('returns a placeholder when the active selection is empty', async () => {
    const tree = await scanned({ 'src/app.ts': 'export {}\n' });
    const result = await buildBundle(trackingAccess({}), tree, config(), {
      policy: 'active',
      files: [],
    });
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(0);
    expect(result.markdown).toContain('No files are currently checked');
  });
});

describe('BuilderSession mirror', () => {
  it('keeps a closed panel snapshot and still redacts a human full-mode secret', async () => {
    resetBuilderSessionsForTests();
    const files = {
      '.env': 'SUPER_SECRET=1\n',
      'src/app.ts': 'export const app = 1;\nexport const extra = 2;\n',
    };
    const tree = await scanned(files);
    const access = trackingAccess(files, { '.env': noBodyReads });
    const session = new BuilderSession({
      folderName: 'demo',
      access,
      config: config(),
      presetStore: memoryStore(),
      tree,
      now: () => '2026-11-25T08:00:00.000Z',
    });
    session.setPanelOpen(true);
    session.applySync({
      documentTitle: 'Feature',
      documentPreamble: 'Overview',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: '.env',
          mode: 'full',
          sizeWarningAck: true,
          gitignoreAck: false,
        },
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          sizeWarningAck: false,
          gitignoreAck: true,
          ranges: [{ spec: 'L1', prependedText: 'entry' }],
        },
      ],
    });
    session.setPanelOpen(false);
    expect(session.snapshot.isPanelOpen).toBe(false);
    expect(session.snapshot.files).toHaveLength(2);
    expect(JSON.stringify(session.snapshot)).not.toContain('SUPER_SECRET');

    const bundled = await session.bundleActive();
    expect(bundled.ok).toBe(true);
    expect(bundled.markdown).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(bundled.markdown).not.toContain('SUPER_SECRET');
    expect(bundled.markdown).toContain('export const app = 1;');
  });

  it('redacts a manually sensitive note and includes a file the user unmarked', async () => {
    resetBuilderSessionsForTests();
    const files = {
      '.env': 'SUPER_SECRET=1\n',
      'src/notes.md': 'hello notes\n',
    };
    const tree = await scanned(files);
    const session = new BuilderSession({
      folderName: 'demo',
      access: trackingAccess(files),
      config: config(),
      presetStore: memoryStore(),
      tree,
    });
    session.applySync({
      documentTitle: 'Notes',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: 'src/notes.md',
          mode: 'description',
          sensitive: true,
          description: 'Hidden note',
          sizeWarningAck: false,
          gitignoreAck: false,
        },
      ],
    });
    const manual = await session.bundleActive('xml');
    expect(manual.ok).toBe(true);
    expect(manual.markdown).toContain('redacted="true"');
    expect(manual.markdown).toContain('Hidden note');
    expect(manual.markdown).not.toContain('hello notes');

    session.applySync({
      documentTitle: 'Env',
      customRoot: '',
      totalSizeAck: false,
      files: [
        {
          workspaceRelPath: '.env',
          mode: 'full',
          sensitive: false,
          sizeWarningAck: true,
          gitignoreAck: false,
        },
      ],
    });
    const opted = await session.bundleActive();
    expect(opted.ok).toBe(true);
    expect(opted.markdown).toContain('SUPER_SECRET=1');

    const stateless = await buildBundle(trackingAccess(files), tree, config(), {
      policy: 'stateless',
      files: [{ workspaceRelPath: '.env', mode: 'full', sensitive: false }],
    });
    expect(stateless.ok).toBe(true);
    expect(stateless.markdown).toContain(
      'Sensitive environment configuration omitted.',
    );
    expect(stateless.markdown).not.toContain('SUPER_SECRET');
  });

  it('forces secret entries to description and rejects an out-of-bounds range before a payload is returned', async () => {
    const source = `${lines(180)}\n`;
    const files = { '.env': 'SUPER_SECRET=1\n', 'src/app.ts': source };
    const tree = await scanned(files);
    const access = trackingAccess(files, { '.env': noBodyReads });
    const session = new BuilderSession({
      folderName: 'demo',
      access,
      config: config(),
      presetStore: memoryStore(),
      tree,
    });
    const secret = await session.prepareCuratedSelection({
      action: 'replace',
      entries: [
        { path: '.env', mode: 'full' },
        {
          path: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:2', prependedText: 'top' }],
        },
      ],
    });
    expect(secret.ok).toBe(true);
    if (secret.ok) {
      expect(
        secret.payload.entries.find((entry) => entry.path === '.env'),
      ).toMatchObject({
        mode: 'description',
        description: 'Sensitive environment configuration omitted.',
      });
      expect(
        secret.payload.entries.find((entry) => entry.path === 'src/app.ts')
          ?.ranges,
      ).toEqual([{ spec: 'L1:2', prependedText: 'top' }]);
    }

    const bounds = await session.prepareCuratedSelection({
      action: 'replace',
      entries: [{ path: 'src/app.ts', ranges: [{ spec: 'L100:250' }] }],
    });
    expect(bounds.ok).toBe(false);
    if (!bounds.ok) {
      expect(bounds.errors.join('\n')).toContain('outside 1-180');
    }
  });

  it('measures diff mode by the hunk payload and masks a secret inside it', async () => {
    const secret = `sk-${'a'.repeat(20)}`;
    const head = `const key = '${secret}';\n`;
    const files = { 'src/app.ts': head };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    access.showAtRef = async () => ({
      available: true,
      text: 'const key = "old";\n',
    });
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      gitDiffBaseRef: 'main',
      redactor: compileRedactor({
        enableInlineRedaction: true,
        builtInRedactPatterns: true,
        redactPatterns: [],
      }),
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('(diff vs. `main`)');
    expect(result.markdown).toContain('<REDACTED>');
    expect(result.markdown).not.toContain(secret);
    expect(result.totalDocBytes).toBe(utf8ByteLength(result.markdown ?? ''));
  });

  it('masks an interior multi-line PEM range using the full file text', async () => {
    const begin = ['-----BE', 'GIN PRIVATE KEY-----'].join('');
    const end = ['-----EN', 'D PRIVATE KEY-----'].join('');
    const body = ['aaa111', 'bbb222', 'ccc333', 'ddd444', 'eee555'];
    const lines = Array.from({ length: 25 }, (_, index) => `line ${index + 1}`);
    lines[2] = begin;
    lines[3] = body[0]!;
    lines[4] = body[1]!;
    lines[5] = body[2]!;
    lines[6] = body[3]!;
    lines[7] = body[4]!;
    lines[8] = end;
    const text = `${lines.join('\n')}\n`;
    const files = { 'keys/app.ts': text };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    const compiled = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    });

    for (const outputFormat of ['markdown', 'xml'] as const) {
      const result = await buildBundle(access, tree, config(), {
        policy: 'stateless',
        outputFormat,
        documentTitle: 'Code Context',
        redactor: compiled,
        files: [
          {
            workspaceRelPath: 'keys/app.ts',
            mode: 'ranges',
            ranges: [{ spec: 'L4:7' }],
          },
        ],
      });
      expect(result.ok).toBe(true);
      expect(result.markdown).toContain('<REDACTED>');
      for (const secret of body) {
        expect(result.markdown).not.toContain(secret);
      }
      const expected = generateMarkdown(
        {
          documentTitle: 'Code Context',
          customRootRelToWorkspace: '',
          treeStyle: config().treeStyle,
          outputFormat,
          files: [
            {
              workspaceRelPath: 'keys/app.ts',
              displayRelPath: 'keys/app.ts',
              mode: 'ranges',
              content: text.replace(/\n$/, ''),
              languageId: 'ts',
              ranges: [
                {
                  start: 4,
                  end: 7,
                  header: 'L4:7',
                  content: body.slice(0, 4).join('\n'),
                },
              ],
            },
          ],
        },
        compiled,
      );
      expect(result.markdown).toBe(expected.markdown);
    }
  });

  it('keeps a large unchanged file under the hard limit when the diff is empty', async () => {
    const text = `${'x'.repeat(4000)}\n`;
    const files = { 'src/app.ts': text };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    access.showAtRef = async () => ({ available: true, text });
    const result = await buildBundle(
      access,
      tree,
      config({ fileHardLimitKB: 1 }),
      {
        policy: 'stateless',
        gitDiffBaseRef: 'main',
        files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
      },
    );
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('_No changes relative to main_');
    expect(result.markdown).not.toContain('exceeds hard limit');
    expect(result.markdown).not.toContain('xxxx');
  });

  it('blocks an oversized diff using the diff payload rather than rendering it', async () => {
    const head = `${'y'.repeat(4000)}\n`;
    const files = { 'src/app.ts': head };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    access.showAtRef = async () => ({ available: true, text: '' });
    const result = await buildBundle(
      access,
      tree,
      config({ fileHardLimitKB: 1 }),
      {
        policy: 'stateless',
        gitDiffBaseRef: 'HEAD',
        files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
      },
    );
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('exceeds hard limit');
    expect(result.markdown).not.toContain('yyyy');
  });

  it('warns about a missing preset file and still renders the files that remain', async () => {
    const files = { 'src/app.ts': 'export const app = 1;\n' };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      files: [
        { workspaceRelPath: 'src/oldAuth.ts', mode: 'full' },
        { workspaceRelPath: 'src/app.ts', mode: 'full' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain(
      'src/oldAuth.ts no longer exists on disk',
    );
    expect(result.markdown).toContain('export const app = 1;');
    expect(result.markdown).not.toContain('oldAuth.ts`');
  });

  it('falls back to the workspace root when a preset custom root is gone', async () => {
    const files = { 'README.md': '# Hello\n' };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      customRoot: 'deleted/subdir',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    });
    expect(result.ok).toBe(true);
    expect(result.customRoot).toBe('');
    expect(
      result.warnings.some((warning) =>
        warning.includes('Custom root "deleted/subdir" no longer exists'),
      ),
    ).toBe(true);
    expect(result.markdown).toContain('# Hello');

    const stillMissing = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      customRoot: 'deleted/subdir',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    });
    expect(stillMissing.ok).toBe(false);
    expect(stillMissing.errors.join('\n')).toContain(
      'Custom root must be a directory inside the workspace: deleted/subdir',
    );

    const escaped = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      customRoot: '../escape',
      files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
    });
    expect(escaped.ok).toBe(false);
    expect(escaped.errors.join('\n')).toContain(
      'Custom root escapes the workspace: ../escape',
    );

    const split = await buildSplitBundle(access, tree, config(), {
      policy: 'stateless',
      missingFiles: 'warning',
      customRoot: 'deleted/subdir',
      parts: [
        {
          id: 'docs',
          title: 'Docs',
          files: [{ workspaceRelPath: 'README.md', mode: 'full' }],
        },
      ],
    });
    expect(split.ok).toBe(true);
    expect(split.customRoot).toBe('');
    expect(
      split.warnings.some((warning) =>
        warning.includes('Custom root "deleted/subdir" no longer exists'),
      ),
    ).toBe(true);
    expect(split.parts[0]?.markdown).toContain('# Hello');
  });

  it('relocates a saved range anchor onto the shifted lines', async () => {
    const original = ['alpha', 'beta', 'gamma'];
    const anchor = computeRangeAnchor(original, 1, 2);
    expect(anchor).toBeDefined();
    const relocated = relocateSavedRanges(
      {
        workspaceRelPath: 'src/app.ts',
        mode: 'ranges',
        ranges: [{ spec: 'L1:2', anchor }],
      },
      ['pad', ...original],
    );
    expect(relocated.ranges?.[0]?.spec).toBe('L2:3');
    const files = { 'src/app.ts': ['pad', ...original].join('\n') };
    const tree = await scanned(files);
    const result = await buildBundle(trackingAccess(files), tree, config(), {
      policy: 'stateless',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: relocated.ranges,
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('alpha');
    expect(result.markdown).toContain('beta');
    expect(result.markdown).toContain('L2:3');
    expect(result.markdown).not.toContain('pad');
  });

  it('includes the git diff ref when restoring a closed panel', () => {
    resetBuilderSessionsForTests();
    const session = new BuilderSession({
      folderName: 'demo',
      access: trackingAccess({}),
      config: config(),
      presetStore: memoryStore(),
      tree: {
        name: '',
        workspaceRelPath: '',
        kind: 'directory',
        ignored: false,
        children: [],
      },
    });
    session.setGitDiffBaseRef('main');
    expect(curatedSelectionFromSnapshot(session.snapshot).gitDiffBaseRef).toBe(
      'main',
    );
    session.setGitDiffBaseRef(undefined);
    expect(
      curatedSelectionFromSnapshot(session.snapshot).gitDiffBaseRef,
    ).toBeNull();
  });

  it('keeps the sensitive flag and range anchor when restoring a closed panel', () => {
    const anchor = computeRangeAnchor(['alpha', 'beta'], 1, 2);
    const session = new BuilderSession({
      folderName: 'demo',
      access: trackingAccess({}),
      config: config(),
      presetStore: memoryStore(),
      tree: {
        name: '',
        workspaceRelPath: '',
        kind: 'directory',
        ignored: false,
        children: [],
      },
    });
    session.applySync({
      documentTitle: 'Kept',
      customRoot: '',
      totalSizeAck: false,
      activePresetName: 'Auth',
      activePresetScope: 'shared',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          sensitive: false,
          sizeWarningAck: false,
          gitignoreAck: false,
          ranges: [{ spec: 'L1:2', anchor }],
        },
      ],
    });
    const restored = curatedSelectionFromSnapshot(session.snapshot);
    expect(restored.activePresetName).toBe('Auth');
    expect(restored.activePresetScope).toBe('shared');
    expect(restored.entries[0]).toMatchObject({
      path: 'src/app.ts',
      sensitive: false,
      ranges: [{ spec: 'L1:2', anchor }],
    });
  });

  it('rescans a closed panel so a new file can be bundled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ccb-tree-'));
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n');
    const workspace = createNodeWorkspaceFs(root);
    const access = {
      readDirectory: (dir: string) => workspace.readDirectory(dir),
      readText: (path: string) => workspace.readText(path),
      async fileSize(path: string): Promise<number> {
        return new TextEncoder().encode(await workspace.readText(path))
          .byteLength;
      },
      async readFileSample(
        path: string,
        maxBytes: number,
      ): Promise<Uint8Array> {
        return new TextEncoder()
          .encode(await workspace.readText(path))
          .subarray(0, maxBytes);
      },
      async readFileBytes(path: string): Promise<Uint8Array> {
        return new TextEncoder().encode(await workspace.readText(path));
      },
    };
    const session = new BuilderSession({
      folderName: 'demo',
      access,
      config: config(),
      presetStore: memoryStore(),
      tree: await scanWorkspace(workspace),
    });
    await writeFile(join(root, 'src/b.ts'), 'export const b = 1;\n');
    const before = await session.bundle({
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/b.ts', mode: 'full' }],
    });
    expect(before.ok).toBe(false);
    await session.refreshClosedTree();
    const after = await session.bundle({
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/b.ts', mode: 'full' }],
    });
    expect(after.ok).toBe(true);
    expect(after.markdown).toContain('export const b = 1;');
  });

  it('renders a description without reading the whole file', async () => {
    const files = { 'logs/huge.log': `${'x'.repeat(200_000)}\n` };
    const tree = await scanned({ 'logs/huge.log': 'x' });
    const access = trackingAccess(files, {
      'logs/huge.log': ['readFileBytes'],
    });
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        {
          workspaceRelPath: 'logs/huge.log',
          mode: 'description',
          description: 'Build log omitted.',
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.markdown).toContain('Build log omitted.');
    expect(result.markdown).not.toContain('xxxx');
    expect(access.reads.some((read) => read.op === 'readFileBytes')).toBe(
      false,
    );
    expect(access.reads.some((read) => read.op === 'readFileSample')).toBe(
      true,
    );
  });

  it('reports diff mode unavailable when Git is not present', async () => {
    const files = { 'src/app.ts': 'export const app = 1;\n' };
    const tree = await scanned(files);
    const result = await buildBundle(trackingAccess(files), tree, config(), {
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('Diff mode is unavailable');
    expect(result.markdown).toBeUndefined();
  });

  it('refuses to diff a file larger than 25 MB', async () => {
    const files = { 'src/huge.ts': 'export const huge = 1;\n' };
    const tree = await scanned(files);
    const access = trackingAccess(files, {
      'src/huge.ts': ['readFileSample', 'readFileBytes'],
    });
    access.fileSize = async () => 26 * 1024 * 1024;
    access.showAtRef = () =>
      Promise.reject(new Error('blob should not be read'));
    const result = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/huge.ts', mode: 'diff' }],
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('larger than 25 MB');
    expect(result.markdown).toBeUndefined();
  });

  it('keeps a trailing blank line in ranges and does not invent a diff hunk', async () => {
    const text = 'alpha\nbeta\n\n';
    const files = { 'src/app.ts': text };
    const tree = await scanned(files);
    const access = trackingAccess(files);
    access.showAtRef = async () => ({ available: true, text });
    const ranged = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:3' }],
        },
      ],
    });
    expect(ranged.ok).toBe(true);
    expect(ranged.errors.join('\n')).not.toContain('outside 1-2');
    expect(ranged.markdown).toContain('alpha');
    expect(ranged.markdown).toContain('beta');

    const diffed = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [{ workspaceRelPath: 'src/app.ts', mode: 'diff' }],
    });
    expect(diffed.ok).toBe(true);
    expect(diffed.markdown).toContain('_No changes relative to HEAD_');
    expect(diffed.markdown).not.toContain('@@');

    const read = await readAnchorText(access, 'src/app.ts', {});
    expect(read).toEqual({ status: 'text', text });
    const attached = await attachRangeAnchors(
      [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:3' }],
        },
      ],
      async () => read,
    );
    const lines = splitLines(text);
    const drift = evaluateRangeDrift(
      lines,
      { start: 1, end: 3 },
      attached[0]?.ranges?.[0]?.anchor,
      scanLines(lines),
    );
    expect(drift.status).toBe('ok');
  });

  it('blocks unacknowledged drifted_unmatched ranges under active policy and allows when acknowledged or stateless', async () => {
    const original = [
      'const a = 1;',
      'const b = 2;',
      'const c = 3;',
      'const d = 4;',
    ].join('\n');
    const mutated = [
      'completely different 1',
      'completely different 2',
      'completely different 3',
      'completely different 4',
    ].join('\n');
    const anchor = computeRangeAnchor(splitLines(original), 1, 3);
    expect(anchor).toBeDefined();

    const files = { 'src/app.ts': mutated };
    const tree = await scanned(files);
    const access = trackingAccess(files);

    const blocked = await buildBundle(access, tree, config(), {
      policy: 'active',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:3', anchor }],
        },
      ],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.copyBlockers).toEqual([
      'Acknowledge or relocate the drifted line range on src/app.ts.',
    ]);

    const acked = await buildBundle(access, tree, config(), {
      policy: 'active',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:3', anchor }],
          driftAck: true,
        },
      ],
    });
    expect(acked.ok).toBe(true);
    expect(acked.copyBlockers).toEqual([]);

    const stateless = await buildBundle(access, tree, config(), {
      policy: 'stateless',
      files: [
        {
          workspaceRelPath: 'src/app.ts',
          mode: 'ranges',
          ranges: [{ spec: 'L1:3', anchor }],
        },
      ],
    });
    expect(stateless.ok).toBe(true);
    expect(stateless.copyBlockers).toEqual([]);
  });
});

function memoryStore(): PresetStore {
  const values = new Map<string, unknown>();
  const memento: PresetMemento = {
    get: (key) => values.get(key),
    update: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
  const shared: SharedPresetFiles = {
    listFiles: () => Promise.resolve([]),
    readText: () => Promise.resolve(undefined),
    writeText: () => Promise.resolve(),
    deleteFile: () => Promise.resolve(),
  };
  return new PresetStore(memento, shared, () => '2026-11-25T08:00:00.000Z');
}
