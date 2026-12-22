import picomatch from 'picomatch';
import { normalizeRelativePath } from './paths';

/** Match exact picomatch options used in `src/core/globResolver.ts`. */
const GLOB_OPTIONS = { dot: true, windows: false } as const;

export interface GlobPreviewCandidate {
  /** Display / composite workspace-relative path (e.g. 'src/app.ts' or 'api/secrets/dev.pem'). */
  displayPath: string;
  /** Optional unprefixed inner path in multi-root workspaces (e.g. 'secrets/dev.pem'). */
  innerRelPath?: string;
}

export interface GlobRulePreview {
  pattern: string;
  /** True if picomatch failed to compile the pattern or pattern is empty. */
  invalidPattern?: boolean;
  /** Total workspace paths matched by this pattern in isolation. */
  rawMatchCount: number;
  /** Paths where this pattern wins in first-match-wins insertion order. */
  effectiveMatchCount: number;
  /** True when rawMatchCount > 0 && effectiveMatchCount === 0 because earlier rules claimed every match. */
  shadowedByEarlier: boolean;
  /** Up to `sampleLimit` sample paths won by this pattern (or raw matches when firstMatchWins is false). */
  samplePaths: string[];
}

export function evaluateOrderedGlobMapPreview(
  candidates: readonly (string | GlobPreviewCandidate)[],
  patternsInOrder: readonly string[],
  options?: { sampleLimit?: number; firstMatchWins?: boolean },
): GlobRulePreview[] {
  const sampleLimit = options?.sampleLimit ?? 50;
  const firstMatchWins = options?.firstMatchWins ?? true;

  const normalizedCandidates: GlobPreviewCandidate[] = candidates.map((item) =>
    typeof item === 'string'
      ? { displayPath: normalizeRelativePath(item) }
      : {
          displayPath: normalizeRelativePath(item.displayPath),
          innerRelPath:
            item.innerRelPath !== undefined && item.innerRelPath.length > 0
              ? normalizeRelativePath(item.innerRelPath)
              : undefined,
        },
  );

  // Track which candidate indices have already been claimed by an earlier rule.
  const claimed = new Uint8Array(normalizedCandidates.length);

  return patternsInOrder.map((pattern) => {
    const trimmed = pattern.trim();
    if (!trimmed) {
      return {
        pattern,
        invalidPattern: true,
        rawMatchCount: 0,
        effectiveMatchCount: 0,
        shadowedByEarlier: false,
        samplePaths: [],
      };
    }

    let matcher: (p: string) => boolean;
    try {
      matcher = picomatch(trimmed, GLOB_OPTIONS);
    } catch {
      return {
        pattern,
        invalidPattern: true,
        rawMatchCount: 0,
        effectiveMatchCount: 0,
        shadowedByEarlier: false,
        samplePaths: [],
      };
    }

    let rawMatchCount = 0;
    let effectiveMatchCount = 0;
    const samplePaths: string[] = [];

    for (let idx = 0; idx < normalizedCandidates.length; idx += 1) {
      const cand = normalizedCandidates[idx]!;
      const matches =
        matcher(cand.displayPath) ||
        (cand.innerRelPath !== undefined &&
          cand.innerRelPath.length > 0 &&
          matcher(cand.innerRelPath));
      if (!matches) {
        continue;
      }
      rawMatchCount += 1;
      if (!firstMatchWins || claimed[idx] === 0) {
        if (firstMatchWins) {
          claimed[idx] = 1;
        }
        effectiveMatchCount += 1;
        if (samplePaths.length < sampleLimit) {
          samplePaths.push(cand.displayPath);
        }
      }
    }

    return {
      pattern,
      rawMatchCount,
      effectiveMatchCount,
      shadowedByEarlier:
        firstMatchWins && rawMatchCount > 0 && effectiveMatchCount === 0,
      samplePaths,
    };
  });
}

function hasGlobWildcard(value: string): boolean {
  return /[*?[\]{}()!]/.test(value);
}

/**
 * Preview configured workspace-relative preset directories against discovered
 * workspace directory paths. Matches exact directories or nested subdirectories,
 * or evaluates as a picomatch glob if wildcards are present.
 */
export function evaluateDirectoryPrefixPreview(
  workspaceDirectoryPaths: readonly string[],
  configuredDirs: readonly string[],
  sampleLimit = 50,
): GlobRulePreview[] {
  const normalizedDirs = workspaceDirectoryPaths
    .map((dir) => normalizeRelativePath(dir).replace(/\/+$/, ''))
    .filter((dir) => dir.length > 0);

  return configuredDirs.map((rawEntry) => {
    const trimmed = rawEntry.trim();
    if (!trimmed) {
      return {
        pattern: rawEntry,
        invalidPattern: true,
        rawMatchCount: 0,
        effectiveMatchCount: 0,
        shadowedByEarlier: false,
        samplePaths: [],
      };
    }

    const normalized = normalizeRelativePath(trimmed)
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    if (!normalized) {
      return {
        pattern: rawEntry,
        invalidPattern: true,
        rawMatchCount: 0,
        effectiveMatchCount: 0,
        shadowedByEarlier: false,
        samplePaths: [],
      };
    }

    let matcher: (dir: string) => boolean;
    if (hasGlobWildcard(normalized)) {
      try {
        matcher = picomatch(normalized, GLOB_OPTIONS);
      } catch {
        return {
          pattern: rawEntry,
          invalidPattern: true,
          rawMatchCount: 0,
          effectiveMatchCount: 0,
          shadowedByEarlier: false,
          samplePaths: [],
        };
      }
    } else {
      const prefix = `${normalized}/`;
      matcher = (dir: string) => dir === normalized || dir.startsWith(prefix);
    }

    let matchCount = 0;
    const samplePaths: string[] = [];
    for (const dir of normalizedDirs) {
      if (!matcher(dir)) {
        continue;
      }
      matchCount += 1;
      if (samplePaths.length < sampleLimit) {
        samplePaths.push(dir);
      }
    }

    return {
      pattern: rawEntry,
      rawMatchCount: matchCount,
      effectiveMatchCount: matchCount,
      shadowedByEarlier: false,
      samplePaths,
    };
  });
}
