import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BINARY_SAMPLE_BYTES,
  BYTES_PER_KB,
  isBinary,
  lineCount,
  sliceLines,
  splitLines,
  utf8ByteLength,
} from '../src/fileInspector';
import { matchSensitiveFile } from '../src/globResolver';
import { classifyTotalLimit, generateMarkdown } from '../src/markdownGenerator';
import {
  acknowledgeSizeWarning,
  applyMetadata,
  BINARY_DESCRIPTION,
  copyBlockers,
  createDraft,
  fileLimitState,
  setContent,
  setMode,
  setRangeRows,
  syncSizeAck,
  toMarkdownDocument,
  type FileFacts,
} from '../src/outputState';
import { parseRangeSpec, rangesAllowed } from '../src/rangeParser';
import { compileRedactor } from '../src/secretRedactor';
import { toDisplayRelPath } from '../src/treeRenderer';
import type { MarkdownDocument, SelectedFile, SizeLimits } from '../src/types';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
  type WorkspaceNode,
} from '../src/workspaceScanner';

const LIMITS: SizeLimits = {
  fileSoftLimitKB: 50,
  fileHardLimitKB: 250,
  totalSoftLimitKB: 512,
  totalHardLimitKB: 2048,
};

const QUIET_TOTAL = { level: 'ok' as const, acknowledged: false };

function selected(
  partial: Partial<SelectedFile> &
    Pick<SelectedFile, 'workspaceRelPath' | 'displayRelPath'>,
): SelectedFile {
  return {
    workspaceRelPath: partial.workspaceRelPath,
    displayRelPath: partial.displayRelPath,
    mode: partial.mode ?? 'full',
    content: partial.content ?? '',
    languageId: partial.languageId ?? '',
    ranges: partial.ranges,
    description: partial.description,
    prependedFileText: partial.prependedFileText,
  };
}

function document(
  files: SelectedFile[],
  customRootRelToWorkspace = '',
): MarkdownDocument {
  return {
    documentTitle: 'Code Context',
    customRootRelToWorkspace,
    treeStyle: 'unicode',
    files,
  };
}

function textFacts(overrides: Partial<FileFacts> = {}): FileFacts {
  return {
    byteSize: 4,
    isBinary: false,
    totalLines: 1,
    languageId: 'txt',
    ignored: false,
    ...overrides,
  };
}

function flatten(node: WorkspaceNode): WorkspaceNode[] {
  const nodes = [node];
  for (const child of node.children ?? []) {
    nodes.push(...flatten(child));
  }
  return nodes;
}

/**
 * 601 lines whose joined UTF-8 size is 300 KB.
 * Lines 1–50 join to 2 KB and lines 1–600 join to 65 KB, including the `\n` separators.
 */
function thresholdFile(): string {
  const firstFifty = [
    'a'.repeat(2 * BYTES_PER_KB - 49),
    ...Array.from({ length: 49 }, () => ''),
  ];
  const throughSixHundred = [
    ...firstFifty,
    'b'.repeat(65 * BYTES_PER_KB - 2 * BYTES_PER_KB - 1 - 549),
    ...Array.from({ length: 549 }, () => ''),
  ];
  const lines = [
    ...throughSixHundred,
    'c'.repeat(300 * BYTES_PER_KB - 65 * BYTES_PER_KB - 1),
  ];
  return lines.join('\n');
}

describe('glob root invariance', () => {
  it('matches workspace-root globs and renders display paths for a custom root', () => {
    const workspaceRelPath = 'apps/api/src/index.ts';
    const customRoot = 'apps/api';
    expect(
      matchSensitiveFile('apps/api/.env.local', {
        '**/.env.*': 'Sensitive environment configuration omitted.',
      }),
    ).toBe('Sensitive environment configuration omitted.');
    expect(toDisplayRelPath('apps/api/.env.local', customRoot)).toBe(
      '.env.local',
    );
    expect(toDisplayRelPath(workspaceRelPath, customRoot)).toBe('src/index.ts');

    const custom = generateMarkdown(
      document(
        [
          selected({
            workspaceRelPath,
            displayRelPath: 'src/index.ts',
            content: 'export {}\n',
            languageId: 'ts',
          }),
        ],
        customRoot,
      ),
    );
    expect(custom.markdown).toContain(
      '## File Tree\n\n**Root dir**: `apps/api`\n\n```',
    );
    expect(custom.markdown).toContain('### `src/index.ts`');
    expect(custom.markdown).not.toContain('### `apps/api/src/index.ts`');

    const atRoot = generateMarkdown(
      document([
        selected({
          workspaceRelPath,
          displayRelPath: workspaceRelPath,
          content: 'export {}\n',
          languageId: 'ts',
        }),
      ]),
    );
    expect(atRoot.markdown).not.toContain('Root dir');
    expect(atRoot.markdown).toContain('### `apps/api/src/index.ts`');
  });
});

describe('nested .gitignore', () => {
  it('applies root rules and nested negations, and never lists .git', async () => {
    const root = await scanWorkspace(
      createMemoryWorkspaceFs({
        '.gitignore': '*.log\n',
        'apps/api/.gitignore': '!important.log\ntemp/\n',
        'apps/api/debug.log': 'debug\n',
        'apps/api/important.log': 'keep\n',
        'apps/api/temp/a.ts': 'export {}\n',
        'apps/api/src/index.ts': 'export {}\n',
        '.git/config': '[core]\n',
        '.git/objects/ab': 'pack\n',
      }),
    );
    const nodes = flatten(root);
    const ignored = (workspaceRelPath: string) =>
      nodes.find((node) => node.workspaceRelPath === workspaceRelPath)?.ignored;

    expect(ignored('apps/api/debug.log')).toBe(true);
    expect(ignored('apps/api/temp/a.ts')).toBe(true);
    expect(ignored('apps/api/important.log')).toBe(false);
    expect(nodes.every((node) => !node.workspaceRelPath.includes('\\'))).toBe(
      true,
    );
    expect(
      nodes.some(
        (node) =>
          node.workspaceRelPath === '.git' ||
          node.workspaceRelPath.startsWith('.git/'),
      ),
    ).toBe(false);
  });
});

describe('range parser and renderer', () => {
  it('renders L1:4 and L15 from a CRLF file and rejects out-of-bounds specs', () => {
    const source = Array.from({ length: 20 }, (_, index) => `line${index + 1}`);
    const crlf = `${source.join('\r\n')}\r\n`;
    const totalLines = lineCount(crlf);
    const parsed = parseRangeSpec('L1:4, L15', totalLines);

    expect(totalLines).toBe(20);
    expect(parsed.ok).toBe(true);
    expect(parsed.ranges.map((range) => range.header)).toEqual(['L1:4', 'L15']);
    expect(sliceLines(splitLines(crlf), 1, 4)).toBe(
      'line1\nline2\nline3\nline4',
    );
    expect(sliceLines(splitLines(crlf), 15, 15)).not.toContain('\r');

    const rendered = generateMarkdown(
      document([
        selected({
          workspaceRelPath: 'src/app.ts',
          displayRelPath: 'src/app.ts',
          mode: 'ranges',
          content: crlf,
          languageId: 'ts',
          ranges: parsed.ranges,
        }),
      ]),
    );
    const first = rendered.markdown.indexOf('#### `L1:4`');
    const second = rendered.markdown.indexOf('#### `L15`');
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(rendered.markdown.slice(first, second)).toContain('\n---\n');
    expect(rendered.markdown).toContain('line1\nline2\nline3\nline4\n');
    expect(rendered.markdown).toContain('line15\n');
    expect(rendered.markdown).not.toContain('\r');

    expect(parseRangeSpec('L0', totalLines).ok).toBe(false);
    expect(parseRangeSpec('L9999', totalLines).ok).toBe(false);
  });

  it('refuses range mode for a single-line file', () => {
    const draft = applyMetadata(
      createDraft('src/one.ts', false),
      textFacts({ totalLines: 1, languageId: 'ts' }),
    );
    expect(rangesAllowed(1)).toBe(false);
    expect(setMode(draft, 'ranges')).toBe(draft);
  });
});

describe('fence collision', () => {
  it('wraps a 4-backtick run in a 5-backtick fence', () => {
    const content = '```ts\ncode\n````\n';
    const rendered = generateMarkdown(
      document([
        selected({
          workspaceRelPath: 'README.md',
          displayRelPath: 'README.md',
          content,
          languageId: 'md',
        }),
      ]),
    );
    expect(rendered.markdown).toContain(`\`\`\`\`\`md\n${content}\`\`\`\`\``);
  });
});

describe('binary handling', () => {
  it('forces description mode when the sampled bytes contain a null', () => {
    const sample = new Uint8Array(BINARY_SAMPLE_BYTES);
    sample[BINARY_SAMPLE_BYTES - 1] = 0;
    const binary = isBinary('src/payload.dat', sample);
    expect(binary).toBe(true);

    const draft = applyMetadata(
      createDraft('src/payload.dat', false),
      textFacts({
        byteSize: sample.length,
        isBinary: binary,
        totalLines: 0,
        languageId: '',
      }),
    );
    expect(draft.mode).toBe('description');
    expect(draft.description).toBe(BINARY_DESCRIPTION);
    expect(setMode(draft, 'full').mode).toBe('description');
    expect(setMode(draft, 'ranges').mode).toBe('description');
  });
});

describe('threshold state machine', () => {
  const content = thresholdFile();
  const lines = splitLines(content);
  const facts = textFacts({
    byteSize: utf8ByteLength(content),
    totalLines: lines.length,
    languageId: 'txt',
  });

  function draftWith(spec?: string) {
    const base = syncSizeAck(
      setContent(
        applyMetadata(createDraft('src/big.txt', false), facts),
        content,
      ),
      LIMITS,
    );
    if (spec === undefined) {
      return base;
    }
    return syncSizeAck(
      setRangeRows(setMode(base, 'ranges'), [
        { id: 'r1', spec, prependedText: '' },
      ]),
      LIMITS,
    );
  }

  it('blocks 300 KB, warns at a 65 KB range, and clears a 2 KB range', () => {
    expect(utf8ByteLength(content)).toBe(300 * BYTES_PER_KB);
    expect(utf8ByteLength(sliceLines(lines, 1, 600))).toBe(65 * BYTES_PER_KB);
    expect(utf8ByteLength(sliceLines(lines, 1, 50))).toBe(2 * BYTES_PER_KB);

    const full = draftWith();
    expect(fileLimitState(full, LIMITS).level).toBe('hard');
    expect(
      copyBlockers([full], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('hard size limit'),
      ),
    ).toBe(true);

    const soft = draftWith('L1:600');
    expect(fileLimitState(soft, LIMITS).level).toBe('soft');
    expect(fileLimitState(soft, LIMITS).effectiveBytes).toBe(65 * BYTES_PER_KB);
    expect(
      copyBlockers([soft], LIMITS, true, QUIET_TOTAL).some((blocker) =>
        blocker.message.includes('size warning'),
      ),
    ).toBe(true);

    const acknowledged = acknowledgeSizeWarning(soft, LIMITS);
    expect(copyBlockers([acknowledged], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const cleared = syncSizeAck(
      setRangeRows(acknowledged, [
        { id: 'r1', spec: 'L1:50', prependedText: '' },
      ]),
      LIMITS,
    );
    expect(fileLimitState(cleared, LIMITS).level).toBe('ok');
    expect(fileLimitState(cleared, LIMITS).effectiveBytes).toBe(
      2 * BYTES_PER_KB,
    );
    expect(copyBlockers([cleared], LIMITS, true, QUIET_TOTAL)).toEqual([]);

    const noted = {
      ...cleared,
      prependedFileText: 'This note is outside the per-file payload.',
    };
    expect(fileLimitState(noted, LIMITS).effectiveBytes).toBe(
      fileLimitState(cleared, LIMITS).effectiveBytes,
    );
  });

  it('counts prepended notes only toward the total document limits', () => {
    const small = setContent(
      applyMetadata(
        createDraft('src/a.txt', false),
        textFacts({ byteSize: 5 }),
      ),
      'hello',
    );
    const options = {
      customRoot: '',
      documentTitle: 'Code Context',
      treeStyle: 'unicode' as const,
    };
    const softNote = 'n'.repeat(512 * BYTES_PER_KB);
    const hardNote = 'n'.repeat(2048 * BYTES_PER_KB + 1);
    const softDraft = { ...small, prependedFileText: softNote };
    const hardDraft = { ...small, prependedFileText: hardNote };

    expect(fileLimitState(softDraft, LIMITS).effectiveBytes).toBe(5);
    expect(fileLimitState(hardDraft, LIMITS).level).toBe('ok');

    const softDoc = generateMarkdown(toMarkdownDocument([softDraft], options));
    const hardDoc = generateMarkdown(toMarkdownDocument([hardDraft], options));
    expect(
      classifyTotalLimit(
        softDoc.totalDocBytes,
        LIMITS.totalSoftLimitKB,
        LIMITS.totalHardLimitKB,
      ),
    ).toBe('soft');
    expect(
      classifyTotalLimit(
        hardDoc.totalDocBytes,
        LIMITS.totalSoftLimitKB,
        LIMITS.totalHardLimitKB,
      ),
    ).toBe('hard');
    expect(softDoc.totalDocBytes).toBeGreaterThan(512 * BYTES_PER_KB);
    expect(softDoc.totalDocBytes).toBeLessThanOrEqual(2048 * BYTES_PER_KB);
    expect(hardDoc.totalDocBytes).toBeGreaterThan(2048 * BYTES_PER_KB);

    const blockers = copyBlockers([hardDraft], LIMITS, true, {
      level: 'hard',
      acknowledged: true,
    });
    expect(
      blockers.some(
        (blocker) =>
          blocker.message === 'The document exceeds the hard size limit.',
      ),
    ).toBe(true);
  });
});

describe('self-host redaction and XML structure', () => {
  const engineDir = join(dirname(fileURLToPath(import.meta.url)), '../src');
  const redactor = compileRedactor({
    enableInlineRedaction: true,
    builtInRedactPatterns: true,
    redactPatterns: [],
  });

  function engineSource(name: string): string {
    return readFileSync(join(engineDir, name), 'utf8');
  }

  function renderEngine(name: string, outputFormat: 'markdown' | 'xml') {
    return generateMarkdown(
      {
        documentTitle: 'Code Context',
        customRootRelToWorkspace: '',
        treeStyle: 'unicode',
        outputFormat,
        files: [
          selected({
            workspaceRelPath: `src/core/${name}`,
            displayRelPath: `src/core/${name}`,
            content: engineSource(name),
            languageId: 'ts',
          }),
        ],
      },
      redactor,
    );
  }

  it('dumps the redactor and XML renderer without masking regex literals or breaking code tags', () => {
    const secretMarkdown = renderEngine('secretRedactor.ts', 'markdown');
    const secretXml = renderEngine('secretRedactor.ts', 'xml');
    const xmlMarkdown = renderEngine('xmlRenderer.ts', 'markdown');
    const xmlXml = renderEngine('xmlRenderer.ts', 'xml');

    for (const rendered of [secretMarkdown, secretXml, xmlMarkdown, xmlXml]) {
      expect(rendered.redactedMatchCount).toBe(0);
    }

    expect(secretMarkdown.markdown).toContain(
      '/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----',
    );
    expect(secretMarkdown.markdown).toContain('github_pat_');
    expect(secretXml.markdown).toContain(
      '/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----',
    );
    expect(secretXml.markdown).toContain('github_pat_');

    const open = '<code>\n<![CDATA[';
    const close = ']]>\n</code>';
    const start = xmlXml.markdown.indexOf(open);
    const end = xmlXml.markdown.lastIndexOf(close);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const inner = xmlXml.markdown.slice(start + open.length, end);
    expect(inner).toContain('`</code>`');
    expect(inner).toContain(']]]]><![CDATA[>');
    const outside = `${xmlXml.markdown.slice(0, start)}${xmlXml.markdown.slice(end + ']]>'.length)}`;
    expect(xmlXml.markdown.startsWith('<context ')).toBe(true);
    expect(xmlXml.markdown.endsWith('</context>\n')).toBe(true);
    expect(outside.match(/<context /g)).toEqual(['<context ']);
    expect(outside.match(/<\/context>/g)).toEqual(['</context>']);
  });
});
