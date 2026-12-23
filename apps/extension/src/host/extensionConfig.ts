import * as vscode from 'vscode';
import { normalizeConfig } from '@ccb/core/config';
import type { ExtensionConfig } from '@ccb/core/protocol';

/** Read `codeContextBuilder.*` settings. Missing MCP flags stay at their defaults. */
export function readExtensionConfig(): ExtensionConfig {
  const section = vscode.workspace.getConfiguration('codeContextBuilder');
  return normalizeConfig({
    documentTitle: section.get('documentTitle'),
    treeStyle: section.get('treeStyle'),
    respectGitignore: section.get('respectGitignore'),
    fileSoftLimitKB: section.get('fileSoftLimitKB'),
    fileHardLimitKB: section.get('fileHardLimitKB'),
    totalSoftLimitKB: section.get('totalSoftLimitKB'),
    totalHardLimitKB: section.get('totalHardLimitKB'),
    sensitiveFiles: section.get('sensitiveFiles'),
    languageOverrides: section.get('languageOverrides'),
    outputFormat: section.get('outputFormat'),
    statusBar: { enabled: section.get('statusBar.enabled') },
    enableInlineRedaction: section.get('enableInlineRedaction'),
    builtInRedactPatterns: section.get('builtInRedactPatterns'),
    redactStrictness: section.get('redactStrictness'),
    redactPatterns: section.get('redactPatterns'),
    scrubReplacements: section.get('scrubReplacements'),
    mcp: {
      enabled: section.get('mcp.enabled'),
      allowUiMutation: section.get('mcp.allowUiMutation'),
      allowPresetMutation: section.get('mcp.allowPresetMutation'),
      presetMutationPolicy: section.get('mcp.presetMutationPolicy'),
      shortName: section.get('mcp.shortName'),
    },
    egressLog: {
      enabled: section.get('egressLog.enabled'),
    },
    presets: {
      directories: section.get('presets.directories'),
    },
    snapshots: {
      directory: section.get('snapshots.directory'),
    },
    knowledgeBases: {
      globs: section.get('knowledgeBases.globs'),
    },
    skills: {
      autoInstallUserSlashCommands: section.get(
        'skills.autoInstallUserSlashCommands',
      ),
    },
  });
}
