import {
  fileDirname,
  normalizeRelativePath,
  toWorkspaceRelative,
} from './paths';
import { findWorkspaceNode } from './selection';
import { expandAliasCandidates, type PathAliasRule } from './tsconfigAliases';
import type { WorkspaceNode } from './workspaceNode';

const CSS_IMPORT_SOURCE = String.raw`@(?:import|use)\s+['"]([^'"]+)['"]`;
const PYTHON_RELATIVE_FROM_SOURCE = String.raw`^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b`;
const RUST_MOD_SOURCE = String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;`;
const FROM_CLAUSE_SOURCE = String.raw`(?:^|[;\r\n])\s*(?:import|export)\b[^;]{0,8000}?\bfrom\s*(['"])([^'"\r\n]+)\1`;
const SIDE_EFFECT_SOURCE = String.raw`(?:^|[;\r\n])\s*import\s*(['"])([^'"\r\n]+)\1`;
const DYNAMIC_IMPORT_SOURCE = String.raw`\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)`;
const REQUIRE_SOURCE = String.raw`\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)`;

const PROBE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.d.ts',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.py',
  '.rs',
];

const INDEX_CANDIDATES = [
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mts',
  'index.mjs',
  '__init__.py',
  'mod.rs',
];

export interface ExtractedSpecifier {
  specifier: string;
  /** 0-based line number of the opening quote or first character inside quotes. */
  line: number;
  /** 0-based UTF-16 column of the first character inside the quotes. */
  character: number;
}

type SpecifierKind = 'side-effect' | 'from' | 'dynamic' | 'require';

interface SpecifierHit extends ExtractedSpecifier {
  kind: SpecifierKind;
}

/**
 * Comment-safe module specifiers from static import/export, dynamic `import()`, and `require()`.
 * Positions point at the first character inside the quotes. Commented-out imports are ignored.
 */
export function extractModuleSpecifiers(
  text: string,
  options?: { allowHashComments?: boolean },
): ExtractedSpecifier[] {
  return collectSpecifierHits(text, options?.allowHashComments === true)
    .sort(
      (left, right) =>
        left.line - right.line || left.character - right.character,
    )
    .map((hit) => ({
      specifier: hit.specifier,
      line: hit.line,
      character: hit.character,
    }));
}

/**
 * Resolve relative imports and optional tsconfig path aliases to files in `tree`.
 * `scanRelativeImports` is the alias-free path list used by existing callers.
 */
export function scanImports(
  tree: WorkspaceNode,
  sourceRelPath: string,
  text: string,
  aliasRules?: readonly PathAliasRule[],
): RelatedFileCandidate[] {
  const normalizedSource = toWorkspaceRelative(sourceRelPath);
  if (normalizedSource === undefined || normalizedSource === '') {
    return [];
  }
  const sourceDir = fileDirname(normalizedSource);
  const found: RelatedFileCandidate[] = [];
  const seen = new Set<string>([normalizedSource]);

  const addIfFile = (candidate: string | undefined): void => {
    if (candidate === undefined || candidate === '' || seen.has(candidate)) {
      return;
    }
    const node = findWorkspaceNode(tree, candidate);
    if (node !== undefined && node.kind === 'file') {
      seen.add(node.workspaceRelPath);
      found.push({
        workspaceRelPath: node.workspaceRelPath,
        relationship: 'imports',
      });
    }
  };

  const resolveBase = (basePath: string): void => {
    for (const candidate of candidatePaths(basePath)) {
      const before = found.length;
      addIfFile(candidate);
      if (found.length > before) {
        return;
      }
    }
  };

  const resolveSpecifier = (specifier: string): void => {
    const clean = specifier.split(/[?#]/, 1)[0] ?? '';
    if (clean === '') {
      return;
    }
    if (isRelativeSpecifier(clean)) {
      const joined = joinPosix(sourceDir, clean);
      if (joined !== undefined) {
        resolveBase(joined);
      }
      return;
    }
    if (aliasRules === undefined || aliasRules.length === 0) {
      return;
    }
    for (const base of expandAliasCandidates(clean, aliasRules)) {
      resolveBase(base);
    }
  };

  const hits = collectSpecifierHits(text, normalizedSource.endsWith('.py'));
  const groups: SpecifierKind[] = ['side-effect', 'from', 'dynamic', 'require'];
  for (const kind of groups) {
    for (const hit of hits) {
      if (hit.kind === kind) {
        resolveSpecifier(hit.specifier);
      }
    }
  }

  const cssImportPattern = new RegExp(CSS_IMPORT_SOURCE, 'g');
  let cssMatch: RegExpExecArray | null;
  while ((cssMatch = cssImportPattern.exec(text)) !== null) {
    const specifier = cssMatch[1];
    if (specifier !== undefined) {
      resolveSpecifier(specifier);
    }
  }

  if (normalizedSource.endsWith('.py')) {
    const pythonRelativeFromPattern = new RegExp(
      PYTHON_RELATIVE_FROM_SOURCE,
      'gm',
    );
    let pyMatch: RegExpExecArray | null;
    while ((pyMatch = pythonRelativeFromPattern.exec(text)) !== null) {
      const dots = pyMatch[1] ?? '.';
      const modulePart = pyMatch[2] ?? '';
      const upLevels = dots.length - 1;
      const baseParts = sourceDir === '' ? [] : sourceDir.split('/');
      if (upLevels > baseParts.length) {
        continue;
      }
      const rootParts = baseParts.slice(0, baseParts.length - upLevels);
      const relParts =
        modulePart === ''
          ? []
          : modulePart.split('.').filter((segment) => segment.length > 0);
      const joined = [...rootParts, ...relParts].join('/');
      if (joined !== '') {
        addIfFile(`${joined}.py`);
        addIfFile(`${joined}/__init__.py`);
      }
    }
  }

  if (normalizedSource.endsWith('.rs')) {
    const rustModPattern = new RegExp(RUST_MOD_SOURCE, 'gm');
    let rsMatch: RegExpExecArray | null;
    while ((rsMatch = rustModPattern.exec(text)) !== null) {
      const modName = rsMatch[1];
      if (modName === undefined) {
        continue;
      }
      const prefix = sourceDir === '' ? modName : `${sourceDir}/${modName}`;
      addIfFile(`${prefix}.rs`);
      addIfFile(`${prefix}/mod.rs`);
    }
  }

  return found;
}

/**
 * Resolve static relative imports/exports in `text` to existing file paths in `tree`.
 * Returns workspace-relative POSIX paths in discovery order, excluding `sourceRelPath`.
 */
export function scanRelativeImports(
  tree: WorkspaceNode,
  sourceRelPath: string,
  text: string,
): string[] {
  return scanImports(tree, sourceRelPath, text).map(
    (candidate) => candidate.workspaceRelPath,
  );
}

export type RelatedRelationship =
  | 'imports'
  | 'imported-by'
  | 'definition'
  | 'reference';

export interface RelatedFileCandidate {
  workspaceRelPath: string;
  relationship: RelatedRelationship;
}

const RELATIONSHIP_PRIORITY: Record<RelatedRelationship, number> = {
  imports: 0,
  definition: 1,
  'imported-by': 2,
  reference: 3,
};

/**
 * Deduplicate and rank related file candidates while dropping the source file,
 * non-tree files, and paths outside `customRoot`.
 */
export function mergeRelatedCandidates(
  tree: WorkspaceNode,
  sourceRelPath: string,
  candidates: readonly RelatedFileCandidate[],
  customRoot = '',
): RelatedFileCandidate[] {
  const normalizedSource = toWorkspaceRelative(sourceRelPath) ?? sourceRelPath;
  const normalizedRoot = toWorkspaceRelative(customRoot) ?? '';
  const bestByPath = new Map<string, RelatedFileCandidate>();

  for (const candidate of candidates) {
    const relPath = toWorkspaceRelative(candidate.workspaceRelPath);
    if (
      relPath === undefined ||
      relPath === '' ||
      relPath === normalizedSource
    ) {
      continue;
    }
    if (
      normalizedRoot !== '' &&
      relPath !== normalizedRoot &&
      !relPath.startsWith(`${normalizedRoot}/`)
    ) {
      continue;
    }
    const node = findWorkspaceNode(tree, relPath);
    if (node === undefined || node.kind !== 'file') {
      continue;
    }
    const existing = bestByPath.get(node.workspaceRelPath);
    if (
      existing === undefined ||
      RELATIONSHIP_PRIORITY[candidate.relationship] <
        RELATIONSHIP_PRIORITY[existing.relationship]
    ) {
      bestByPath.set(node.workspaceRelPath, {
        workspaceRelPath: node.workspaceRelPath,
        relationship: candidate.relationship,
      });
    }
  }

  return [...bestByPath.values()].sort((left, right) => {
    const byPriority =
      RELATIONSHIP_PRIORITY[left.relationship] -
      RELATIONSHIP_PRIORITY[right.relationship];
    if (byPriority !== 0) {
      return byPriority;
    }
    return left.workspaceRelPath.localeCompare(right.workspaceRelPath);
  });
}

function collectSpecifierHits(
  text: string,
  allowHashComments = false,
): SpecifierHit[] {
  if (text === '') {
    return [];
  }
  const masked = maskComments(text, allowHashComments);
  const starts = lineStarts(masked);
  const hits: SpecifierHit[] = [];
  const seen = new Set<string>();
  const add = (kind: SpecifierKind, match: RegExpExecArray): void => {
    const specifier = match[2];
    if (
      specifier === undefined ||
      specifier === '' ||
      match.index === undefined
    ) {
      return;
    }
    const at = match[0].lastIndexOf(specifier);
    if (at < 0) {
      return;
    }
    const position = positionAt(starts, match.index + at);
    const key = `${position.line}:${position.character}:${specifier}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    hits.push({
      kind,
      specifier,
      line: position.line,
      character: position.character,
    });
  };
  const run = (pattern: RegExp, kind: SpecifierKind): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(masked)) !== null) {
      add(kind, match);
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      }
    }
  };
  run(new RegExp(SIDE_EFFECT_SOURCE, 'g'), 'side-effect');
  run(new RegExp(FROM_CLAUSE_SOURCE, 'g'), 'from');
  run(new RegExp(DYNAMIC_IMPORT_SOURCE, 'g'), 'dynamic');
  run(new RegExp(REQUIRE_SOURCE, 'g'), 'require');
  return hits;
}

/** Keywords that may be followed by a regex literal rather than division. */
const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'else',
  'do',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'yield',
  'await',
]);

type TokenKind = 'none' | 'term' | 'op';

function maskComments(text: string, allowHashComments = false): string {
  if (!text.includes('//') && !text.includes('/*') && !text.includes('#')) {
    return text;
  }
  const chars = text.split('');
  const limit = chars.length;
  let index = 0;
  let lastSig: TokenKind = 'none';
  while (index < limit) {
    const ch = chars[index]!;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '\f'
    ) {
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipString(chars, index);
      lastSig = 'term';
      continue;
    }
    const next = chars[index + 1];
    if (ch === '/' && next === '/') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < limit && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (
        index < limit &&
        !(chars[index] === '*' && chars[index + 1] === '/')
      ) {
        if (chars[index] !== '\n') {
          chars[index] = ' ';
        }
        index += 1;
      }
      if (index < limit && chars[index] === '*' && chars[index + 1] === '/') {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        index += 2;
      }
      continue;
    }
    if (ch === '/' && lastSig !== 'term') {
      const afterRegex = blankRegexLiteral(chars, index);
      if (afterRegex !== undefined) {
        index = afterRegex;
        lastSig = 'term';
        continue;
      }
    }
    if (
      ch === '#' &&
      ((index === 0 && next === '!') ||
        (allowHashComments && isHashComment(chars, index)))
    ) {
      while (index < limit && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const wordEnd = readIdent(chars, index);
      const word = chars.slice(index, wordEnd).join('');
      lastSig = REGEX_PREFIX_KEYWORDS.has(word) ? 'op' : 'term';
      index = wordEnd;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      while (index < limit && chars[index]! >= '0' && chars[index]! <= '9') {
        index += 1;
      }
      lastSig = 'term';
      continue;
    }
    if ((ch === '+' || ch === '-') && next === ch) {
      lastSig = 'term';
      index += 2;
      continue;
    }
    if (ch === '!') {
      if (lastSig !== 'term') {
        lastSig = 'op';
      }
      index += 1;
      continue;
    }
    lastSig = ch === ')' || ch === ']' || ch === '}' ? 'term' : 'op';
    index += 1;
  }
  return chars.join('');
}

/**
 * Blank a `/.../flags` regex literal so a quote inside it (for example `/can't/`)
 * is not later treated as a string delimiter. Returns undefined when `start` is
 * division or an unterminated slash.
 */
function blankRegexLiteral(chars: string[], start: number): number | undefined {
  let index = start + 1;
  let inClass = false;
  while (index < chars.length) {
    const ch = chars[index]!;
    if (ch === '\n') {
      return undefined;
    }
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '[' && !inClass) {
      inClass = true;
      index += 1;
      if (chars[index] === '^') {
        index += 1;
      }
      if (chars[index] === ']') {
        index += 1;
      }
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      index += 1;
      continue;
    }
    if (ch === '/' && !inClass) {
      let end = index + 1;
      while (end < chars.length && /[a-z]/i.test(chars[end]!)) {
        end += 1;
      }
      for (let cursor = start; cursor < end; cursor += 1) {
        if (chars[cursor] !== '\n') {
          chars[cursor] = ' ';
        }
      }
      return end;
    }
    index += 1;
  }
  return undefined;
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= 'a' && ch <= 'z') ||
    ch === '_' ||
    ch === '$'
  );
}

function readIdent(chars: readonly string[], start: number): number {
  let index = start + 1;
  while (index < chars.length) {
    const ch = chars[index]!;
    if (!isIdentStart(ch) && (ch < '0' || ch > '9')) {
      break;
    }
    index += 1;
  }
  return index;
}

function skipString(chars: string[], start: number): number {
  const quote = chars[start]!;
  let index = start + 1;
  while (index < chars.length) {
    const ch = chars[index]!;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) {
      return index + 1;
    }
    index += 1;
  }
  return index;
}

function isHashComment(chars: string[], index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = chars[index - 1]!;
  return prev === '\n' || prev === '\r' || /\s/.test(prev);
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionAt(
  starts: readonly number[],
  offset: number,
): { line: number; character: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return { line: low, character: offset - starts[low]! };
}

function candidatePaths(basePath: string): string[] {
  const candidates: string[] = [basePath];
  // TypeScript ESM often writes `./foo.js` for `./foo.ts` or `./foo.tsx`
  const jsEsmSwap = basePath.match(/^(.*)\.(m|c)?js$/i);
  if (jsEsmSwap !== null) {
    const stem = jsEsmSwap[1]!;
    const prefix = jsEsmSwap[2] ?? '';
    if (prefix === '') {
      candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`);
    } else {
      candidates.push(`${stem}.${prefix}ts`);
    }
  }
  const dotTs = basePath.match(/^(.*)\.d\.ts$/i);
  if (dotTs !== null) {
    candidates.push(`${dotTs[1]}.ts`);
  }
  for (const ext of PROBE_EXTENSIONS) {
    candidates.push(`${basePath}${ext}`);
  }
  for (const indexName of INDEX_CANDIDATES) {
    candidates.push(`${basePath}/${indexName}`);
  }
  return candidates;
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier === '.' ||
    specifier === '..'
  );
}

function joinPosix(baseDir: string, rel: string): string | undefined {
  const segments = baseDir === '' ? [] : baseDir.split('/');
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (segments.length === 0) {
        return undefined;
      }
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  const joined = normalizeRelativePath(segments.join('/'));
  return joined === '' ? undefined : joined;
}
