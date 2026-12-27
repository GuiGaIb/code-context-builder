import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config';
import {
  DEFAULT_KB_DIRECTORY,
  DEFAULT_KB_GLOBS,
  KB_ENTRY_EXTENSION,
  KB_MANIFEST_FILENAME,
  KB_SCHEMA_VERSION,
  compileKbDirGlobs,
  inferKbAnchorRoot,
  isKbTargetSensitive,
  isStandardKbDir,
  kbEntryFilePath,
  kbSlug,
  matchesKbDiscoveryGlobs,
  parseKbEntry,
  parseKbManifest,
  resolveKbDirForArtifactPath,
  resolveKbWorkspacePath,
  serializeKbEntry,
  serializeKbManifest,
  shouldSkipKbManifestDir,
  toKbTargetPath,
  walkRootsForKbGlobs,
} from '../src/knowledgeBase';

const SAMPLE_SHA256 =
  '9c4e1f0bc8a4d2f1e0b3a5c7d9e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9';

describe('knowledgeBase constants & slugging', () => {
  it('exposes canonical v1 constants', () => {
    expect(KB_SCHEMA_VERSION).toBe(1);
    expect(KB_MANIFEST_FILENAME).toBe('manifest.kb.yaml');
    expect(KB_ENTRY_EXTENSION).toBe('.kb.md');
    expect(DEFAULT_KB_DIRECTORY).toBe('.ccb/kb/default');
    expect(DEFAULT_KB_GLOBS).toEqual(['.ccb/kb/*', '**/.ccb/kb/*']);
  });

  it('normalizes names into safe slugs with default fallback', () => {
    expect(kbSlug('Auth & RBAC')).toBe('auth-rbac');
    expect(kbSlug('  Core / API v2! ')).toBe('core-api-v2');
    expect(kbSlug('---')).toBe('default');
    expect(kbSlug('')).toBe('default');
  });

  it('detects standard .ccb/kb/<slug> directories', () => {
    expect(isStandardKbDir('.ccb/kb/default')).toBe(true);
    expect(isStandardKbDir('apps/app-a/.ccb/kb/auth')).toBe(true);
    expect(isStandardKbDir('docs/kb/auth')).toBe(false);
    expect(isStandardKbDir('.ccb/kb')).toBe(false);
    expect(isStandardKbDir('.ccb/kb/a/b')).toBe(false);
    expect(isStandardKbDir('../.ccb/kb/default')).toBe(false);
  });
});

describe('anchor root & path resolution', () => {
  it('infers anchorRoot for root, sub-project, and custom KB directories', () => {
    expect(inferKbAnchorRoot('.ccb/kb/default')).toBe('');
    expect(inferKbAnchorRoot('apps/app-a/.ccb/kb/auth')).toBe('apps/app-a');
    expect(inferKbAnchorRoot('packages/web/ui/.ccb/kb/design')).toBe(
      'packages/web/ui',
    );
    expect(inferKbAnchorRoot('docs/kb/auth')).toBe('');
    expect(inferKbAnchorRoot('docs/kb/auth', 'apps/api/')).toBe('apps/api');
    expect(inferKbAnchorRoot('apps/app-a/.ccb/kb/auth', '')).toBe('');
    expect(inferKbAnchorRoot('apps/app-a/.ccb/kb/auth', '../escape')).toBe(
      'apps/app-a',
    );
    expect(inferKbAnchorRoot('apps/app-a/.ccb/kb/auth', '.git/hooks')).toBe(
      'apps/app-a',
    );
  });

  it('resolves workspace paths and rejects escapes and .git paths', () => {
    expect(resolveKbWorkspacePath('', 'src/auth/index.ts')).toBe(
      'src/auth/index.ts',
    );
    expect(resolveKbWorkspacePath('apps/app-a', 'src/main.ts')).toBe(
      'apps/app-a/src/main.ts',
    );
    expect(
      resolveKbWorkspacePath('apps/app-a', '../other/main.ts'),
    ).toBeUndefined();
    expect(resolveKbWorkspacePath('../escape', 'src/main.ts')).toBeUndefined();
    expect(resolveKbWorkspacePath('', '.git/config')).toBeUndefined();
    expect(resolveKbWorkspacePath('apps/app-a', '.git/HEAD')).toBeUndefined();
    expect(resolveKbWorkspacePath('', '')).toBeUndefined();
  });

  it('maps workspace paths to portable KB targetPath values', () => {
    expect(toKbTargetPath('', 'src/auth/index.ts')).toBe('src/auth/index.ts');
    expect(toKbTargetPath('apps/app-a', 'apps/app-a/src/main.ts')).toBe(
      'src/main.ts',
    );
    expect(
      toKbTargetPath('apps/app-a', 'apps/app-b/src/main.ts'),
    ).toBeUndefined();
    expect(toKbTargetPath('apps/app-a', 'apps/app-a')).toBeUndefined();
    expect(
      toKbTargetPath('apps/app-a', 'apps/app-a-extra/src/main.ts'),
    ).toBeUndefined();
    expect(toKbTargetPath('', '../outside.ts')).toBeUndefined();
    expect(toKbTargetPath('', '.git/index')).toBeUndefined();
  });

  it('builds entry artifact paths mirroring targetPath', () => {
    expect(kbEntryFilePath('.ccb/kb/auth', 'src/auth/index.ts')).toBe(
      '.ccb/kb/auth/src/auth/index.ts.kb.md',
    );
    expect(kbEntryFilePath('apps/app-a/.ccb/kb/default/', 'src/main.ts')).toBe(
      'apps/app-a/.ccb/kb/default/src/main.ts.kb.md',
    );
  });
});

describe('manifest.kb.yaml parsing & serialization', () => {
  it('round-trips a manifest with optional description and targetRoot', () => {
    const raw = serializeKbManifest({
      schemaVersion: 1,
      name: 'Auth & RBAC',
      description: 'Authentication lifecycle and RBAC enforcement.',
      targetRoot: 'apps/api',
    });
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).not.toContain('updatedAt');

    const parsed = parseKbManifest(raw, 'fallback');
    expect(parsed.malformed).toBe(false);
    expect(parsed.manifest).toEqual({
      schemaVersion: 1,
      name: 'Auth & RBAC',
      description: 'Authentication lifecycle and RBAC enforcement.',
      targetRoot: 'apps/api',
    });
  });

  it('omits targetRoot and empty description when not needed', () => {
    const raw = serializeKbManifest({
      schemaVersion: 1,
      name: 'Default KB',
      description: '   ',
    });
    expect(raw).not.toContain('targetRoot');
    expect(raw).not.toContain('description');

    const parsed = parseKbManifest(raw, 'default');
    expect(parsed.malformed).toBe(false);
    expect(parsed.manifest).toEqual({
      schemaVersion: 1,
      name: 'Default KB',
    });
  });

  it('uses fallbackName when name is omitted and flags invalid fields', () => {
    const parsed = parseKbManifest('schemaVersion: 1\n', 'auth');
    expect(parsed.malformed).toBe(false);
    expect(parsed.manifest?.name).toBe('auth');

    expect(
      parseKbManifest('schemaVersion: 2\nname: Bad\n', 'x').malformed,
    ).toBe(true);
    expect(parseKbManifest(':\n  - [broken', 'x').malformed).toBe(true);
    expect(parseKbManifest('[]', 'x').malformed).toBe(true);

    const badRoot = parseKbManifest(
      'schemaVersion: 1\nname: Bad Root\ntargetRoot: ../escape\n',
      'x',
    );
    expect(badRoot.malformed).toBe(true);
    expect(badRoot.manifest?.targetRoot).toBeUndefined();
  });
});

describe('.kb.md frontmatter parsing & serialization', () => {
  it('round-trips multi-paragraph Markdown with fenced code blocks and horizontal rules', () => {
    const body = [
      'Orchestrates JWT session validation and RBAC checks.',
      '',
      '- **Role:** Primary auth middleware.',
      '- **Example:**',
      '',
      '```ts',
      'export function verify() {',
      '  // --- separator comment inside code',
      '  return true;',
      '}',
      '```',
      '',
      '---',
      '',
      'Additional invariant notes below the horizontal rule.',
    ].join('\n');

    const serialized = serializeKbEntry({
      schemaVersion: 1,
      targetPath: 'src/auth/index.ts',
      sourceSha256: SAMPLE_SHA256.toUpperCase(),
      sourceBytes: 14820,
      updatedAt: '2026-12-23T09:00:00.000Z',
      description: body,
    });

    // Deterministic field order
    const keysOrder = [
      serialized.indexOf('schemaVersion:'),
      serialized.indexOf('targetPath:'),
      serialized.indexOf('sourceSha256:'),
      serialized.indexOf('sourceBytes:'),
      serialized.indexOf('updatedAt:'),
    ];
    expect(keysOrder).toEqual([...keysOrder].sort((a, b) => a - b));
    expect(serialized).toContain(`sourceSha256: ${SAMPLE_SHA256}`);

    const parsed = parseKbEntry(serialized);
    expect(parsed.malformed).toBe(false);
    expect(parsed.entry).toEqual({
      schemaVersion: 1,
      targetPath: 'src/auth/index.ts',
      sourceSha256: SAMPLE_SHA256,
      sourceBytes: 14820,
      updatedAt: '2026-12-23T09:00:00.000Z',
      description: body,
    });
  });

  it('normalizes CRLF line endings and UTF-8 BOM', () => {
    const raw =
      '\uFEFF---\r\nschemaVersion: 1\r\ntargetPath: src/app.ts\r\n---\r\n\r\nLine one.\r\n\r\nLine two.\r\n';
    const parsed = parseKbEntry(raw);
    expect(parsed.malformed).toBe(false);
    expect(parsed.entry).toEqual({
      schemaVersion: 1,
      targetPath: 'src/app.ts',
      description: 'Line one.\n\nLine two.',
    });
  });

  it('uses fallbackTargetPath when omitted and rejects escapes, empty body, or missing frontmatter', () => {
    const withFallback = parseKbEntry(
      '---\nschemaVersion: 1\n---\n\nSummary body.',
      'src/util.ts',
    );
    expect(withFallback.malformed).toBe(false);
    expect(withFallback.entry?.targetPath).toBe('src/util.ts');

    expect(parseKbEntry('No frontmatter here').malformed).toBe(true);
    expect(
      parseKbEntry('---\nschemaVersion: 1\ntargetPath: src/a.ts\n---\n   \n')
        .malformed,
    ).toBe(true);
    expect(
      parseKbEntry(
        '---\nschemaVersion: 1\ntargetPath: ../escape.ts\n---\nBody.',
      ).malformed,
    ).toBe(true);
    expect(
      parseKbEntry('---\nschemaVersion: 1\ntargetPath: .git/config\n---\nBody.')
        .malformed,
    ).toBe(true);
    expect(
      parseKbEntry('---\nschemaVersion: 2\ntargetPath: src/a.ts\n---\nBody.')
        .malformed,
    ).toBe(true);
  });

  it('flags malformed metadata fields while preserving valid description', () => {
    const parsed = parseKbEntry(
      '---\nschemaVersion: 1\ntargetPath: src/a.ts\nsourceSha256: not-a-sha\nsourceBytes: -5\n---\nValid body.',
    );
    expect(parsed.malformed).toBe(true);
    expect(parsed.entry).toEqual({
      schemaVersion: 1,
      targetPath: 'src/a.ts',
      description: 'Valid body.',
    });
  });
});

describe('KB discovery globs', () => {
  it('compiles default and custom directory globs', () => {
    const defaults = compileKbDirGlobs(DEFAULT_KB_GLOBS);
    expect(defaults.some((match) => match('.ccb/kb/auth'))).toBe(true);
    expect(defaults.some((match) => match('packages/api/.ccb/kb/auth'))).toBe(
      true,
    );
    expect(defaults.some((match) => match('docs/kb/auth'))).toBe(false);

    const custom = compileKbDirGlobs(['docs/kb/*', 'packages/*/kb']);
    expect(custom.some((match) => match('docs/kb/auth'))).toBe(true);
    expect(custom.some((match) => match('packages/core/kb'))).toBe(true);
    expect(custom.some((match) => match('.ccb/kb/auth'))).toBe(false);
  });

  it('computes walk roots and matches discovery globs', () => {
    expect(walkRootsForKbGlobs(DEFAULT_KB_GLOBS)).toEqual(['']);
    expect(walkRootsForKbGlobs(['docs/kb/*', 'packages/*/kb'])).toEqual([
      'docs/kb',
      'packages',
    ]);
    expect(matchesKbDiscoveryGlobs('.ccb/kb/auth')).toBe(true);
    expect(matchesKbDiscoveryGlobs('packages/api/.ccb/kb/auth')).toBe(true);
    expect(matchesKbDiscoveryGlobs('docs/kb/auth')).toBe(false);
    expect(matchesKbDiscoveryGlobs('docs/kb/auth', ['docs/kb/*'])).toBe(true);
    expect(matchesKbDiscoveryGlobs('.ccb/kb/auth', [])).toBe(true);
  });

  it('resolves artifact paths to the longest matching discovered kbDir', () => {
    expect(
      resolveKbDirForArtifactPath('docs/kb/auth/src/service.ts.kb.md', [
        'docs/kb/auth',
        'docs/kb',
      ]),
    ).toBe('docs/kb/auth');
    expect(
      resolveKbDirForArtifactPath('docs/kb/auth/src/kb/helper.ts.kb.md', [
        'docs/kb/auth',
      ]),
    ).toBe('docs/kb/auth');
    expect(
      resolveKbDirForArtifactPath('.ccb/kb/default/src/app.ts.kb.md', [
        '.ccb/kb/default',
      ]),
    ).toBe('.ccb/kb/default');
    expect(
      resolveKbDirForArtifactPath('docs/kb/auth/src/service.ts', [
        'docs/kb/auth',
      ]),
    ).toBeUndefined();
  });
});

describe('isKbTargetSensitive', () => {
  const sensitiveFiles = DEFAULT_CONFIG.sensitiveFiles;

  it('evaluates sensitiveFiles globs when the file is not in Active Context', () => {
    expect(isKbTargetSensitive(undefined, '.env.example', sensitiveFiles)).toBe(
      true,
    );
    expect(
      isKbTargetSensitive(undefined, 'src/config.ts', sensitiveFiles),
    ).toBe(false);
  });

  it('honors draft.sensitive, including manual opt-outs and manual marks', () => {
    expect(
      isKbTargetSensitive(
        { sensitive: false, sensitiveManual: true },
        '.env.example',
        sensitiveFiles,
      ),
    ).toBe(false);
    expect(
      isKbTargetSensitive(
        { sensitive: true, sensitiveManual: true },
        'src/config.ts',
        sensitiveFiles,
      ),
    ).toBe(true);
  });
});

describe('shouldSkipKbManifestDir', () => {
  it('skips cache dirs and non-KB .ccb siblings under default globs', () => {
    const defaults = [...DEFAULT_KB_GLOBS];
    expect(shouldSkipKbManifestDir('.nx', '.nx', defaults)).toBe(true);
    expect(
      shouldSkipKbManifestDir('out-tsc', 'apps/web/out-tsc', defaults),
    ).toBe(true);
    expect(shouldSkipKbManifestDir('.turbo', '.turbo', defaults)).toBe(true);
    expect(
      shouldSkipKbManifestDir('node_modules', 'node_modules', defaults),
    ).toBe(true);
    expect(shouldSkipKbManifestDir('presets', '.ccb/presets', defaults)).toBe(
      true,
    );
    expect(
      shouldSkipKbManifestDir('snapshots', '.ccb/snapshots', defaults),
    ).toBe(true);
    expect(
      shouldSkipKbManifestDir('presets', 'apps/web/.ccb/presets', defaults),
    ).toBe(true);
  });

  it('does not skip Knowledge Base directories or custom snapshot globs', () => {
    const defaults = [...DEFAULT_KB_GLOBS];
    expect(shouldSkipKbManifestDir('kb', '.ccb/kb', defaults)).toBe(false);
    expect(shouldSkipKbManifestDir('kb', 'apps/web/.ccb/kb', defaults)).toBe(
      false,
    );
    expect(
      shouldSkipKbManifestDir('snapshots', '.ccb/snapshots', [
        '.ccb/snapshots/*',
      ]),
    ).toBe(false);
  });
});
