import picomatch from 'picomatch';
import { fileBasename, fileExtension, normalizeRelativePath } from './paths';

/** Globs are always matched against POSIX workspace-relative paths. */
const GLOB_OPTIONS = { dot: true, windows: false } as const;

export const SENSITIVE_FALLBACK_MESSAGE =
  'This file has been marked as sensitive';

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  py: 'py',
  rs: 'rs',
  go: 'go',
  java: 'java',
  cs: 'csharp',
  cpp: 'cpp',
  c: 'c',
  h: 'c',
  rb: 'rb',
  php: 'php',
  sh: 'sh',
  bash: 'bash',
  zsh: 'zsh',
  ps1: 'powershell',
  json: 'json',
  jsonc: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  css: 'css',
  scss: 'scss',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  md: 'md',
  mdx: 'mdx',
  txt: 'txt',
};

/** True when the extension is in the built-in text map, so a sample read is unnecessary. */
export function isKnownTextExtension(workspaceRelPath: string): boolean {
  const extension = fileExtension(workspaceRelPath);
  return (
    extension !== undefined &&
    Object.prototype.hasOwnProperty.call(EXTENSION_LANGUAGES, extension)
  );
}

interface CompiledGlob {
  readonly match: (input: string) => boolean;
  readonly value: string;
}

const compiledGlobs = new WeakMap<
  Readonly<Record<string, string>>,
  readonly CompiledGlob[]
>();

function compiledFor(
  patterns: Readonly<Record<string, string>>,
): readonly CompiledGlob[] {
  const cached = compiledGlobs.get(patterns);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = Object.entries(patterns).map(([pattern, value]) => ({
    match: picomatch(pattern, GLOB_OPTIONS),
    value,
  }));
  compiledGlobs.set(patterns, compiled);
  return compiled;
}

function firstGlobValue(
  workspaceRelPath: string,
  patterns: Readonly<Record<string, string>>,
  innerRelPath?: string,
): string | undefined {
  const path = normalizeRelativePath(workspaceRelPath);
  const inner =
    innerRelPath !== undefined && innerRelPath.length > 0
      ? normalizeRelativePath(innerRelPath)
      : undefined;
  for (const glob of compiledFor(patterns)) {
    if (
      glob.match(path) ||
      (inner !== undefined && inner.length > 0 && glob.match(inner))
    ) {
      return glob.value;
    }
  }
  return undefined;
}

/**
 * First matching `sensitiveFiles` message for `workspaceRelPath`.
 * An empty configured message falls back to {@link SENSITIVE_FALLBACK_MESSAGE}.
 * Returns `undefined` when no glob matches.
 */
export function matchSensitiveFile(
  workspaceRelPath: string,
  sensitiveFiles: Readonly<Record<string, string>>,
  innerRelPath?: string,
): string | undefined {
  const message = firstGlobValue(
    workspaceRelPath,
    sensitiveFiles,
    innerRelPath,
  );
  if (message === undefined) {
    return undefined;
  }
  return message === '' ? SENSITIVE_FALLBACK_MESSAGE : message;
}

/**
 * Code-fence language for `workspaceRelPath`.
 * Override globs win in insertion order. A basename such as `.env.local` then
 * uses `sh`, so the suffix is not treated as a language. Then the extension
 * map, then a lowercase alphanumeric extension, otherwise `""`.
 */
export function resolveLanguage(
  workspaceRelPath: string,
  languageOverrides: Readonly<Record<string, string>>,
  innerRelPath?: string,
): string {
  const override = firstGlobValue(
    workspaceRelPath,
    languageOverrides,
    innerRelPath,
  );
  if (override !== undefined) {
    return override;
  }

  if (fileBasename(workspaceRelPath).toLowerCase().startsWith('.env.')) {
    return 'sh';
  }

  const extension = fileExtension(workspaceRelPath);
  if (extension === undefined) {
    return '';
  }

  const mapped = EXTENSION_LANGUAGES[extension];
  if (mapped !== undefined) {
    return mapped;
  }

  return /^[a-z0-9]+$/.test(extension) ? extension : '';
}
