import { isRecord } from './guards';
import { normalizeRelativePath } from './paths';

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
