import { matchSensitiveFile } from '@ccb/core/globResolver';
import type { KbEntrySummary, SessionSyncFile } from '@ccb/core/protocol';

export function stalePromptMessage(staleCount: number): string {
  return `${staleCount} summaries are out of date. Include them anyway?`;
}

export function modeSwitchConfirmMessage(switchingCount: number): string {
  return `Switch ${switchingCount} ${switchingCount === 1 ? 'file' : 'files'} to Description mode and apply Knowledge Base summaries?`;
}

/**
 * Filter KB entries for Load or Apply. Missing targets are always excluded;
 * stale entries are skipped by default unless `includeStale` is true.
 */
export function selectKbEntriesForApply(
  entries: readonly KbEntrySummary[],
  options: { includeStale?: boolean } = {},
): KbEntrySummary[] {
  const includeStale = options.includeStale === true;
  return entries.filter((entry) => {
    if (entry.status === 'missing_target') {
      return false;
    }
    if (!includeStale && entry.status === 'stale') {
      return false;
    }
    return true;
  });
}

export function isSensitiveSessionFile(
  file: SessionSyncFile,
  sensitiveFiles: Readonly<Record<string, string>>,
): boolean {
  if (file.sensitive === false) {
    return false;
  }
  if (file.sensitive === true) {
    return true;
  }
  return (
    matchSensitiveFile(file.workspaceRelPath, sensitiveFiles) !== undefined
  );
}

export interface KbOverlayPlan {
  files: SessionSyncFile[];
  matchedCount: number;
  switchingModeCount: number;
}

/**
 * Overlay KB summaries onto an existing selection.
 * Sensitive files are never modified; non-sensitive matches switch to `description` mode.
 */
export function planKbOverlay(
  currentFiles: readonly SessionSyncFile[],
  entries: readonly KbEntrySummary[],
  sensitiveFiles: Readonly<Record<string, string>>,
): KbOverlayPlan {
  const byPath = new Map(
    entries.map((entry) => [entry.workspaceRelPath, entry]),
  );
  let matchedCount = 0;
  let switchingModeCount = 0;
  const files = currentFiles.map((file) => {
    if (isSensitiveSessionFile(file, sensitiveFiles)) {
      return file;
    }
    const entry = byPath.get(file.workspaceRelPath);
    if (entry === undefined) {
      return file;
    }
    matchedCount += 1;
    if (file.mode !== 'description') {
      switchingModeCount += 1;
    }
    return {
      ...file,
      mode: 'description' as const,
      description: entry.description,
    };
  });
  return { files, matchedCount, switchingModeCount };
}
