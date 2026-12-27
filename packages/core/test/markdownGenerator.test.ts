import { describe, expect, it } from 'vitest';
import { effectiveBytes } from '../src/fileInspector';
import { matchSensitiveFile } from '../src/globResolver';
import {
  classifyTotalLimit,
  fenceFor,
  generateMarkdown,
} from '../src/markdownGenerator';
import { compileRedactor } from '../src/secretRedactor';
import { estimateTokens } from '../src/tokenEstimator';
import { toDisplayRelPath } from '../src/treeRenderer';
import type { MarkdownDocument, SelectedFile } from '../src/types';
import { renderXml } from '../src/xmlRenderer';

function selected(
  partial: Partial<SelectedFile> & Pick<SelectedFile, 'displayRelPath'>,
): SelectedFile {
  return {
    workspaceRelPath: partial.workspaceRelPath ?? partial.displayRelPath,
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
  overrides: Partial<MarkdownDocument> = {},
): MarkdownDocument {
  return {
    documentTitle: 'Code Context',
    customRootRelToWorkspace: '',
    treeStyle: 'unicode',
    files,
    ...overrides,
  };
}

describe('fenceFor', () => {
  it('grows the fence past the longest backtick run and keeps a bare fence at 3', () => {
    expect(fenceFor('no ticks')).toEqual({ open: '```', close: '```' });
    expect(fenceFor('```', 'ts')).toEqual({ open: '````ts', close: '````' });
    const content = '```ts\ncode\n````\n';
    expect(fenceFor(content, 'md')).toEqual({
      open: '`````md',
      close: '`````',
    });
  });
});

describe('generateMarkdown', () => {
  it('renders a full-file document and omits the root line at the workspace root', () => {
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'src/index.ts',
          content: 'export const n = 1;',
          languageId: 'ts',
        }),
      ]),
    );

    expect(result.markdown).toBe(
      [
        '# Code Context',
        '',
        '## File Tree',
        '',
        '```',
        'src/',
        '└── index.ts',
        '```',
        '',
        '## Files',
        '',
        '### `src/index.ts`',
        '',
        '```ts',
        'export const n = 1;',
        '```',
        '',
        '---',
        '',
        '',
      ].join('\n'),
    );
    expect(result.markdown).not.toContain('Root dir');
    expect(result.totalDocBytes).toBe(
      Buffer.byteLength(result.markdown, 'utf8'),
    );
    expect(result.estimatedTokens).toBe(estimateTokens(result.markdown));
  });

  it('emits the custom root line and display paths, while globs still use the workspace path', () => {
    expect(toDisplayRelPath('apps/api/src/index.ts', 'apps/api')).toBe(
      'src/index.ts',
    );
    expect(
      matchSensitiveFile('apps/api/.env.local', {
        '**/.env.*': 'Sensitive environment configuration omitted.',
      }),
    ).toBe('Sensitive environment configuration omitted.');

    const custom = generateMarkdown(
      document(
        [
          selected({
            workspaceRelPath: 'apps/api/src/index.ts',
            displayRelPath: 'src/index.ts',
            content: 'export {}\n',
            languageId: 'ts',
          }),
        ],
        { customRootRelToWorkspace: 'apps/api' },
      ),
    );
    expect(custom.markdown).toContain(
      '## File Tree\n\n**Root dir**: `apps/api`\n\n```',
    );
    expect(custom.markdown).toContain('### `src/index.ts`');

    const atRoot = generateMarkdown(
      document([
        selected({
          workspaceRelPath: 'apps/api/src/index.ts',
          displayRelPath: 'apps/api/src/index.ts',
          content: 'export {}\n',
          languageId: 'ts',
        }),
      ]),
    );
    expect(atRoot.markdown).not.toContain('Root dir');
    expect(atRoot.markdown).toContain('### `apps/api/src/index.ts`');
  });

  it('renders two range subsections separated by a rule, with file and range notes', () => {
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'src/app.ts',
          mode: 'ranges',
          content: 'a\nb\nc\nd\ne',
          languageId: 'ts',
          prependedFileText: 'File note',
          ranges: [
            { start: 1, end: 4, header: 'L1:4' },
            { start: 5, end: 5, header: 'L15', prependedText: 'Range note' },
          ],
        }),
      ]),
    );

    expect(result.markdown).toContain(
      [
        '### `src/app.ts`',
        '',
        'File note',
        '',
        '#### `L1:4`',
        '',
        '```ts',
        'a',
        'b',
        'c',
        'd',
        '```',
        '',
        '---',
        '',
        '#### `L15`',
        '',
        'Range note',
        '',
        '```ts',
        'e',
        '```',
        '',
        '---',
        '',
      ].join('\n'),
    );
  });

  it('normalizes CRLF source to LF inside fences', () => {
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'notes.txt',
          content: 'a\r\nb\r\n',
          languageId: '',
        }),
      ]),
    );
    expect(result.markdown).not.toContain('\r');
    expect(result.markdown).toContain('```\na\nb\n```');
  });

  it('wraps a file that contains a 4-backtick run in a 5-backtick fence', () => {
    const content = '```ts\ncode\n````\n';
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'README.md',
          content,
          languageId: 'md',
        }),
      ]),
    );
    expect(result.markdown).toContain(`\`\`\`\`\`md\n${content}\`\`\`\`\``);
  });

  it('grows the tree fence when a filename contains backticks', () => {
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'has````name.md',
          mode: 'description',
          description: 'omitted',
        }),
      ]),
    );
    expect(result.markdown).toContain('`````\nhas````name.md\n`````');
    expect(result.markdown).toContain('omitted');
    expect(result.markdown).not.toContain('```md');
  });

  it('includes every checked mode in tree order and prints descriptions verbatim', () => {
    const result = generateMarkdown(
      document([
        selected({ displayRelPath: 'z.ts', content: 'z', languageId: 'ts' }),
        selected({
          displayRelPath: 'src/b.ts',
          mode: 'ranges',
          content: 'a\nb',
          languageId: 'ts',
          ranges: [{ start: 1, end: 1, header: 'L1' }],
        }),
        selected({
          displayRelPath: 'src/a.ts',
          mode: 'description',
          content: 'SECRET',
          description: '_Binary file omitted_',
        }),
      ]),
    );

    const headingAt = (heading: string) => result.markdown.indexOf(heading);
    expect(headingAt('### `src/a.ts`')).toBeLessThan(
      headingAt('### `src/b.ts`'),
    );
    expect(headingAt('### `src/b.ts`')).toBeLessThan(headingAt('### `z.ts`'));
    expect(result.markdown).toContain(
      ['src/', '├── a.ts', '└── b.ts'].join('\n'),
    );
    expect(result.markdown).toContain('_Binary file omitted_');
    expect(result.markdown).not.toContain('SECRET');
    expect(result.markdown).toContain('#### `L1`');
  });

  it('excludes prepended notes from per-file bytes and includes them in the document total', () => {
    const content = 'abc';
    const note = 'café note';
    const base = generateMarkdown(
      document([
        selected({ displayRelPath: 'a.txt', content, languageId: 'txt' }),
      ]),
    );
    const withNote = generateMarkdown(
      document([
        selected({
          displayRelPath: 'a.txt',
          content,
          languageId: 'txt',
          prependedFileText: note,
        }),
      ]),
    );

    expect(effectiveBytes({ mode: 'full', content })).toBe(3);
    expect(effectiveBytes({ mode: 'full', content, description: note })).toBe(
      3,
    );
    expect(withNote.totalDocBytes).toBeGreaterThan(base.totalDocBytes);
    expect(withNote.estimatedTokens).toBeGreaterThan(base.estimatedTokens);
    expect(withNote.markdown).toContain(note);
    expect(withNote.totalDocBytes).toBe(
      Buffer.byteLength(withNote.markdown, 'utf8'),
    );
    expect(withNote.totalDocBytes).toBe(withNote.markdown.length + 1);
    expect(classifyTotalLimit(withNote.totalDocBytes, 0, 0)).toBe('hard');
    expect(classifyTotalLimit(withNote.totalDocBytes, 0, 2048)).toBe('soft');
    expect(classifyTotalLimit(withNote.totalDocBytes, 2048, 4096)).toBe('ok');
  });

  it('renders a trimmed preamble between the title and the file tree and counts its bytes', () => {
    const files = [
      selected({
        displayRelPath: 'src/a.ts',
        content: 'export {}',
        languageId: 'ts',
      }),
    ];
    const plain = generateMarkdown(document(files));
    const noted = generateMarkdown(
      document(files, {
        documentPreamble: '  Investigate the timeout.\nSee logs.  ',
      }),
    );
    expect(
      noted.markdown.startsWith(
        '# Code Context\n\nInvestigate the timeout.\nSee logs.\n\n## File Tree\n',
      ),
    ).toBe(true);
    expect(noted.totalDocBytes).toBe(Buffer.byteLength(noted.markdown, 'utf8'));
    expect(noted.totalDocBytes).toBeGreaterThan(plain.totalDocBytes);
    expect(noted.estimatedTokens).toBe(estimateTokens(noted.markdown));

    const blank = generateMarkdown(
      document(files, { documentPreamble: ' \n\t ' }),
    );
    expect(blank.markdown).toBe(plain.markdown);
    expect(blank.totalDocBytes).toBe(plain.totalDocBytes);
  });

  it('uses pre-sliced range text when the rest of the file was not loaded', () => {
    const result = generateMarkdown(
      document([
        selected({
          displayRelPath: 'dump.sql',
          mode: 'ranges',
          content: '',
          languageId: 'sql',
          ranges: [
            {
              start: 10,
              end: 12,
              header: 'L10:12',
              content: 'select 1;\nselect 2;',
            },
          ],
        }),
      ]),
    );
    expect(result.markdown).toContain('```sql\nselect 1;\nselect 2;\n```');
    expect(result.markdown).not.toContain('select 1;\nselect 2;\nselect');
  });

  it('falls back to Code Context when the title is blank', () => {
    const result = generateMarkdown(
      document(
        [
          selected({
            displayRelPath: 'a.txt',
            content: 'a',
            languageId: 'txt',
          }),
        ],
        {
          documentTitle: '   ',
        },
      ),
    );
    expect(result.markdown.startsWith('# Code Context\n')).toBe(true);
  });

  it('masks secrets in code, titles, preambles, task instructions, notes, and descriptions', () => {
    const secret = `sk-${'a'.repeat(20)}`;
    const compiled = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    });
    const result = generateMarkdown(
      document(
        [
          selected({
            displayRelPath: 'src/auth.ts',
            content: `const key = '${secret}';`,
            languageId: 'ts',
            prependedFileText: `note ${secret}`,
          }),
          selected({
            displayRelPath: 'src/note.ts',
            mode: 'description',
            description: `described ${secret}`,
          }),
        ],
        {
          documentTitle: `Title ${secret}`,
          documentPreamble: `Preamble ${secret}`,
          taskInstructions: `Task ${secret}`,
        },
      ),
      compiled,
    );

    expect(result.markdown).not.toContain(secret);
    expect(result.markdown).toContain('# Title <REDACTED>');
    expect(result.markdown).toContain('Preamble <REDACTED>');
    expect(result.markdown).toContain('Task <REDACTED>');
    expect(result.markdown).toContain("const key = '<REDACTED>';");
    expect(result.markdown).toContain('note <REDACTED>');
    expect(result.markdown).toContain('described <REDACTED>');
    expect(result.redactedMatchCount).toBe(6);
    expect(result.redactedMatchesByFile).toEqual([
      {
        displayRelPath: '(document)',
        redactedMatchCount: 3,
        occurrences: [
          expect.objectContaining({ rule: 'OpenAI/Stripe Key' }),
          expect.objectContaining({ rule: 'OpenAI/Stripe Key' }),
          expect.objectContaining({ rule: 'OpenAI/Stripe Key' }),
        ],
      },
      {
        displayRelPath: 'src/auth.ts',
        redactedMatchCount: 2,
        occurrences: [
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
        ],
      },
      {
        displayRelPath: 'src/note.ts',
        redactedMatchCount: 1,
        occurrences: [
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
        ],
      },
    ]);
    for (const file of result.redactedMatchesByFile) {
      for (const occ of file.occurrences ?? []) {
        expect(occ.maskedPreview).toContain('<REDACTED>');
        expect(occ.maskedPreview).not.toContain(secret);
      }
    }
  });

  it('prevents prose fields with fences, headings, and rules from breaking Markdown structure', () => {
    const result = generateMarkdown(
      document(
        [
          selected({
            displayRelPath: 'a.ts',
            mode: 'description',
            description: '```ts\nconst evil = 1;\n## Task Instructions\n---',
          }),
          selected({
            displayRelPath: 'b.ts',
            content: 'export const ok = true;\n',
            languageId: 'ts',
          }),
        ],
        {
          documentTitle: 'My KB\n## Injected Heading',
          taskInstructions: 'Review carefully.',
        },
      ),
    );

    // One-line H1 with collapsed whitespace
    expect(result.markdown.split('\n')[0]).toBe('# My KB ## Injected Heading');
    // Exactly one real `## Task Instructions` heading
    expect(result.markdown.match(/^## Task Instructions$/gm)).toHaveLength(1);
    // The description's fence is wrapped in a 4-backtick outer fence and closed before `### \`b.ts\``
    const bHeadingIndex = result.markdown.indexOf('### `b.ts`');
    expect(bHeadingIndex).toBeGreaterThan(0);
    const beforeB = result.markdown.slice(0, bHeadingIndex);
    // Count outer 4-backtick fence lines before b.ts — must be balanced (2)
    expect(beforeB.match(/^````$/gm)).toHaveLength(2);
  });

  it('returns the XML body from the markdown field when outputFormat is xml', () => {
    const source = document(
      [
        selected({
          displayRelPath: 'src/app.ts',
          content: 'export {};',
          languageId: 'ts',
        }),
      ],
      {
        outputFormat: 'xml',
      },
    );
    const result = generateMarkdown(source);
    expect(result.markdown).toBe(renderXml(source).xml);
    expect(result.markdown.startsWith('<context title="Code Context">')).toBe(
      true,
    );
    expect(result.redactedMatchCount).toBe(0);
    expect(result.totalDocBytes).toBe(
      Buffer.byteLength(result.markdown, 'utf8'),
    );
    expect(result.estimatedTokens).toBe(estimateTokens(result.markdown));
  });

  it('masks multi-line PEM spans in partial ranges without shifting later lines', () => {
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
    const content = lines.join('\n');
    const compiled = compileRedactor({
      enableInlineRedaction: true,
      builtInRedactPatterns: true,
      redactPatterns: [],
    });
    const file = selected({
      displayRelPath: 'keys/id.pem',
      mode: 'ranges',
      content,
      languageId: 'pem',
      ranges: [{ start: 4, end: 7, header: 'L4:7' }],
    });

    for (const outputFormat of ['markdown', 'xml'] as const) {
      const interior = generateMarkdown(
        document([file], { outputFormat }),
        compiled,
      );
      expect(interior.markdown).toContain('<REDACTED>');
      for (const secret of body) {
        expect(interior.markdown).not.toContain(secret);
      }
      expect(interior.redactedMatchCount).toBe(1);
      expect(interior.redactedMatchesByFile[0]?.occurrences?.[0]).toEqual(
        expect.objectContaining({ line: 4, rule: 'PEM Private Key' }),
      );

      const withBegin = generateMarkdown(
        document(
          [
            selected({
              ...file,
              ranges: [{ start: 2, end: 5, header: 'L2:5' }],
            }),
          ],
          { outputFormat },
        ),
        compiled,
      );
      expect(withBegin.markdown).toContain(begin);
      expect(withBegin.markdown).toContain('<REDACTED>');
      expect(withBegin.markdown).not.toContain(end);
      expect(withBegin.markdown).not.toContain(body[0]!);

      const withEnd = generateMarkdown(
        document(
          [
            selected({
              ...file,
              ranges: [{ start: 7, end: 11, header: 'L7:11' }],
            }),
          ],
          { outputFormat },
        ),
        compiled,
      );
      expect(withEnd.markdown).toContain(end);
      expect(withEnd.markdown).toContain('<REDACTED>');
      expect(withEnd.markdown).not.toContain(begin);
      expect(withEnd.markdown).not.toContain(body[4]!);

      const preserved = generateMarkdown(
        document(
          [
            selected({
              ...file,
              ranges: [
                { start: 4, end: 7, header: 'L4:7' },
                { start: 20, end: 22, header: 'L20:22' },
              ],
            }),
          ],
          { outputFormat },
        ),
        compiled,
      );
      expect(preserved.markdown).toContain('line 20');
      expect(preserved.markdown).toContain('line 21');
      expect(preserved.markdown).toContain('line 22');

      const distant = generateMarkdown(
        document(
          [
            selected({
              ...file,
              ranges: [{ start: 20, end: 22, header: 'L20:22' }],
            }),
          ],
          { outputFormat },
        ),
        compiled,
      );
      expect(distant.redactedMatchCount).toBe(0);
      expect(
        distant.redactedMatchesByFile.filter(
          (entry) => entry.redactedMatchCount > 0,
        ),
      ).toEqual([]);
    }
  });
});
