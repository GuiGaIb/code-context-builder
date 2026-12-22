import { describe, expect, it } from 'vitest';
import {
  formatByteSize,
  formatStatusTokenEstimate,
  suggestMarkdownFileName,
  suggestOutputFileName,
} from '../src/format';

describe('suggestOutputFileName', () => {
  it('keeps the Markdown save names', () => {
    expect(suggestMarkdownFileName('Auth Flow')).toBe('auth-flow.md');
    expect(suggestMarkdownFileName('code-context.md')).toBe('code-context.md');
    expect(suggestMarkdownFileName('Notes.MARKDOWN')).toBe('notes.markdown');
    expect(suggestMarkdownFileName('../secret.md')).toBe('secret.md');
    expect(suggestMarkdownFileName('')).toBe('code-context.md');
    expect(suggestMarkdownFileName('...')).toBe('code-context.md');
  });

  it('uses an xml extension for XML output', () => {
    expect(suggestOutputFileName('Auth Flow', 'xml')).toBe('auth-flow.xml');
    expect(suggestOutputFileName('code-context.md', 'xml')).toBe(
      'code-context.xml',
    );
    expect(suggestOutputFileName('Notes.XML', 'xml')).toBe('notes.xml');
    expect(suggestOutputFileName('', 'xml')).toBe('code-context.xml');
    expect(suggestOutputFileName('Auth Flow', 'markdown')).toBe('auth-flow.md');
  });
});

describe('format helpers', () => {
  it('formats bytes and compact token estimates', () => {
    expect(formatByteSize(12)).toBe('12 B');
    expect(formatByteSize(1536)).toBe('1.5 KB');
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatStatusTokenEstimate(842)).toBe('~842');
    expect(formatStatusTokenEstimate(14200)).toBe('~14.2k');
    expect(formatStatusTokenEstimate(2_500_000)).toBe('~2.5m');
  });
});
