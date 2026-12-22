import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config';
import {
  matchSensitiveFile,
  resolveLanguage,
  SENSITIVE_FALLBACK_MESSAGE,
} from '../src/globResolver';
import { toDisplayRelPath } from '../src/treeRenderer';

const SENSITIVE_FILES = {
  '**/.env': 'Sensitive environment configuration omitted.',
  '**/.env.*': 'Sensitive environment configuration omitted.',
  '**/*.pem': 'Private key omitted.',
  '**/*.key': '',
};

describe('matchSensitiveFile', () => {
  it('matches workspace-relative paths even when a custom root is in use', () => {
    expect(matchSensitiveFile('apps/api/.env.local', SENSITIVE_FILES)).toBe(
      'Sensitive environment configuration omitted.',
    );
    expect(toDisplayRelPath('apps/api/.env.local', 'apps/api')).toBe(
      '.env.local',
    );
    expect(toDisplayRelPath('apps/api/src/index.ts', 'apps/api')).toBe(
      'src/index.ts',
    );
  });

  it('normalizes Windows separators before matching', () => {
    expect(matchSensitiveFile('apps\\api\\.env.local', SENSITIVE_FILES)).toBe(
      'Sensitive environment configuration omitted.',
    );
  });

  it('uses the first matching glob and falls back when the message is empty', () => {
    expect(matchSensitiveFile('secrets/id_rsa.pem', SENSITIVE_FILES)).toBe(
      'Private key omitted.',
    );
    expect(matchSensitiveFile('secrets/id_rsa.key', SENSITIVE_FILES)).toBe(
      SENSITIVE_FALLBACK_MESSAGE,
    );
    expect(
      matchSensitiveFile('a.key', { '**/*.key': '', '**/*': 'later' }),
    ).toBe(SENSITIVE_FALLBACK_MESSAGE);
    expect(matchSensitiveFile('src/index.ts', SENSITIVE_FILES)).toBeUndefined();
    expect(
      matchSensitiveFile('src/a.ts', {
        '**/*.ts': 'first',
        'src/*.ts': 'second',
      }),
    ).toBe('first');
  });
});

describe('resolveLanguage', () => {
  it('prefers the first matching override over the extension', () => {
    expect(
      resolveLanguage('src/a.ts', {
        '**/*.ts': 'typescript',
        'src/*.ts': 'second',
      }),
    ).toBe('typescript');
    expect(
      resolveLanguage('apps/web/.husky/pre-commit', { '**/.husky/*': 'sh' }),
    ).toBe('sh');
    expect(
      resolveLanguage('apps/api/Dockerfile.dev', {
        '**/Dockerfile*': 'dockerfile',
      }),
    ).toBe('dockerfile');
    expect(resolveLanguage('pkg/Makefile', { '**/Makefile': 'makefile' })).toBe(
      'makefile',
    );
  });

  it('maps known extensions and uses unknown alphanumeric extensions as-is', () => {
    expect(resolveLanguage('src/index.ts', {})).toBe('ts');
    expect(resolveLanguage('src/App.TSX', {})).toBe('tsx');
    expect(resolveLanguage('src/index.mjs', {})).toBe('js');
    expect(resolveLanguage('src/index.cjs', {})).toBe('js');
    expect(resolveLanguage('src/Program.cs', {})).toBe('csharp');
    expect(resolveLanguage('include/util.h', {})).toBe('c');
    expect(resolveLanguage('config.yml', {})).toBe('yaml');
    expect(resolveLanguage('query.gql', {})).toBe('graphql');
    expect(resolveLanguage('Widget.vue', {})).toBe('vue');
  });

  it('tags .env.* as sh unless an override matches first', () => {
    expect(resolveLanguage('.env.local', {})).toBe('sh');
    expect(resolveLanguage('apps/api/.env.example', {})).toBe('sh');
    expect(
      resolveLanguage('config/.env.production', { '**/*.ts': 'typescript' }),
    ).toBe('sh');
    expect(resolveLanguage('.ENV.Local', {})).toBe('sh');
    expect(resolveLanguage('.env.local', { '**/.env.*': 'ini' })).toBe('ini');
    expect(
      resolveLanguage('.env.local', {
        '**/.env.local': 'dotenv',
        '**/.env.*': 'ini',
      }),
    ).toBe('dotenv');
    expect(resolveLanguage('.env', {})).toBe('');
    expect(resolveLanguage('.env', DEFAULT_CONFIG.languageOverrides)).toBe(
      'sh',
    );
    expect(
      resolveLanguage('apps/api/.env.local', DEFAULT_CONFIG.languageOverrides),
    ).toBe('sh');
  });

  it('returns an empty tag when there is no extension', () => {
    expect(resolveLanguage('.gitignore', {})).toBe('');
    expect(resolveLanguage('.env', {})).toBe('');
    expect(resolveLanguage('Makefile', {})).toBe('');
    expect(resolveLanguage('src/file.c++', {})).toBe('');
  });
});
