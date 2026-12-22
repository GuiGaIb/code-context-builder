import { describe, expect, it } from 'vitest';
import { createBoundedCache } from '../src/boundedCache';

describe('createBoundedCache', () => {
  it('evicts the least recently used entry past the count and character caps', () => {
    const cache = createBoundedCache<string>({
      maxEntries: 2,
      maxChars: 100,
      maxEntryChars: 50,
    });
    cache.set('a', 'alpha', 5);
    cache.set('b', 'beta', 4);
    expect(cache.get('a')).toBe('alpha');
    cache.set('c', 'gamma', 5);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('alpha');
    expect(cache.get('c')).toBe('gamma');

    cache.set('wide', 'x'.repeat(40), 40);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('wide')).toBe('x'.repeat(40));
  });

  it('does not store an entry over the per-entry cap and forgets a replaced key', () => {
    const cache = createBoundedCache<string>({
      maxEntries: 4,
      maxChars: 100,
      maxEntryChars: 8,
    });
    cache.set('file', 'short', 5);
    cache.set('file', 'x'.repeat(20), 20);
    expect(cache.get('file')).toBeUndefined();
    cache.set('file', 'again', 5);
    cache.delete('file');
    expect(cache.get('file')).toBeUndefined();
    cache.set('kept', 'yes', 3);
    cache.clear();
    expect(cache.get('kept')).toBeUndefined();
  });
});
