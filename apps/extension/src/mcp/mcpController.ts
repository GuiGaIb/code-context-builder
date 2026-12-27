import * as vscode from 'vscode';
import { redactorFor } from '@ccb/core/config';
import {
  MULTI_ROOT_SCOPE_ID,
  MULTI_ROOT_SESSION_KEY,
  unifiedScopeLabel,
} from '@ccb/core/multiRootPaths';
import { ensureUnifiedBuilderSession } from '../host/activeSession';
import {
  getBuilderSession,
  getOrCreateBuilderSession,
  type BuilderSession,
} from '@ccb/node-core/BuilderSession';
import {
  CompositeWorkspaceAccess,
  mountWorkspaceFolders,
} from '../host/compositeWorkspaceFs';
import { resolveSnapshotHostFolder } from '../host/unifiedPresetStore';
import { subscribeCtxYamlChanges } from '../host/ctxYamlWatcher';
import {
  createFolderKnowledgeBaseStore,
  emitKnowledgeBasesChanged,
} from '../host/vscodeKbWorkspaceFs';
import type { KnowledgeBaseStore } from '@ccb/node-core/knowledgeBaseStore';
import { recordEgress as writeEgressRecord } from '../host/egressLogger';
import { readExtensionConfig } from '../host/extensionConfig';
import type { EgressRecordInput } from '@ccb/node-core/egressLog';
import {
  findRelatedFiles,
  type RelatedFileCandidate,
} from '../host/relatedFiles';
import { crystallizeSnapshot } from '../host/snapshotExporter';
import {
  createFolderPresetStore,
  emitPresetsChanged,
} from '../host/vscodePresetStore';
import {
  createVscodeWorkspaceFs,
  workspaceFolderKey,
  workspacePathFromUri,
} from '../host/vscodeWorkspaceFs';
import { ContextBuilderPanel } from '../panel/ContextBuilderPanel';
import type { ContextPreset, ExtensionConfig } from '@ccb/core/protocol';
import type {
  McpCrystallizeInput,
  McpCrystallizeResult,
  McpToolHost,
  McpWorkspace,
  McpWriteApprovalRequest,
} from '@ccb/node-core/mcp/mcpTools';
import { confirmMcpWriteApproval, inferActionType } from './mcpWriteApprovals';
import { createContextMcpServer } from '@ccb/node-core/mcp/mcpTools';
import {
  disposeMcpHttpServer,
  startMcpHttpServer,
  type McpHttpServer,
} from '@ccb/node-core/mcp/mcpHttpServer';
import type { IdeNamespace } from '@ccb/node-core/mcp/ideApis';
import {
  IdeRegistration,
  mcpClaudeCliCommand,
  mcpClientConfigJson,
} from '@ccb/node-core/mcp/ideRegistration';
import {
  setMcpActive,
  setMcpCommandHandlers,
  setMcpListenPort,
} from '@ccb/node-core/mcp/mcpSignals';

const MCP_DISABLED =
  'Code Context Builder MCP is disabled (codeContextBuilder.mcp.enabled).';
const NO_WORKSPACE =
  'Open a workspace folder before using Code Context Builder.';

/**
 * Starts the loopback server when MCP is enabled and a workspace folder is open.
 * Registration uses the server's own `127.0.0.1` URL. The bearer token is not logged.
 */
class McpController implements vscode.Disposable {
  private readonly registration: IdeRegistration;
  private readonly host: ExtensionMcpHost;
  private server: McpHttpServer | undefined;
  private disposed = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(context: vscode.ExtensionContext) {
    this.registration = new IdeRegistration(vscode as unknown as IdeNamespace);
    this.host = new ExtensionMcpHost(context);
    setMcpCommandHandlers({
      copy: () => this.enqueue(() => this.copyConfig()),
      copyCli: () => this.enqueue(() => this.copyCliCommand()),
      restart: () => this.enqueue(() => this.restart()),
    });
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('codeContextBuilder')) {
          return;
        }
        void this.enqueue(async () => {
          const config = readExtensionConfig();
          this.host.applyConfig(config);
          this.applyRegistration(config);
          if (event.affectsConfiguration('codeContextBuilder.mcp.enabled')) {
            await this.sync(false);
          }
        });
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.enqueue(() => this.sync(false));
      }),
      this.watchYamlPresets(),
    );
    void this.enqueue(() => this.sync(false));
  }

  private watchYamlPresets(): vscode.Disposable {
    return subscribeCtxYamlChanges((uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder === undefined) {
        return;
      }
      getBuilderSession(
        workspaceFolderKey(folder.uri),
      )?.presetStore.invalidate();
      getBuilderSession(MULTI_ROOT_SESSION_KEY)?.presetStore.invalidate();
    });
  }

  dispose(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.disposed = true;
    setMcpCommandHandlers(undefined);
    this.registration.dispose();
    setMcpListenPort(undefined);
    setMcpActive(false);
    this.server = undefined;
    return disposeMcpHttpServer();
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Copy a `claude mcp add` command for this window. The bearer token is written only to the clipboard. */
  public async copyCliCommand(): Promise<void> {
    if (!(await this.guardEnabled())) {
      return;
    }
    await this.sync(false);
    const server = this.server;
    if (server === undefined || this.disposed) {
      return;
    }
    const cliCommand = mcpClaudeCliCommand(
      server.url,
      server.token,
      readExtensionConfig().mcp.shortName,
    );
    await vscode.env.clipboard.writeText(cliCommand);
    void vscode.window.showInformationMessage(
      'Copied Claude Code MCP add command to clipboard. Note: port and token rotate per IDE session.',
    );
  }

  private async copyConfig(): Promise<void> {
    if (!(await this.guardEnabled())) {
      return;
    }
    await this.sync(false);
    const server = this.server;
    if (server === undefined || this.disposed) {
      return;
    }
    await vscode.env.clipboard.writeText(
      mcpClientConfigJson(
        server.url,
        server.token,
        readExtensionConfig().mcp.shortName,
      ),
    );
    void vscode.window.showInformationMessage(
      'Copied the MCP client config. The port and token apply only to this window.',
    );
  }

  private async restart(): Promise<void> {
    if (!(await this.guardEnabled())) {
      return;
    }
    await this.sync(true);
    if (this.server !== undefined && !this.disposed) {
      void vscode.window.showInformationMessage(
        'Restarted the local MCP server.',
      );
    }
  }

  private async guardEnabled(): Promise<boolean> {
    if (!readExtensionConfig().mcp.enabled) {
      void vscode.window.showErrorMessage(MCP_DISABLED);
      return false;
    }
    if ((vscode.workspace.workspaceFolders ?? []).length === 0) {
      void vscode.window.showErrorMessage(NO_WORKSPACE);
      return false;
    }
    return true;
  }

  private async sync(forceRestart: boolean): Promise<void> {
    if (this.disposed) {
      return;
    }
    const config = readExtensionConfig();
    this.host.applyConfig(config);
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!config.mcp.enabled || folders.length === 0) {
      this.applyRegistration(config);
      await this.stopListening();
      return;
    }
    this.host.ensureFolders(folders);
    if (forceRestart && this.server !== undefined) {
      this.registration.setEndpoint(undefined);
      setMcpListenPort(undefined);
      setMcpActive(false);
      this.server = undefined;
      await disposeMcpHttpServer();
    }
    if (this.disposed) {
      return;
    }
    if (this.server === undefined) {
      try {
        const started = await startMcpHttpServer(() =>
          createContextMcpServer(this.host),
        );
        if (this.disposed) {
          await disposeMcpHttpServer();
          return;
        }
        this.server = started;
        this.applyRegistration(config);
        this.registration.setEndpoint({
          url: started.url,
          token: started.token,
        });
        setMcpListenPort(started.port);
        setMcpActive(true);
      } catch (error) {
        this.server = undefined;
        this.registration.setEndpoint(undefined);
        setMcpListenPort(undefined);
        setMcpActive(false);
        await disposeMcpHttpServer();
        const detail =
          error instanceof Error
            ? error.message
            : 'The local MCP server failed to start.';
        void vscode.window.showErrorMessage(
          `Code Context Builder could not start the local MCP server. ${detail}`,
        );
        return;
      }
    } else {
      this.applyRegistration(config);
    }
  }

  private async stopListening(): Promise<void> {
    if (this.server === undefined) {
      setMcpListenPort(undefined);
      setMcpActive(false);
      return;
    }
    this.registration.setEndpoint(undefined);
    setMcpListenPort(undefined);
    setMcpActive(false);
    this.server = undefined;
    await disposeMcpHttpServer();
  }

  private applyRegistration(config: ExtensionConfig): void {
    this.registration.configure({
      shortName: config.mcp.shortName,
    });
  }
}

class ExtensionMcpHost implements McpToolHost {
  private config: ExtensionConfig;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.config = readExtensionConfig();
  }

  applyConfig(config: ExtensionConfig): void {
    this.config = config;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      getBuilderSession(workspaceFolderKey(folder.uri))?.setConfig(config);
    }
    getBuilderSession(MULTI_ROOT_SESSION_KEY)?.setConfig(config);
  }

  ensureFolders(folders: readonly vscode.WorkspaceFolder[]): void {
    for (const folder of folders) {
      this.ensureFolderSession(folder);
    }
    if (folders.length >= 2) {
      this.ensureUnifiedSession(folders);
    }
  }

  workspaces(): readonly McpWorkspace[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const list: McpWorkspace[] = [];
    if (folders.length >= 2) {
      list.push({
        name: MULTI_ROOT_SCOPE_ID,
        session: this.ensureUnifiedSession(folders),
      });
    }
    for (const folder of folders) {
      const session = getBuilderSession(workspaceFolderKey(folder.uri));
      if (session !== undefined) {
        list.push({ name: folder.name, session });
      }
    }
    return list;
  }

  activeFolderName(): string | undefined {
    return ContextBuilderPanel.activeFolderName();
  }

  revealCurated(name: string): void {
    if (name === MULTI_ROOT_SCOPE_ID) {
      ContextBuilderPanel.showUnified(this.context);
      return;
    }
    const folder = findFolder(name);
    if (folder !== undefined) {
      ContextBuilderPanel.showCurated(this.context, folder);
    }
  }

  notify(message: string): void {
    ContextBuilderPanel.notify(message);
  }

  presetsChanged(name: string, presets: ContextPreset[]): void {
    if (name === MULTI_ROOT_SCOPE_ID) {
      ContextBuilderPanel.unifiedPresetsChanged();
      emitPresetsChanged();
      return;
    }
    const folder = findFolder(name);
    if (folder !== undefined) {
      ContextBuilderPanel.presetsChanged(folder, presets);
    }
    emitPresetsChanged();
  }

  knowledgeBasesChanged(name: string): void {
    emitKnowledgeBasesChanged();
    if (name === MULTI_ROOT_SCOPE_ID) {
      ContextBuilderPanel.knowledgeBasesChanged();
      return;
    }
    const folder = findFolder(name);
    ContextBuilderPanel.knowledgeBasesChanged(folder);
  }

  kbStoreFor(workspaceName: string): KnowledgeBaseStore | undefined {
    if ((vscode.workspace.workspaceFolders ?? []).length !== 1) {
      return undefined;
    }
    if (workspaceName === MULTI_ROOT_SCOPE_ID) {
      return undefined;
    }
    const folder = findFolder(workspaceName);
    if (folder === undefined) {
      return undefined;
    }
    return createFolderKnowledgeBaseStore(folder);
  }

  async confirmDiskMutation(
    workspaceName: string,
    actionLabel: string,
    details?: McpWriteApprovalRequest,
  ): Promise<boolean> {
    const request: McpWriteApprovalRequest = details ?? {
      workspaceName,
      actionType: inferActionType(actionLabel),
      actionLabel,
      targetPath: workspaceName,
      itemCount: 1,
      itemUnit: 'file',
    };
    return confirmMcpWriteApproval(
      this.context.workspaceState,
      (message, options, ...items) =>
        vscode.window.showWarningMessage(message, options, ...items),
      request,
    );
  }

  recordEgress(event: EgressRecordInput): void {
    writeEgressRecord(event);
  }

  async findRelatedFiles(
    workspaceName: string,
    workspaceRelPath: string,
    customRoot?: string,
  ): Promise<RelatedFileCandidate[]> {
    if (workspaceName === MULTI_ROOT_SCOPE_ID) {
      return this.findUnifiedRelatedFiles(workspaceRelPath, customRoot);
    }
    const folder = findFolder(workspaceName);
    if (folder === undefined) {
      return [];
    }
    const session = this.ensureFolderSession(folder);
    return findRelatedFiles(
      folder,
      session.tree,
      createVscodeWorkspaceFs(folder),
      workspaceRelPath,
      {
        customRoot,
        sensitiveFiles: session.config.sensitiveFiles,
      },
    );
  }

  async crystallizeSnapshot(
    name: string,
    input: McpCrystallizeInput,
  ): Promise<McpCrystallizeResult> {
    const folder =
      name === MULTI_ROOT_SCOPE_ID
        ? await this.folderForUnifiedSnapshot(input)
        : findFolder(name);
    if (folder === undefined) {
      throw new Error(
        name === MULTI_ROOT_SCOPE_ID
          ? 'Snapshot save cancelled.'
          : `Workspace folder "${name}" is no longer open.`,
      );
    }
    const session =
      name === MULTI_ROOT_SCOPE_ID
        ? getBuilderSession(MULTI_ROOT_SESSION_KEY)
        : this.ensureFolderSession(folder);
    const redactor =
      input.kind === 'split'
        ? redactorFor(session?.config ?? this.config)
        : undefined;
    const workspaceLabel =
      name === MULTI_ROOT_SCOPE_ID && input.ownerFolderKey === undefined
        ? (session?.folderName ??
          unifiedScopeLabel((vscode.workspace.workspaceFolders ?? []).length))
        : undefined;
    const result = await crystallizeSnapshot(folder, {
      ...input,
      ...(redactor !== undefined ? { redactor } : {}),
      ...(workspaceLabel !== undefined ? { workspaceLabel } : {}),
    });
    emitPresetsChanged();
    return {
      metadata: result.metadata,
      writtenFiles: result.writtenFiles.map((file) => ({
        path: workspacePathFromUri(folder, file.uri) ?? file.fileName,
        bytes: file.bytes,
        estimatedTokens: file.estimatedTokens,
      })),
    };
  }

  private ensureUnifiedSession(
    folders: readonly vscode.WorkspaceFolder[],
  ): BuilderSession {
    if (folders[0] === undefined) {
      throw new Error(
        'Open a workspace folder before using Code Context Builder.',
      );
    }
    return ensureUnifiedBuilderSession(
      this.context.workspaceState,
      folders,
      this.config,
    );
  }

  private async findUnifiedRelatedFiles(
    workspaceRelPath: string,
    customRoot?: string,
  ): Promise<RelatedFileCandidate[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const session = this.ensureUnifiedSession(folders);
    const composite =
      session.access instanceof CompositeWorkspaceAccess
        ? session.access
        : new CompositeWorkspaceAccess(mountWorkspaceFolders(folders));
    const resolved = composite.resolveCompositePath(workspaceRelPath);
    if (resolved === undefined || resolved.innerRelPath === '') {
      return [];
    }
    const tree = await session.ensureTreeScanned();
    return findRelatedFiles(
      resolved.root.folder,
      tree,
      composite,
      workspaceRelPath,
      {
        ...(customRoot !== undefined ? { customRoot } : {}),
        sensitiveFiles: session.config.sensitiveFiles,
        cacheKey: `unified:${composite.roots.map((root) => root.folderKey).join('|')}`,
        uriToRelPath: (uri) => composite.toCompositeRelPath(uri),
      },
    );
  }

  private async folderForUnifiedSnapshot(
    input: McpCrystallizeInput,
  ): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const mounted = mountWorkspaceFolders(folders);
    if (input.ownerFolderKey !== undefined && input.ownerFolderKey !== '') {
      const owned = mounted.find(
        (root) => root.folderKey === input.ownerFolderKey,
      );
      if (owned !== undefined) {
        return owned.folder;
      }
    }
    const session = getBuilderSession(MULTI_ROOT_SESSION_KEY);
    const paths =
      input.sourcePaths ??
      session?.snapshot.files.map((file) => file.workspaceRelPath) ??
      [];
    return resolveSnapshotHostFolder(
      mounted,
      paths,
      'Select workspace folder to store crystallized multi-root snapshot',
    );
  }

  private ensureFolderSession(folder: vscode.WorkspaceFolder): BuilderSession {
    const key = workspaceFolderKey(folder.uri);
    const access = createVscodeWorkspaceFs(folder);
    return getOrCreateBuilderSession(key, {
      folderName: folder.name,
      access,
      config: this.config,
      presetStore: createFolderPresetStore(this.context.workspaceState, folder),
    });
  }
}

function findFolder(name: string): vscode.WorkspaceFolder | undefined {
  return (vscode.workspace.workspaceFolders ?? []).find(
    (folder) => folder.name === name,
  );
}

let controller: McpController | undefined;

/** Install registration and start the server when settings allow it. */
export function startMcpController(
  context: vscode.ExtensionContext,
): vscode.Disposable {
  controller ??= new McpController(context);
  return {
    dispose: () => {
      disposeMcpController();
    },
  };
}

/** Idempotent. Safe from `deactivate` and from the subscription disposable. */
let disposingController: Promise<void> | undefined;

export function disposeMcpController(): Promise<void> {
  if (disposingController !== undefined) {
    return disposingController;
  }
  const current = controller;
  controller = undefined;
  const pending = (current?.dispose() ?? Promise.resolve()).finally(() => {
    if (disposingController === pending) {
      disposingController = undefined;
    }
  });
  disposingController = pending;
  return pending;
}
