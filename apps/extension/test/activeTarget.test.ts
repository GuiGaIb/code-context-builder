import { describe, expect, it } from 'vitest';
import {
  selectActiveTargetKey,
  targetKeysWithFiles,
} from '../src/host/activeTarget';

describe('selectActiveTargetKey', () => {
  const counts = new Map<string, number | undefined>([
    ['alpha', 0],
    ['beta', 2],
    ['gamma', undefined],
  ]);
  const fileCount = (key: string): number | undefined => counts.get(key);

  it('stays on the open panel, including a panel with no selected files', () => {
    expect(
      selectActiveTargetKey({
        folderKeys: ['alpha', 'beta'],
        panelKey: 'alpha',
        fileCount,
      }),
    ).toBe('alpha');
    expect(
      selectActiveTargetKey({
        folderKeys: ['alpha', 'beta'],
        panelKey: 'gamma',
        fileCount,
      }),
    ).toBeUndefined();
  });

  it('uses the only folder, then the only folder that has files', () => {
    expect(selectActiveTargetKey({ folderKeys: ['alpha'], fileCount })).toBe(
      'alpha',
    );
    expect(
      selectActiveTargetKey({
        folderKeys: ['alpha', 'beta', 'gamma'],
        fileCount,
      }),
    ).toBe('beta');
    expect(
      selectActiveTargetKey({ folderKeys: ['alpha', 'gamma'], fileCount }),
    ).toBeUndefined();
    expect(targetKeysWithFiles(['alpha', 'beta', 'gamma'], fileCount)).toEqual([
      'beta',
    ]);
  });
});
