import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  commands: {
    executeCommand: async () => [],
  },
  Position: class Position {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
}));

import {
  createMemoryWorkspaceFs,
  scanWorkspace,
} from '@ccb/core/workspaceScanner';
import {
  findRelatedFiles,
  invalidateRelatedFilesCache,
} from '../src/host/relatedFiles';
import type { VscodeWorkspaceAccess } from '../src/host/vscodeWorkspaceFs';
import type * as vscode from 'vscode';

const FILES = {
  'api/secrets/prod.pem': 'PRIVATE KEY\n',
  'api/src/app.ts': 'export const app = 1;\n',
  'api/src/other.ts': "import { app } from './app';\n",
  'api/secrets/keys.ts': "import { app } from '../src/app';\n",
} as const;

const folder = {
  name: 'api',
  index: 0,
  uri: { toString: () => 'file:///api' },
} as vscode.WorkspaceFolder;

function innerRelPath(path: string): string | undefined {
  const slash = path.indexOf('/');
  return slash === -1 ? undefined : path.slice(slash + 1);
}

function trackingAccess(files: Readonly<Record<string, string>>): {
  access: VscodeWorkspaceAccess;
  reads: string[];
} {
  const reads: string[] = [];
  const encoder = new TextEncoder();
  const access = {
    innerRelPath,
    async fileSize(path: string): Promise<number> {
      reads.push(`size:${path}`);
      const text = files[path];
      if (text === undefined) {
        throw new Error(`missing ${path}`);
      }
      return encoder.encode(text).byteLength;
    },
    async readFileSample(path: string, maxBytes: number): Promise<Uint8Array> {
      reads.push(`sample:${path}`);
      return encoder.encode(files[path] ?? '').subarray(0, maxBytes);
    },
    async readFileBytes(path: string): Promise<Uint8Array> {
      reads.push(`bytes:${path}`);
      return encoder.encode(files[path] ?? '');
    },
    async readText(path: string): Promise<string> {
      reads.push(`text:${path}`);
      return files[path] ?? '';
    },
    async readDirectory(): Promise<readonly { name: string; kind: 'file' }[]> {
      return [];
    },
    async readOutline(): Promise<undefined> {
      return undefined;
    },
    async showAtRef(): Promise<{ available: false; text: '' }> {
      return { available: false, text: '' };
    },
    toUri(path: string): vscode.Uri {
      return { toString: () => path } as vscode.Uri;
    },
  } as VscodeWorkspaceAccess;
  return { access, reads };
}

describe('findRelatedFiles composite sensitive paths', () => {
  beforeEach(() => {
    invalidateRelatedFilesCache('composite-sensitive-pem');
    invalidateRelatedFilesCache('composite-sensitive-index');
  });

  it('does not read a root-anchored sensitive file addressed by an alias', async () => {
    const tree = await scanWorkspace(createMemoryWorkspaceFs(FILES));
    const { access, reads } = trackingAccess(FILES);
    const related = await findRelatedFiles(
      folder,
      tree,
      access,
      'api/secrets/prod.pem',
      {
        sensitiveFiles: { 'secrets/*.pem': 'Private key omitted.' },
        cacheKey: 'composite-sensitive-pem',
        uriToRelPath: () => undefined,
      },
    );
    expect(related).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('does not reverse-index a sensitive source under an alias', async () => {
    const tree = await scanWorkspace(createMemoryWorkspaceFs(FILES));
    const { access, reads } = trackingAccess(FILES);
    await findRelatedFiles(folder, tree, access, 'api/src/app.ts', {
      sensitiveFiles: { 'secrets/*.ts': 'Secret source omitted.' },
      cacheKey: 'composite-sensitive-index',
      uriToRelPath: () => undefined,
    });
    expect(
      reads.some(
        (read) =>
          read.endsWith('api/secrets/keys.ts') ||
          read.endsWith('api/secrets/prod.pem'),
      ),
    ).toBe(false);
    expect(reads.some((read) => read.endsWith('api/src/other.ts'))).toBe(true);
  });
});
