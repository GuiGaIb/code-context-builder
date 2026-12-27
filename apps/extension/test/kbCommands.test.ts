import { describe, expect, it } from 'vitest';
import { resolveKbDirForArtifactPath } from '@ccb/core/knowledgeBase';

describe('resolveKbDirForArtifactPath', () => {
  it('resolves custom-glob KB artifacts, including nested src/kb target paths', () => {
    expect(
      resolveKbDirForArtifactPath('docs/kb/auth/src/service.ts.kb.md', [
        'docs/kb/auth',
      ]),
    ).toBe('docs/kb/auth');
    expect(
      resolveKbDirForArtifactPath('docs/kb/auth/src/kb/helper.ts.kb.md', [
        'docs/kb/auth',
        '.ccb/kb/default',
      ]),
    ).toBe('docs/kb/auth');
  });
});
