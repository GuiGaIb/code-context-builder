import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EGRESS_LOG_FILE,
  EGRESS_LOG_MAX_BYTES,
  EGRESS_LOG_ROTATED_FILE,
  appendEgressRecord,
  egressContentSha256,
} from '../src/egressLog';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('appendEgressRecord', () => {
  it('writes a SHA-256 JSONL entry and leaves the bundle text out of storage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ccb-egress-'));
    directories.push(directory);
    const content = 'bundle body that must stay out of the log';
    const entry = await appendEgressRecord(directory, {
      workspace: 'demo',
      action: 'clipboard',
      format: 'markdown',
      files: 2,
      bytes: 48,
      estimatedTokens: 12,
      content,
      redactedMatchCount: 1,
      timestamp: '2026-12-06T08:00:00.000Z',
    });
    const raw = await readFile(join(directory, EGRESS_LOG_FILE), 'utf8');
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(parsed).toEqual(entry);
    expect(entry.sha256).toBe(
      createHash('sha256').update(content, 'utf8').digest('hex'),
    );
    expect(entry.sha256).toBe(egressContentSha256(content));
    expect(raw).not.toContain(content);
    expect(raw).not.toContain('server.url');
    expect(EGRESS_LOG_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it('rotates the active log once the next line would pass the size cap', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ccb-egress-'));
    directories.push(directory);
    await appendEgressRecord(
      directory,
      {
        workspace: 'demo',
        action: 'mcp-preset',
        format: 'xml',
        files: 1,
        bytes: 10,
        estimatedTokens: 3,
        content: 'first',
        redactedMatchCount: 0,
        timestamp: '2026-12-06T08:00:00.000Z',
      },
      { maxBytes: 80 },
    );
    await appendEgressRecord(
      directory,
      {
        workspace: 'demo',
        action: 'snapshot',
        format: 'markdown',
        files: 1,
        bytes: 11,
        estimatedTokens: 4,
        content: 'second',
        redactedMatchCount: 2,
        timestamp: '2026-12-06T08:01:00.000Z',
      },
      { maxBytes: 80 },
    );
    const active = await readFile(join(directory, EGRESS_LOG_FILE), 'utf8');
    const rotated = await readFile(
      join(directory, EGRESS_LOG_ROTATED_FILE),
      'utf8',
    );
    expect(JSON.parse(active.trim()).sha256).toBe(
      egressContentSha256('second'),
    );
    expect(JSON.parse(rotated.trim()).sha256).toBe(
      egressContentSha256('first'),
    );
    expect(active).not.toContain('second');
    expect(rotated).not.toContain('first');
  });

  it('keeps concurrent writes valid across a rotation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ccb-egress-'));
    directories.push(directory);
    const sample = await appendEgressRecord(directory, egressInput(0), {
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    const lineBytes = Buffer.byteLength(`${JSON.stringify(sample)}\n`, 'utf8');
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    const maxBytes = lineBytes * 10;
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        appendEgressRecord(directory, egressInput(index), { maxBytes }),
      ),
    );
    const active = await readFile(join(directory, EGRESS_LOG_FILE), 'utf8');
    const rotated = await readFile(
      join(directory, EGRESS_LOG_ROTATED_FILE),
      'utf8',
    );
    const lines = `${rotated}${active}`
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toHaveLength(20);
    const stamps = lines.map((line) => {
      const parsed = JSON.parse(line) as {
        timestamp: string;
        redactedMatchCount: number;
      };
      expect(parsed.timestamp.startsWith('2026-12-15T00:00:')).toBe(true);
      return parsed.redactedMatchCount;
    });
    expect(stamps.sort((left, right) => left - right)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 100),
    );
  });
});

function egressInput(index: number) {
  return {
    workspace: 'demo',
    action: 'clipboard' as const,
    format: 'markdown',
    files: 1,
    bytes: 10,
    estimatedTokens: 3,
    content: `body-${String(index).padStart(2, '0')}`,
    redactedMatchCount: index + 100,
    timestamp: `2026-12-15T00:00:${String(index).padStart(2, '0')}.000Z`,
  };
}
