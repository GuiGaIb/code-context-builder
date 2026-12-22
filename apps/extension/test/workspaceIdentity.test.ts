import { describe, expect, it, vi } from 'vitest';
import {
  areSameWorkspaceUriParts,
  normalizeWorkspaceUriPath,
  workspaceUriKey,
} from '@ccb/core/paths';

vi.mock('vscode', () => ({
  FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
  Uri: {
    joinPath: (
      base: { scheme: string; authority: string; path: string },
      ...segments: string[]
    ) => ({
      scheme: base.scheme,
      authority: base.authority,
      path: `${base.path.replace(/\/+$/, '')}/${segments.join('/')}`,
    }),
  },
  workspace: {
    fs: {},
  },
}));

import {
  areSameWorkspaceFolders,
  workspaceFolderKey,
} from '../src/host/vscodeWorkspaceFs';

describe('workspace URI identity', () => {
  it('normalizes Windows drive-letter casing, encoded colons, and trailing slashes', () => {
    expect(normalizeWorkspaceUriPath('/C:/repo/')).toBe('/c:/repo');
    expect(normalizeWorkspaceUriPath('/c%3A/repo')).toBe('/c:/repo');
    expect(
      workspaceUriKey({
        scheme: 'FILE',
        authority: '',
        path: '/C:/Users/Dev/repo/',
      }),
    ).toBe('file:///c:/Users/Dev/repo');
  });

  it('treats mixed-case Windows drive URIs as the same workspace folder', () => {
    const upper = { scheme: 'file', authority: '', path: '/C:/repo' };
    const lowerEncoded = { scheme: 'file', authority: '', path: '/c%3A/repo/' };
    const other = { scheme: 'file', authority: '', path: '/D:/repo' };

    expect(areSameWorkspaceUriParts(upper, lowerEncoded)).toBe(true);
    expect(areSameWorkspaceUriParts(upper, other)).toBe(false);

    expect(areSameWorkspaceFolders(upper as never, lowerEncoded as never)).toBe(
      true,
    );
    expect(areSameWorkspaceFolders(upper as never, other as never)).toBe(false);
    expect(workspaceFolderKey(upper as never)).toBe(
      workspaceFolderKey(lowerEncoded as never),
    );
  });
});
