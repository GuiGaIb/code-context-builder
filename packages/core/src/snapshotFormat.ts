import { DEFAULT_SNAPSHOTS_DIRECTORY } from './config';
import { toWorkspaceRelative } from './paths';
import type { OutputFormat } from './types';
import { escapeXml } from './xmlRenderer';
import { presetSlug } from './yamlPreset';

export interface SnapshotMetadata {
  preset?: string;
  title?: string;
  gitRef?: string;
  gitSha?: string;
  createdAt: string;
}

export function formatSnapshotDate(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function standaloneSnapshotRelPath(
  snapshotsDir: string,
  nameOrTitle: string,
  format: OutputFormat,
  date: Date = new Date(),
): string {
  const dir = cleanDir(snapshotsDir);
  const ext = format === 'xml' ? 'xml' : 'md';
  const stamp = formatSnapshotDate(date);
  const slug = presetSlug(nameOrTitle);
  return `${dir}/${stamp}-${slug}.${ext}`;
}

export function splitSnapshotFolderRelPath(
  snapshotsDir: string,
  nameOrTitle: string,
  date: Date = new Date(),
): string {
  const dir = cleanDir(snapshotsDir);
  const stamp = formatSnapshotDate(date);
  const slug = presetSlug(nameOrTitle);
  return `${dir}/${stamp}-${slug}`;
}

/**
 * First free standalone path for this calendar day.
 * The unsuffixed path is kept when it is free; later snapshots use `-2`, `-3`, and so on.
 */
export async function uniqueStandaloneSnapshotRelPath(
  snapshotsDir: string,
  nameOrTitle: string,
  format: OutputFormat,
  date: Date,
  exists: (relPath: string) => Promise<boolean>,
): Promise<string> {
  const base = standaloneSnapshotRelPath(
    snapshotsDir,
    nameOrTitle,
    format,
    date,
  );
  return firstFreePath(base, exists, (candidate, suffix) => {
    const dot = candidate.lastIndexOf('.');
    return `${candidate.slice(0, dot)}-${suffix}${candidate.slice(dot)}`;
  });
}

/**
 * First free split-snapshot folder for this calendar day.
 * Occupied folders are left untouched so a later crystallize cannot orphan part files.
 */
export async function uniqueSplitSnapshotFolderRelPath(
  snapshotsDir: string,
  nameOrTitle: string,
  date: Date,
  exists: (relPath: string) => Promise<boolean>,
): Promise<string> {
  const base = splitSnapshotFolderRelPath(snapshotsDir, nameOrTitle, date);
  return firstFreePath(
    base,
    exists,
    (candidate, suffix) => `${candidate}-${suffix}`,
  );
}

async function firstFreePath(
  base: string,
  exists: (relPath: string) => Promise<boolean>,
  withSuffix: (base: string, suffix: number) => string,
): Promise<string> {
  if (!(await exists(base))) {
    return base;
  }
  for (let suffix = 2; suffix <= 10_000; suffix += 1) {
    const candidate = withSuffix(base, suffix);
    if (!(await exists(candidate))) {
      return candidate;
    }
  }
  throw new Error(`Could not allocate a unique snapshot path for "${base}".`);
}

export function formatPartSuffix(partIndex: number, partId: string): string {
  const slug = presetSlug(partId);
  const remainder = slug.replace(/^part-\d+-?/, '').replace(/^-+|-+$/g, '');
  return remainder === ''
    ? `part-${partIndex}`
    : `part-${partIndex}-${remainder}`;
}

export function splitSnapshotIndexFileName(format: OutputFormat): string {
  const ext = format === 'xml' ? 'xml' : 'md';
  return `part-0-index.${ext}`;
}

export function batchExportIndexFileName(
  parentTitle: string,
  format: OutputFormat,
): string {
  const ext = format === 'xml' ? 'xml' : 'md';
  return `${presetSlug(parentTitle)}-part-0-index.${ext}`;
}

export function splitSnapshotPartFileName(
  partIndex: number,
  partId: string,
  format: OutputFormat,
): string {
  const ext = format === 'xml' ? 'xml' : 'md';
  return `${formatPartSuffix(partIndex, partId)}.${ext}`;
}

export function batchExportPartFileName(
  parentTitle: string,
  partIndex: number,
  partId: string,
  format: OutputFormat,
): string {
  const ext = format === 'xml' ? 'xml' : 'md';
  return `${presetSlug(parentTitle)}-${formatPartSuffix(partIndex, partId)}.${ext}`;
}

export function stampSnapshotContent(
  rendered: string,
  format: OutputFormat,
  meta: SnapshotMetadata,
): string {
  if (format === 'xml') {
    return stampXmlSnapshot(rendered, meta);
  }
  return stampMarkdownSnapshot(rendered, meta);
}

function stampMarkdownSnapshot(
  rendered: string,
  meta: SnapshotMetadata,
): string {
  const attrs: string[] = [];
  const label = meta.preset?.trim() || meta.title?.trim();
  if (label) {
    attrs.push(`preset="${escapeCommentAttr(label)}"`);
  }
  if (meta.gitRef) {
    attrs.push(`git_ref="${escapeCommentAttr(meta.gitRef)}"`);
  }
  if (meta.gitSha) {
    attrs.push(`git_sha="${escapeCommentAttr(meta.gitSha)}"`);
  }
  attrs.push(`created_at="${escapeCommentAttr(meta.createdAt)}"`);
  return `<!-- code-context-snapshot: ${attrs.join(' ')} -->\n${rendered}`;
}

function stampXmlSnapshot(rendered: string, meta: SnapshotMetadata): string {
  const attrs: string[] = [];
  const label = meta.preset?.trim() || meta.title?.trim();
  if (label) {
    attrs.push(`snapshot_preset="${escapeXml(label)}"`);
  }
  if (meta.gitRef) {
    attrs.push(`snapshot_ref="${escapeXml(meta.gitRef)}"`);
  }
  if (meta.gitSha) {
    attrs.push(`snapshot_sha="${escapeXml(meta.gitSha)}"`);
  }
  attrs.push(`created_at="${escapeXml(meta.createdAt)}"`);
  const attrString = attrs.join(' ');
  const replaced = rendered.replace(
    /^<(context(?:_index)?)\b([^>]*)>/,
    `<$1$2 ${attrString}>`,
  );
  if (replaced !== rendered) {
    return replaced;
  }
  return `<!-- code-context-snapshot: ${attrString} -->\n${rendered}`;
}

function cleanDir(raw: string): string {
  const rel = toWorkspaceRelative(raw);
  return rel !== undefined && rel !== '' ? rel : DEFAULT_SNAPSHOTS_DIRECTORY;
}

function escapeCommentAttr(value: string): string {
  return value
    .replace(/--/g, '- -')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}
