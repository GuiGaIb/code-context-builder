import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const EGRESS_LOG_FILE = 'egress-audit.jsonl';
export const EGRESS_LOG_ROTATED_FILE = 'egress-audit.1.jsonl';
/** Rotate the active log once the next line would pass this size. */
export const EGRESS_LOG_MAX_BYTES = 5 * 1024 * 1024;

export type EgressAction =
  | 'clipboard'
  | 'save'
  | 'batch-export'
  | 'snapshot'
  | 'mcp-active'
  | 'mcp-bundle'
  | 'mcp-preset';

/** Facts written to the audit log. `content` is hashed and never stored. */
export interface EgressRecordInput {
  workspace: string;
  action: EgressAction;
  format: string;
  files: number;
  bytes: number;
  estimatedTokens: number;
  content: string;
  redactedMatchCount: number;
  timestamp?: string;
}

export interface EgressLogEntry {
  timestamp: string;
  workspace: string;
  action: EgressAction;
  format: string;
  files: number;
  bytes: number;
  estimatedTokens: number;
  sha256: string;
  redactedMatchCount: number;
}

export function egressContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Append one JSON line under `directory` (VS Code `storageUri`, never the workspace tree).
 * When the active file would exceed `maxBytes`, it is renamed to `egress-audit.1.jsonl`.
 */
const writeQueues = new Map<string, Promise<void>>();

export async function appendEgressRecord(
  directory: string,
  input: EgressRecordInput,
  options?: { maxBytes?: number },
): Promise<EgressLogEntry> {
  const previous = writeQueues.get(directory) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => appendEgressRecordBody(directory, input, options));
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(directory, settled);
  void settled.then(() => {
    if (writeQueues.get(directory) === settled) {
      writeQueues.delete(directory);
    }
  });
  return run;
}

async function appendEgressRecordBody(
  directory: string,
  input: EgressRecordInput,
  options?: { maxBytes?: number },
): Promise<EgressLogEntry> {
  const maxBytes = options?.maxBytes ?? EGRESS_LOG_MAX_BYTES;
  const entry: EgressLogEntry = {
    timestamp: input.timestamp ?? new Date().toISOString(),
    workspace: input.workspace,
    action: input.action,
    format: input.format,
    files: input.files,
    bytes: input.bytes,
    estimatedTokens: input.estimatedTokens,
    sha256: egressContentSha256(input.content),
    redactedMatchCount: input.redactedMatchCount,
  };
  const line = `${JSON.stringify(entry)}\n`;
  await mkdir(directory, { recursive: true });
  const active = join(directory, EGRESS_LOG_FILE);
  const existing = await fileSize(active);
  if (existing > 0 && existing + Buffer.byteLength(line, 'utf8') > maxBytes) {
    const rotated = join(directory, EGRESS_LOG_ROTATED_FILE);
    await rm(rotated, { force: true });
    await rename(active, rotated);
  }
  await appendFile(active, line, 'utf8');
  return entry;
}

/** Read the active log. Missing files return an empty string. */
export async function readEgressLog(directory: string): Promise<string> {
  try {
    return await readFile(join(directory, EGRESS_LOG_FILE), 'utf8');
  } catch {
    return '';
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}
