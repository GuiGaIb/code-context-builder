import { fileBasename } from './paths';
import type { OutputFormat } from './types';

const KB = 1024;
const MB = 1024 * 1024;

/** Kibibyte display shared by the webview and the clipboard toast. */
export function formatByteSize(bytes: number): string {
  if (bytes < KB) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < MB) {
    return `${(bytes / KB).toFixed(1)} KB`;
  }
  return `${(bytes / MB).toFixed(1)} MB`;
}

export function formatTokenEstimate(tokens: number): string {
  return Math.round(tokens).toLocaleString('en-US');
}

/** Compact status-bar estimate. `14200` becomes `~14.2k`. */
export function formatStatusTokenEstimate(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value < 1000) {
    return `~${value.toLocaleString('en-US')}`;
  }
  const scale = value < 1_000_000 ? 1000 : 1_000_000;
  const suffix = value < 1_000_000 ? 'k' : 'm';
  const scaled = value / scale;
  const digits = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1);
  const trimmed = digits.endsWith('.0') ? digits.slice(0, -2) : digits;
  return `~${trimmed}${suffix}`;
}

export const TOKEN_ESTIMATE_TOOLTIP =
  'Syntax-aware token estimate (models code identifiers, operators, indentation, and prose).';

/**
 * A single Markdown file name for the save dialog.
 * The title is slugified. An empty or unsafe name becomes `code-context.md`.
 */
export function suggestMarkdownFileName(suggestedName: string): string {
  return suggestOutputFileName(suggestedName, 'markdown');
}

/**
 * Save-dialog file name for the active output format.
 * Markdown keeps `.md` or `.markdown`. XML always uses `.xml`.
 */
export function suggestOutputFileName(
  suggestedName: string,
  format: OutputFormat,
): string {
  const base = fileBasename(suggestedName).trim();
  const match = /^(.*?)(\.(?:md|markdown|xml))?$/i.exec(base);
  const stem = (match?.[1] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (format === 'xml') {
    return stem === '' ? 'code-context.xml' : `${stem}.xml`;
  }
  if (stem === '') {
    return 'code-context.md';
  }
  const extension = match?.[2]?.toLowerCase();
  return `${stem}${extension === '.markdown' ? '.markdown' : '.md'}`;
}
