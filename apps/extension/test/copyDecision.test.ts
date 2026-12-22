import { describe, expect, it } from 'vitest';
import type { BundleResult } from '@ccb/node-core/headlessBundler';
import { decideCopy } from '../src/host/copyDecision';

function bundle(overrides: Partial<BundleResult> = {}): BundleResult {
  return {
    ok: true,
    markdown: '# Code Context\n',
    fileCount: 2,
    totalDocBytes: 128,
    estimatedTokens: 32,
    customRoot: '',
    warnings: [],
    copyBlockers: [],
    errors: [],
    redactedMatchCount: 0,
    ...overrides,
  };
}

describe('decideCopy', () => {
  it('stops when no workspace is open or nothing is selected', () => {
    expect(decideCopy({ hasWorkspace: false, fileCount: 0 }).kind).toBe(
      'no-workspace',
    );
    expect(decideCopy({ hasWorkspace: true, fileCount: 0 }).kind).toBe('empty');
    expect(decideCopy({ hasWorkspace: true, fileCount: 3 }).message).toContain(
      'No files are selected',
    );
  });

  it('blocks on the first hard error and copies a clean bundle', () => {
    const blocked = decideCopy({
      hasWorkspace: true,
      fileCount: 1,
      bundle: bundle({
        ok: false,
        markdown: undefined,
        copyBlockers: ['Fix the line range on src/app.ts.'],
      }),
    });
    expect(blocked).toMatchObject({
      kind: 'blocked',
      message: 'Cannot copy: Fix the line range on src/app.ts.',
    });

    const copied = decideCopy({
      hasWorkspace: true,
      fileCount: 2,
      bundle: bundle(),
    });
    expect(copied.kind).toBe('copied');
    if (copied.kind === 'copied') {
      expect(copied.markdown).toContain('# Code Context');
      expect(copied.fileCount).toBe(2);
    }
  });
});
