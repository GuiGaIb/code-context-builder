import { describe, expect, it } from 'vitest';
import { compileRedactor } from '../src/secretRedactor';
import type { MarkdownDocument, SelectedFile } from '../src/types';
import { renderXml, wrapXmlCode } from '../src/xmlRenderer';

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
    redacted: partial.redacted,
    diffBaseRef: partial.diffBaseRef,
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

describe('renderXml', () => {
  it('renders the structured document and omits an empty overview', () => {
    const xml = renderXml(
      document(
        [
          selected({
            displayRelPath: '.env.local',
            mode: 'description',
            description: 'Sensitive environment configuration omitted.',
            redacted: true,
          }),
          selected({
            displayRelPath: 'src/app.ts',
            content:
              "import express from 'express';\nexport const app = express();",
            languageId: 'ts',
            prependedFileText: '- This is how I register the api routes',
          }),
          selected({
            displayRelPath: 'src/main.ts',
            mode: 'ranges',
            content:
              "import { app } from './app.js';\n\nlogger.info(`Server listening at port ${PORT}`);",
            languageId: 'ts',
            ranges: [
              {
                start: 1,
                end: 1,
                header: 'L1',
                content: "import { app } from './app.js';",
              },
              {
                start: 3,
                end: 3,
                header: 'L3',
                prependedText: '- Here I log the port',
                content: 'logger.info(`Server listening at port ${PORT}`);',
              },
            ],
          }),
        ],
        {
          customRootRelToWorkspace: 'apps/api',
          documentPreamble: 'Optional document preamble text...',
        },
      ),
    ).xml;

    expect(xml).toBe(
      [
        '<context title="Code Context" root="apps/api">',
        '<overview>',
        'Optional document preamble text...',
        '</overview>',
        '<file_tree>',
        '.env.local',
        'src/',
        '├── app.ts',
        '└── main.ts',
        '</file_tree>',
        '<files>',
        '<file path=".env.local" mode="description" redacted="true">',
        'Sensitive environment configuration omitted.',
        '</file>',
        '<file path="src/app.ts" mode="full" language="ts">',
        '<note>',
        '- This is how I register the api routes',
        '</note>',
        '<code>',
        "import express from 'express';",
        'export const app = express();',
        '</code>',
        '</file>',
        '<file path="src/main.ts" mode="ranges" language="ts">',
        '<range lines="L1">',
        '<code>',
        "import { app } from './app.js';",
        '</code>',
        '</range>',
        '<range lines="L3">',
        '<note>',
        '- Here I log the port',
        '</note>',
        '<code>',
        'logger.info(`Server listening at port ${PORT}`);',
        '</code>',
        '</range>',
        '</file>',
        '</files>',
        '</context>',
        '',
      ].join('\n'),
    );
  });

  it('escapes special characters in the file tree', () => {
    const xml = renderXml(
      document([selected({ displayRelPath: 'a&b<c>.txt', content: 'ok' })]),
    ).xml;
    expect(xml).toContain('<file_tree>\na&amp;b&lt;c&gt;.txt\n</file_tree>');
    expect(xml).not.toContain('<file_tree>\na&b');
  });

  it('escapes attributes and prose and omits the root, overview, and empty notes', () => {
    const xml = renderXml(
      document(
        [
          selected({
            displayRelPath: 'a&b.txt',
            mode: 'description',
            description: 'x > y & z',
            prependedFileText: '   ',
          }),
        ],
        {
          documentTitle: 'A & "B"',
          customRootRelToWorkspace: '.',
          documentPreamble: ' \n\t ',
        },
      ),
    ).xml;

    expect(
      xml.startsWith('<context title="A &amp; &quot;B&quot;">\n<file_tree>\n'),
    ).toBe(true);
    expect(xml).not.toContain('<overview>');
    expect(xml).not.toContain('root=');
    expect(xml).not.toContain('<note>');
    expect(xml).toContain(
      '<file path="a&amp;b.txt" mode="description">\nx &gt; y &amp; z\n</file>',
    );
  });

  it('redacts secrets in range code, notes, descriptions, and document-level prose', () => {
    const secret = `sk-${'a'.repeat(20)}`;
    const rendered = renderXml(
      document(
        [
          selected({
            displayRelPath: 'src/auth.ts',
            mode: 'ranges',
            languageId: 'ts',
            content: '',
            prependedFileText: `note ${secret}`,
            ranges: [
              {
                start: 2,
                end: 2,
                header: 'L2',
                prependedText: `range note ${secret}`,
                content: `const key = '${secret}';`,
              },
            ],
          }),
          selected({
            displayRelPath: '.env',
            mode: 'description',
            redacted: true,
            description: `sensitive desc ${secret}`,
          }),
        ],
        {
          documentTitle: `XML Title ${secret}`,
          documentPreamble: `XML Preamble ${secret}`,
          taskInstructions: `XML Task ${secret}`,
        },
      ),
      compileRedactor({
        enableInlineRedaction: true,
        builtInRedactPatterns: true,
        redactPatterns: [],
      }),
    );

    expect(rendered.redactedMatchCount).toBe(7);
    expect(rendered.redactedMatchesByFile).toEqual([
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
        displayRelPath: '.env',
        redactedMatchCount: 1,
        occurrences: [
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
        ],
      },
      {
        displayRelPath: 'src/auth.ts',
        redactedMatchCount: 3,
        occurrences: [
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
          expect.objectContaining({ line: 1, rule: 'OpenAI/Stripe Key' }),
          expect.objectContaining({ line: 2, rule: 'OpenAI/Stripe Key' }),
        ],
      },
    ]);
    expect(rendered.xml).not.toContain(secret);
    expect(rendered.xml).toContain('title="XML Title &lt;REDACTED&gt;"');
    expect(rendered.xml).toContain('note &lt;REDACTED&gt;');
    expect(rendered.xml).toContain('range note &lt;REDACTED&gt;');
    expect(rendered.xml).toContain('sensitive desc &lt;REDACTED&gt;');
    expect(rendered.xml).toContain("const key = '<REDACTED>';");
  });
});

describe('wrapXmlCode', () => {
  it('wraps markup characters in CDATA so the document stays well-formed', () => {
    expect(wrapXmlCode('if (a < b && c) {}')).toBe(
      ['<code>', '<![CDATA[if (a < b && c) {}', ']]>', '</code>'].join('\n'),
    );
    const xml = renderXml(
      document([
        selected({
          displayRelPath: 'src/app.ts',
          mode: 'diff',
          languageId: 'diff',
          diffBaseRef: 'main',
          content:
            '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+if (a < b) {}\n',
        }),
      ]),
    ).xml;
    expect(xml).toContain(
      '<file path="src/app.ts" mode="diff" base_ref="main" language="diff">',
    );
    expect(xml).toContain('<![CDATA[');
    expect(xml).toContain('if (a < b)');
  });

  it('wraps a raw CDATA end even when the body has no markup', () => {
    expect(wrapXmlCode('before ]]> after')).toBe(
      [
        '<code>',
        '<![CDATA[before ]]]]><![CDATA[> after',
        ']]>',
        '</code>',
      ].join('\n'),
    );
  });

  it('wraps a closer in CDATA and splits an interior CDATA end', () => {
    expect(wrapXmlCode('before </code> and ]]> after')).toBe(
      [
        '<code>',
        '<![CDATA[before </code> and ]]]]><![CDATA[> after',
        ']]>',
        '</code>',
      ].join('\n'),
    );
    expect(wrapXmlCode('</file>')).toBe(
      ['<code>', '<![CDATA[</file>', ']]>', '</code>'].join('\n'),
    );
  });

  it('strips XML 1.0 control characters and keeps tabs and newlines', () => {
    const xml = renderXml(
      document(
        [
          selected({
            displayRelPath: 'src/a.ts',
            content: 'keep\tthis\n\f\x00\x1b[31mred',
            prependedFileText: 'note\f',
          }),
        ],
        { documentPreamble: 'over\x0cview' },
      ),
    ).xml;
    expect(xml).not.toContain('\f');
    expect(xml).not.toContain('\x00');
    expect(xml).not.toContain('\x1b');
    expect(xml).toContain('keep\tthis\n');
    expect(xml).toContain('note');
    expect(xml).toContain('overview');
    expect(xml).toContain('[31mred');
  });
});
