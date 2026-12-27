import * as YAML from 'yaml';
import { matchSensitiveFile } from './globResolver';
import { isRecord } from './guards';
import {
  COMMON_SKIP_DIRS,
  comparePathSegments,
  isGitInternalPath,
  normalizeRelativePath,
  toWorkspaceRelative,
} from './paths';

export { KB_MULTI_ROOT_MESSAGE } from './version';

export const KB_SCHEMA_VERSION = 1;
export const KB_MANIFEST_FILENAME = 'manifest.kb.yaml';
export const KB_ENTRY_EXTENSION = '.kb.md';
export const DEFAULT_KB_DIRECTORY = '.ccb/kb/default';
export const DEFAULT_KB_GLOBS = ['.ccb/kb/*', '**/.ccb/kb/*'] as const;

const STANDARD_KB_DIR_PATTERN = /^(?:(.+)\/)?\.ccb\/kb\/[^/]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

export interface KbManifestDoc {
  schemaVersion: number;
  name: string;
  description?: string;
  /**
   * Optional workspace-relative anchor root when the KB directory is not inside
   * a standard `<anchor>/.ccb/kb/<slug>` path.
   */
  targetRoot?: string;
}

export interface KbManifestParseResult {
  manifest?: KbManifestDoc;
  malformed: boolean;
}

export interface KbEntryDoc {
  schemaVersion: number;
  targetPath: string;
  sourceSha256?: string;
  sourceBytes?: number;
  updatedAt?: string;
  description: string;
}

export interface KbEntryParseResult {
  entry?: KbEntryDoc;
  malformed: boolean;
}

/** Convert a Knowledge Base name into a safe directory slug (fallback `'default'`). */
export function kbSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'default' : slug;
}

/** True when `kbDir` matches `<anchor>/.ccb/kb/<slug>` or `.ccb/kb/<slug>`. */
export function isStandardKbDir(kbDir: string): boolean {
  const normalized = toWorkspaceRelative(kbDir);
  if (normalized === undefined || normalized === '') {
    return false;
  }
  return STANDARD_KB_DIR_PATTERN.test(normalized);
}

/**
 * Determine the workspace-relative anchor root for a Knowledge Base directory:
 * 1. Explicit `manifest.targetRoot` (when valid and non-`.git`).
 * 2. Capture group 1 of `<anchor>/.ccb/kb/<slug>` (`""` for root `.ccb/kb/<slug>`).
 * 3. `""` (workspace root) for custom directories without `targetRoot`.
 */
export function inferKbAnchorRoot(
  kbDir: string,
  explicitTargetRoot?: string,
): string {
  if (explicitTargetRoot !== undefined) {
    const sanitized = toWorkspaceRelative(explicitTargetRoot);
    if (sanitized !== undefined && !isGitInternalPath(sanitized)) {
      return sanitized;
    }
  }
  const normalizedDir = toWorkspaceRelative(kbDir);
  if (normalizedDir !== undefined && normalizedDir !== '') {
    const match = STANDARD_KB_DIR_PATTERN.exec(normalizedDir);
    if (match !== null) {
      return match[1] ?? '';
    }
  }
  return '';
}

/**
 * Resolve a KB entry's `targetPath` against its `anchorRoot` to a workspace-relative path.
 * Rejects `..` escapes, empty targets, and `.git` internal paths.
 */
export function resolveKbWorkspacePath(
  anchorRoot: string,
  targetPath: string,
): string | undefined {
  const anchor = toWorkspaceRelative(anchorRoot);
  const target = toWorkspaceRelative(targetPath);
  if (
    anchor === undefined ||
    target === undefined ||
    target === '' ||
    isGitInternalPath(anchor) ||
    isGitInternalPath(target)
  ) {
    return undefined;
  }
  const combined = anchor === '' ? target : `${anchor}/${target}`;
  return isGitInternalPath(combined) ? undefined : combined;
}

/**
 * Convert a workspace-relative file path into a KB-local `targetPath` relative to `anchorRoot`.
 * Returns `undefined` when the file is outside `anchorRoot` or invalid.
 */
export function toKbTargetPath(
  anchorRoot: string,
  workspaceRelPath: string,
): string | undefined {
  const anchor = toWorkspaceRelative(anchorRoot);
  const rel = toWorkspaceRelative(workspaceRelPath);
  if (
    anchor === undefined ||
    rel === undefined ||
    rel === '' ||
    isGitInternalPath(anchor) ||
    isGitInternalPath(rel)
  ) {
    return undefined;
  }
  if (anchor === '') {
    return rel;
  }
  const prefix = `${anchor}/`;
  if (!rel.startsWith(prefix)) {
    return undefined;
  }
  const stripped = rel.slice(prefix.length);
  return stripped === '' ? undefined : stripped;
}

/** Workspace-relative path for a KB entry Markdown artifact inside `kbDir`. */
export function kbEntryFilePath(kbDir: string, targetPath: string): string {
  const cleanDir = toWorkspaceRelative(kbDir) ?? normalizeRelativePath(kbDir);
  const cleanTarget =
    toWorkspaceRelative(targetPath) ?? normalizeRelativePath(targetPath);
  return cleanDir === ''
    ? `${cleanTarget}${KB_ENTRY_EXTENSION}`
    : `${cleanDir}/${cleanTarget}${KB_ENTRY_EXTENSION}`;
}

export function parseKbManifest(
  rawYaml: string,
  fallbackName: string,
): KbManifestParseResult {
  let raw: unknown;
  try {
    raw = YAML.parse(rawYaml);
  } catch {
    return { malformed: true };
  }
  if (!isRecord(raw)) {
    return { malformed: true };
  }
  if (
    raw.schemaVersion !== undefined &&
    raw.schemaVersion !== KB_SCHEMA_VERSION
  ) {
    return { malformed: true };
  }

  let malformed = false;
  let name = '';
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') {
      malformed = true;
    } else {
      name = raw.name.replace(/\s+/g, ' ').trim();
    }
  }
  if (name === '') {
    name = fallbackName.replace(/\s+/g, ' ').trim();
  }
  if (name === '') {
    return { malformed: true };
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      malformed = true;
    } else {
      const trimmed = raw.description.trim();
      if (trimmed !== '') {
        description = trimmed;
      }
    }
  }

  let targetRoot: string | undefined;
  if (raw.targetRoot !== undefined) {
    if (typeof raw.targetRoot !== 'string') {
      malformed = true;
    } else {
      const sanitized = toWorkspaceRelative(raw.targetRoot);
      if (sanitized === undefined || isGitInternalPath(sanitized)) {
        malformed = true;
      } else {
        targetRoot = sanitized;
      }
    }
  }

  const manifest: KbManifestDoc = {
    schemaVersion: KB_SCHEMA_VERSION,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(targetRoot !== undefined ? { targetRoot } : {}),
  };
  return { manifest, malformed };
}

export function serializeKbManifest(manifest: KbManifestDoc): string {
  const description = manifest.description?.trim();
  const targetRoot =
    manifest.targetRoot !== undefined
      ? toWorkspaceRelative(manifest.targetRoot)
      : undefined;
  const doc: KbManifestDoc = {
    schemaVersion: KB_SCHEMA_VERSION,
    name: manifest.name.replace(/\s+/g, ' ').trim(),
    ...(description !== undefined && description !== '' ? { description } : {}),
    ...(targetRoot !== undefined && !isGitInternalPath(targetRoot)
      ? { targetRoot }
      : {}),
  };
  const rendered = YAML.stringify(doc, { lineWidth: 0 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

export function parseKbEntry(
  rawMarkdown: string,
  fallbackTargetPath?: string,
): KbEntryParseResult {
  const content = rawMarkdown.startsWith('\uFEFF')
    ? rawMarkdown.slice(1)
    : rawMarkdown;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(
    content,
  );
  if (match === null) {
    return { malformed: true };
  }

  const frontmatterRaw = match[1];
  const bodyRaw = match[2];
  if (frontmatterRaw === undefined || bodyRaw === undefined) {
    return { malformed: true };
  }

  let raw: unknown;
  try {
    raw = YAML.parse(frontmatterRaw);
  } catch {
    return { malformed: true };
  }
  if (!isRecord(raw)) {
    return { malformed: true };
  }
  if (
    raw.schemaVersion !== undefined &&
    raw.schemaVersion !== KB_SCHEMA_VERSION
  ) {
    return { malformed: true };
  }

  let targetPath: string | undefined;
  if (raw.targetPath !== undefined) {
    if (typeof raw.targetPath !== 'string') {
      return { malformed: true };
    }
    targetPath = toWorkspaceRelative(raw.targetPath);
  } else if (fallbackTargetPath !== undefined) {
    targetPath = toWorkspaceRelative(fallbackTargetPath);
  }
  if (
    targetPath === undefined ||
    targetPath === '' ||
    isGitInternalPath(targetPath)
  ) {
    return { malformed: true };
  }

  let malformed = false;
  let sourceSha256: string | undefined;
  if (raw.sourceSha256 !== undefined) {
    if (
      typeof raw.sourceSha256 === 'string' &&
      SHA256_HEX_PATTERN.test(raw.sourceSha256)
    ) {
      sourceSha256 = raw.sourceSha256.toLowerCase();
    } else {
      malformed = true;
    }
  }

  let sourceBytes: number | undefined;
  if (raw.sourceBytes !== undefined) {
    if (
      typeof raw.sourceBytes === 'number' &&
      Number.isInteger(raw.sourceBytes) &&
      raw.sourceBytes >= 0
    ) {
      sourceBytes = raw.sourceBytes;
    } else {
      malformed = true;
    }
  }

  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt === 'string' && raw.updatedAt.trim() !== '') {
      updatedAt = raw.updatedAt.trim();
    } else {
      malformed = true;
    }
  }

  const description = bodyRaw.replace(/\r\n/g, '\n').trim();
  if (description === '') {
    return { malformed: true };
  }

  const entry: KbEntryDoc = {
    schemaVersion: KB_SCHEMA_VERSION,
    targetPath,
    ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
    ...(sourceBytes !== undefined ? { sourceBytes } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    description,
  };
  return { entry, malformed };
}

export function serializeKbEntry(entry: KbEntryDoc): string {
  const targetPath = toWorkspaceRelative(entry.targetPath) ?? entry.targetPath;
  const meta: Record<string, unknown> = {
    schemaVersion: KB_SCHEMA_VERSION,
    targetPath,
  };
  if (entry.sourceSha256 !== undefined) {
    meta.sourceSha256 = entry.sourceSha256.toLowerCase();
  }
  if (entry.sourceBytes !== undefined) {
    meta.sourceBytes = entry.sourceBytes;
  }
  if (entry.updatedAt !== undefined) {
    meta.updatedAt = entry.updatedAt;
  }
  const frontmatter = YAML.stringify(meta, { lineWidth: 0 }).trimEnd();
  const body = entry.description.replace(/\r\n/g, '\n').trim();
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

export interface KbDraftSensitivityView {
  readonly sensitive: boolean;
  readonly sensitiveManual?: boolean;
}

/**
 * Determine whether a KB target path is blocked by sensitive-file protection:
 * - If the file is already tracked as a `FileDraft` in Active Context, respect `draft.sensitive`
 *   (which honors explicit `sensitiveManual` user opt-outs as well as manual sensitive marks).
 * - If the file is not currently in Active Context (`draft === undefined`), evaluate `sensitiveFiles` globs.
 */
export function isKbTargetSensitive(
  draft: KbDraftSensitivityView | undefined,
  workspaceRelPath: string,
  sensitiveFiles: Readonly<Record<string, string>>,
  innerRelPath?: string,
): boolean {
  if (draft !== undefined) {
    return draft.sensitive;
  }
  return (
    matchSensitiveFile(workspaceRelPath, sensitiveFiles, innerRelPath) !==
    undefined
  );
}

/** Compile Knowledge Base directory globs into relative-directory matchers. */
export function compileKbDirGlobs(
  globs: readonly string[],
): ((relDir: string) => boolean)[] {
  const matchers: ((relDir: string) => boolean)[] = [];
  for (const rawGlob of globs) {
    const normalized = toWorkspaceRelative(rawGlob.trim());
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      continue;
    }
    const regex = globToRegExp(normalized);
    matchers.push((relDir) => regex.test(relDir));
  }
  return matchers;
}

/** Literal walk roots covering every configured Knowledge Base directory glob. */
export function walkRootsForKbGlobs(globs: readonly string[]): string[] {
  const prefixes: string[] = [];
  for (const rawGlob of globs) {
    const normalized = toWorkspaceRelative(rawGlob.trim());
    if (
      normalized === undefined ||
      normalized === '' ||
      isGitInternalPath(normalized)
    ) {
      continue;
    }
    const segments = normalized.split('/');
    const literal: string[] = [];
    for (const seg of segments) {
      if (seg.includes('*') || seg.includes('?')) {
        break;
      }
      literal.push(seg);
    }
    prefixes.push(literal.join('/'));
  }
  if (prefixes.length === 0 || prefixes.includes('')) {
    return [''];
  }
  const sorted = [...new Set(prefixes)].sort(comparePathSegments);
  const minimal: string[] = [];
  for (const prefix of sorted) {
    if (
      minimal.some(
        (parent) => prefix === parent || prefix.startsWith(`${parent}/`),
      )
    ) {
      continue;
    }
    minimal.push(prefix);
  }
  return minimal;
}

/**
 * True when a Knowledge Base manifest walk should not descend into `childRelPath`.
 * Always skips {@link COMMON_SKIP_DIRS}. Also skips `.ccb/presets` and `.ccb/snapshots`
 * unless a configured glob explicitly mentions those directory names.
 */
export function shouldSkipKbManifestDir(
  dirName: string,
  childRelPath: string,
  globs: readonly string[],
): boolean {
  if (COMMON_SKIP_DIRS.has(dirName)) {
    return true;
  }
  const isNonKbCcbSibling =
    childRelPath === '.ccb/presets' ||
    childRelPath.endsWith('/.ccb/presets') ||
    childRelPath === '.ccb/snapshots' ||
    childRelPath.endsWith('/.ccb/snapshots');
  if (!isNonKbCcbSibling) {
    return false;
  }
  return !globs.some((rawGlob) => {
    const normalized = toWorkspaceRelative(rawGlob.trim()) ?? rawGlob;
    return normalized.includes('presets') || normalized.includes('snapshots');
  });
}

/** Return true when `kbDir` matches at least one configured Knowledge Base discovery glob. */
export function matchesKbDiscoveryGlobs(
  kbDir: string,
  globs?: readonly string[],
): boolean {
  const normalized = toWorkspaceRelative(kbDir);
  if (
    normalized === undefined ||
    normalized === '' ||
    isGitInternalPath(normalized)
  ) {
    return false;
  }
  const effectiveGlobs =
    globs !== undefined && globs.length > 0 ? globs : [...DEFAULT_KB_GLOBS];
  const matchers = compileKbDirGlobs(effectiveGlobs);
  return matchers.some((match) => match(normalized));
}

/**
 * Resolve the Knowledge Base directory that owns a `*.kb.md` artifact path.
 * Prefers the longest matching discovered `kbDir` so nested target folders such as
 * `src/kb/` do not steal ownership from `docs/kb/auth`.
 */
export function resolveKbDirForArtifactPath(
  artifactRelPath: string,
  discoveredKbDirs: readonly string[],
): string | undefined {
  const relative = toWorkspaceRelative(artifactRelPath);
  if (
    relative === undefined ||
    relative === '' ||
    isGitInternalPath(relative) ||
    !relative.endsWith(KB_ENTRY_EXTENSION)
  ) {
    return undefined;
  }
  let best: string | undefined;
  for (const rawDir of discoveredKbDirs) {
    const kbDir = toWorkspaceRelative(rawDir);
    if (
      kbDir === undefined ||
      kbDir === '' ||
      isGitInternalPath(kbDir) ||
      !relative.startsWith(`${kbDir}/`)
    ) {
      continue;
    }
    if (best === undefined || kbDir.length > best.length) {
      best = kbDir;
    }
  }
  return best;
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:.+/)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('/**', i) && i + 3 === pattern.length) {
      out += '(?:/.*)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('**', i)) {
      out += '.*';
      i += 2;
      continue;
    }
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}
