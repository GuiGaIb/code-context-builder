import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  installWorkspaceSkills,
  isCursorHost,
  syncCursorUserCommands,
  type SkillFs,
} from '../src/skills/skillInstaller';
import {
  MANAGED_MARKER,
  cursorUserCommandFiles,
  renderAgentSkillMd,
  workspaceSkillFiles,
} from '../src/skills/skillTemplates';

interface MemorySkillFs extends SkillFs {
  files: Map<string, string>;
  writes: string[];
  mkdirs: string[];
}

function createMemorySkillFs(): MemorySkillFs {
  const files = new Map<string, string>();
  const writes: string[] = [];
  const mkdirs: string[] = [];
  return {
    files,
    writes,
    mkdirs,
    async readText(targetPath: string): Promise<string | undefined> {
      return files.get(targetPath);
    },
    async writeText(targetPath: string, content: string): Promise<void> {
      files.set(targetPath, content);
      writes.push(targetPath);
    },
    async mkdir(dirPath: string): Promise<void> {
      mkdirs.push(dirPath);
    },
  };
}

describe('skillTemplates & skillInstaller', () => {
  it('interpolates custom mcp.shortName and sanitizes invalid values to ccb', () => {
    const custom = cursorUserCommandFiles('ctx_dev');
    expect(custom.map((f) => f.fileName)).toEqual([
      'ctx_dev-curate.md',
      'ctx_dev-preset.md',
      'ctx_dev-curate-kb.md',
      'ctx_dev-skill.md',
    ]);
    expect(custom[0]?.content).toContain('# /ctx_dev-curate');
    expect(custom[0]?.content).toContain(
      '`ctx_dev` MCP tool `curate_ui_selection`',
    );
    expect(custom[1]?.content).toContain('# /ctx_dev-preset');
    expect(custom[1]?.content).toContain(
      '`ctx_dev` MCP tool `save_context_preset`',
    );
    expect(custom[1]?.content).toContain('mode: "split"');
    expect(custom[2]?.content).toContain('# /ctx_dev-curate-kb');
    expect(custom[2]?.content).toContain('**Role:**');
    expect(custom[2]?.content).toContain('**Key Exports & Contracts:**');
    expect(custom[2]?.content).toContain('**Dependencies & Side Effects:**');
    expect(custom[2]?.content).toContain('**Invariants & Gotchas:**');
    expect(custom[2]?.content).toContain('`curate_ui_selection`');
    expect(custom[2]?.content).toContain('`upsert_knowledge_base`');
    expect(custom[3]?.content).toContain('# /ctx_dev-skill');
    expect(custom[3]?.content).toContain('list_knowledge_bases');
    expect(custom[3]?.content).toContain('upsert_knowledge_base');
    expect(custom[3]?.content).toContain('ctx_dev-curate-kb*');
    expect(custom[3]?.content).toContain('Never stamp');

    const fallback = cursorUserCommandFiles('INVALID NAME!');
    expect(fallback.map((f) => f.fileName)).toEqual([
      'ccb-curate.md',
      'ccb-preset.md',
      'ccb-curate-kb.md',
      'ccb-skill.md',
    ]);
    expect(fallback[0]?.content).toContain(MANAGED_MARKER);
  });

  it('syncs Cursor user commands idempotently using SHA-256 content hashes', async () => {
    const fs = createMemorySkillFs();
    const homeDir = '/home/tester';

    const first = await syncCursorUserCommands(fs, {
      homeDir,
      shortName: 'ccb',
    });
    const expectedCurate = path.join(
      homeDir,
      '.cursor',
      'commands',
      'ccb-curate.md',
    );
    const expectedPreset = path.join(
      homeDir,
      '.cursor',
      'commands',
      'ccb-preset.md',
    );
    const expectedCurateKb = path.join(
      homeDir,
      '.cursor',
      'commands',
      'ccb-curate-kb.md',
    );
    const expectedSkill = path.join(
      homeDir,
      '.cursor',
      'commands',
      'ccb-skill.md',
    );
    expect(first.written).toEqual([
      expectedCurate,
      expectedPreset,
      expectedCurateKb,
      expectedSkill,
    ]);
    expect(first.skipped).toEqual([]);
    expect(fs.writes).toHaveLength(4);
    expect(fs.mkdirs).toHaveLength(1);

    // Second run with unchanged content must perform zero writes and zero mkdirs
    const second = await syncCursorUserCommands(fs, {
      homeDir,
      shortName: 'ccb',
    });
    expect(second.written).toEqual([]);
    expect(second.skipped).toEqual([
      expectedCurate,
      expectedPreset,
      expectedCurateKb,
      expectedSkill,
    ]);
    expect(fs.writes).toHaveLength(4);
    expect(fs.mkdirs).toHaveLength(1);

    // A managed file with a stale template is upgraded. An unmanaged file is not.
    fs.files.set(expectedCurate, `${MANAGED_MARKER}\n# Old v0.3.0 template`);
    const third = await syncCursorUserCommands(fs, {
      homeDir,
      shortName: 'ccb',
    });
    expect(third.written).toEqual([expectedCurate]);
    expect(third.skipped).toEqual([
      expectedPreset,
      expectedCurateKb,
      expectedSkill,
    ]);
    expect(third.userOwned).toEqual([]);
    expect(fs.writes).toHaveLength(5);
  });

  it('preserves a user-owned Cursor command that lacks the managed marker', async () => {
    const fs = createMemorySkillFs();
    const homeDir = '/home/tester';
    const curate = path.join(homeDir, '.cursor', 'commands', 'ccb-curate.md');
    const preset = path.join(homeDir, '.cursor', 'commands', 'ccb-preset.md');
    const curateKb = path.join(
      homeDir,
      '.cursor',
      'commands',
      'ccb-curate-kb.md',
    );
    const skill = path.join(homeDir, '.cursor', 'commands', 'ccb-skill.md');
    const custom = '# My Custom Curate Command\nDo custom steps.';
    fs.files.set(curate, custom);

    const result = await syncCursorUserCommands(fs, {
      homeDir,
      shortName: 'ccb',
    });
    expect(result.written).toEqual([preset, curateKb, skill]);
    expect(result.skipped).toEqual([curate]);
    expect(result.userOwned).toEqual([curate]);
    expect(fs.files.get(curate)).toBe(custom);
  });

  it('overwrites an unmanaged workspace skill only when overwriteUserOwned is set', async () => {
    const fs = createMemorySkillFs();
    const relPath = '.cursor/commands/ccb-curate.md';
    const custom = '# My Custom Curate Command\nDo custom steps.';
    fs.files.set(relPath, custom);

    const kept = await installWorkspaceSkills(fs, {
      target: 'cursor',
      shortName: 'ccb',
    });
    expect(kept.written).not.toContain(relPath);
    expect(kept.skipped).toContain(relPath);
    expect(kept.userOwned).toEqual([relPath]);
    expect(fs.files.get(relPath)).toBe(custom);

    const overwritten = await installWorkspaceSkills(fs, {
      target: 'cursor',
      shortName: 'ccb',
      overwriteUserOwned: true,
    });
    expect(overwritten.written).toContain(relPath);
    expect(fs.files.get(relPath)).toContain(MANAGED_MARKER);
    expect(fs.files.get(relPath)).not.toBe(custom);
  });

  it('installs workspace skills for cursor, vscode, and both targets cleanly', async () => {
    const cursorOnly = createMemorySkillFs();
    const resCursor = await installWorkspaceSkills(cursorOnly, {
      target: 'cursor',
      shortName: 'ccb',
    });
    expect(resCursor.written).toEqual([
      '.cursor/commands/ccb-curate.md',
      '.cursor/commands/ccb-preset.md',
      '.cursor/commands/ccb-curate-kb.md',
      '.cursor/commands/ccb-skill.md',
      '.cursor/rules/code-context.mdc',
      '.cursor/skills/code-context-builder/SKILL.md',
    ]);
    expect(cursorOnly.files.get('.cursor/rules/code-context.mdc')).toContain(
      'list_knowledge_bases',
    );
    expect(cursorOnly.files.get('.cursor/rules/code-context.mdc')).toContain(
      'list_context_presets',
    );
    expect(cursorOnly.files.get('.cursor/rules/code-context.mdc')).toContain(
      '.ccb/kb/',
    );
    expect(cursorOnly.files.get('.cursor/rules/code-context.mdc')).toContain(
      'crystallize_context_snapshot',
    );

    const vscodeOnly = createMemorySkillFs();
    const resVscode = await installWorkspaceSkills(vscodeOnly, {
      target: 'vscode',
      shortName: 'ctx',
    });
    expect(resVscode.written).toEqual([
      '.github/prompts/ctx-curate.prompt.md',
      '.github/prompts/ctx-preset.prompt.md',
      '.github/prompts/ctx-curate-kb.prompt.md',
      '.github/prompts/ctx-skill.prompt.md',
    ]);
    expect(
      vscodeOnly.files.get('.github/prompts/ctx-curate.prompt.md'),
    ).toContain('description:');
    expect(
      vscodeOnly.files.get('.github/prompts/ctx-curate.prompt.md'),
    ).toContain('ctx MCP server');

    const both = createMemorySkillFs();
    const resBoth = await installWorkspaceSkills(both, { target: 'both' });
    expect(resBoth.written).toEqual(
      workspaceSkillFiles('both').map((f) => f.relPath),
    );
    expect(resBoth.written).toHaveLength(10);
    expect(
      workspaceSkillFiles('both').some((file) =>
        file.relPath.startsWith('.claude/'),
      ),
    ).toBe(false);

    // Re-running workspace install is also idempotent
    const repeat = await installWorkspaceSkills(both, { target: 'both' });
    expect(repeat.written).toEqual([]);
    expect(repeat.skipped).toHaveLength(10);
  });

  it('renders SKILL.md frontmatter and installs portable agent bundles', async () => {
    const skill = renderAgentSkillMd('ccb');
    expect(skill.startsWith('---\nname: code-context-builder\n')).toBe(true);
    expect(skill).toContain('description:');
    const closingFence = skill.indexOf('\n---\n');
    expect(closingFence).toBeGreaterThan(0);
    expect(skill.indexOf(MANAGED_MARKER)).toBeGreaterThan(closingFence);
    expect(skill).toContain('`ccb` MCP server');
    expect(skill).toContain('list_knowledge_bases');
    expect(skill).toContain('.ccb/kb/');

    const fs = createMemorySkillFs();
    const first = await installWorkspaceSkills(fs, {
      target: 'all',
      shortName: 'ccb',
    });
    expect(first.written).toEqual(
      expect.arrayContaining([
        '.cursor/skills/code-context-builder/SKILL.md',
        '.claude/skills/code-context-builder/SKILL.md',
        '.cursor/rules/code-context.mdc',
        '.github/prompts/ccb-curate.prompt.md',
        '.github/prompts/ccb-preset.prompt.md',
        '.github/prompts/ccb-curate-kb.prompt.md',
        '.github/prompts/ccb-skill.prompt.md',
      ]),
    );
    expect(first.written).toEqual(
      workspaceSkillFiles('all', 'ccb').map((file) => file.relPath),
    );
    expect(
      fs.files.get('.cursor/skills/code-context-builder/SKILL.md'),
    ).toContain(MANAGED_MARKER);
    expect(fs.files.get('.claude/skills/code-context-builder/SKILL.md')).toBe(
      fs.files.get('.cursor/skills/code-context-builder/SKILL.md'),
    );

    const second = await installWorkspaceSkills(fs, {
      target: 'all',
      shortName: 'ccb',
    });
    expect(second.written).toEqual([]);
    expect(second.skipped).toHaveLength(first.written.length);

    const skillPath = '.cursor/skills/code-context-builder/SKILL.md';
    const custom = '# User skill\nDo not replace.\n';
    fs.files.set(skillPath, custom);
    const third = await installWorkspaceSkills(fs, {
      target: 'all',
      shortName: 'ccb',
    });
    expect(third.userOwned).toEqual([skillPath]);
    expect(third.written).not.toContain(skillPath);
    expect(fs.files.get(skillPath)).toBe(custom);
  });

  it('detects Cursor host by MCP API presence or appName', () => {
    expect(
      isCursorHost({ hasCursorMcpApi: true, appName: 'Visual Studio Code' }),
    ).toBe(true);
    expect(isCursorHost({ hasCursorMcpApi: false, appName: 'Cursor' })).toBe(
      true,
    );
    expect(
      isCursorHost({ hasCursorMcpApi: false, appName: 'Grok Build' }),
    ).toBe(true);
    expect(
      isCursorHost({
        hasCursorMcpApi: false,
        appName: 'grok-build-insiders',
      }),
    ).toBe(true);
    expect(
      isCursorHost({ hasCursorMcpApi: false, appName: 'Visual Studio Code' }),
    ).toBe(false);
    expect(isCursorHost({ hasCursorMcpApi: false, appName: 'Windsurf' })).toBe(
      false,
    );
  });
});
