import { describe, expect, it } from 'vitest';
import {
  evaluateDirectoryPrefixPreview,
  evaluateOrderedGlobMapPreview,
} from '../src/globPreview';

describe('evaluateOrderedGlobMapPreview', () => {
  it('enforces first-match-wins and flags shadowed rules, then clears shadow on reorder', () => {
    const files = ['.env', '.env.local', 'config/prod.pem', 'src/app.ts'];

    const shadowed = evaluateOrderedGlobMapPreview(files, [
      '**/.env*',
      '**/.env.local',
      '**/*.pem',
    ]);
    expect(shadowed[0]).toMatchObject({
      pattern: '**/.env*',
      rawMatchCount: 2,
      effectiveMatchCount: 2,
      shadowedByEarlier: false,
      samplePaths: ['.env', '.env.local'],
    });
    expect(shadowed[1]).toMatchObject({
      pattern: '**/.env.local',
      rawMatchCount: 1,
      effectiveMatchCount: 0,
      shadowedByEarlier: true,
      samplePaths: [],
    });
    expect(shadowed[2]).toMatchObject({
      pattern: '**/*.pem',
      rawMatchCount: 1,
      effectiveMatchCount: 1,
      shadowedByEarlier: false,
      samplePaths: ['config/prod.pem'],
    });

    const reordered = evaluateOrderedGlobMapPreview(files, [
      '**/.env.local',
      '**/.env*',
      '**/*.pem',
    ]);
    expect(reordered[0]).toMatchObject({
      pattern: '**/.env.local',
      rawMatchCount: 1,
      effectiveMatchCount: 1,
      shadowedByEarlier: false,
      samplePaths: ['.env.local'],
    });
    expect(reordered[1]).toMatchObject({
      pattern: '**/.env*',
      rawMatchCount: 2,
      effectiveMatchCount: 1,
      shadowedByEarlier: false,
      samplePaths: ['.env'],
    });
  });

  it('supports multi-root dual-path matching against both displayPath and innerRelPath', () => {
    const candidates = [
      { displayPath: 'api/secrets/prod.key', innerRelPath: 'secrets/prod.key' },
      { displayPath: 'web/src/index.ts', innerRelPath: 'src/index.ts' },
    ];

    const byInner = evaluateOrderedGlobMapPreview(candidates, [
      'secrets/*.key',
    ]);
    expect(byInner[0]).toMatchObject({
      rawMatchCount: 1,
      effectiveMatchCount: 1,
      samplePaths: ['api/secrets/prod.key'],
    });

    const byPrefixed = evaluateOrderedGlobMapPreview(candidates, [
      'api/secrets/*',
    ]);
    expect(byPrefixed[0]).toMatchObject({
      rawMatchCount: 1,
      effectiveMatchCount: 1,
      samplePaths: ['api/secrets/prod.key'],
    });
  });

  it('caps samplePaths at sampleLimit while reporting full effectiveMatchCount and handles empty globs safely', () => {
    const manyFiles = Array.from(
      { length: 120 },
      (_, idx) => `src/file-${idx}.ts`,
    );
    const result = evaluateOrderedGlobMapPreview(manyFiles, ['src/*.ts', ''], {
      sampleLimit: 50,
    });

    expect(result[0]?.effectiveMatchCount).toBe(120);
    expect(result[0]?.rawMatchCount).toBe(120);
    expect(result[0]?.samplePaths).toHaveLength(50);

    expect(result[1]).toMatchObject({
      pattern: '',
      invalidPattern: true,
      rawMatchCount: 0,
      effectiveMatchCount: 0,
      shadowedByEarlier: false,
      samplePaths: [],
    });
  });
});

describe('evaluateDirectoryPrefixPreview', () => {
  it('matches exact and nested directories as well as wildcard directory globs', () => {
    const dirs = [
      '.code-context',
      '.code-context/presets',
      '.code-context/presets/team',
      'packages/api/.code-context/presets',
      'src',
    ];

    const result = evaluateDirectoryPrefixPreview(dirs, [
      '.code-context/presets',
      'packages/*/.code-context/presets',
      '',
    ]);

    expect(result[0]).toMatchObject({
      effectiveMatchCount: 2,
      samplePaths: ['.code-context/presets', '.code-context/presets/team'],
    });
    expect(result[1]).toMatchObject({
      effectiveMatchCount: 1,
      samplePaths: ['packages/api/.code-context/presets'],
    });
    expect(result[2]?.invalidPattern).toBe(true);
  });
});
