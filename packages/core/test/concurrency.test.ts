import { describe, expect, it } from 'vitest';
import { mapConcurrent } from '../src/concurrency';

describe('mapConcurrent', () => {
  it('preserves result order when a later item finishes first', async () => {
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const finished: number[] = [];
    const results = await mapConcurrent(
      ['slow', 'fast'],
      2,
      async (item, index) => {
        if (index === 0) {
          await slow;
        } else {
          releaseSlow();
        }
        finished.push(index);
        return item;
      },
    );
    expect(finished).toEqual([1, 0]);
    expect(results).toEqual(['slow', 'fast']);
  });

  it('returns an empty array without calling the worker', async () => {
    const results = await mapConcurrent([], 8, async () => {
      throw new Error('should not run');
    });
    expect(results).toEqual([]);
  });
});
