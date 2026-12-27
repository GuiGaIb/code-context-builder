import { describe, expect, it } from 'vitest';
import {
  aliasRulesForSource,
  clearWorkspaceAliasCache,
  collectWorkspaceAliasScopes,
  compileTsconfigAliases,
  expandAliasCandidates,
  parseTsconfigAliases,
  parseTsconfigRaw,
  stripJsonc,
  type AliasWorkspaceReader,
} from '../src/tsconfigAliases';
import {
  createMemoryWorkspaceFs,
  scanWorkspace,
} from '../src/workspaceScanner';

describe('stripJsonc & parseTsconfigAliases', () => {
  it('keeps URLs and comment-like strings while dropping comments and trailing commas', () => {
    const raw = `{
      // keep https in strings
      "schema": "https://json.schemastore.org/tsconfig",
      "note": "/* not a comment */",
      /* block
         comment */
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@/*": ["src/*",],
          "@ui/*": ["webview-ui/src/*"],
          "@protocol": ["src/shared/protocol.ts",],
        },
      },
    }`;
    const stripped = stripJsonc(raw);
    expect(stripped).toContain('https://json.schemastore.org/tsconfig');
    expect(stripped).toContain('/* not a comment */');
    expect(stripped).not.toContain('keep https');
    expect(stripped).not.toContain('block');
    expect(JSON.parse(stripped)).toMatchObject({
      schema: 'https://json.schemastore.org/tsconfig',
    });

    const rules = parseTsconfigAliases(raw);
    expect(expandAliasCandidates('@/core/math', rules)).toEqual([
      'src/core/math',
    ]);
    expect(expandAliasCandidates('@ui/App', rules)).toEqual([
      'webview-ui/src/App',
    ]);
    expect(expandAliasCandidates('@protocol', rules)).toEqual([
      'src/shared/protocol.ts',
    ]);
    expect(expandAliasCandidates('./local', rules)).toEqual([]);
  });

  it('resolves paths against baseUrl and a non-root tsconfig directory', () => {
    const rules = parseTsconfigAliases(
      `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
            "@ui/*": ["webview-ui/src/*"],
            "@protocol": ["src/shared/protocol.ts"]
          }
        }
      }`,
      'packages/web',
    );
    expect(expandAliasCandidates('@/core/math', rules)).toEqual([
      'packages/web/src/core/math',
    ]);
    expect(expandAliasCandidates('@ui/App', rules)).toEqual([
      'packages/web/webview-ui/src/App',
    ]);
    expect(expandAliasCandidates('@protocol', rules)).toEqual([
      'packages/web/src/shared/protocol.ts',
    ]);
  });

  it('prefers the longer alias prefix', () => {
    const rules = parseTsconfigAliases(`{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@/*": ["src/*"],
          "@core/*": ["packages/core/src/*"],
          "@core/utils/*": ["packages/core/src/utils/*"]
        }
      }
    }`);
    expect(rules.map((rule) => rule.prefix)).toEqual([
      '@core/utils/',
      '@core/',
      '@/',
    ]);
    expect(expandAliasCandidates('@core/utils/hash', rules)[0]).toBe(
      'packages/core/src/utils/hash',
    );
    expect(expandAliasCandidates('@/core/math', rules)).toEqual([
      'src/core/math',
    ]);
  });

  it('inherits a single relative extends and ignores npm package extends', () => {
    const parent = parseTsconfigRaw(`{
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@/*": ["src/*"] }
      }
    }`);
    const child = parseTsconfigRaw(`{ "extends": "./tsconfig.base.json" }`);
    expect(child?.extendsPath).toBe('./tsconfig.base.json');
    expect(parent).toBeDefined();
    const inherited = compileTsconfigAliases(
      child!,
      'packages/app',
      parent,
      '',
    );
    expect(expandAliasCandidates('@/core/math', inherited)).toEqual([
      'src/core/math',
    ]);

    const overridden = parseTsconfigRaw(`{
      "extends": "../tsconfig.base.json",
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "@ui/*": ["src/*"] }
      }
    }`);
    const childRules = compileTsconfigAliases(
      overridden!,
      'packages/web',
      parent,
      '',
    );
    expect(expandAliasCandidates('@ui/App', childRules)).toEqual([
      'packages/web/src/App',
    ]);
    expect(expandAliasCandidates('@/core/math', childRules)).toEqual([]);

    const npm = parseTsconfigRaw(
      `{ "extends": "@tsconfig/recommended/tsconfig.json" }`,
    );
    expect(npm?.extendsPath).toBeUndefined();
    expect(parseTsconfigAliases(`{ "extends": "@tsconfig/node20" }`)).toEqual(
      [],
    );
  });

  it('returns empty results for malformed JSONC instead of throwing', () => {
    expect(() => parseTsconfigAliases('{')).not.toThrow();
    expect(parseTsconfigAliases('{')).toEqual([]);
    expect(parseTsconfigRaw('{')).toBeUndefined();
    expect(parseTsconfigRaw('["not", "an", "object"]')).toBeUndefined();
  });

  it('drops alias targets that escape the workspace root', () => {
    const rules = parseTsconfigAliases(`{
      "compilerOptions": {
        "paths": { "@/*": ["../../outside/*"] }
      }
    }`);
    expect(expandAliasCandidates('@/secret', rules)).toEqual([]);
  });
});

describe('workspace alias scope discovery', () => {
  it('resolves tsconfig paths and a relative extends through an in-memory reader', async () => {
    const files = {
      'tsconfig.base.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["src/*"] }
        }
      }`,
      'packages/app/tsconfig.json': `{ "extends": "../../tsconfig.base.json" }`,
      'packages/app/src/main.ts': "import { helper } from '@/helper';\n",
      'src/helper.ts': 'export const helper = 1;\n',
      'jsconfig.json': `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@legacy/*": ["legacy/*"] }
        }
      }`,
    };
    const tree = await scanWorkspace(createMemoryWorkspaceFs(files));
    const reader = memoryReader(files);
    clearWorkspaceAliasCache('alias-scope-test');

    const rules = await aliasRulesForSource(
      'alias-scope-test',
      tree,
      reader,
      'packages/app/src/main.ts',
    );
    expect(expandAliasCandidates('@/helper', rules)).toEqual(['src/helper']);

    const scopes = await collectWorkspaceAliasScopes(
      'alias-scope-test',
      tree,
      reader,
    );
    expect(scopes.map((scope) => scope.directory)).toEqual([
      '',
      'packages/app',
    ]);
    const appScope = scopes.find((scope) => scope.directory === 'packages/app');
    expect(expandAliasCandidates('@/helper', appScope?.rules ?? [])).toEqual([
      'src/helper',
    ]);
  });
});

function memoryReader(
  files: Readonly<Record<string, string>>,
): AliasWorkspaceReader {
  const encoder = new TextEncoder();
  return {
    async fileSize(workspaceRelPath: string): Promise<number> {
      const text = files[workspaceRelPath];
      if (text === undefined) {
        throw new Error(`missing ${workspaceRelPath}`);
      }
      return encoder.encode(text).byteLength;
    },
    async readFileBytes(workspaceRelPath: string): Promise<Uint8Array> {
      const text = files[workspaceRelPath];
      if (text === undefined) {
        throw new Error(`missing ${workspaceRelPath}`);
      }
      return encoder.encode(text);
    },
  };
}
