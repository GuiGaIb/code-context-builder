export type SettingsCategoryId =
  | 'general'
  | 'limits'
  | 'security'
  | 'presets'
  | 'mcp';

export type SettingControlKind =
  | 'boolean'
  | 'string'
  | 'number'
  | 'enum'
  | 'globStringMap'
  | 'stringMap'
  | 'regexList'
  | 'directoryList';

export interface SettingEnumOption {
  value: string;
  label: string;
}

export interface SettingsCategoryMeta {
  id: SettingsCategoryId;
  label: string;
  icon: string;
}

export const SETTINGS_CATEGORIES: readonly SettingsCategoryMeta[] = [
  { id: 'general', label: 'General & Output', icon: 'codicon-settings-gear' },
  { id: 'limits', label: 'Size Limits', icon: 'codicon-dashboard' },
  { id: 'security', label: 'Security & Privacy', icon: 'codicon-shield' },
  {
    id: 'presets',
    label: 'Presets, Snapshots & KBs',
    icon: 'codicon-bookmark',
  },
  { id: 'mcp', label: 'MCP & Agent Skills', icon: 'codicon-plug' },
];

export interface SettingCatalogEntry {
  /** Key relative to 'codeContextBuilder.', e.g. 'outputFormat' or 'mcp.enabled'. */
  key: string;
  /** Full VS Code setting ID, e.g. 'codeContextBuilder.mcp.enabled'. */
  fullId: string;
  category: SettingsCategoryId;
  /** Subgroup card title within the category (for Cursor-style grouped cards). */
  groupTitle: string;
  title: string;
  /** Concise 1-2 line description displayed below the title in Cursor style. */
  description: string;
  control: SettingControlKind;
  enumOptions?: readonly SettingEnumOption[];
  min?: number;
  max?: number;
  unitLabel?: string;
  /** True when package.json declares `"scope": "machine"` (User/Machine level only). */
  isMachineScoped: boolean;
  /** True when listed under capabilities.untrustedWorkspaces.restrictedConfigurations. */
  isRestrictedInUntrusted: boolean;
  /** Placeholder hints for map/list editors. */
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}

export const SETTINGS_CATALOG: readonly SettingCatalogEntry[] = [
  // General & Output
  {
    key: 'documentTitle',
    fullId: 'codeContextBuilder.documentTitle',
    category: 'general',
    groupTitle: 'Document Formatting',
    title: 'Document Title',
    description: 'Top-level H1 title of the generated Markdown document.',
    control: 'string',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'outputFormat',
    fullId: 'codeContextBuilder.outputFormat',
    category: 'general',
    groupTitle: 'Document Formatting',
    title: 'Default Output Format',
    description:
      'Markdown uses headings and fenced code blocks. XML emits <context>, <file_tree>, and <file> tags. Sessions or presets can override this.',
    control: 'enum',
    enumOptions: [
      { value: 'markdown', label: 'Markdown' },
      { value: 'xml', label: 'XML' },
    ],
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'treeStyle',
    fullId: 'codeContextBuilder.treeStyle',
    category: 'general',
    groupTitle: 'Document Formatting',
    title: 'Directory Tree Style',
    description:
      'Characters used to render the directory tree (├──/└── or |--/`--).',
    control: 'enum',
    enumOptions: [
      { value: 'unicode', label: 'Unicode (├── / └──)' },
      { value: 'ascii', label: 'ASCII (|-- / `--)' },
    ],
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'respectGitignore',
    fullId: 'codeContextBuilder.respectGitignore',
    category: 'general',
    groupTitle: 'Workspace & Status Bar',
    title: 'Respect .gitignore Rules',
    description:
      'Skip gitignored files during folder selection. Ignored files can still be selected explicitly.',
    control: 'boolean',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'statusBar.enabled',
    fullId: 'codeContextBuilder.statusBar.enabled',
    category: 'general',
    groupTitle: 'Workspace & Status Bar',
    title: 'Show Status Bar Summary',
    description:
      'Display active file count, estimated tokens, and MCP server state in the VS Code status bar.',
    control: 'boolean',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'languageOverrides',
    fullId: 'codeContextBuilder.languageOverrides',
    category: 'general',
    groupTitle: 'Language Overrides',
    title: 'Code-Fence Language Overrides',
    description:
      'Workspace-relative POSIX globs mapped to a Markdown code-fence language. Evaluated top-to-bottom; first match wins.',
    control: 'globStringMap',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
    keyPlaceholder: '**/Dockerfile*',
    valuePlaceholder: 'dockerfile',
  },

  // Size Limits
  {
    key: 'fileSoftLimitKB',
    fullId: 'codeContextBuilder.fileSoftLimitKB',
    category: 'limits',
    groupTitle: 'Per-File Thresholds',
    title: 'Per-File Soft Limit',
    description:
      'Effective file size warning threshold before highlighting large files.',
    control: 'number',
    min: 0,
    unitLabel: 'KB',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'fileHardLimitKB',
    fullId: 'codeContextBuilder.fileHardLimitKB',
    category: 'limits',
    groupTitle: 'Per-File Thresholds',
    title: 'Per-File Hard Limit',
    description:
      'Effective file size error threshold. Blocks bundle generation until resolved.',
    control: 'number',
    min: 0,
    unitLabel: 'KB',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'totalSoftLimitKB',
    fullId: 'codeContextBuilder.totalSoftLimitKB',
    category: 'limits',
    groupTitle: 'Total Bundle Thresholds',
    title: 'Total Bundle Soft Limit',
    description:
      'Generated document size warning threshold (1 KB = 1024 bytes).',
    control: 'number',
    min: 0,
    unitLabel: 'KB',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'totalHardLimitKB',
    fullId: 'codeContextBuilder.totalHardLimitKB',
    category: 'limits',
    groupTitle: 'Total Bundle Thresholds',
    title: 'Total Bundle Hard Limit',
    description:
      'Generated document size error threshold. Blocks generation until reduced.',
    control: 'number',
    min: 0,
    unitLabel: 'KB',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },

  // Security & Privacy
  {
    key: 'sensitiveFiles',
    fullId: 'codeContextBuilder.sensitiveFiles',
    category: 'security',
    groupTitle: 'Sensitive File Globs',
    title: 'Sensitive Files Omit Map',
    description:
      'Workspace-relative POSIX globs mapped to the omission note. Evaluated top-to-bottom; first match wins.',
    control: 'globStringMap',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
    keyPlaceholder: '**/.env*',
    valuePlaceholder: 'Sensitive environment configuration omitted.',
  },
  {
    key: 'enableInlineRedaction',
    fullId: 'codeContextBuilder.enableInlineRedaction',
    category: 'security',
    groupTitle: 'Inline Secret Redaction',
    title: 'Enable Inline Secret Redaction',
    description:
      'Scan outgoing full, range, and diff payloads for secret patterns and replace matches with <REDACTED>.',
    control: 'boolean',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'builtInRedactPatterns',
    fullId: 'codeContextBuilder.builtInRedactPatterns',
    category: 'security',
    groupTitle: 'Inline Secret Redaction',
    title: 'Built-In Credential Patterns',
    description:
      'Include built-in detectors for OpenAI, Anthropic, GitHub, Google, AWS, npm, GitLab, JWT, PEM keys, Slack, Bearer tokens, and connection strings.',
    control: 'boolean',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'redactStrictness',
    fullId: 'codeContextBuilder.redactStrictness',
    category: 'security',
    groupTitle: 'Inline Secret Redaction',
    title: 'Redaction Strictness',
    description:
      'Standard masks high-confidence credentials. Strict also masks generic password/secret/API-key assignments (8+ chars) and AWS secret keys.',
    control: 'enum',
    enumOptions: [
      { value: 'standard', label: 'Standard' },
      { value: 'strict', label: 'Strict' },
    ],
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'redactPatterns',
    fullId: 'codeContextBuilder.redactPatterns',
    category: 'security',
    groupTitle: 'Inline Secret Redaction',
    title: 'Custom Redaction Regexes',
    description:
      'Custom JavaScript regular expressions evaluated with the global flag. Unsafe nested quantifiers and backreferences are rejected.',
    control: 'regexList',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
    keyPlaceholder: 'ACME_SECRET_[A-Z0-9]{16}',
  },
  {
    key: 'scrubReplacements',
    fullId: 'codeContextBuilder.scrubReplacements',
    category: 'security',
    groupTitle: 'Client & Domain Scrubbing',
    title: 'Scrub Replacements',
    description:
      'Literal needle → replacement pairs applied across file paths, trees, titles, notes, and code bodies after secret redaction.',
    control: 'stringMap',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
    keyPlaceholder: 'acme-corp.internal',
    valuePlaceholder: 'example.internal',
  },
  {
    key: 'egressLog.enabled',
    fullId: 'codeContextBuilder.egressLog.enabled',
    category: 'security',
    groupTitle: 'Audit Logging',
    title: 'Enable Egress Audit Log',
    description:
      'Append a SHA-256 audit line to VS Code workspace storage (never the repository) whenever a bundle is copied, exported, snapshotted, or read by MCP.',
    control: 'boolean',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
  },

  // Presets, Snapshots & KBs
  {
    key: 'presets.directories',
    fullId: 'codeContextBuilder.presets.directories',
    category: 'presets',
    groupTitle: 'Preset Discovery',
    title: 'Preset Directories',
    description:
      'Workspace-relative directories searched for *.ctx.yaml presets. New shared presets are written to the first valid directory.',
    control: 'directoryList',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
    keyPlaceholder: '.ccb/presets',
  },
  {
    key: 'snapshots.directory',
    fullId: 'codeContextBuilder.snapshots.directory',
    category: 'presets',
    groupTitle: 'Crystallized Snapshots',
    title: 'Snapshots Directory',
    description:
      'Workspace-relative directory where crystallized context snapshots are saved.',
    control: 'string',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
  },
  {
    key: 'knowledgeBases.globs',
    fullId: 'codeContextBuilder.knowledgeBases.globs',
    category: 'presets',
    groupTitle: 'Knowledge Bases',
    title: 'Knowledge Base Discovery Globs',
    description:
      'Workspace-relative directory globs searched for Knowledge Bases containing manifest.kb.yaml (single-folder workspaces).',
    control: 'directoryList',
    isMachineScoped: false,
    isRestrictedInUntrusted: false,
    keyPlaceholder: '.ccb/kb/*',
  },

  // MCP & Agent Skills
  {
    key: 'mcp.enabled',
    fullId: 'codeContextBuilder.mcp.enabled',
    category: 'mcp',
    groupTitle: 'Loopback MCP Server',
    title: 'Enable Local MCP Server',
    description:
      'Start the loopback MCP server (127.0.0.1) and auto-register it with supported AI editors (VS Code Copilot, Cursor).',
    control: 'boolean',
    isMachineScoped: true,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'mcp.shortName',
    fullId: 'codeContextBuilder.mcp.shortName',
    category: 'mcp',
    groupTitle: 'Loopback MCP Server',
    title: 'MCP Server Short Name',
    description:
      'Short identifier (2–16 chars: a-z, 0-9, _, -) used when registering the MCP server and generating client config.',
    control: 'string',
    isMachineScoped: false,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'mcp.allowUiMutation',
    fullId: 'codeContextBuilder.mcp.allowUiMutation',
    category: 'mcp',
    groupTitle: 'Agent Permissions',
    title: 'Allow AI UI Curation',
    description:
      'Allow AI tools to open and update file selections and line ranges in the Context Builder UI (curate_ui_selection).',
    control: 'boolean',
    isMachineScoped: true,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'mcp.allowPresetMutation',
    fullId: 'codeContextBuilder.mcp.allowPresetMutation',
    category: 'mcp',
    groupTitle: 'Agent Permissions',
    title: 'Allow AI Preset, Snapshot & KB Writes',
    description:
      'Allow AI tools to save presets (*.ctx.yaml or workspace state), crystallize snapshots, and upsert Knowledge Bases (.ccb/kb/). When off, writes are always denied.',
    control: 'boolean',
    isMachineScoped: true,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'mcp.presetMutationPolicy',
    fullId: 'codeContextBuilder.mcp.presetMutationPolicy',
    category: 'mcp',
    groupTitle: 'Agent Permissions',
    title: 'Preset, Snapshot & KB Write Policy',
    description:
      'How MCP writes to Presets, Snapshots & Knowledge Bases are confirmed when writes are allowed (prompt, always, or never).',
    control: 'enum',
    enumOptions: [
      { value: 'prompt', label: 'Prompt (Ask before writing)' },
      { value: 'always', label: 'Always (Write without asking)' },
      { value: 'never', label: 'Never (Deny all writes)' },
    ],
    isMachineScoped: true,
    isRestrictedInUntrusted: true,
  },
  {
    key: 'skills.autoInstallUserSlashCommands',
    fullId: 'codeContextBuilder.skills.autoInstallUserSlashCommands',
    category: 'mcp',
    groupTitle: 'Agent Skills & Slash Commands',
    title: 'Auto-Install Cursor Slash Commands',
    description:
      'Keep user-global Cursor slash commands (~/.cursor/commands/ccb-curate.md, ccb-preset.md, ccb-curate-kb.md, and ccb-skill.md) up to date on startup.',
    control: 'boolean',
    isMachineScoped: true,
    isRestrictedInUntrusted: false,
  },
];

export const SETTINGS_CATALOG_BY_KEY: ReadonlyMap<string, SettingCatalogEntry> =
  new Map(SETTINGS_CATALOG.map((entry) => [entry.key, entry]));
