import {
  BINARY_SAMPLE_BYTES,
  isBinary,
  normalizeLineEndings,
} from './fileInspector';
import { isRecord } from './guards';
import { fileDirname, normalizeRelativePath } from './paths';
import { findWorkspaceNode } from './selection';
import type { WorkspaceNode } from './workspaceNode';

export interface PathAliasTarget {
  /** POSIX workspace-relative prefix before wildcard (e.g. 'src/' or 'packages/web/src/index.ts'). */
  prefix: string;
  /** POSIX suffix after wildcard (empty string when pattern has no '*' or ends with '*'). */
  suffix: string;
  hasWildcard: boolean;
}

export interface PathAliasRule {
  /** Pattern prefix before '*' (e.g. '@/' or '@core/'). */
  prefix: string;
  /** Pattern suffix after '*' (usually ''). */
  suffix: string;
  hasWildcard: boolean;
  targets: readonly PathAliasTarget[];
}

/**
 * Compiled path aliases for one tsconfig or jsconfig.
 * `directory` is workspace-relative; `''` is the workspace root.
 * The nearest (longest) directory prefix wins for a source file.
 */
export interface PathAliasScope {
  directory: string;
  rules: PathAliasRule[];
}

export interface ParsedTsconfigRaw {
  extendsPath?: string;
  baseUrl?: string;
  paths?: Record<string, readonly string[]>;
}

/**
 * Strip `//` and block comments plus trailing commas, without touching string literals.
 * `https://...` and `"/* not a comment *\/"` stay intact.
 */
export function stripJsonc(input: string): string {
  const stripped = stripJsonComments(input);
  return stripTrailingCommas(stripped);
}

/**
 * Parse `extends`, `compilerOptions.baseUrl`, and `compilerOptions.paths`.
 * Returns `undefined` on malformed JSON. Package `extends` values that do not
 * start with `.` (for example `@tsconfig/node20`) are ignored.
 */
export function parseTsconfigRaw(
  jsoncText: string,
): ParsedTsconfigRaw | undefined {
  let parsed: unknown;
  try {
    const text =
      jsoncText.charCodeAt(0) === 0xfeff ? jsoncText.slice(1) : jsoncText;
    parsed = JSON.parse(stripJsonc(text));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const result: ParsedTsconfigRaw = {};
  if (typeof parsed.extends === 'string') {
    const extendsPath = normalizeExtendsPath(parsed.extends);
    if (extendsPath !== undefined) {
      result.extendsPath = extendsPath;
    }
  }
  const compilerOptions = isRecord(parsed.compilerOptions)
    ? parsed.compilerOptions
    : undefined;
  if (
    compilerOptions !== undefined &&
    typeof compilerOptions.baseUrl === 'string'
  ) {
    result.baseUrl = compilerOptions.baseUrl;
  }
  if (compilerOptions !== undefined && isRecord(compilerOptions.paths)) {
    const paths: Record<string, readonly string[]> = {};
    for (const [key, value] of Object.entries(compilerOptions.paths)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const targets: string[] = [];
      for (const entry of value) {
        if (typeof entry === 'string' && entry !== '') {
          targets.push(entry);
        }
      }
      if (targets.length > 0) {
        paths[key] = targets;
      }
    }
    if (Object.keys(paths).length > 0) {
      result.paths = paths;
    }
  }
  return result;
}

/**
 * Compile path-alias rules. Child `baseUrl` / `paths` override the parent.
 * When the child omits `paths`, the parent's paths are resolved against the
 * parent config's own `baseUrl` and directory.
 */
export function compileTsconfigAliases(
  config: ParsedTsconfigRaw,
  tsconfigDirRelPath = '',
  parentConfig?: ParsedTsconfigRaw,
  parentDirRelPath = '',
): PathAliasRule[] {
  const childDefinesPaths = config.paths !== undefined;
  const pathMap = childDefinesPaths ? config.paths : parentConfig?.paths;
  if (pathMap === undefined) {
    return [];
  }
  const baseDir = childDefinesPaths
    ? resolveBaseDir(
        tsconfigDirRelPath,
        config.baseUrl ?? parentConfig?.baseUrl ?? '.',
      )
    : resolveBaseDir(parentDirRelPath, parentConfig?.baseUrl ?? '.');
  if (baseDir === undefined) {
    return [];
  }
  const rules: PathAliasRule[] = [];
  for (const [pattern, rawTargets] of Object.entries(pathMap)) {
    const split = splitWildcard(pattern);
    const targets: PathAliasTarget[] = [];
    for (const rawTarget of rawTargets ?? []) {
      const resolved = resolveAliasTarget(baseDir, rawTarget);
      if (resolved !== undefined) {
        targets.push(resolved);
      }
    }
    if (targets.length === 0) {
      continue;
    }
    rules.push({
      prefix: split.prefix,
      suffix: split.suffix,
      hasWildcard: split.hasWildcard,
      targets,
    });
  }
  rules.sort((left, right) => {
    const byPrefix = right.prefix.length - left.prefix.length;
    if (byPrefix !== 0) {
      return byPrefix;
    }
    const bySuffix = right.suffix.length - left.suffix.length;
    if (bySuffix !== 0) {
      return bySuffix;
    }
    return left.prefix.localeCompare(right.prefix);
  });
  return rules;
}

/** One-shot helper: parse JSONC and compile rules relative to `tsconfigDirRelPath`. */
export function parseTsconfigAliases(
  tsconfigJsonc: string,
  tsconfigDirRelPath = '',
): PathAliasRule[] {
  const raw = parseTsconfigRaw(tsconfigJsonc);
  if (raw === undefined) {
    return [];
  }
  return compileTsconfigAliases(raw, tsconfigDirRelPath);
}

/**
 * Workspace-relative base paths a non-relative specifier can expand to.
 * Relative specifiers (`./`, `../`) return an empty list. Results are
 * deduplicated, `.` segments are removed, and paths that escape the workspace
 * root are dropped.
 */
export function expandAliasCandidates(
  specifier: string,
  rules: readonly PathAliasRule[],
): string[] {
  if (isRelativeSpecifier(specifier)) {
    return [];
  }
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const normalized = normalizeAliasPath(raw);
    if (normalized === undefined || normalized === '' || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    found.push(normalized);
  };
  for (const rule of rules) {
    if (!rule.hasWildcard) {
      if (specifier !== rule.prefix) {
        continue;
      }
      for (const target of rule.targets) {
        push(target.prefix);
      }
      continue;
    }
    if (
      !specifier.startsWith(rule.prefix) ||
      !specifier.endsWith(rule.suffix)
    ) {
      continue;
    }
    if (specifier.length < rule.prefix.length + rule.suffix.length) {
      continue;
    }
    const captured = specifier.slice(
      rule.prefix.length,
      specifier.length - rule.suffix.length,
    );
    for (const target of rule.targets) {
      push(
        target.hasWildcard
          ? `${target.prefix}${captured}${target.suffix}`
          : target.prefix,
      );
    }
  }
  return found;
}

/** Resolve a relative `extends` path against the config file's directory. `undefined` when it escapes the workspace. */
export function resolveExtendsPath(
  fromDir: string,
  extendsPath: string,
): string | undefined {
  const normalized = normalizeExtendsPath(extendsPath);
  if (normalized === undefined) {
    return undefined;
  }
  return joinWorkspacePosix(fromDir, normalized);
}

function stripJsonComments(input: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const ch = input[i]!;
    if (inString) {
      if (ch === '\\') {
        out += ch;
        if (i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      out += ch;
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i += 1;
      }
      if (i < input.length) {
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripTrailingCommas(input: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const ch = input[i]!;
    if (inString) {
      if (ch === '\\') {
        out += ch;
        if (i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      out += ch;
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      let look = i + 1;
      while (look < input.length && isJsonWhitespace(input[look]!)) {
        look += 1;
      }
      const next = input[look];
      if (next === '}' || next === ']') {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isJsonWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
}

function normalizeExtendsPath(value: string): string | undefined {
  const normalized = value.replace(/\\/g, '/').trim();
  if (!normalized.startsWith('.')) {
    return undefined;
  }
  return normalized;
}

function resolveBaseDir(
  dirRelPath: string,
  baseUrl: string,
): string | undefined {
  const cleaned = baseUrl.replace(/\\/g, '/').trim();
  const relative = cleaned === '' ? '.' : cleaned;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) {
    return undefined;
  }
  return joinWorkspacePosix(dirRelPath, relative);
}

function splitWildcard(pattern: string): {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
} {
  const star = pattern.indexOf('*');
  if (star === -1) {
    return { prefix: pattern, suffix: '', hasWildcard: false };
  }
  return {
    prefix: pattern.slice(0, star),
    suffix: pattern.slice(star + 1).replace(/\\/g, '/'),
    hasWildcard: true,
  };
}

function resolveAliasTarget(
  baseDir: string,
  rawTarget: string,
): PathAliasTarget | undefined {
  const normalized = rawTarget.replace(/\\/g, '/');
  const star = normalized.indexOf('*');
  if (star === -1) {
    const resolved = joinWorkspacePosix(baseDir, normalized);
    if (resolved === undefined || resolved === '') {
      return undefined;
    }
    return { prefix: resolved, suffix: '', hasWildcard: false };
  }
  const before = normalized.slice(0, star);
  const after = normalized.slice(star + 1);
  const trailingSlash = before.endsWith('/');
  const resolvedPrefix = joinWorkspacePosix(
    baseDir,
    before === '' ? '.' : before,
  );
  if (resolvedPrefix === undefined) {
    return undefined;
  }
  let prefix = resolvedPrefix;
  if (trailingSlash && prefix !== '' && !prefix.endsWith('/')) {
    prefix = `${prefix}/`;
  }
  if (before === '' || before === '.' || before === './') {
    prefix = baseDir === '' ? '' : `${baseDir}/`;
  }
  return { prefix, suffix: after, hasWildcard: true };
}

function normalizeAliasPath(raw: string): string | undefined {
  return joinWorkspacePosix('', raw);
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier === '.' ||
    specifier === '..'
  );
}

/** POSIX join that keeps a trailing slash only when the caller asks. `''` is the workspace root. `undefined` escapes the root. */
function joinWorkspacePosix(baseDir: string, rel: string): string | undefined {
  const normalizedBase = normalizeRelativePath(baseDir);
  const segments = normalizedBase === '' ? [] : normalizedBase.split('/');
  for (const part of rel.replace(/\\/g, '/').split('/')) {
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
  return segments.join('/');
}

const MAX_TSCONFIG_BYTES = 128 * 1024;
const CONFIG_FALLBACK_NAMES = ['tsconfig.app.json', 'jsconfig.json'] as const;
const ALIAS_CONFIG_PRIORITY = [
  'tsconfig.json',
  'tsconfig.app.json',
  'jsconfig.json',
] as const;

const aliasMemo = new Map<string, PathAliasRule[]>();

/** Bounded workspace reads used to compile tsconfig/jsconfig path aliases. */
export interface AliasWorkspaceReader {
  fileSize(workspaceRelPath: string): Promise<number>;
  readFileBytes(workspaceRelPath: string): Promise<Uint8Array>;
}

/**
 * Read a workspace file as UTF-8 text when it is within `maxBytes` and not binary.
 * Uses `TextDecoder` so `@ccb/core` stays free of Node `Buffer`.
 */
export async function readBoundedUtf8Text(
  reader: AliasWorkspaceReader,
  relPath: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    const size = await reader.fileSize(relPath);
    if (size > maxBytes) {
      return undefined;
    }
    const bytes = await reader.readFileBytes(relPath);
    if (
      isBinary(
        relPath,
        bytes.subarray(0, Math.min(bytes.byteLength, BINARY_SAMPLE_BYTES)),
      )
    ) {
      return undefined;
    }
    return normalizeLineEndings(decodeUtf8(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Path-alias rules that apply to `sourceRelPath`.
 * Walks ancestor directories and prefers `tsconfig.json`, then `tsconfig.app.json`, then `jsconfig.json`.
 */
export async function aliasRulesForSource(
  cacheKey: string,
  tree: WorkspaceNode,
  reader: AliasWorkspaceReader,
  sourceRelPath: string,
): Promise<PathAliasRule[]> {
  for (const dir of ancestorDirs(sourceRelPath)) {
    const tsconfig = joinRel(dir, 'tsconfig.json');
    if (treeHasFile(tree, tsconfig)) {
      const rules = await memoizedAliasRules(cacheKey, tree, reader, tsconfig);
      if (rules.length > 0) {
        return rules;
      }
    }
    for (const name of CONFIG_FALLBACK_NAMES) {
      const relPath = joinRel(dir, name);
      if (!treeHasFile(tree, relPath)) {
        continue;
      }
      const rules = await memoizedAliasRules(cacheKey, tree, reader, relPath);
      if (rules.length > 0) {
        return rules;
      }
    }
  }
  return [];
}

/**
 * One scope per directory that has a tsconfig or jsconfig with `paths`.
 * Preference matches runtime lookup: `tsconfig.json`, then `tsconfig.app.json`, then `jsconfig.json`.
 */
export async function collectWorkspaceAliasScopes(
  cacheKey: string,
  tree: WorkspaceNode,
  reader: AliasWorkspaceReader,
): Promise<PathAliasScope[]> {
  const byDir = new Map<string, string[]>();
  const walk = (node: WorkspaceNode): void => {
    if (node.ignored || node.name === '.git') {
      return;
    }
    if (node.kind === 'file') {
      if ((ALIAS_CONFIG_PRIORITY as readonly string[]).includes(node.name)) {
        const dir = fileDirname(node.workspaceRelPath);
        const list = byDir.get(dir);
        if (list !== undefined) {
          list.push(node.workspaceRelPath);
        } else {
          byDir.set(dir, [node.workspaceRelPath]);
        }
      }
      return;
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  walk(tree);
  const scopes: PathAliasScope[] = [];
  for (const [directory, files] of byDir) {
    const ordered = [...files].sort(
      (left, right) =>
        aliasConfigRank(baseName(left)) - aliasConfigRank(baseName(right)),
    );
    for (const file of ordered) {
      const rules = await memoizedAliasRules(cacheKey, tree, reader, file);
      if (rules.length > 0) {
        scopes.push({ directory, rules: [...rules] });
        break;
      }
    }
  }
  scopes.sort((left, right) => left.directory.localeCompare(right.directory));
  return scopes;
}

/** Drop memoized alias rules for one workspace cache key. */
export function clearWorkspaceAliasCache(cacheKey: string): void {
  const prefix = `${cacheKey}\0`;
  for (const key of aliasMemo.keys()) {
    if (key.startsWith(prefix)) {
      aliasMemo.delete(key);
    }
  }
}

function aliasConfigRank(name: string): number {
  const index = ALIAS_CONFIG_PRIORITY.indexOf(
    name as (typeof ALIAS_CONFIG_PRIORITY)[number],
  );
  return index === -1 ? ALIAS_CONFIG_PRIORITY.length : index;
}

function baseName(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? relPath : relPath.slice(slash + 1);
}

async function memoizedAliasRules(
  cacheKey: string,
  tree: WorkspaceNode,
  reader: AliasWorkspaceReader,
  configRelPath: string,
): Promise<PathAliasRule[]> {
  const key = `${cacheKey}\0${configRelPath}`;
  const cached = aliasMemo.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const rules = await compileConfigFile(tree, reader, configRelPath);
  aliasMemo.set(key, rules);
  return rules;
}

async function compileConfigFile(
  tree: WorkspaceNode,
  reader: AliasWorkspaceReader,
  configRelPath: string,
): Promise<PathAliasRule[]> {
  const text = await readBoundedUtf8Text(
    reader,
    configRelPath,
    MAX_TSCONFIG_BYTES,
  );
  if (text === undefined) {
    return [];
  }
  const raw = parseTsconfigRaw(text);
  if (raw === undefined) {
    return [];
  }
  let parent: ParsedTsconfigRaw | undefined;
  let parentDirectory = '';
  if (raw.extendsPath !== undefined) {
    const parentRel = resolveExtendsPath(
      fileDirname(configRelPath),
      raw.extendsPath,
    );
    if (parentRel !== undefined && treeHasFile(tree, parentRel)) {
      const parentText = await readBoundedUtf8Text(
        reader,
        parentRel,
        MAX_TSCONFIG_BYTES,
      );
      const parsedParent =
        parentText === undefined ? undefined : parseTsconfigRaw(parentText);
      if (parsedParent !== undefined) {
        parent = parsedParent;
        parentDirectory = fileDirname(parentRel);
      }
    }
  }
  return compileTsconfigAliases(
    raw,
    fileDirname(configRelPath),
    parent,
    parentDirectory,
  );
}

function ancestorDirs(sourceRelPath: string): string[] {
  const dirs: string[] = [];
  let dir = fileDirname(sourceRelPath);
  for (;;) {
    dirs.push(dir);
    if (dir === '') {
      break;
    }
    const slash = dir.lastIndexOf('/');
    dir = slash === -1 ? '' : dir.slice(0, slash);
  }
  return dirs;
}

function joinRel(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

function treeHasFile(tree: WorkspaceNode, relPath: string): boolean {
  const node = findWorkspaceNode(tree, relPath);
  return node !== undefined && node.kind === 'file';
}

function decodeUtf8(bytes: Uint8Array): string {
  const HostTextDecoder = (
    globalThis as {
      TextDecoder?: new (
        label?: string,
        options?: { fatal?: boolean },
      ) => { decode(input?: Uint8Array): string };
    }
  ).TextDecoder;
  if (HostTextDecoder === undefined) {
    return '';
  }
  return new HostTextDecoder('utf-8', { fatal: false }).decode(bytes);
}
