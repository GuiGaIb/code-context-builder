import { describe, expect, it } from 'vitest';
import { isNoisyWatchPath } from '../src/panel/noisyWatchPath';

describe('isNoisyWatchPath', () => {
  it('recognizes Nx, TypeScript, and Turborepo cache paths', () => {
    expect(isNoisyWatchPath('.nx/cache/run.json')).toBe(true);
    expect(isNoisyWatchPath('apps/web/out-tsc/index.d.ts')).toBe(true);
    expect(isNoisyWatchPath('.turbo/daemon.log')).toBe(true);
  });

  it('returns false for normal source paths', () => {
    expect(isNoisyWatchPath('packages/core/src/nxHelper.ts')).toBe(false);
    expect(isNoisyWatchPath('apps/web/src/index.ts')).toBe(false);
  });
});
