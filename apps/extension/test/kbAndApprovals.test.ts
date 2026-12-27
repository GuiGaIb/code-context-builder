import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@ccb/core/config';
import type { KbEntrySummary, SessionSyncFile } from '@ccb/core/protocol';
import {
  isSensitiveSessionFile,
  modeSwitchConfirmMessage,
  planKbOverlay,
  selectKbEntriesForApply,
  stalePromptMessage,
} from '../src/host/kbApplyPlan';
import {
  confirmMcpWriteApproval,
  formatMcpWriteApprovalMessage,
  resetMcpWriteApprovals,
  type ApprovalStateStore,
} from '../src/mcp/mcpWriteApprovals';

function memoryStore(): ApprovalStateStore {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, value);
      }
    },
  };
}

describe('B3: per-action MCP write approvals and reset', () => {
  it('stores Allow for Workspace separately per action type and prompts again after reset', async () => {
    const store = memoryStore();
    const prompts: string[] = [];
    const prompt = async (message: string) => {
      prompts.push(message);
      return 'Allow for Workspace';
    };

    const kbRequest = {
      workspaceName: 'demo',
      actionType: 'knowledgeBase' as const,
      actionLabel: 'upsert_knowledge_base',
      targetPath: '.ccb/kb/arch',
      itemCount: 3,
      itemUnit: 'entry' as const,
    };
    const presetRequest = {
      workspaceName: 'demo',
      actionType: 'preset' as const,
      actionLabel: 'save_context_preset',
      targetPath: '.ccb/presets/auth.ctx.yaml',
      itemCount: 2,
      itemUnit: 'file' as const,
    };

    expect(formatMcpWriteApprovalMessage(kbRequest)).toContain(
      'upsert_knowledge_base',
    );
    expect(formatMcpWriteApprovalMessage(kbRequest)).toContain('.ccb/kb/arch');
    expect(formatMcpWriteApprovalMessage(kbRequest)).toContain('3 entries');

    // First KB write prompts and saves workspace approval for KB only.
    expect(await confirmMcpWriteApproval(store, prompt, kbRequest)).toBe(true);
    expect(prompts).toHaveLength(1);

    // Second KB write does not prompt.
    expect(await confirmMcpWriteApproval(store, prompt, kbRequest)).toBe(true);
    expect(prompts).toHaveLength(1);

    // First preset write STILL prompts because approval is per action type.
    expect(await confirmMcpWriteApproval(store, prompt, presetRequest)).toBe(
      true,
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('save_context_preset');
    expect(prompts[1]).toContain('.ccb/presets/auth.ctx.yaml');
    expect(prompts[1]).toContain('2 files');

    // Resetting clears all stored approvals so the next KB write prompts again.
    await resetMcpWriteApprovals(store);
    expect(await confirmMcpWriteApproval(store, prompt, kbRequest)).toBe(true);
    expect(prompts).toHaveLength(3);
  });
});

describe('B4: applying a Knowledge Base', () => {
  it('skips stale entries by default and formats the stale prompt', () => {
    const entries: KbEntrySummary[] = [
      {
        targetPath: 'src/a.ts',
        workspaceRelPath: 'src/a.ts',
        artifactRelPath: '.ccb/kb/default/src/a.ts.kb.md',
        description: 'Fresh A',
        status: 'fresh',
      },
      {
        targetPath: 'src/b.ts',
        workspaceRelPath: 'src/b.ts',
        artifactRelPath: '.ccb/kb/default/src/b.ts.kb.md',
        description: 'Fresh B',
        status: 'fresh',
      },
      {
        targetPath: 'src/c.ts',
        workspaceRelPath: 'src/c.ts',
        artifactRelPath: '.ccb/kb/default/src/c.ts.kb.md',
        description: 'Stale C',
        status: 'stale',
      },
    ];

    expect(selectKbEntriesForApply(entries).map((e) => e.targetPath)).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
    expect(
      selectKbEntriesForApply(entries, { includeStale: true }).map(
        (e) => e.targetPath,
      ),
    ).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(stalePromptMessage(1)).toBe(
      '1 summaries are out of date. Include them anyway?',
    );
  });

  it('leaves sensitive files unchanged in overlay mode and counts mode-switching files', () => {
    const current: SessionSyncFile[] = [
      {
        workspaceRelPath: 'src/a.ts',
        mode: 'full',
        sizeWarningAck: false,
        gitignoreAck: false,
      },
      {
        workspaceRelPath: 'src/b.ts',
        mode: 'description',
        description: 'Old B',
        sizeWarningAck: false,
        gitignoreAck: false,
      },
      {
        workspaceRelPath: '.env',
        mode: 'description',
        sensitive: true,
        description: 'Sensitive environment file omitted.',
        sizeWarningAck: false,
        gitignoreAck: false,
      },
    ];
    const entries: KbEntrySummary[] = [
      {
        targetPath: 'src/a.ts',
        workspaceRelPath: 'src/a.ts',
        artifactRelPath: '.ccb/kb/default/src/a.ts.kb.md',
        description: 'KB summary A',
        status: 'fresh',
      },
      {
        targetPath: 'src/b.ts',
        workspaceRelPath: 'src/b.ts',
        artifactRelPath: '.ccb/kb/default/src/b.ts.kb.md',
        description: 'KB summary B',
        status: 'fresh',
      },
      {
        targetPath: '.env',
        workspaceRelPath: '.env',
        artifactRelPath: '.ccb/kb/default/.env.kb.md',
        description: 'Malicious KB override',
        status: 'fresh',
      },
    ];

    const plan = planKbOverlay(current, entries, DEFAULT_CONFIG.sensitiveFiles);
    expect(plan.matchedCount).toBe(2);
    expect(plan.switchingModeCount).toBe(1);
    expect(modeSwitchConfirmMessage(plan.switchingModeCount)).toContain(
      '1 file',
    );
    expect(
      plan.files.find((f) => f.workspaceRelPath === 'src/a.ts'),
    ).toMatchObject({
      mode: 'description',
      description: 'KB summary A',
    });
    expect(
      plan.files.find((f) => f.workspaceRelPath === 'src/b.ts'),
    ).toMatchObject({
      mode: 'description',
      description: 'KB summary B',
    });
    expect(plan.files.find((f) => f.workspaceRelPath === '.env')).toMatchObject(
      {
        mode: 'description',
        sensitive: true,
        description: 'Sensitive environment file omitted.',
      },
    );
  });

  it('honors session sensitive opt-outs when overlaying Knowledge Base summaries', () => {
    const optedOut: SessionSyncFile = {
      workspaceRelPath: '.env.example',
      mode: 'full',
      sensitive: false,
      sizeWarningAck: false,
      gitignoreAck: false,
    };
    expect(
      isSensitiveSessionFile(optedOut, DEFAULT_CONFIG.sensitiveFiles),
    ).toBe(false);

    const plan = planKbOverlay(
      [optedOut],
      [
        {
          targetPath: '.env.example',
          workspaceRelPath: '.env.example',
          artifactRelPath: '.ccb/kb/default/.env.example.kb.md',
          description: 'Documented environment template.',
          status: 'fresh',
        },
      ],
      DEFAULT_CONFIG.sensitiveFiles,
    );
    expect(plan.matchedCount).toBe(1);
    expect(plan.files[0]).toMatchObject({
      mode: 'description',
      description: 'Documented environment template.',
    });
  });
});
