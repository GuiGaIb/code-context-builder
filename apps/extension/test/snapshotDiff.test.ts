import { describe, expect, it } from 'vitest';
import {
  combineSplitSnapshotParts,
  flattenComparableSnapshots,
  formatSnapshotDiffTitle,
  sortSnapshotPartNames,
} from '../src/host/snapshotDiffModel';
import type { SnapshotDiskEntry } from '../src/sidebar/sidebarModels';

describe('snapshotDiffModel', () => {
  it('orders part-0-index first followed by numbered part files', () => {
    const sorted = sortSnapshotPartNames([
      { name: 'part-2-api.md' },
      { name: 'part-1-core.md' },
      { name: 'part-0-index.md' },
    ]);
    expect(sorted.map((item) => item.name)).toEqual([
      'part-0-index.md',
      'part-1-core.md',
      'part-2-api.md',
    ]);
  });

  it('orders a prefixed index first and sorts part numbers numerically', () => {
    const sorted = sortSnapshotPartNames([
      { name: 'part-10-j.md' },
      { name: 'auth-part-0-index.md' },
      { name: 'part-2-b.md' },
    ]);
    expect(sorted.map((item) => item.name)).toEqual([
      'auth-part-0-index.md',
      'part-2-b.md',
      'part-10-j.md',
    ]);
  });

  it('combines split snapshot parts with deterministic section headers', () => {
    const combined = combineSplitSnapshotParts([
      { name: 'part-1-core.md', content: '# Core\n\ncode\n' },
      { name: 'part-0-index.md', content: '# Index\n' },
    ]);
    expect(combined).toBe(
      [
        '<!-- ===== part-0-index.md ===== -->',
        '# Index',
        '',
        '<!-- ===== part-1-core.md ===== -->',
        '# Core',
        '',
        'code',
        '',
      ].join('\n'),
    );
  });

  it('filters out the self snapshot and sorts remaining snapshots newest-first', () => {
    const entries: SnapshotDiskEntry[] = [
      {
        kind: 'file',
        name: '2026-12-01-auth.md',
        workspaceRelPath: '.code-context/snapshots/2026-12-01-auth.md',
      },
      {
        kind: 'folder',
        name: '2026-12-05-api',
        workspaceRelPath: '.code-context/snapshots/2026-12-05-api',
      },
      {
        kind: 'file',
        name: '2026-12-03-db.md',
        workspaceRelPath: '.code-context/snapshots/2026-12-03-db.md',
      },
    ];
    const comparable = flattenComparableSnapshots(
      entries,
      '.code-context/snapshots/2026-12-03-db.md',
    );
    expect(comparable.map((entry) => entry.name)).toEqual([
      '2026-12-05-api',
      '2026-12-01-auth.md',
    ]);
    expect(formatSnapshotDiffTitle('2026-12-03-db.md', 'Active Context')).toBe(
      'Context Diff: 2026-12-03-db.md ↔ Active Context',
    );
  });
});
