interface CacheEntry<V> {
  value: V;
  chars: number;
}

export interface BoundedCache<V> {
  get(key: string): V | undefined;
  /** Drops the entry when `chars` exceeds the per-entry cap. A replacement removes the previous weight. */
  set(key: string, value: V, chars: number): void;
  delete(key: string): void;
  clear(): void;
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_CHARS = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_CHARS = 512 * 1024;

/**
 * Least-recently-used map bounded by entry count and total characters.
 * `get` counts as a use, so a hit is the last entry evicted.
 */
export function createBoundedCache<V>(options?: {
  maxEntries?: number;
  maxChars?: number;
  maxEntryChars?: number;
}): BoundedCache<V> {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxEntryChars = options?.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS;
  const map = new Map<string, CacheEntry<V>>();
  let totalChars = 0;

  const drop = (key: string): void => {
    const existing = map.get(key);
    if (existing === undefined) {
      return;
    }
    map.delete(key);
    totalChars -= existing.chars;
  };

  const evict = (): void => {
    while (map.size > maxEntries || totalChars > maxChars) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      drop(oldest);
    }
  };

  return {
    get(key: string): V | undefined {
      const hit = map.get(key);
      if (hit === undefined) {
        return undefined;
      }
      map.delete(key);
      map.set(key, hit);
      return hit.value;
    },
    set(key: string, value: V, chars: number): void {
      drop(key);
      if (chars > maxEntryChars) {
        return;
      }
      map.set(key, { value, chars });
      totalChars += chars;
      evict();
    },
    delete: drop,
    clear(): void {
      map.clear();
      totalChars = 0;
    },
  };
}
