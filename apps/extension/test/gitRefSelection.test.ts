import { describe, expect, it } from 'vitest';
import {
  deepestRootFirst,
  gitRefChoices,
  mergeChangedPaths,
  readFirstRepositoryBlob,
  shallowestRootFirst,
} from '../src/host/gitRefSelection';

describe('git ref selection', () => {
  it('lists uncommitted and HEAD~1 before priority branches and then the rest', () => {
    const choices = gitRefChoices([
      'feature',
      'origin/main',
      'develop',
      'main',
      'main',
      ' ',
    ]);
    expect(choices.map((choice) => choice.label)).toEqual([
      'Working Tree & Staged (Uncommitted)',
      'HEAD~1 (Last Commit)',
      'main',
      'origin/main',
      'develop',
      'feature',
    ]);
    expect(choices[0]?.ref).toBeUndefined();
    expect(choices[1]?.ref).toBe('HEAD~1');
    expect(choices[2]?.description).toBe('Branch');
    expect(choices[4]?.description).toBe('Branch');
    expect(choices[5]?.description).toBeUndefined();
  });

  it('keeps the first copy of each changed path', () => {
    expect(
      mergeChangedPaths([['b.ts', 'a.ts'], ['a.ts', ''], ['c.ts']]),
    ).toEqual(['b.ts', 'a.ts', 'c.ts']);
  });

  it('tries the deepest repository first and continues after a failed show', async () => {
    const calls: string[] = [];
    const repos = [
      { root: '/ws', blob: 'outer' },
      { root: '/ws/packages/app', blob: 'inner' },
    ];
    const text = await readFirstRepositoryBlob(
      repos,
      (repo) => repo.root,
      async (repo) => {
        calls.push(repo.root);
        if (repo.root.endsWith('/app')) {
          throw new Error('missing blob');
        }
        return repo.blob;
      },
    );
    expect(
      deepestRootFirst(repos, (repo) => repo.root).map((repo) => repo.root),
    ).toEqual(['/ws/packages/app', '/ws']);
    expect(calls).toEqual(['/ws/packages/app', '/ws']);
    expect(text).toBe('outer');

    const owned = await readFirstRepositoryBlob(
      repos,
      (repo) => repo.root,
      async (repo) =>
        repo.root.endsWith('/app') ? 'inner-blob' : 'outer-blob',
    );
    expect(owned).toBe('inner-blob');

    const skipped = await readFirstRepositoryBlob(
      repos,
      (repo) => repo.root,
      async (repo) => (repo.root === '/ws' ? 'workspace' : undefined),
    );
    expect(skipped).toBe('workspace');
  });

  it('orders the workspace root ahead of an enclosing parent and nested repositories', () => {
    const repos = [
      { root: '/ws/packages/app/submodules/lib' },
      { root: '/ws' },
      { root: '/ws/packages/app' },
    ];
    expect(
      shallowestRootFirst(repos, (repo) => repo.root, '/ws/packages/app').map(
        (repo) => repo.root,
      ),
    ).toEqual(['/ws/packages/app', '/ws', '/ws/packages/app/submodules/lib']);
  });
});
