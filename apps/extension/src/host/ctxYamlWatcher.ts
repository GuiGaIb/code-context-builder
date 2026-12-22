import * as vscode from 'vscode';

type Listener = (uri: vscode.Uri) => void;

const listeners = new Set<Listener>();
let watcher: vscode.FileSystemWatcher | undefined;
const subscriptions: vscode.Disposable[] = [];

/** One workspace watcher for `*.ctx.yaml`, shared by the MCP host and the presets sidebar. */
export function subscribeCtxYamlChanges(listener: Listener): vscode.Disposable {
  listeners.add(listener);
  if (watcher === undefined) {
    watcher = vscode.workspace.createFileSystemWatcher('**/*.ctx.yaml');
    const emit = (uri: vscode.Uri): void => {
      for (const item of listeners) {
        item(uri);
      }
    };
    subscriptions.push(
      watcher.onDidCreate(emit),
      watcher.onDidChange(emit),
      watcher.onDidDelete(emit),
    );
  }
  return {
    dispose: () => {
      listeners.delete(listener);
      if (listeners.size > 0 || watcher === undefined) {
        return;
      }
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      subscriptions.length = 0;
      watcher.dispose();
      watcher = undefined;
    },
  };
}
