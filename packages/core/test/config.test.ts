import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  invalidRedactPatterns,
  normalizeConfig,
  redactorFor,
} from '../src/config';

describe('normalizeConfig', () => {
  it('applies Section 3 defaults when settings are missing', () => {
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG);
  });

  it('keeps an empty document title and a valid tree style', () => {
    const config = normalizeConfig({ documentTitle: '', treeStyle: 'ascii' });
    expect(config.documentTitle).toBe('');
    expect(config.treeStyle).toBe('ascii');
  });

  it('rejects invalid scalars instead of coercing them', () => {
    const config = normalizeConfig({
      documentTitle: 12,
      treeStyle: 'Unicode',
      respectGitignore: 'true',
      fileSoftLimitKB: -1,
      fileHardLimitKB: Number.NaN,
      totalSoftLimitKB: Number.POSITIVE_INFINITY,
      totalHardLimitKB: '2048',
    });
    expect(config.documentTitle).toBe(DEFAULT_CONFIG.documentTitle);
    expect(config.treeStyle).toBe('unicode');
    expect(config.respectGitignore).toBe(true);
    expect(config.fileSoftLimitKB).toBe(50);
    expect(config.fileHardLimitKB).toBe(250);
    expect(config.totalSoftLimitKB).toBe(512);
    expect(config.totalHardLimitKB).toBe(2048);
  });

  it('accepts zero and fractional kilobyte limits', () => {
    const config = normalizeConfig({
      fileSoftLimitKB: 0,
      totalHardLimitKB: 12.5,
    });
    expect(config.fileSoftLimitKB).toBe(0);
    expect(config.totalHardLimitKB).toBe(12.5);
  });

  it('preserves false for respectGitignore', () => {
    expect(normalizeConfig({ respectGitignore: false }).respectGitignore).toBe(
      false,
    );
  });

  it('replaces glob maps without merging defaults and keeps key order', () => {
    const config = normalizeConfig({
      sensitiveFiles: { '**/*.pem': '', '**/.env': 'custom' },
      languageOverrides: { '**/Makefile': 'makefile', '**/.husky/*': 'sh' },
    });
    expect(config.sensitiveFiles).toEqual({
      '**/*.pem': '',
      '**/.env': 'custom',
    });
    expect(Object.keys(config.languageOverrides)).toEqual([
      '**/Makefile',
      '**/.husky/*',
    ]);
  });

  it('drops non-string glob values', () => {
    const config = normalizeConfig({
      sensitiveFiles: { '**/.env': 'ok', '**/*.pem': 1, '**/*.key': null },
    });
    expect(config.sensitiveFiles).toEqual({ '**/.env': 'ok' });
  });

  it('keeps MCP gates on unless a setting turns one off', () => {
    expect(normalizeConfig({}).mcp).toEqual({
      enabled: true,
      allowUiMutation: true,
      allowPresetMutation: true,
      presetMutationPolicy: 'prompt',
      shortName: 'ccb',
    });
    expect(
      normalizeConfig({
        mcp: {
          enabled: false,
          allowUiMutation: 'yes',
          allowPresetMutation: false,
        },
      }).mcp,
    ).toEqual({
      enabled: false,
      allowUiMutation: true,
      allowPresetMutation: false,
      presetMutationPolicy: 'prompt',
      shortName: 'ccb',
    });
    expect(normalizeConfig({}).redactStrictness).toBe('standard');
    expect(normalizeConfig({}).egressLog).toEqual({ enabled: false });
    expect(
      normalizeConfig({
        redactStrictness: 'strict',
        egressLog: { enabled: true },
        mcp: { presetMutationPolicy: 'never' },
      }),
    ).toMatchObject({
      redactStrictness: 'strict',
      egressLog: { enabled: true },
      mcp: { presetMutationPolicy: 'never' },
    });
    expect(
      normalizeConfig({
        redactStrictness: 'loose',
        mcp: { presetMutationPolicy: 'ask' },
      }),
    ).toMatchObject({
      redactStrictness: 'standard',
      mcp: { presetMutationPolicy: 'prompt' },
    });
    const config = normalizeConfig(undefined);
    config.mcp.enabled = false;
    expect(normalizeConfig(undefined).mcp.enabled).toBe(true);
  });

  it('normalizes output format, redaction, status bar, and the MCP short name', () => {
    expect(normalizeConfig({}).outputFormat).toBe('markdown');
    expect(normalizeConfig({}).statusBar.enabled).toBe(true);
    expect(normalizeConfig({}).enableInlineRedaction).toBe(true);
    expect(normalizeConfig({}).builtInRedactPatterns).toBe(true);
    expect(normalizeConfig({}).redactPatterns).toEqual([]);
    const config = normalizeConfig({
      outputFormat: 'xml',
      statusBar: { enabled: false },
      enableInlineRedaction: false,
      builtInRedactPatterns: false,
      redactPatterns: ['secret', 1, 'token'],
      mcp: { shortName: 'CCB' },
    });
    expect(config.outputFormat).toBe('xml');
    expect(config.statusBar.enabled).toBe(false);
    expect(config.enableInlineRedaction).toBe(false);
    expect(config.builtInRedactPatterns).toBe(false);
    expect(config.redactPatterns).toEqual(['secret', 'token']);
    expect(config.mcp.shortName).toBe('ccb');
    expect(
      normalizeConfig({ mcp: { shortName: 'my_ctx' } }).mcp.shortName,
    ).toBe('my_ctx');
    expect(normalizeConfig({ outputFormat: 'html' }).outputFormat).toBe(
      'markdown',
    );
  });

  it('normalizes preset directories, snapshots directory, KB globs, and skills settings safely', () => {
    expect(normalizeConfig({}).presets).toEqual({
      directories: ['.ccb/presets'],
    });
    expect(normalizeConfig({}).snapshots).toEqual({
      directory: '.ccb/snapshots',
    });
    expect(normalizeConfig({}).knowledgeBases).toEqual({
      globs: ['.ccb/kb/*', '**/.ccb/kb/*'],
    });
    expect(normalizeConfig({}).skills).toEqual({
      autoInstallUserSlashCommands: true,
    });

    const custom = normalizeConfig({
      presets: {
        directories: [
          'apps/web/presets',
          '../escape',
          '.git/hooks',
          '',
          'apps/web/presets',
          42,
        ],
      },
      snapshots: { directory: 'docs/snapshots/' },
      knowledgeBases: {
        globs: [' docs/kb/* ', '../escape/*', '.git/**', '', 'docs/kb/*', 99],
      },
      skills: { autoInstallUserSlashCommands: false },
    });
    expect(custom.presets).toEqual({ directories: ['apps/web/presets'] });
    expect(custom.snapshots).toEqual({ directory: 'docs/snapshots' });
    expect(custom.knowledgeBases).toEqual({ globs: ['docs/kb/*'] });
    expect(custom.skills).toEqual({ autoInstallUserSlashCommands: false });

    expect(
      normalizeConfig({ presets: { directories: ['../bad', ''] } }).presets,
    ).toEqual({
      directories: ['.ccb/presets'],
    });
    expect(
      normalizeConfig({ snapshots: { directory: '../bad' } }).snapshots,
    ).toEqual({
      directory: '.ccb/snapshots',
    });
    expect(
      normalizeConfig({ knowledgeBases: { globs: ['../bad/*', ''] } })
        .knowledgeBases,
    ).toEqual({
      globs: ['.ccb/kb/*', '**/.ccb/kb/*'],
    });
  });

  it('does not alias the default maps', () => {
    const config = normalizeConfig(undefined);
    config.sensitiveFiles['**/.env'] = 'changed';
    expect(normalizeConfig(undefined).sensitiveFiles['**/.env']).toBe(
      'Sensitive environment configuration omitted.',
    );
  });
});

describe('redactorFor', () => {
  it('shares one compiled redactor and reports invalid patterns', () => {
    const config = normalizeConfig({ redactPatterns: ['SECRET_[0-9]+', '('] });
    const first = redactorFor(config);
    const second = redactorFor(config);
    expect(first).toBe(second);
    expect(invalidRedactPatterns(config)).toEqual(['(']);
    expect(first?.redact('SECRET_7').text).toBe('<REDACTED>');
    expect(
      redactorFor(normalizeConfig({ enableInlineRedaction: false })),
    ).toBeUndefined();
    expect(
      invalidRedactPatterns(
        normalizeConfig({
          enableInlineRedaction: false,
          redactPatterns: ['('],
        }),
      ),
    ).toEqual([]);
  });
});
