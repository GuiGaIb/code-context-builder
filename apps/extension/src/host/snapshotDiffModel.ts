import type { SplitBundleResult } from '@ccb/node-core/splitBundler';
import type { SnapshotDiskEntry } from '../sidebar/sidebarModels';

export const SNAPSHOT_DIFF_SCHEME = 'ccb-snapshot-diff';

export interface SnapshotPartContent {
  name: string;
  content: string;
}

export function formatSnapshotDiffTitle(
  leftLabel: string,
  rightLabel: string,
): string {
  return `Context Diff: ${leftLabel} ↔ ${rightLabel}`;
}

export function sortSnapshotPartNames<T extends { name: string }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((left, right) => {
    const leftIndex = isIndexFile(left.name);
    const rightIndex = isIndexFile(right.name);
    if (leftIndex !== rightIndex) {
      return leftIndex ? -1 : 1;
    }
    return left.name.localeCompare(right.name, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  });
}

export function combineSplitSnapshotParts(
  parts: readonly SnapshotPartContent[],
): string {
  const ordered = sortSnapshotPartNames(parts);
  if (ordered.length === 0) {
    return '';
  }
  return ordered
    .map(
      (part) =>
        `<!-- ===== ${part.name} ===== -->\n${part.content.replace(/\s+$/, '')}`,
    )
    .join('\n\n')
    .concat('\n');
}

export function combineActiveSplitBundle(split: SplitBundleResult): string {
  const parts: SnapshotPartContent[] = [];
  if (split.indexContent !== undefined && split.indexContent !== '') {
    parts.push({
      name: split.indexSuggestedFileName,
      content: split.indexContent,
    });
  }
  for (const part of split.parts) {
    if (part.markdown !== undefined) {
      parts.push({ name: part.suggestedFileName, content: part.markdown });
    }
  }
  return combineSplitSnapshotParts(parts);
}

export function flattenComparableSnapshots(
  entries: readonly SnapshotDiskEntry[],
  excludeWorkspaceRelPath?: string,
): SnapshotDiskEntry[] {
  return [...entries]
    .filter((entry) => entry.workspaceRelPath !== excludeWorkspaceRelPath)
    .sort((left, right) => right.name.localeCompare(left.name));
}

function isIndexFile(name: string): boolean {
  return /^(?:.+-)?part-0-index\./i.test(name);
}
