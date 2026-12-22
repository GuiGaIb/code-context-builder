export interface CompiledScrubber {
  readonly ruleCount: number;
  scrubText(input: string): { text: string; matchCount: number };
  scrubPath(displayPath: string): string;
}

interface ScrubRule {
  needle: string;
  replacement: string;
  pathReplacement: string;
}

/** Original empty and `.` segments must survive replacement, then be restored. */
const PRESERVED_EMPTY = '\uE000';
const PRESERVED_DOT = '\uE001';

export function compileScrubber(
  replacements: Readonly<Record<string, string>> | undefined,
): CompiledScrubber | undefined {
  if (!replacements) {
    return undefined;
  }
  const entries = Object.entries(replacements)
    .map(([needle, replacement]) => [needle.trim(), replacement] as const)
    .filter(
      ([needle, replacement]) => needle.length >= 2 && needle !== replacement,
    )
    .sort((a, b) => b[0].length - a[0].length);

  if (entries.length === 0) {
    return undefined;
  }

  const deduped = new Map<string, ScrubRule>();
  for (const [needle, replacement] of entries) {
    const key = needle.toLowerCase();
    if (!deduped.has(key)) {
      deduped.set(key, {
        needle,
        replacement,
        pathReplacement: pathReplacementFor(needle, replacement),
      });
    }
  }
  const ordered = [...deduped.values()];
  const escaped = ordered.map((entry) => escapeRegExp(entry.needle));
  const pattern = new RegExp(escaped.join('|'), 'gi');

  const scrubText = (input: string): { text: string; matchCount: number } => {
    if (input.length === 0) {
      return { text: input, matchCount: 0 };
    }
    let matchCount = 0;
    const text = input.replace(pattern, (matched) => {
      const rule = deduped.get(matched.toLowerCase());
      if (!rule) {
        return matched;
      }
      matchCount += 1;
      return applyCaseProfile(matched, rule.needle, rule.replacement);
    });
    return { text, matchCount };
  };

  const scrubPath = (displayPath: string): string => {
    if (displayPath.length === 0) {
      return displayPath;
    }
    const protectedPath = displayPath
      .split('/')
      .map((segment) =>
        segment === ''
          ? PRESERVED_EMPTY
          : segment === '.'
            ? PRESERVED_DOT
            : segment,
      )
      .join('/');
    const replaced = protectedPath.replace(pattern, (matched) => {
      const rule = deduped.get(matched.toLowerCase());
      if (!rule) {
        return matched;
      }
      return applyCaseProfile(matched, rule.needle, rule.pathReplacement);
    });
    return replaced
      .split('/')
      .map((segment) => {
        if (segment === PRESERVED_EMPTY) {
          return '';
        }
        if (segment === PRESERVED_DOT) {
          return '.';
        }
        if (segment === '' || /^\.+$/.test(segment)) {
          return '_';
        }
        return segment;
      })
      .join('/');
  };

  return {
    ruleCount: ordered.length,
    scrubText,
    scrubPath,
  };
}

/** Single-segment needles cannot inject slashes. Multi-segment needles keep a sanitized path. */
function pathReplacementFor(needle: string, replacement: string): string {
  if (!needle.includes('/')) {
    return replacement.replace(/[\\/]+/g, '-');
  }
  return replacement
    .split('/')
    .map((segment) => {
      const sanitized = segment.replace(/\\+/g, '-');
      return sanitized === '' || /^\.+$/.test(sanitized) ? '_' : sanitized;
    })
    .join('/');
}

/** Apply an active scrubber to a title, preset name, or export filename stem. */
export function scrubLabel(
  scrubber: CompiledScrubber | undefined,
  value: string,
): string {
  if (scrubber === undefined) {
    return value;
  }
  return scrubber.scrubText(value).text;
}

export function normalizeScrubReplacements(
  value: unknown,
): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function effectiveScrubReplacements(
  override: Readonly<Record<string, string>> | undefined,
  fallback: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (override !== undefined) {
    return Object.keys(override).length > 0 ? { ...override } : undefined;
  }
  if (fallback !== undefined && Object.keys(fallback).length > 0) {
    return { ...fallback };
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyCaseProfile(
  matched: string,
  needle: string,
  replacement: string,
): string {
  if (matched === needle) {
    return replacement;
  }
  if (/^[A-Z0-9_-]+$/.test(matched) && /[A-Z]/.test(matched)) {
    return replacement.toUpperCase();
  }
  if (
    /^[a-z0-9_-]+$/.test(matched) &&
    /[a-z]/.test(matched) &&
    /^[A-Za-z]+$/.test(needle)
  ) {
    return replacement.toLowerCase();
  }
  if (
    matched.length > 0 &&
    matched[0] === matched[0]!.toUpperCase() &&
    matched.slice(1) === matched.slice(1).toLowerCase() &&
    replacement.length > 0
  ) {
    return replacement[0]!.toUpperCase() + replacement.slice(1);
  }
  return replacement;
}
