import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_KB_DISCOVERY_GLOBS } from '@ccb/core/config';
import {
  KB_ENTRY_EXTENSION,
  KB_MANIFEST_FILENAME,
  KB_SCHEMA_VERSION,
  inferKbAnchorRoot,
  isStandardKbDir,
  kbEntryFilePath,
  parseKbEntry,
  parseKbManifest,
  resolveKbWorkspacePath,
  serializeKbEntry,
  serializeKbManifest,
  toKbTargetPath,
  type KbEntryDoc,
  type KbManifestDoc,
} from '@ccb/core/knowledgeBase';
import {
  comparePathSegments,
  fileBasename,
  isGitInternalPath,
  toWorkspaceRelative,
} from '@ccb/core/paths';
import type {
  KbEntryStatus,
  KbEntrySummary,
  KnowledgeBaseSummary,
} from '@ccb/core/protocol';
import { workspaceRelativeFromAbsolute } from './nodeWorkspaceFs';

export const KB_SKIP_DIRS = new Set([
  '.git',
  '.nx',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.cache',
  'dist',
  'out',
  'out-tsc',
  'build',
  'coverage',
  'target',
  'venv',
  '.venv',
  '__pycache__',
  'vendor',
]);

const decoder = new TextDecoder('utf-8', { fatal: false });

export interface KbWorkspaceFs {
  listManifestPaths(globs: readonly string[]): Promise<readonly string[]>;
  listEntryPaths(kbDir: string): Promise<readonly string[]>;
  readBytes(workspaceRelPath: string): Promise<Uint8Array | undefined>;
  writeText(workspaceRelPath: string, content: string): Promise<void>;
  deleteFile?(workspaceRelPath: string): Promise<void>;
}

export interface KnowledgeBaseStoreOptions {
  globs?: readonly string[];
  now?: () => string;
}

export interface UpsertKnowledgeBaseEntryInput {
  workspaceRelPath: string;
  description: string;
}

export interface UpsertKnowledgeBaseInput {
  kbDir: string;
  name?: string;
  description?: string;
  targetRoot?: string;
  entries?: readonly UpsertKnowledgeBaseEntryInput[];
  deletePaths?: readonly string[];
  allowMissingTarget?: boolean;
}

export interface UpsertKnowledgeBaseResult {
  kbDir: string;
  anchorRoot: string;
  manifestRelPath: string;
  writtenArtifacts: string[];
  deletedArtifacts: string[];
  knowledgeBase: KnowledgeBaseSummary;
}

export interface KnowledgeBaseStore {
  discover(globs?: readonly string[]): Promise<KnowledgeBaseSummary[]>;
  get(kbDir: string): Promise<KnowledgeBaseSummary | undefined>;
  upsert(input: UpsertKnowledgeBaseInput): Promise<UpsertKnowledgeBaseResult>;
}

export function computeSourceSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createNodeKbWorkspaceFs(absoluteRoot: string): KbWorkspaceFs {
  const root = path.resolve(absoluteRoot);

  function toAbsolute(workspaceRelPath: string): string {
    const relative = toWorkspaceRelative(workspaceRelPath);
    if (relative === undefined) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    const parts = relative === '' ? [] : relative.split('/');
    const absolute = parts.length === 0 ? root : path.join(root, ...parts);
    if (workspaceRelativeFromAbsolute(root, absolute) !== relative) {
      throw new Error(`Path escapes the workspace: ${workspaceRelPath}`);
    }
    return absolute;
  }

  async function isRegularFile(absPath: string): Promise<boolean> {
    try {
      const stats = await lstat(absPath);
      return stats.isFile() && !stats.isSymbolicLink();
    } catch (error) {
      if (isNotFoundError(error) || isNotDirError(error)) {
        return false;
      }
      throw error;
    }
  }

  return {
    async listManifestPaths(
      globs: readonly string[],
    ): Promise<readonly string[]> {
      const matchers = compileDirGlobs(globs);
      if (matchers.length === 0) {
        return [];
      }
      const startRoots = walkRootsForGlobs(globs);
      const found = new Set<string>();
      const visitedDirs = new Set<string>();

      const walk = async (relDir: string): Promise<void> => {
        if (visitedDirs.has(relDir)) {
          return;
        }
        visitedDirs.add(relDir);

        const absDir = toAbsolute(relDir);
        let dirents;
        try {
          dirents = await readdir(absDir, { withFileTypes: true });
        } catch (error) {
          if (isNotFoundError(error) || isNotDirError(error)) {
            return;
          }
          throw error;
        }

        if (relDir !== '' && matchers.some((match) => match(relDir))) {
          const manifestAbs = path.join(absDir, KB_MANIFEST_FILENAME);
          if (await isRegularFile(manifestAbs)) {
            found.add(`${relDir}/${KB_MANIFEST_FILENAME}`);
          }
        }

        for (const dirent of dirents) {
          if (dirent.isSymbolicLink() || !dirent.isDirectory()) {
            continue;
          }
          if (KB_SKIP_DIRS.has(dirent.name)) {
            continue;
          }
          const childRel =
            relDir === '' ? dirent.name : `${relDir}/${dirent.name}`;
          await walk(childRel);
        }
      };

      for (const startRoot of startRoots) {
        await walk(startRoot);
      }

      return [...found].sort(comparePathSegments);
    },

    async listEntryPaths(kbDir: string): Promise<readonly string[]> {
      const cleanDir = toWorkspaceRelative(kbDir);
      if (cleanDir === undefined || isGitInternalPath(cleanDir)) {
        return [];
      }
      const found: string[] = [];

      const walk = async (relDir: string): Promise<void> => {
        let dirents;
        try {
          dirents = await readdir(toAbsolute(relDir), { withFileTypes: true });
        } catch (error) {
          if (isNotFoundError(error) || isNotDirError(error)) {
            return;
          }
          throw error;
        }

        for (const dirent of dirents) {
          if (dirent.isSymbolicLink()) {
            continue;
          }
          const childRel =
            relDir === '' ? dirent.name : `${relDir}/${dirent.name}`;
          if (dirent.isDirectory()) {
            if (KB_SKIP_DIRS.has(dirent.name)) {
              continue;
            }
            await walk(childRel);
            continue;
          }
          if (dirent.isFile() && dirent.name.endsWith(KB_ENTRY_EXTENSION)) {
            found.push(childRel);
          }
        }
      };

      await walk(cleanDir);
      return found.sort(comparePathSegments);
    },

    async readBytes(workspaceRelPath: string): Promise<Uint8Array | undefined> {
      const abs = toAbsolute(workspaceRelPath);
      try {
        const stats = await lstat(abs);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          return undefined;
        }
        return await readFile(abs);
      } catch (error) {
        if (isNotFoundError(error) || isNotDirError(error)) {
          return undefined;
        }
        throw error;
      }
    },

    async writeText(workspaceRelPath: string, content: string): Promise<void> {
      const abs = toAbsolute(workspaceRelPath);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, 'utf8');
    },

    async deleteFile(workspaceRelPath: string): Promise<void> {
      const abs = toAbsolute(workspaceRelPath);
      try {
        await unlink(abs);
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
      }
    },
  };
}

export function createKnowledgeBaseStore(
  fs: KbWorkspaceFs,
  options: KnowledgeBaseStoreOptions = {},
): KnowledgeBaseStore {
  const defaultGlobs =
    options.globs !== undefined && options.globs.length > 0
      ? [...options.globs]
      : [...DEFAULT_KB_DISCOVERY_GLOBS];
  const now = options.now ?? (() => new Date().toISOString());

  async function loadFromManifest(
    manifestPath: string,
  ): Promise<KnowledgeBaseSummary | undefined> {
    const manifestRel = toWorkspaceRelative(manifestPath);
    if (
      manifestRel === undefined ||
      manifestRel === '' ||
      isGitInternalPath(manifestRel)
    ) {
      return undefined;
    }
    const suffix = `/${KB_MANIFEST_FILENAME}`;
    const kbDir = manifestRel.endsWith(suffix)
      ? manifestRel.slice(0, -suffix.length)
      : manifestRel === KB_MANIFEST_FILENAME
        ? ''
        : undefined;
    if (kbDir === undefined || kbDir === '') {
      return undefined;
    }

    const rawBytes = await fs.readBytes(manifestRel);
    if (rawBytes === undefined) {
      return undefined;
    }

    const slug = fileBasename(kbDir) || 'default';
    const parsedManifest = parseKbManifest(decoder.decode(rawBytes), slug);
    let malformed = parsedManifest.malformed;
    const manifest = parsedManifest.manifest;
    const name = manifest?.name ?? slug;
    const description = manifest?.description;
    const anchorRoot = inferKbAnchorRoot(kbDir, manifest?.targetRoot);

    const entryPaths = [...(await fs.listEntryPaths(kbDir))].sort(
      comparePathSegments,
    );
    const kbPrefix = `${kbDir}/`;
    const entries: KbEntrySummary[] = [];
    let staleCount = 0;
    let missingCount = 0;

    for (const rawEntryPath of entryPaths) {
      const artifactRelPath = toWorkspaceRelative(rawEntryPath);
      if (
        artifactRelPath === undefined ||
        artifactRelPath === '' ||
        isGitInternalPath(artifactRelPath) ||
        !artifactRelPath.endsWith(KB_ENTRY_EXTENSION)
      ) {
        continue;
      }

      const entryBytes = await fs.readBytes(artifactRelPath);
      if (entryBytes === undefined) {
        continue;
      }

      const fallbackTargetPath = artifactRelPath.startsWith(kbPrefix)
        ? artifactRelPath.slice(kbPrefix.length, -KB_ENTRY_EXTENSION.length)
        : undefined;
      const parsedEntry = parseKbEntry(
        decoder.decode(entryBytes),
        fallbackTargetPath,
      );
      if (parsedEntry.malformed) {
        malformed = true;
      }
      if (parsedEntry.entry === undefined) {
        continue;
      }

      const workspaceRelPath = resolveKbWorkspacePath(
        anchorRoot,
        parsedEntry.entry.targetPath,
      );
      if (workspaceRelPath === undefined) {
        malformed = true;
        continue;
      }

      const targetBytes = await fs.readBytes(workspaceRelPath);
      let status: KbEntryStatus;
      let currentBytes: number | undefined;
      if (targetBytes === undefined) {
        status = 'missing_target';
        missingCount += 1;
      } else {
        currentBytes = targetBytes.byteLength;
        const currentHash = computeSourceSha256(targetBytes);
        if (
          parsedEntry.entry.sourceSha256 !== undefined &&
          parsedEntry.entry.sourceSha256.toLowerCase() === currentHash
        ) {
          status = 'fresh';
        } else {
          status = 'stale';
          staleCount += 1;
        }
      }

      entries.push({
        targetPath: parsedEntry.entry.targetPath,
        workspaceRelPath,
        artifactRelPath,
        description: parsedEntry.entry.description,
        status,
        ...(parsedEntry.entry.sourceBytes !== undefined
          ? { sourceBytes: parsedEntry.entry.sourceBytes }
          : {}),
        ...(currentBytes !== undefined ? { currentBytes } : {}),
        ...(parsedEntry.entry.updatedAt !== undefined
          ? { updatedAt: parsedEntry.entry.updatedAt }
          : {}),
      });
    }

    entries.sort((left, right) =>
      comparePathSegments(left.targetPath, right.targetPath),
    );

    return {
      id: kbDir,
      slug,
      kbDir,
      anchorRoot,
      name,
      ...(description !== undefined ? { description } : {}),
      entryCount: entries.length,
      staleCount,
      missingCount,
      entries,
      ...(malformed ? { malformed: true } : {}),
    };
  }

  let writeChain: Promise<void> = Promise.resolve();

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = writeChain.then(task, task);
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    async discover(globs?: readonly string[]): Promise<KnowledgeBaseSummary[]> {
      const effectiveGlobs =
        globs !== undefined && globs.length > 0 ? globs : defaultGlobs;
      const manifestPaths = await fs.listManifestPaths(effectiveGlobs);
      const seenDirs = new Set<string>();
      const result: KnowledgeBaseSummary[] = [];

      for (const manifestPath of manifestPaths) {
        const kb = await loadFromManifest(manifestPath);
        if (kb === undefined || seenDirs.has(kb.kbDir)) {
          continue;
        }
        seenDirs.add(kb.kbDir);
        result.push(kb);
      }

      result.sort((left, right) =>
        comparePathSegments(left.kbDir, right.kbDir),
      );
      return result;
    },

    async get(kbDir: string): Promise<KnowledgeBaseSummary | undefined> {
      const cleanDir = toWorkspaceRelative(kbDir);
      if (
        cleanDir === undefined ||
        cleanDir === '' ||
        isGitInternalPath(cleanDir)
      ) {
        return undefined;
      }
      return loadFromManifest(`${cleanDir}/${KB_MANIFEST_FILENAME}`);
    },

    upsert(
      input: UpsertKnowledgeBaseInput,
    ): Promise<UpsertKnowledgeBaseResult> {
      return serialize(async () => {
        const kbDir = toWorkspaceRelative(input.kbDir);
        if (kbDir === undefined || kbDir === '' || isGitInternalPath(kbDir)) {
          throw new Error(
            `Invalid Knowledge Base directory "${input.kbDir}". Must be a workspace-relative path outside .git.`,
          );
        }

        const slug = fileBasename(kbDir) || 'default';
        const manifestRelPath = `${kbDir}/${KB_MANIFEST_FILENAME}`;
        const existingBytes = await fs.readBytes(manifestRelPath);
        const existingManifest =
          existingBytes !== undefined
            ? parseKbManifest(decoder.decode(existingBytes), slug).manifest
            : undefined;

        const requestedName = input.name?.trim();
        const name =
          requestedName !== undefined && requestedName !== ''
            ? requestedName
            : (existingManifest?.name ?? slug);

        let description: string | undefined;
        if (input.description !== undefined) {
          const trimmed = input.description.trim();
          description = trimmed === '' ? undefined : trimmed;
        } else {
          description = existingManifest?.description;
        }

        let manifestTargetRoot: string | undefined;
        if (input.targetRoot !== undefined) {
          const sanitized = toWorkspaceRelative(input.targetRoot);
          if (sanitized === undefined || isGitInternalPath(sanitized)) {
            throw new Error(
              `Invalid targetRoot "${input.targetRoot}". Must be a workspace-relative path outside .git.`,
            );
          }
          manifestTargetRoot = sanitized;
        } else if (existingManifest?.targetRoot !== undefined) {
          manifestTargetRoot = existingManifest.targetRoot;
        } else if (!isStandardKbDir(kbDir)) {
          manifestTargetRoot = '';
        }

        const anchorRoot = inferKbAnchorRoot(kbDir, manifestTargetRoot);
        const timestamp = now();

        const preparedWrites: {
          artifactRelPath: string;
          content: string;
        }[] = [];

        for (const entry of input.entries ?? []) {
          const workspaceRelPath = toWorkspaceRelative(entry.workspaceRelPath);
          if (
            workspaceRelPath === undefined ||
            workspaceRelPath === '' ||
            isGitInternalPath(workspaceRelPath)
          ) {
            throw new Error(
              `Invalid target file path "${entry.workspaceRelPath}". Must be a workspace-relative file outside .git.`,
            );
          }

          const targetPath = toKbTargetPath(anchorRoot, workspaceRelPath);
          if (targetPath === undefined) {
            throw new Error(
              `File "${workspaceRelPath}" is outside Knowledge Base "${kbDir}" anchor root "${anchorRoot === '' ? '.' : anchorRoot}".`,
            );
          }

          const body = entry.description.replace(/\r\n/g, '\n').trim();
          if (body === '') {
            throw new Error(
              `Description for "${workspaceRelPath}" must be non-empty.`,
            );
          }

          const sourceBytesRaw = await fs.readBytes(workspaceRelPath);
          if (
            sourceBytesRaw === undefined &&
            input.allowMissingTarget !== true
          ) {
            throw new Error(
              `Target source file not found: ${workspaceRelPath}`,
            );
          }

          const doc: KbEntryDoc = {
            schemaVersion: KB_SCHEMA_VERSION,
            targetPath,
            ...(sourceBytesRaw !== undefined
              ? {
                  sourceSha256: computeSourceSha256(sourceBytesRaw),
                  sourceBytes: sourceBytesRaw.byteLength,
                }
              : {}),
            updatedAt: timestamp,
            description: body,
          };

          preparedWrites.push({
            artifactRelPath: kbEntryFilePath(kbDir, targetPath),
            content: serializeKbEntry(doc),
          });
        }

        const preparedDeletes: string[] = [];
        for (const rawDeletePath of input.deletePaths ?? []) {
          const workspaceRelPath = toWorkspaceRelative(rawDeletePath);
          if (
            workspaceRelPath === undefined ||
            workspaceRelPath === '' ||
            isGitInternalPath(workspaceRelPath)
          ) {
            throw new Error(
              `Invalid delete path "${rawDeletePath}". Must be a workspace-relative path outside .git.`,
            );
          }
          const targetPath = toKbTargetPath(anchorRoot, workspaceRelPath);
          if (targetPath === undefined) {
            throw new Error(
              `File "${workspaceRelPath}" is outside Knowledge Base "${kbDir}" anchor root "${anchorRoot === '' ? '.' : anchorRoot}".`,
            );
          }
          preparedDeletes.push(kbEntryFilePath(kbDir, targetPath));
        }

        const manifestDoc: KbManifestDoc = {
          schemaVersion: KB_SCHEMA_VERSION,
          name,
          ...(description !== undefined ? { description } : {}),
          ...(manifestTargetRoot !== undefined
            ? { targetRoot: manifestTargetRoot }
            : {}),
        };

        const deleteSet = new Set(preparedDeletes);
        const writesToApply = preparedWrites.filter(
          (item) => !deleteSet.has(item.artifactRelPath),
        );

        const writtenArtifacts: string[] = [];
        await fs.writeText(manifestRelPath, serializeKbManifest(manifestDoc));
        writtenArtifacts.push(manifestRelPath);

        for (const item of writesToApply) {
          await fs.writeText(item.artifactRelPath, item.content);
          writtenArtifacts.push(item.artifactRelPath);
        }

        const deletedArtifacts: string[] = [];
        if (fs.deleteFile !== undefined) {
          for (const artifactRelPath of preparedDeletes) {
            await fs.deleteFile(artifactRelPath);
            deletedArtifacts.push(artifactRelPath);
          }
        }

        const knowledgeBase = await loadFromManifest(manifestRelPath);
        if (knowledgeBase === undefined) {
          throw new Error(
            `Failed to reload Knowledge Base manifest at "${manifestRelPath}".`,
          );
        }

        return {
          kbDir,
          anchorRoot,
          manifestRelPath,
          writtenArtifacts,
          deletedArtifacts,
          knowledgeBase,
        };
      });
    },
  };
}

/** Return true when `kbDir` matches at least one configured Knowledge Base discovery glob. */
export function matchesKbDiscoveryGlobs(
  kbDir: string,
  globs: readonly string[] = DEFAULT_KB_DISCOVERY_GLOBS,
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
    globs.length > 0 ? globs : [...DEFAULT_KB_DISCOVERY_GLOBS];
  const matchers = compileDirGlobs(effectiveGlobs);
  return matchers.some((match) => match(normalized));
}

function compileDirGlobs(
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

function walkRootsForGlobs(globs: readonly string[]): string[] {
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
  // Remove redundant child prefixes covered by a parent prefix.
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

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function isNotDirError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOTDIR'
  );
}
