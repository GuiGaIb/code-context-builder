import { Buffer } from 'node:buffer';
import * as os from 'node:os';
import * as vscode from 'vscode';
import {
  createNodeSkillFs,
  installWorkspaceSkills,
  isCursorHost,
  syncCursorUserCommands,
  type SkillFs,
} from '@ccb/node-core/skills/skillInstaller';
import type { WorkspaceSkillTarget } from '@ccb/node-core/skills/skillTemplates';
import { pickWorkspaceFolder } from './activeSession';
import { readExtensionConfig } from './extensionConfig';
import { joinWorkspaceRelPath } from './vscodeWorkspaceFs';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function startSkillProvisioning(
  context: vscode.ExtensionContext,
): vscode.Disposable {
  const syncIfEnabled = (): void => {
    const config = readExtensionConfig();
    if (!config.skills.autoInstallUserSlashCommands || !hostIsCursor()) {
      return;
    }
    void syncCursorUserCommands(createNodeSkillFs(), {
      homeDir: os.homedir(),
      shortName: config.mcp.shortName,
    }).catch(() => undefined);
  };

  syncIfEnabled();

  const subscription = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration(
        'codeContextBuilder.skills.autoInstallUserSlashCommands',
      ) ||
      event.affectsConfiguration('codeContextBuilder.mcp.shortName')
    ) {
      syncIfEnabled();
    }
  });
  context.subscriptions.push(subscription);
  return subscription;
}

export async function installWorkspaceSkillsCommand(): Promise<void> {
  const folder = await pickWorkspaceFolder(
    'Open a workspace folder before installing workspace skills.',
  );
  if (folder === undefined) {
    return;
  }

  interface SkillTargetItem extends vscode.QuickPickItem {
    target: WorkspaceSkillTarget;
  }
  const picked = await vscode.window.showQuickPick<SkillTargetItem>(
    [
      {
        target: 'all',
        label: 'All IDEs & Agents',
        description:
          '.cursor/rules, .cursor/skills, .github/prompts, and .claude/skills',
        detail:
          'Install Cursor rules and skills, VS Code Copilot prompts, and the Claude Code skill bundle.',
      },
      {
        target: 'cursor',
        label: 'Cursor',
        description:
          '.cursor/commands/, .cursor/rules/ + .cursor/skills/code-context-builder/SKILL.md',
        detail:
          'Install Cursor slash commands (/ccb-curate, /ccb-preset, /ccb-curate-kb, /ccb-skill), workspace guidance, and the portable SKILL.md bundle.',
      },
      {
        target: 'vscode',
        label: 'VS Code GitHub Copilot',
        description: '.github/prompts/',
        detail:
          'Install Copilot prompt files (/ccb-curate, /ccb-preset, /ccb-curate-kb, /ccb-skill) in .github/prompts/.',
      },
      {
        target: 'claude',
        label: 'Claude Code',
        description: '.claude/skills/code-context-builder/SKILL.md',
        detail:
          'Install the portable Claude Code skill that discovers Code Context Builder tools.',
      },
    ],
    {
      title: 'Install Workspace Agent Skills & Slash Commands',
      placeHolder: `Choose target IDE files to install into "${folder.name}"`,
    },
  );
  if (picked === undefined) {
    return;
  }

  const config = readExtensionConfig();
  const skillFs = createWorkspaceSkillFs(folder);
  const installOptions = {
    target: picked.target,
    shortName: config.mcp.shortName,
  };
  const result = await installWorkspaceSkills(skillFs, installOptions);
  let written = result.written;
  let kept = result.userOwned;

  if (result.userOwned.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `These Code Context Builder files were customized and will be kept unless you overwrite them: ${result.userOwned.join(', ')}`,
      'Overwrite',
      'Keep my files',
    );
    if (choice === 'Overwrite') {
      const overwritten = await installWorkspaceSkills(skillFs, {
        ...installOptions,
        overwriteUserOwned: true,
      });
      written = [...written, ...overwritten.written];
      kept = [];
    }
  }

  if (written.length === 0 && kept.length === 0) {
    void vscode.window.showInformationMessage(
      `All ${result.skipped.length} Code Context Builder skill/command file(s) in "${folder.name}" are already up to date.`,
    );
    return;
  }

  const installed =
    written.length === 0
      ? ''
      : `Installed ${written.length} Code Context Builder skill/command file(s) in "${folder.name}" (${written.join(', ')}).`;
  const preserved =
    kept.length === 0
      ? ''
      : `Kept ${kept.length} customized file(s): ${kept.join(', ')}.`;
  void vscode.window.showInformationMessage(
    [installed, preserved].filter((part) => part !== '').join(' '),
  );
}

function hostIsCursor(): boolean {
  const cursorApi = (vscode as unknown as { cursor?: { mcp?: unknown } })
    .cursor;
  return isCursorHost({
    hasCursorMcpApi: cursorApi?.mcp !== undefined,
    appName: vscode.env.appName,
  });
}

function createWorkspaceSkillFs(folder: vscode.WorkspaceFolder): SkillFs {
  return {
    async readText(relPath: string): Promise<string | undefined> {
      try {
        const bytes = await vscode.workspace.fs.readFile(
          joinWorkspaceRelPath(folder.uri, relPath),
        );
        return decoder.decode(bytes);
      } catch {
        return undefined;
      }
    },
    async writeText(relPath: string, content: string): Promise<void> {
      await vscode.workspace.fs.writeFile(
        joinWorkspaceRelPath(folder.uri, relPath),
        Buffer.from(encoder.encode(content)),
      );
    },
    async mkdir(relDir: string): Promise<void> {
      await vscode.workspace.fs.createDirectory(
        joinWorkspaceRelPath(folder.uri, relDir),
      );
    },
  };
}
