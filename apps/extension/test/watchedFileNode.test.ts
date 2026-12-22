import { describe, expect, it } from 'vitest';
import { createGitignoreEngine } from '@ccb/core/workspaceScanner';
import type { WorkspaceNode } from '@ccb/core/workspaceScanner';
import { createWatchedFileNode } from '../src/panel/watchedFileNode';

describe('createWatchedFileNode', () => {
  it('marks gitignored creates as ignored and leaves a tracked build script visible', () => {
    const gitignore = createGitignoreEngine({
      '': '*.log\n',
    });
    const tree: WorkspaceNode = {
      name: '',
      workspaceRelPath: '',
      kind: 'directory',
      ignored: false,
      children: [
        {
          name: 'build',
          workspaceRelPath: 'build',
          kind: 'directory',
          ignored: false,
          children: [],
        },
        {
          name: 'nested',
          workspaceRelPath: 'nested',
          kind: 'directory',
          ignored: true,
          children: [],
        },
      ],
    };
    expect(createWatchedFileNode(tree, 'debug.log', gitignore).ignored).toBe(
      true,
    );
    expect(
      createWatchedFileNode(tree, 'nested/secret.ts', gitignore).ignored,
    ).toBe(true);
    expect(
      createWatchedFileNode(tree, 'build/deploy.sh', gitignore).ignored,
    ).toBe(false);
  });
});
