import * as vscode from 'vscode';
import { readExtensionConfig } from './extensionConfig';
import { onDidChangeBuilderSession } from '@ccb/node-core/BuilderSession';
import { resolveActiveBuilderTarget } from './activeSession';
import {
  presentStatusBar,
  type StatusBarView,
  type StatusBundleView,
} from './statusBarModel';
import { warnInvalidRedactPatterns } from './redactWarnings';
import {
  isMcpActive,
  mcpListenPort,
  onMcpActiveChanged,
} from '@ccb/node-core/mcp/mcpSignals';
import type { ExtensionConfig } from '@ccb/core/protocol';

const REFRESH_MS = 300;

/**
 * Native status item for the active builder session.
 * The bearer token is never written into the text or tooltip.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100,
    );
    this.item.name = 'Code Context Builder';
    this.item.command = 'codeContextBuilder.open';
    this.subscriptions.push(
      this.item,
      onDidChangeBuilderSession(() => {
        this.schedule();
      }),
      onMcpActiveChanged(() => {
        this.schedule();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('codeContextBuilder')) {
          return;
        }
        warnInvalidRedactPatterns(readExtensionConfig());
        this.schedule();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.schedule();
      }),
    );
    warnInvalidRedactPatterns(readExtensionConfig());
    this.schedule();
  }

  dispose(): void {
    this.generation += 1;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  private schedule(): void {
    const config = readExtensionConfig();
    this.generation += 1;
    const generation = this.generation;
    if (!config.statusBar.enabled) {
      this.item.hide();
      return;
    }
    this.item.show();
    const active = resolveActiveBuilderTarget();
    const folderName = activeFolderLabel(active);
    const snapshot = active?.session.snapshot;
    this.applyView(
      presentStatusBar({
        folderName,
        fileCount: snapshot?.files.length ?? 0,
        presetName: snapshot?.activePresetName,
        totalSoftLimitKB: config.totalSoftLimitKB,
        totalHardLimitKB: config.totalHardLimitKB,
        mcpActive: isMcpActive(),
        mcpPort: mcpListenPort(),
        ...(snapshot?.isPanelOpen === true && snapshot.telemetry !== undefined
          ? { telemetry: snapshot.telemetry }
          : {}),
      }),
    );
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.renderBundle(config, generation);
    }, REFRESH_MS);
  }

  private async renderBundle(
    config: ExtensionConfig,
    generation: number,
  ): Promise<void> {
    if (
      generation !== this.generation ||
      !readExtensionConfig().statusBar.enabled
    ) {
      return;
    }
    const active = resolveActiveBuilderTarget();
    const folderName = activeFolderLabel(active);
    const snapshot = active?.session.snapshot;
    const count = snapshot?.files.length ?? 0;
    if (active === undefined || count === 0) {
      this.applyView(
        shellView(config, folderName, count, snapshot?.activePresetName),
      );
      return;
    }
    if (snapshot?.isPanelOpen === true && snapshot.telemetry !== undefined) {
      this.applyView(
        presentStatusBar({
          folderName,
          fileCount: count,
          presetName: snapshot.activePresetName,
          totalSoftLimitKB: config.totalSoftLimitKB,
          totalHardLimitKB: config.totalHardLimitKB,
          mcpActive: isMcpActive(),
          mcpPort: mcpListenPort(),
          telemetry: snapshot.telemetry,
        }),
      );
      return;
    }
    let result: StatusBundleView;
    try {
      if (snapshot?.mode === 'split' && (snapshot.parts?.length ?? 0) > 0) {
        const split = await active.session.bundleActiveSplit();
        result = {
          ok: split.ok,
          totalDocBytes: split.totalDocBytes,
          estimatedTokens: split.totalEstimatedTokens,
          redactedMatchCount: split.totalRedactedMatchCount,
          copyBlockers: split.copyBlockers,
          errors: split.errors,
          warnings: split.warnings,
        };
      } else {
        result = await active.session.bundleActive();
      }
    } catch {
      if (
        generation !== this.generation ||
        !readExtensionConfig().statusBar.enabled
      ) {
        return;
      }
      this.applyView(
        shellView(
          config,
          folderName,
          count,
          snapshot?.activePresetName,
          'Could not refresh the context bundle.',
        ),
      );
      return;
    }
    if (
      generation !== this.generation ||
      !readExtensionConfig().statusBar.enabled
    ) {
      return;
    }
    this.applyView(
      presentStatusBar({
        folderName,
        fileCount: count,
        presetName: snapshot?.activePresetName,
        totalSoftLimitKB: config.totalSoftLimitKB,
        totalHardLimitKB: config.totalHardLimitKB,
        mcpActive: isMcpActive(),
        mcpPort: mcpListenPort(),
        bundle: result,
      }),
    );
  }

  private applyView(view: StatusBarView): void {
    this.item.text = view.text;
    this.item.backgroundColor = themeBackground(view.background);
    const markdown = new vscode.MarkdownString(
      view.tooltipLines.join('\n\n'),
      true,
    );
    markdown.isTrusted = {
      enabledCommands: [
        'codeContextBuilder.open',
        'codeContextBuilder.copyActiveContext',
        'codeContextBuilder.copyMcpConfig',
      ],
    };
    this.item.tooltip = markdown;
  }
}

function activeFolderLabel(
  active: ReturnType<typeof resolveActiveBuilderTarget>,
): string | undefined {
  if (active === undefined) {
    return undefined;
  }
  return active.session.isMultiRoot
    ? active.session.folderName
    : active.folder.name;
}

function shellView(
  config: ExtensionConfig,
  folderName: string | undefined,
  count: number,
  presetName: string | undefined,
  problem?: string,
): StatusBarView {
  return presentStatusBar({
    folderName,
    fileCount: count,
    presetName,
    totalSoftLimitKB: config.totalSoftLimitKB,
    totalHardLimitKB: config.totalHardLimitKB,
    mcpActive: isMcpActive(),
    mcpPort: mcpListenPort(),
    ...(problem !== undefined ? { problem } : {}),
  });
}

function themeBackground(
  background: StatusBarView['background'],
): vscode.ThemeColor | undefined {
  if (background === 'error') {
    return new vscode.ThemeColor('statusBarItem.errorBackground');
  }
  if (background === 'warning') {
    return new vscode.ThemeColor('statusBarItem.warningBackground');
  }
  return undefined;
}
