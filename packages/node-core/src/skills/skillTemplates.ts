import { createHash } from 'node:crypto';
import { sanitizeMcpShortName } from '@ccb/core/config';

export const MANAGED_MARKER = '<!-- code-context-builder:managed -->';

export type WorkspaceSkillTarget =
  | 'cursor'
  | 'vscode'
  | 'claude'
  | 'all'
  | 'both';

export interface RenderedSkillFile {
  relPath: string;
  content: string;
}

export interface RenderedUserCommandFile {
  fileName: string;
  content: string;
}

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function renderCurateCommand(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    MANAGED_MARKER,
    `# /${shortName}-curate — Curate Active Code Context`,
    '',
    'Trace the feature, bugfix, or architectural slice requested by the user and populate the active Code Context Builder selection.',
    '',
    '## Workflow',
    '1. Search and trace the full path across schemas, entry points, controllers, callers, and tests before selecting files.',
    '2. Keep context high-signal and compact:',
    '   - Use `mode: "ranges"` with tight line spans (for example `L15:60`) and `prependedText` explanations on large files rather than dumping entire files.',
    '   - Use `mode: "full"` for small, core definitions or types.',
    '   - Use `mode: "diff"` when the user is asking about uncommitted or branch changes.',
    '3. Draft a concise architectural `documentPreamble` summarizing how the components interact.',
    `4. When the curated context would exceed ~190 KB, call the \`${shortName}\` MCP tool \`curate_ui_selection\` with \`mode: "split"\`, \`targetPartMaxKB: 190\`, \`parts\`, \`action: "replace"\` (or \`"append"\`), and \`revealPanel: true\`. Each file belongs to only one part. This stages the bundle in the UI without writing a preset.`,
    `5. Otherwise call \`curate_ui_selection\` with \`action: "replace"\` (or \`"append"\` if the user asked to add to the current selection) and \`revealPanel: true\`.`,
    '6. Never include sensitive files (like `.env` or private keys) in full or range mode—leave them in `description` mode.',
    '',
  ].join('\n');
}

export function renderPresetCommand(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    MANAGED_MARKER,
    `# /${shortName}-preset — Curate & Save Reusable *.ctx.yaml Preset`,
    '',
    'Trace the requested feature, PR, or subsystem and persist it as a reusable Code Context Builder preset.',
    '',
    '## Workflow',
    '1. Identify the minimal, highest-signal set of files and tight line ranges (`L15:60`) with `prependedText` / `prependedFileText` explanations.',
    '2. Draft a concise architectural `documentPreamble` describing entry points and data flow.',
    '3. Choose standalone vs. split mode:',
    '   - If the curated context is compact, use `mode: "standalone"` with `entries`.',
    '   - If the curated context would exceed ~190 KB, use `mode: "split"`, `targetPartMaxKB: 190`, and group files logically into `parts` (each file belongs to only one part).',
    `4. Call the \`${shortName}\` MCP tool \`save_context_preset\` with \`scope: "shared"\` (unless the user asked for \`"local"\`) and \`openInUi: true\` so the \`*.ctx.yaml\` file is saved and displayed in the IDE.`,
    '',
  ].join('\n');
}

export function renderVscodeCuratePrompt(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    `description: Curate a high-signal Code Context Builder selection via the ${shortName} MCP server`,
    '---',
    renderCurateCommand(shortName),
  ].join('\n');
}

export function renderVscodePresetPrompt(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    `description: Curate and save a reusable *.ctx.yaml Code Context Builder preset via the ${shortName} MCP server`,
    '---',
    renderPresetCommand(shortName),
  ].join('\n');
}

export function renderAgentSkillMd(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    'name: code-context-builder',
    `description: "Curate high-signal code context bundles, inspect *.ctx.yaml presets, trace related imports/callers, and crystallize context snapshots via the ${shortName} MCP server."`,
    '---',
    MANAGED_MARKER,
    '',
    '# Code Context Builder Skill',
    '',
    `Use the \`${shortName}\` MCP server whenever the user asks to curate code context, prepare files/ranges for architectural review, inspect or update \`*.ctx.yaml\` presets, find related files, or export context snapshots.`,
    '',
    '## Recommended Workflow',
    '1. Call `list_context_presets` or `get_active_context` first to inspect existing workspace context.',
    '2. Use `find_related_files` to trace imports, callers (`imported-by`), and test pairs around target modules.',
    '3. Prefer high-signal slices (`mode: "ranges"`, `"outline"`, or `"diff"`) over dumping entire large files, and attach concise `documentPreamble`, file `description`, or range `prependedText` notes.',
    '4. Stage selections in the UI with `curate_ui_selection` (`mode: "split"` and `parts` when the bundle would exceed ~190 KB), or persist reusable bundles with `save_context_preset` / `crystallize_context_snapshot` when requested.',
    '',
  ].join('\n');
}

export function renderCursorWorkspaceRule(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    'description: Use Code Context Builder MCP presets and active context before broad workspace searches',
    'alwaysApply: true',
    '---',
    MANAGED_MARKER,
    '# Code Context Builder Guidance',
    '',
    `This workspace uses **Code Context Builder** (MCP server \`${shortName}\`).`,
    '',
    '- Before running broad grep searches to understand a subsystem, check `list_context_presets` (`*.ctx.yaml` in `.code-context/presets/`) or read `context://active` via `get_active_context`—a curated architectural slice may already exist.',
    '- When using `get_preset_context` on a `split` preset, inspect part summaries first or pass `partId` to fetch one part at a time.',
    '- Use `curate_ui_selection` (`mode: "split"` and `parts` when a slice would exceed ~190 KB) or `save_context_preset` to share curated slices with the developer, and `crystallize_context_snapshot` to freeze point-in-time snapshots in `.code-context/snapshots/`.',
    '',
  ].join('\n');
}

export function cursorUserCommandFiles(
  rawShortName?: string,
): RenderedUserCommandFile[] {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    {
      fileName: `${shortName}-curate.md`,
      content: renderCurateCommand(shortName),
    },
    {
      fileName: `${shortName}-preset.md`,
      content: renderPresetCommand(shortName),
    },
  ];
}

const AGENT_SKILL_REL_PATH = '.cursor/skills/code-context-builder/SKILL.md';
const CLAUDE_SKILL_REL_PATH = '.claude/skills/code-context-builder/SKILL.md';

export function workspaceSkillFiles(
  target: WorkspaceSkillTarget,
  rawShortName?: string,
): RenderedSkillFile[] {
  const shortName = sanitizeMcpShortName(rawShortName);
  const includeCursor =
    target === 'cursor' || target === 'both' || target === 'all';
  const includeVscode =
    target === 'vscode' || target === 'both' || target === 'all';
  const includeClaude = target === 'claude' || target === 'all';
  const files: RenderedSkillFile[] = [];
  if (includeCursor) {
    for (const cmd of cursorUserCommandFiles(shortName)) {
      files.push({
        relPath: `.cursor/commands/${cmd.fileName}`,
        content: cmd.content,
      });
    }
    files.push({
      relPath: '.cursor/rules/code-context.mdc',
      content: renderCursorWorkspaceRule(shortName),
    });
    files.push({
      relPath: AGENT_SKILL_REL_PATH,
      content: renderAgentSkillMd(shortName),
    });
  }
  if (includeVscode) {
    files.push(
      {
        relPath: `.github/prompts/${shortName}-curate.prompt.md`,
        content: renderVscodeCuratePrompt(shortName),
      },
      {
        relPath: `.github/prompts/${shortName}-preset.prompt.md`,
        content: renderVscodePresetPrompt(shortName),
      },
    );
  }
  if (includeClaude) {
    files.push({
      relPath: CLAUDE_SKILL_REL_PATH,
      content: renderAgentSkillMd(shortName),
    });
  }
  return dedupeSkillFiles(files);
}

function dedupeSkillFiles(
  files: readonly RenderedSkillFile[],
): RenderedSkillFile[] {
  const seen = new Set<string>();
  const result: RenderedSkillFile[] = [];
  for (const file of files) {
    if (seen.has(file.relPath)) {
      continue;
    }
    seen.add(file.relPath);
    result.push(file);
  }
  return result;
}
