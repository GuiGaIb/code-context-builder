interface PartWithPaths {
  filePaths: readonly string[];
}

type ReconciledPart<T> = Omit<T, 'filePaths'> & { filePaths: string[] };

/**
 * Keep the 1:1 split-part assignment: drop unknown paths, drop a path already
 * claimed by an earlier part, then append the remaining valid paths to
 * `fallbackPartIndex`. Part order and other fields are preserved.
 */
export function reconcilePartFilePaths<T extends PartWithPaths>(
  parts: readonly T[],
  validOrderedPaths: readonly string[],
  fallbackPartIndex = 0,
): ReconciledPart<T>[] {
  const valid = new Set(validOrderedPaths);
  const assigned = new Set<string>();
  const next: ReconciledPart<T>[] = parts.map((part) => {
    const filePaths: string[] = [];
    for (const path of part.filePaths) {
      if (!valid.has(path) || assigned.has(path)) {
        continue;
      }
      assigned.add(path);
      filePaths.push(path);
    }
    return { ...part, filePaths };
  });
  if (next.length === 0) {
    return next;
  }
  const index =
    fallbackPartIndex >= 0 && fallbackPartIndex < next.length
      ? fallbackPartIndex
      : 0;
  const target = next[index];
  if (target === undefined) {
    return next;
  }
  const extras: string[] = [];
  for (const path of validOrderedPaths) {
    if (!assigned.has(path)) {
      assigned.add(path);
      extras.push(path);
    }
  }
  if (extras.length > 0) {
    next[index] = { ...target, filePaths: [...target.filePaths, ...extras] };
  }
  return next;
}
