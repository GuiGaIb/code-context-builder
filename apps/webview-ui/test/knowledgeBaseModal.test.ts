import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import { createDraft, type FileDraft } from '@ccb/core/outputState';
import type { KbEntrySummary } from '@ccb/core/protocol';
import { defaultCheckedPaths } from '../src/components/KnowledgeBaseModal';

function entry(
  workspaceRelPath: string,
  status: KbEntrySummary['status'] = 'fresh',
): KbEntrySummary {
  return {
    targetPath: workspaceRelPath,
    workspaceRelPath,
    artifactRelPath: `.ccb/kb/default/${workspaceRelPath}.kb.md`,
    description: `${workspaceRelPath} summary`,
    status,
  };
}

describe('KnowledgeBaseModal defaultCheckedPaths', () => {
  it('excludes unselected sensitive files and keeps opted-out drafts checkable', () => {
    const optedOut: FileDraft = {
      ...createDraft('.env.example', false),
      sensitive: false,
      sensitiveManual: true,
    };
    const protectedDraft: FileDraft = {
      ...createDraft('src/app.ts', false),
      sensitive: true,
      sensitiveManual: true,
    };
    const draftByPath = new Map<string, FileDraft>([
      ['.env.example', optedOut],
      ['src/app.ts', protectedDraft],
    ]);

    const checked = defaultCheckedPaths(
      [
        entry('.env.example'),
        entry('src/app.ts'),
        entry('.env.production'),
        entry('src/util.ts'),
      ],
      draftByPath,
      DEFAULT_CONFIG.sensitiveFiles,
    );

    expect([...checked].sort()).toEqual(['.env.example', 'src/util.ts']);
  });
});
