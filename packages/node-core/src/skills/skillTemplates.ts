import { createHash } from 'node:crypto';
import { sanitizeMcpShortName } from '@ccb/core/config';
import { KB_MULTI_ROOT_MESSAGE } from '@ccb/core/knowledgeBase';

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

export function renderCurateKbCommand(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    MANAGED_MARKER,
    `# /${shortName}-curate-kb — Curate High-Density Knowledge Base Summaries`,
    '',
    'Trace the requested domain or lens (or inspect an existing Knowledge Base for stale entries) and stage compact architectural file summaries for review.',
    '',
    '## Workflow',
    `1. Call \`${shortName}\` MCP tool \`list_knowledge_bases\` first when refreshing an existing KB or checking for \`staleCount > 0\`.`,
    `2. Trace the full slice across schemas, entry points, callers, and tests (use \`find_related_files\` when helpful) before writing summaries.`,
    '3. Write every file summary in `mode: "description"` using the strict **4-bullet High-Density Summary Rubric**:',
    '   - **Role:** 1-sentence architectural purpose in this lens.',
    '   - **Key Exports & Contracts:** Primary functions, classes, types, or endpoints.',
    '   - **Dependencies & Side Effects:** Upstream/downstream collaborators, I/O, state mutations.',
    '   - **Invariants & Gotchas:** Edge cases, auth/validation rules, ordering constraints.',
    '4. Set `documentTitle` to the proposed Knowledge Base **Name** and `documentPreamble` to the proposed Knowledge Base **Description**.',
    `5. **Default staging vs. disk persistence:** Call \`curate_ui_selection\` with \`action: "replace"\`, every entry in \`mode: "description"\`, and \`revealPanel: true\` so the developer can review and click **KB → Save Descriptions to KB...**.`,
    `6. Call \`upsert_knowledge_base\` directly **only** when the user explicitly asks to save, persist, or sync a Knowledge Base on disk.`,
    '',
  ].join('\n');
}

export function renderVscodeCurateKbPrompt(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    `description: Curate high-density Knowledge Base summaries (mode: description) via the ${shortName} MCP server`,
    '---',
    renderCurateKbCommand(shortName),
  ].join('\n');
}

export function renderSkillGeneratorCommand(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    MANAGED_MARKER,
    `# /${shortName}-skill — Scaffold a Custom Workflow Skill`,
    '',
    'Author a custom workflow skill or slash command that combines Code Context Builder with Git, workspace CLIs (`nx`, `pnpm`, test runners), and other active MCP tools.',
    '',
    '## Target Auto-Detection',
    '1. Inspect existing repository folders (`.cursor/commands/`, `.cursor/skills/`, `.github/prompts/`, `.claude/skills/`) to match the workspace convention.',
    '2. Ask **1 brief clarifying question** only if multiple conventions exist or none exist.',
    '',
    '## Safety Guardrails',
    `- **Never overwrite** Code Context Builder's installer-managed files: \`${shortName}-curate*\`, \`${shortName}-preset*\`, \`${shortName}-curate-kb*\`, \`${shortName}-skill*\`, \`.cursor/rules/code-context.mdc\`, or \`*/skills/code-context-builder/SKILL.md\`.`,
    `- **Never stamp** \`${MANAGED_MARKER}\` into user-authored skills or commands.`,
    '',
    `## CCB Capability Reference (MCP server \`${shortName}\`)`,
    '',
    '### Tools (10)',
    '- `get_active_context` (`workspaceFolder`, `outputFormat`, `includeBlocked`, `partId`) — Read the active Markdown or XML bundle.',
    '- `generate_context_bundle` (`workspaceFolder`, `paths`, `rangesByFile`, `notesByFile`, `customRoot`, `documentTitle`, `documentPreamble`, `taskTemplateId`, `taskCustomText`, `scrubReplacements`, `outputFormat`) — Render a stateless bundle.',
    '- `find_related_files` (`workspaceFolder`, `path`, `customRoot`) — Trace static imports and LSP definitions/references.',
    '- `list_context_presets` (`workspaceFolder`) — List workspace-state and `*.ctx.yaml` presets.',
    '- `get_preset_context` (`workspaceFolder`, `name`, `scope`, `filePath`, `partId`, `outputFormat`) — Render a named standalone or split preset.',
    '- `save_context_preset` (`workspaceFolder`, `name`, `scope`, `filePath`, `overwrite`, `mode`, `documentTitle`, `documentPreamble`, `taskTemplateId`, `taskCustomText`, `scrubReplacements`, `customRoot`, `targetPartMaxKB`, `targetDirectory`, `outputFormat`, `entries`, `parts`, `openInUi`) — Create or update a preset.',
    '- `crystallize_context_snapshot` (`workspaceFolder`, `source`, `presetName`, `scope`, `filePath`, `outputFormat`, `snapshotsDir`) — Stamp an immutable Git-SHA snapshot.',
    '- `curate_ui_selection` (`workspaceFolder`, `action`, `mode`, `entries`, `parts`, `targetPartMaxKB`, `customRoot`, `documentTitle`, `documentPreamble`, `taskTemplateId`, `taskCustomText`, `scrubReplacements`, `revealPanel`, `outputFormat`) — Stage standalone or split context in the UI.',
    `- \`list_knowledge_bases\` (\`workspaceFolder\`, \`kbDir\`, \`statusFilter\`, \`includeDescriptions\`) — Discover \`.ccb/kb/*\` Knowledge Bases and SHA-256 staleness status (\`fresh\`, \`stale\`, \`missing_target\`). ${KB_MULTI_ROOT_MESSAGE}`,
    `- \`upsert_knowledge_base\` (\`workspaceFolder\`, \`kbDir\`, \`slug\`, \`name\`, \`description\`, \`entries\`, \`deletePaths\`, \`openInUi\`) — Create or update \`manifest.kb.yaml\` and \`*.kb.md\` artifacts with fresh SHA-256 hashes. Protected by \`mcp.allowPresetMutation\` and \`mcp.presetMutationPolicy\`. ${KB_MULTI_ROOT_MESSAGE}`,
    '',
    '### Artifact Conventions',
    '- **Knowledge Bases:** `.ccb/kb/<slug>/manifest.kb.yaml` (`schemaVersion: 1`, `name`, optional `description`, optional `targetRoot`) and `<targetPath>.kb.md` with YAML frontmatter (`schemaVersion: 1`, `targetPath`, `sourceSha256`, `sourceBytes`, `updatedAt`) + Markdown summary body.',
    '- **Presets:** `.ccb/presets/*.ctx.yaml` (`version: 1`, `name`, `mode: standalone|split`, `customRoot`, `documentTitle`, optional `documentPreamble`, `files` or `parts`). Legacy `.code-context/presets/` is still read for backwards compatibility.',
    '- **Snapshots:** `.ccb/snapshots/` (immutable Git-SHA-stamped `.md` or `.xml` exports; legacy `.code-context/snapshots/` is still read for backwards compatibility).',
    '',
  ].join('\n');
}

export function renderVscodeSkillGeneratorPrompt(
  rawShortName?: string,
): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    `description: Scaffold a custom workflow skill combining the ${shortName} MCP server with repo CLIs and other tools`,
    '---',
    renderSkillGeneratorCommand(shortName),
  ].join('\n');
}

export function renderAgentSkillMd(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    'name: code-context-builder',
    `description: "Curate high-signal code context bundles, inspect *.ctx.yaml presets and .ccb/kb/ Knowledge Bases, trace related imports/callers, and crystallize context snapshots via the ${shortName} MCP server."`,
    '---',
    MANAGED_MARKER,
    '',
    '# Code Context Builder Skill',
    '',
    `Use the \`${shortName}\` MCP server whenever the user asks to curate code context, prepare files/ranges for architectural review, inspect or update \`*.ctx.yaml\` presets or \`.ccb/kb/\` Knowledge Bases, find related files, or export context snapshots.`,
    '',
    '## Recommended Workflow',
    '1. Call `list_knowledge_bases` and `list_context_presets` (or `get_active_context`) first to inspect existing workspace context. Call out stale KB entries whenever `staleCount > 0`.',
    '2. Use `find_related_files` to trace imports, callers (`imported-by`), and test pairs around target modules.',
    '3. Prefer high-signal slices (`mode: "ranges"`, `"outline"`, `"diff"`, or `"description"`) over dumping entire large files, and attach concise `documentPreamble`, file `description`, or range `prependedText` notes.',
    '4. Stage selections in the UI with `curate_ui_selection` (`mode: "split"` and `parts` when the bundle would exceed ~190 KB), or persist reusable artifacts into `.ccb/presets/`, `.ccb/snapshots/`, and `.ccb/kb/` (legacy `.code-context/` paths remain readable) with `save_context_preset`, `crystallize_context_snapshot`, or `upsert_knowledge_base` when requested.',
    '',
  ].join('\n');
}

export function renderCursorWorkspaceRule(rawShortName?: string): string {
  const shortName = sanitizeMcpShortName(rawShortName);
  return [
    '---',
    'description: Use Code Context Builder MCP presets, Knowledge Bases, and active context before broad workspace searches',
    'alwaysApply: true',
    '---',
    MANAGED_MARKER,
    '# Code Context Builder Guidance',
    '',
    `This workspace uses **Code Context Builder** (MCP server \`${shortName}\`).`,
    '',
    '- Before running broad grep searches to understand a subsystem, check `list_knowledge_bases` (`.ccb/kb/*/manifest.kb.yaml`), `list_context_presets` (`*.ctx.yaml` in `.ccb/presets/`, legacy `.code-context/presets/` also read), or read `context://active` via `get_active_context`—a curated architectural slice or summary may already exist.',
    '- When `list_knowledge_bases` reports `staleCount > 0`, highlight the stale KB entries to the developer before relying on their summaries (and suggest refreshing them with `/' +
      shortName +
      '-curate-kb`).',
    '- When using `get_preset_context` on a `split` preset, inspect part summaries first or pass `partId` to fetch one part at a time.',
    '- Use `curate_ui_selection` (`mode: "split"` and `parts` when a slice would exceed ~190 KB) or `save_context_preset` to share curated slices with the developer, `upsert_knowledge_base` (only when asked to persist to `.ccb/kb/`), and `crystallize_context_snapshot` to freeze point-in-time snapshots in `.ccb/snapshots/` (legacy `.code-context/snapshots/` also read).',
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
    {
      fileName: `${shortName}-curate-kb.md`,
      content: renderCurateKbCommand(shortName),
    },
    {
      fileName: `${shortName}-skill.md`,
      content: renderSkillGeneratorCommand(shortName),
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
      {
        relPath: `.github/prompts/${shortName}-curate-kb.prompt.md`,
        content: renderVscodeCurateKbPrompt(shortName),
      },
      {
        relPath: `.github/prompts/${shortName}-skill.prompt.md`,
        content: renderVscodeSkillGeneratorPrompt(shortName),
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
