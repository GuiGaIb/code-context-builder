import { describe, expect, it } from 'vitest';
import {
  OUTLINE_SYMBOL_KIND,
  formatOutlineFromSymbols,
  type OutlineDocumentSymbol,
  type OutlineSymbolInformation,
} from '../src/outlineFormat';
import { generateMarkdown } from '../src/markdownGenerator';
import { renderXml } from '../src/xmlRenderer';
import {
  createDraft,
  applyMetadata,
  setMode,
  setOutlineText,
  needsOutline,
} from '../src/outputState';

const span = (startLine: number, endLine: number) => ({
  start: { line: startLine, character: 0 },
  end: { line: endLine, character: 1 },
});

describe('formatOutlineFromSymbols', () => {
  it('renders hierarchical classes, methods, and functions with 1-based line tags while skipping local variables', () => {
    const source = [
      'export class AuthService {',
      '  private readonly ttl: number = 60;',
      '  async login(user: string): Promise<boolean> {',
      '    const ok = user.length > 0;',
      '    return ok;',
      '  }',
      '}',
      'export function helper() {',
      '  return 1;',
      '}',
    ].join('\n');

    const symbols: OutlineDocumentSymbol[] = [
      {
        name: 'AuthService',
        kind: OUTLINE_SYMBOL_KIND.Class,
        range: span(0, 6),
        selectionRange: span(0, 0),
        children: [
          {
            name: 'ttl',
            kind: OUTLINE_SYMBOL_KIND.Property,
            range: span(1, 1),
            selectionRange: span(1, 1),
          },
          {
            name: 'login',
            kind: OUTLINE_SYMBOL_KIND.Method,
            range: span(2, 5),
            selectionRange: span(2, 2),
            children: [
              {
                name: 'ok',
                kind: OUTLINE_SYMBOL_KIND.Variable,
                range: span(3, 3),
                selectionRange: span(3, 3),
              },
            ],
          },
        ],
      },
      {
        name: 'helper',
        kind: OUTLINE_SYMBOL_KIND.Function,
        range: span(7, 9),
        selectionRange: span(7, 7),
      },
    ];

    const outline = formatOutlineFromSymbols(symbols, source);
    expect(outline).toBe(
      [
        'export class AuthService { // L1:7',
        '  private readonly ttl: number = 60; // L2',
        '  async login(user: string): Promise<boolean> // L3:6',
        '}',
        'export function helper() // L8:10',
      ].join('\n'),
    );
  });

  it('formats flat SymbolInformation results and handles empty symbols', () => {
    const source = 'type UserId = string;\nfunction run() {}\n';
    const flat: OutlineSymbolInformation[] = [
      {
        name: 'run',
        kind: OUTLINE_SYMBOL_KIND.Function,
        location: { range: span(1, 1) },
      },
      {
        name: 'UserId',
        kind: OUTLINE_SYMBOL_KIND.TypeParameter,
        location: { range: span(0, 0) },
      },
    ];
    expect(formatOutlineFromSymbols(flat, source)).toBe(
      'type UserId = string; // L1\nfunction run() {} // L2',
    );
    expect(formatOutlineFromSymbols([], source)).toBe(
      '_No document symbols available for this file._',
    );
  });

  it('renders outline mode in Markdown and XML and tracks needsOutline state', () => {
    const draft = applyMetadata(createDraft('src/auth.ts', false), {
      byteSize: 500,
      isBinary: false,
      totalLines: 30,
      languageId: 'typescript',
      ignored: false,
    });
    const inOutline = setMode(draft, 'outline');
    expect(needsOutline(inOutline)).toBe(true);
    const loaded = setOutlineText(
      inOutline,
      'export class AuthService // L1:30',
    );
    expect(needsOutline(loaded)).toBe(false);

    const md = generateMarkdown({
      documentTitle: 'Outline Test',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode',
      files: [
        {
          workspaceRelPath: 'src/auth.ts',
          displayRelPath: 'src/auth.ts',
          mode: 'outline',
          content: 'export class AuthService // L1:30',
          languageId: 'typescript',
        },
      ],
    });
    expect(md.markdown).toContain('### `src/auth.ts` (outline)');
    expect(md.markdown).toContain(
      '```typescript\nexport class AuthService // L1:30\n```',
    );

    const xml = renderXml({
      documentTitle: 'Outline Test',
      customRootRelToWorkspace: '',
      treeStyle: 'unicode',
      files: [
        {
          workspaceRelPath: 'src/auth.ts',
          displayRelPath: 'src/auth.ts',
          mode: 'outline',
          content: 'export class AuthService // L1:30',
          languageId: 'typescript',
        },
      ],
    });
    expect(xml.xml).toContain(
      '<file path="src/auth.ts" mode="outline" language="typescript">',
    );
    expect(xml.xml).toContain('export class AuthService // L1:30');
  });

  it('keeps module symbols and their nested functions and classes', () => {
    const source = [
      'export namespace Payments {',
      '  export function charge() {',
      '    return 1;',
      '  }',
      '  export class Invoice {}',
      '}',
    ].join('\n');
    const symbols: OutlineDocumentSymbol[] = [
      {
        name: 'Payments',
        kind: OUTLINE_SYMBOL_KIND.Module,
        range: span(0, 5),
        selectionRange: span(0, 0),
        children: [
          {
            name: 'charge',
            kind: OUTLINE_SYMBOL_KIND.Function,
            range: span(1, 3),
            selectionRange: span(1, 1),
          },
          {
            name: 'Invoice',
            kind: OUTLINE_SYMBOL_KIND.Class,
            range: span(4, 4),
            selectionRange: span(4, 4),
          },
        ],
      },
    ];
    const outline = formatOutlineFromSymbols(symbols, source);
    expect(outline).toContain('export namespace Payments { // L1:6');
    expect(outline).toContain('export function charge() // L2:4');
    expect(outline).toContain('export class Invoice {} // L5');
    expect(OUTLINE_SYMBOL_KIND.Module).toBe(1);
  });
});
