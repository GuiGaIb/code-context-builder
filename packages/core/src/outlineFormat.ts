import { splitLines } from './fileInspector';

/** Numeric `vscode.SymbolKind` values kept pure so `src/core/` stays VS Code-free. */
export const OUTLINE_SYMBOL_KIND = {
  Module: 1,
  Namespace: 2,
  Package: 3,
  Class: 4,
  Method: 5,
  Property: 6,
  Field: 7,
  Constructor: 8,
  Enum: 9,
  Interface: 10,
  Function: 11,
  Variable: 12,
  Constant: 13,
  EnumMember: 21,
  Struct: 22,
  TypeParameter: 25,
} as const;

const INCLUDED_KINDS = new Set<number>(Object.values(OUTLINE_SYMBOL_KIND));

export interface OutlineLineSpan {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface OutlineDocumentSymbol {
  name: string;
  kind: number;
  range: OutlineLineSpan;
  selectionRange: OutlineLineSpan;
  children?: readonly OutlineDocumentSymbol[];
}

export interface OutlineSymbolInformation {
  name: string;
  kind: number;
  location: { range: OutlineLineSpan };
}

export function formatOutlineFromSymbols(
  symbols:
    | readonly (OutlineDocumentSymbol | OutlineSymbolInformation)[]
    | undefined,
  rawText: string,
): string {
  if (!symbols || symbols.length === 0) {
    return '_No document symbols available for this file._';
  }
  const lines = splitLines(rawText);
  if (isDocumentSymbolArray(symbols)) {
    const out: string[] = [];
    renderSymbolNodes(symbols, lines, 0, out);
    return out.length > 0 ? out.join('\n') : '_No top-level symbols found._';
  }
  const flat = symbols.filter(
    (item): item is OutlineSymbolInformation => 'location' in item,
  );
  return formatFlatSymbolInformation(flat, lines);
}

function isDocumentSymbolArray(
  items: readonly (OutlineDocumentSymbol | OutlineSymbolInformation)[],
): items is readonly OutlineDocumentSymbol[] {
  return items.length > 0 && 'selectionRange' in items[0]!;
}

function renderSymbolNodes(
  nodes: readonly OutlineDocumentSymbol[],
  lines: readonly string[],
  depth: number,
  out: string[],
): void {
  const indent = '  '.repeat(depth);
  const sorted = [...nodes].sort(
    (a, b) => a.range.start.line - b.range.start.line,
  );
  for (const sym of sorted) {
    if (depth > 0 && sym.kind === OUTLINE_SYMBOL_KIND.Variable) {
      continue;
    }
    if (!INCLUDED_KINDS.has(sym.kind)) {
      continue;
    }
    const startLine = sym.range.start.line + 1;
    const endLine = sym.range.end.line + 1;
    const spanTag =
      startLine === endLine ? `L${startLine}` : `L${startLine}:${endLine}`;
    const headerLine = (lines[sym.selectionRange.start.line] ?? sym.name)
      .trim()
      .replace(/\{$/, '')
      .trim();
    const children =
      sym.children?.filter(
        (child) =>
          INCLUDED_KINDS.has(child.kind) &&
          child.kind !== OUTLINE_SYMBOL_KIND.Variable,
      ) ?? [];
    if (children.length > 0) {
      out.push(`${indent}${headerLine} { // ${spanTag}`);
      renderSymbolNodes(children, lines, depth + 1, out);
      out.push(`${indent}}`);
    } else {
      out.push(`${indent}${headerLine} // ${spanTag}`);
    }
  }
}

function formatFlatSymbolInformation(
  symbols: readonly OutlineSymbolInformation[],
  lines: readonly string[],
): string {
  const sorted = [...symbols].sort(
    (a, b) => a.location.range.start.line - b.location.range.start.line,
  );
  const out: string[] = [];
  for (const sym of sorted) {
    if (!INCLUDED_KINDS.has(sym.kind)) {
      continue;
    }
    const startLine = sym.location.range.start.line + 1;
    const endLine = sym.location.range.end.line + 1;
    const spanTag =
      startLine === endLine ? `L${startLine}` : `L${startLine}:${endLine}`;
    const headerLine = (lines[sym.location.range.start.line] ?? sym.name)
      .trim()
      .replace(/\{$/, '')
      .trim();
    out.push(`${headerLine} // ${spanTag}`);
  }
  return out.length > 0 ? out.join('\n') : '_No top-level symbols found._';
}
