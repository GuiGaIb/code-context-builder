import { describe, expect, it } from 'vitest';
import { presentStatusBar } from '../src/host/statusBarModel';

const limits = { totalSoftLimitKB: 512, totalHardLimitKB: 2048 };

describe('presentStatusBar', () => {
  it('shows the idle label and never includes a bearer token', () => {
    const view = presentStatusBar({
      folderName: 'demo',
      fileCount: 0,
      presetName: undefined,
      ...limits,
      mcpActive: true,
      mcpPort: 9,
      problem: undefined,
    });
    expect(view.text).toBe('$(files) Context Builder');
    expect(view.background).toBeUndefined();
    expect(view.tooltipLines.join('\n')).toContain(
      'MCP: Active on 127.0.0.1:9',
    );
    expect(view.tooltipLines.join('\n')).not.toContain('Bearer');
    const stale = presentStatusBar({
      folderName: 'demo',
      fileCount: 0,
      presetName: undefined,
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      telemetry: {
        totalDocBytes: 10,
        estimatedTokens: 4,
        redactedMatchCount: 1,
        hasSoftWarning: false,
        blocker: 'Select at least one file.',
      },
    });
    expect(stale.text).toBe('$(files) Context Builder');
    expect(stale.background).toBeUndefined();
    expect(stale.tooltipLines.join('\n')).not.toContain(
      'Select at least one file.',
    );
    expect(view.tooltipLines.join('\n')).toContain(
      '[Quick Copy Bundle](command:codeContextBuilder.copyActiveContext)',
    );
  });

  it('uses live telemetry for tokens, masking, and a hard blocker', () => {
    const ok = presentStatusBar({
      folderName: 'demo',
      fileCount: 2,
      presetName: 'Auth',
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      telemetry: {
        totalDocBytes: 2048,
        estimatedTokens: 14200,
        redactedMatchCount: 3,
        hasSoftWarning: false,
      },
    });
    expect(ok.text).toContain('2 files');
    expect(ok.text).toContain('~14.2k tok');
    expect(ok.text).toContain('3 masked');
    expect(ok.background).toBeUndefined();
    expect(ok.tooltipLines).toContain('Preset: Auth');
    expect(ok.tooltipLines).toContain('MCP: Disabled');

    const blocked = presentStatusBar({
      folderName: 'demo',
      fileCount: 1,
      presetName: undefined,
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      telemetry: {
        totalDocBytes: 0,
        estimatedTokens: 10,
        redactedMatchCount: 4,
        hasSoftWarning: false,
        blocker: 'Resolve the hard size limit on src/big.ts.',
      },
    });
    expect(blocked.text).toBe('$(files) Context: 1 file');
    expect(blocked.background).toBe('error');
    expect(blocked.tooltipLines).toContain(
      'Resolve the hard size limit on src/big.ts.',
    );
  });

  it('tints a soft warning and a refresh problem differently from a hard error', () => {
    const soft = presentStatusBar({
      folderName: 'demo',
      fileCount: 1,
      presetName: undefined,
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      telemetry: {
        totalDocBytes: 60000,
        estimatedTokens: 100,
        redactedMatchCount: 0,
        hasSoftWarning: true,
      },
    });
    expect(soft.background).toBe('warning');
    expect(soft.text).toContain('~100 tok');

    const problem = presentStatusBar({
      folderName: 'demo',
      fileCount: 1,
      presetName: undefined,
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      problem: 'Could not refresh the context bundle.',
    });
    expect(problem.background).toBe('warning');
    expect(problem.tooltipLines).toContain(
      'Could not refresh the context bundle.',
    );
  });

  it('treats a part-prefixed size warning as a soft warning', () => {
    const view = presentStatusBar({
      folderName: 'demo',
      fileCount: 2,
      presetName: undefined,
      ...limits,
      mcpActive: false,
      mcpPort: undefined,
      bundle: {
        ok: true,
        totalDocBytes: 4000,
        estimatedTokens: 1000,
        redactedMatchCount: 0,
        copyBlockers: [],
        errors: [],
        warnings: ['[Part 1: core] Size warning on src/app.ts'],
      },
    });
    expect(view.background).toBe('warning');
  });

  it('escapes command links interpolated from names and blockers', () => {
    const view = presentStatusBar({
      folderName: 'repo](command:evil)',
      fileCount: 1,
      presetName: 'Auth [Run](command:workbench.action.terminal.sendSequence)',
      ...limits,
      mcpActive: true,
      mcpPort: 9,
      telemetry: {
        totalDocBytes: 10,
        estimatedTokens: 4,
        redactedMatchCount: 0,
        hasSoftWarning: false,
        blocker: 'Fix [bad](command:evil).md',
      },
    });
    const tooltip = view.tooltipLines.join('\n');
    expect(tooltip).toContain('command:codeContextBuilder.open');
    expect(tooltip).toContain('command:codeContextBuilder.copyActiveContext');
    expect(tooltip).toContain('command:codeContextBuilder.copyMcpConfig');
    expect(tooltip.match(/command:codeContextBuilder\./g)).toHaveLength(3);
    expect(tooltip).not.toContain('[Run](command:');
    expect(tooltip).toContain(
      '\\[Run\\]\\(command:workbench.action.terminal.sendSequence\\)',
    );
    expect(tooltip).toContain('repo\\]\\(command:evil\\)');
    expect(tooltip).toContain('Fix \\[bad\\]\\(command:evil\\).md');
  });
});
