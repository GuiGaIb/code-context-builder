import { mkdir as fsMkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileDirname } from '@ccb/core/paths';
import {
  MANAGED_MARKER,
  cursorUserCommandFiles,
  sha256Hex,
  workspaceSkillFiles,
  type WorkspaceSkillTarget,
} from './skillTemplates';

export interface SkillFs {
  readText(targetPath: string): Promise<string | undefined>;
  writeText(targetPath: string, content: string): Promise<void>;
  mkdir(dirPath: string): Promise<void>;
}

export interface SyncFileResult {
  written: string[];
  skipped: string[];
  /** Existing files that lack the managed marker and were left untouched. Also listed in `skipped`. */
  userOwned: string[];
}

export function isCursorHost(env: {
  hasCursorMcpApi?: boolean;
  appName?: string;
}): boolean {
  if (env.hasCursorMcpApi === true) {
    return true;
  }
  const lower = (env.appName ?? '').toLowerCase();
  return lower.includes('cursor') || lower.includes('grok');
}

export function createNodeSkillFs(): SkillFs {
  return {
    async readText(targetPath: string): Promise<string | undefined> {
      try {
        return await readFile(targetPath, 'utf8');
      } catch (error) {
        if (isNotFoundError(error)) {
          return undefined;
        }
        throw error;
      }
    },
    async writeText(targetPath: string, content: string): Promise<void> {
      await writeFile(targetPath, content, 'utf8');
    },
    async mkdir(dirPath: string): Promise<void> {
      await fsMkdir(dirPath, { recursive: true });
    },
  };
}

export async function syncCursorUserCommands(
  fs: SkillFs,
  options: { homeDir: string; shortName?: string },
): Promise<SyncFileResult> {
  const commandsDir = path.join(options.homeDir, '.cursor', 'commands');
  const files = cursorUserCommandFiles(options.shortName).map((file) => ({
    targetPath: path.join(commandsDir, file.fileName),
    content: file.content,
    dir: commandsDir,
  }));
  return syncManagedFiles(fs, files, false);
}

export async function installWorkspaceSkills(
  fs: SkillFs,
  options: {
    target: WorkspaceSkillTarget;
    shortName?: string;
    overwriteUserOwned?: boolean;
  },
): Promise<SyncFileResult> {
  const files = workspaceSkillFiles(options.target, options.shortName).map(
    (file) => ({
      targetPath: file.relPath,
      content: file.content,
      dir: fileDirname(file.relPath),
    }),
  );
  return syncManagedFiles(fs, files, options.overwriteUserOwned === true);
}

async function syncManagedFiles(
  fs: SkillFs,
  files: readonly { targetPath: string; content: string; dir: string }[],
  overwriteUserOwned: boolean,
): Promise<SyncFileResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const userOwned: string[] = [];
  const ensuredDirs = new Set<string>();

  for (const file of files) {
    const existing = await fs.readText(file.targetPath);
    const decision = classifyExisting(
      existing,
      file.content,
      overwriteUserOwned,
    );
    if (decision === 'skip') {
      skipped.push(file.targetPath);
      continue;
    }
    if (decision === 'user-owned') {
      skipped.push(file.targetPath);
      userOwned.push(file.targetPath);
      continue;
    }
    if (file.dir !== '' && !ensuredDirs.has(file.dir)) {
      await fs.mkdir(file.dir);
      ensuredDirs.add(file.dir);
    }
    await fs.writeText(file.targetPath, file.content);
    written.push(file.targetPath);
  }

  return { written, skipped, userOwned };
}

function classifyExisting(
  existing: string | undefined,
  next: string,
  overwriteUserOwned: boolean,
): 'skip' | 'user-owned' | 'write' {
  if (existing === undefined) {
    return 'write';
  }
  if (sha256Hex(existing) === sha256Hex(next)) {
    return 'skip';
  }
  if (!existing.includes(MANAGED_MARKER) && !overwriteUserOwned) {
    return 'user-owned';
  }
  return 'write';
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
