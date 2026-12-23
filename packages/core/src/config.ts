import { isRecord } from './guards';
import { DEFAULT_KB_GLOBS } from './knowledgeBase';
import { isGitInternalPath, toWorkspaceRelative } from './paths';
import type { CompiledRedactor } from './secretRedactor';
import { compileRedactor } from './secretRedactor';
import type { OutputFormat, SizeLimits } from './types';
import type {
  ExtensionConfig,
  EgressLogSettings,
  KnowledgeBaseSettings,
  McpSettings,
  PresetSettings,
  SkillsSettings,
  SnapshotSettings,
  StatusBarSettings,
} from './protocol';

export const DEFAULT_MCP_SHORT_NAME = 'ccb';
export const DEFAULT_PRESETS_DIRECTORY = '.ccb/presets';
export const LEGACY_PRESETS_DIRECTORY = '.code-context/presets';
export const DEFAULT_SNAPSHOTS_DIRECTORY = '.ccb/snapshots';
export const LEGACY_SNAPSHOTS_DIRECTORY = '.code-context/snapshots';
export const DEFAULT_KB_DISCOVERY_GLOBS: readonly string[] = [
  ...DEFAULT_KB_GLOBS,
];
const SHORT_NAME_PATTERN = /^[a-z0-9_-]{2,16}$/;

/**
 * Defaults match `contributes.configuration` in package.json.
 * An empty `sensitiveFiles` message is preserved; `matchSensitiveFile` applies the fallback.
 */
export const DEFAULT_CONFIG: ExtensionConfig = {
  documentTitle: 'Code Context',
  treeStyle: 'unicode',
  respectGitignore: true,
  fileSoftLimitKB: 50,
  fileHardLimitKB: 250,
  totalSoftLimitKB: 512,
  totalHardLimitKB: 2048,
  sensitiveFiles: {
    '**/.env': 'Sensitive environment configuration omitted.',
    '**/.env.*': 'Sensitive environment configuration omitted.',
    '**/*.pem': 'Private key omitted.',
    '**/*.key': 'Secret key omitted.',
  },
  languageOverrides: {
    '**/.env': 'sh',
    '**/.env.*': 'sh',
    '**/.husky/*': 'sh',
    '**/Dockerfile*': 'dockerfile',
    '**/Makefile': 'makefile',
  },
  outputFormat: 'markdown',
  statusBar: { enabled: true },
  enableInlineRedaction: true,
  builtInRedactPatterns: true,
  redactStrictness: 'standard',
  redactPatterns: [],
  scrubReplacements: {},
  mcp: {
    enabled: true,
    allowUiMutation: true,
    allowPresetMutation: true,
    presetMutationPolicy: 'prompt',
    shortName: DEFAULT_MCP_SHORT_NAME,
  },
  egressLog: {
    enabled: false,
  },
  presets: {
    directories: [DEFAULT_PRESETS_DIRECTORY],
  },
  snapshots: {
    directory: DEFAULT_SNAPSHOTS_DIRECTORY,
  },
  knowledgeBases: {
    globs: [...DEFAULT_KB_DISCOVERY_GLOBS],
  },
  skills: {
    autoInstallUserSlashCommands: true,
  },
};

/**
 * Fill missing or invalid settings from {@link DEFAULT_CONFIG}.
 * Object settings replace the default map; they are not deep-merged.
 * Key order of those maps is preserved.
 */
export function normalizeConfig(raw: unknown): ExtensionConfig {
  const source = isRecord(raw) ? raw : {};
  return {
    documentTitle:
      typeof source.documentTitle === 'string'
        ? source.documentTitle
        : DEFAULT_CONFIG.documentTitle,
    treeStyle:
      source.treeStyle === 'ascii' || source.treeStyle === 'unicode'
        ? source.treeStyle
        : DEFAULT_CONFIG.treeStyle,
    respectGitignore:
      typeof source.respectGitignore === 'boolean'
        ? source.respectGitignore
        : DEFAULT_CONFIG.respectGitignore,
    fileSoftLimitKB: finiteKilobytes(
      source.fileSoftLimitKB,
      DEFAULT_CONFIG.fileSoftLimitKB,
    ),
    fileHardLimitKB: finiteKilobytes(
      source.fileHardLimitKB,
      DEFAULT_CONFIG.fileHardLimitKB,
    ),
    totalSoftLimitKB: finiteKilobytes(
      source.totalSoftLimitKB,
      DEFAULT_CONFIG.totalSoftLimitKB,
    ),
    totalHardLimitKB: finiteKilobytes(
      source.totalHardLimitKB,
      DEFAULT_CONFIG.totalHardLimitKB,
    ),
    sensitiveFiles: stringRecord(
      source.sensitiveFiles,
      DEFAULT_CONFIG.sensitiveFiles,
    ),
    languageOverrides: stringRecord(
      source.languageOverrides,
      DEFAULT_CONFIG.languageOverrides,
    ),
    outputFormat: outputFormat(source.outputFormat),
    statusBar: normalizeStatusBar(source.statusBar),
    enableInlineRedaction:
      typeof source.enableInlineRedaction === 'boolean'
        ? source.enableInlineRedaction
        : DEFAULT_CONFIG.enableInlineRedaction,
    builtInRedactPatterns:
      typeof source.builtInRedactPatterns === 'boolean'
        ? source.builtInRedactPatterns
        : DEFAULT_CONFIG.builtInRedactPatterns,
    redactStrictness:
      source.redactStrictness === 'strict'
        ? 'strict'
        : DEFAULT_CONFIG.redactStrictness,
    redactPatterns: stringList(source.redactPatterns),
    scrubReplacements: stringRecord(
      source.scrubReplacements,
      DEFAULT_CONFIG.scrubReplacements,
    ),
    mcp: normalizeMcp(source.mcp),
    egressLog: normalizeEgress(source.egressLog),
    presets: normalizePresets(source.presets),
    snapshots: normalizeSnapshots(source.snapshots),
    knowledgeBases: normalizeKnowledgeBases(source.knowledgeBases),
    skills: normalizeSkills(source.skills),
  };
}

let redactorCacheKey = '';
let redactorCache: CompiledRedactor | undefined;

/** One compiled redactor for a pattern set, shared by masking and invalid-pattern warnings. */
function compiledRedactor(config: ExtensionConfig): CompiledRedactor {
  const key = JSON.stringify([
    config.builtInRedactPatterns,
    config.redactStrictness,
    config.redactPatterns,
  ]);
  if (redactorCache !== undefined && redactorCacheKey === key) {
    return redactorCache;
  }
  redactorCache = compileRedactor({
    enableInlineRedaction: true,
    builtInRedactPatterns: config.builtInRedactPatterns,
    redactStrictness: config.redactStrictness,
    redactPatterns: config.redactPatterns,
  });
  redactorCacheKey = key;
  return redactorCache;
}

/** Kilobyte limits copied off a config object. Callers share one shape. */
export function limitsFromConfig(
  config: Pick<
    ExtensionConfig,
    | 'fileSoftLimitKB'
    | 'fileHardLimitKB'
    | 'totalSoftLimitKB'
    | 'totalHardLimitKB'
  >,
): SizeLimits {
  return {
    fileSoftLimitKB: config.fileSoftLimitKB,
    fileHardLimitKB: config.fileHardLimitKB,
    totalSoftLimitKB: config.totalSoftLimitKB,
    totalHardLimitKB: config.totalHardLimitKB,
  };
}

/** Redactor for outgoing full, range, and diff text. Disabled settings return `undefined`. */
export function redactorFor(
  config: ExtensionConfig,
): CompiledRedactor | undefined {
  if (!config.enableInlineRedaction) {
    return undefined;
  }
  return compiledRedactor(config);
}

/** Invalid custom patterns. Empty when inline redaction is off. */
export function invalidRedactPatterns(
  config: ExtensionConfig,
): readonly string[] {
  if (!config.enableInlineRedaction) {
    return [];
  }
  return compiledRedactor(config).invalidPatterns;
}

/** Missing or non-boolean MCP flags stay at the default (`true`). */
function normalizeMcp(value: unknown): McpSettings {
  const source = isRecord(value) ? value : {};
  return {
    enabled:
      typeof source.enabled === 'boolean'
        ? source.enabled
        : DEFAULT_CONFIG.mcp.enabled,
    allowUiMutation:
      typeof source.allowUiMutation === 'boolean'
        ? source.allowUiMutation
        : DEFAULT_CONFIG.mcp.allowUiMutation,
    allowPresetMutation:
      typeof source.allowPresetMutation === 'boolean'
        ? source.allowPresetMutation
        : DEFAULT_CONFIG.mcp.allowPresetMutation,
    presetMutationPolicy: mutationPolicy(source.presetMutationPolicy),
    shortName: sanitizeMcpShortName(source.shortName),
  };
}

function normalizeEgress(value: unknown): EgressLogSettings {
  const source = isRecord(value) ? value : {};
  return {
    enabled:
      typeof source.enabled === 'boolean'
        ? source.enabled
        : DEFAULT_CONFIG.egressLog.enabled,
  };
}

function mutationPolicy(value: unknown): McpSettings['presetMutationPolicy'] {
  return value === 'always' || value === 'never' || value === 'prompt'
    ? value
    : DEFAULT_CONFIG.mcp.presetMutationPolicy;
}

function normalizeStatusBar(value: unknown): StatusBarSettings {
  const source = isRecord(value) ? value : {};
  return {
    enabled:
      typeof source.enabled === 'boolean'
        ? source.enabled
        : DEFAULT_CONFIG.statusBar.enabled,
  };
}

function normalizePresets(value: unknown): PresetSettings {
  const source = isRecord(value) ? value : {};
  if (!Array.isArray(source.directories)) {
    return { directories: [...DEFAULT_CONFIG.presets.directories] };
  }
  const directories: string[] = [];
  const seen = new Set<string>();
  for (const entry of source.directories) {
    if (typeof entry !== 'string') {
      continue;
    }
    const sanitized = toWorkspaceRelative(entry);
    if (
      sanitized === undefined ||
      sanitized === '' ||
      isGitInternalPath(sanitized) ||
      seen.has(sanitized)
    ) {
      continue;
    }
    seen.add(sanitized);
    directories.push(sanitized);
  }
  return {
    directories:
      directories.length > 0
        ? directories
        : [...DEFAULT_CONFIG.presets.directories],
  };
}

function normalizeSnapshots(value: unknown): SnapshotSettings {
  const source = isRecord(value) ? value : {};
  if (typeof source.directory !== 'string') {
    return { directory: DEFAULT_CONFIG.snapshots.directory };
  }
  const sanitized = toWorkspaceRelative(source.directory);
  if (
    sanitized === undefined ||
    sanitized === '' ||
    isGitInternalPath(sanitized)
  ) {
    return { directory: DEFAULT_CONFIG.snapshots.directory };
  }
  return { directory: sanitized };
}

function normalizeKnowledgeBases(value: unknown): KnowledgeBaseSettings {
  const source = isRecord(value) ? value : {};
  if (!Array.isArray(source.globs)) {
    return { globs: [...DEFAULT_CONFIG.knowledgeBases.globs] };
  }
  const globs: string[] = [];
  const seen = new Set<string>();
  for (const entry of source.globs) {
    if (typeof entry !== 'string') {
      continue;
    }
    const sanitized = toWorkspaceRelative(entry.trim());
    if (
      sanitized === undefined ||
      sanitized === '' ||
      isGitInternalPath(sanitized) ||
      seen.has(sanitized)
    ) {
      continue;
    }
    seen.add(sanitized);
    globs.push(sanitized);
  }
  return {
    globs: globs.length > 0 ? globs : [...DEFAULT_CONFIG.knowledgeBases.globs],
  };
}

function normalizeSkills(value: unknown): SkillsSettings {
  const source = isRecord(value) ? value : {};
  return {
    autoInstallUserSlashCommands:
      typeof source.autoInstallUserSlashCommands === 'boolean'
        ? source.autoInstallUserSlashCommands
        : DEFAULT_CONFIG.skills.autoInstallUserSlashCommands,
  };
}

function outputFormat(value: unknown): OutputFormat {
  return value === 'xml' || value === 'markdown'
    ? value
    : DEFAULT_CONFIG.outputFormat;
}

/** Fallback is `ccb` when the setting is missing or outside `^[a-z0-9_-]{2,16}$`. */
export function sanitizeMcpShortName(value: unknown): string {
  if (typeof value !== 'string' || !SHORT_NAME_PATTERN.test(value)) {
    return DEFAULT_MCP_SHORT_NAME;
  }
  return value;
}

function finiteKilobytes(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function stringRecord(
  value: unknown,
  fallback: Readonly<Record<string, string>>,
): Record<string, string> {
  if (!isRecord(value)) {
    return { ...fallback };
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const patterns: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      patterns.push(entry);
    }
  }
  return patterns;
}
