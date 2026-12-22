import * as vscode from 'vscode';
import { readExtensionConfig } from './extensionConfig';
import {
  EGRESS_LOG_FILE,
  appendEgressRecord,
  type EgressRecordInput,
} from '@ccb/node-core/egressLog';

const NO_LOG =
  'No egress audit log has been written for this workspace yet. Enable codeContextBuilder.egressLog.enabled to record copies, exports, snapshots, and MCP reads.';

interface EgressBinding {
  context: vscode.ExtensionContext;
}

let binding: EgressBinding | undefined;
let writeQueue: Promise<void> = Promise.resolve();

/** Remember the extension context so copy, export, and MCP reads can append the log. */
export function bindEgressLogger(
  context: vscode.ExtensionContext,
): vscode.Disposable {
  binding = { context };
  return {
    dispose: () => {
      if (binding?.context === context) {
        binding = undefined;
      }
    },
  };
}

/**
 * Append one audit line when egress logging is enabled.
 * Failures are swallowed so a full disk never blocks copy or MCP.
 */
export function recordEgress(input: EgressRecordInput): void {
  const current = binding;
  if (current === undefined || !readExtensionConfig().egressLog.enabled) {
    return;
  }
  const root = current.context.storageUri ?? current.context.globalStorageUri;
  writeQueue = writeQueue
    .then(() => appendEgressRecord(root.fsPath, input))
    .then(
      () => undefined,
      () => undefined,
    );
}

/** Open the workspace-private JSONL audit log. The file is never inside the repository. */
export async function openEgressLog(): Promise<void> {
  const current = binding;
  if (current === undefined) {
    return;
  }
  const root = current.context.storageUri ?? current.context.globalStorageUri;
  const uri = vscode.Uri.joinPath(root, EGRESS_LOG_FILE);
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    void vscode.window.showInformationMessage(NO_LOG);
    return;
  }
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, { preview: false });
}
