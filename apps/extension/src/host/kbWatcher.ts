import * as vscode from 'vscode';
import {
  KB_ENTRY_EXTENSION,
  KB_MANIFEST_FILENAME,
} from '@ccb/core/knowledgeBase';

type Listener = (uri: vscode.Uri | undefined) => void;

const listeners = new Set<Listener>();
let manifestWatcher: vscode.FileSystemWatcher | undefined;
let entryWatcher: vscode.FileSystemWatcher | undefined;
const subscriptions: vscode.Disposable[] = [];

/**
 * One workspace watcher for `manifest.kb.yaml` and `*.kb.md`, plus source-file
 * save/create/delete invalidation so Sidebar `[Stale]` badges stay current.
 */
export function subscribeKbChanges(listener: Listener): vscode.Disposable {
  listeners.add(listener);
  if (manifestWatcher === undefined) {
    manifestWatcher = vscode.workspace.createFileSystemWatcher(
      `**/${KB_MANIFEST_FILENAME}`,
    );
    entryWatcher = vscode.workspace.createFileSystemWatcher(
      `**/*${KB_ENTRY_EXTENSION}`,
    );
    const emit = (uri: vscode.Uri): void => {
      for (const item of listeners) {
        item(uri);
      }
    };
    const emitUnknown = (): void => {
      for (const item of listeners) {
        item(undefined);
      }
    };
    subscriptions.push(
      manifestWatcher.onDidCreate(emit),
      manifestWatcher.onDidChange(emit),
      manifestWatcher.onDidDelete(emit),
      entryWatcher.onDidCreate(emit),
      entryWatcher.onDidChange(emit),
      entryWatcher.onDidDelete(emit),
      vscode.workspace.onDidSaveTextDocument((document) => {
        emit(document.uri);
      }),
      vscode.workspace.onDidCreateFiles((event) => {
        for (const uri of event.files) {
          emit(uri);
        }
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        for (const uri of event.files) {
          emit(uri);
        }
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        for (const file of event.files) {
          emit(file.oldUri);
          emit(file.newUri);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        emitUnknown();
      }),
    );
  }
  return {
    dispose: () => {
      listeners.delete(listener);
      if (listeners.size > 0 || manifestWatcher === undefined) {
        return;
      }
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      subscriptions.length = 0;
      manifestWatcher.dispose();
      manifestWatcher = undefined;
      entryWatcher?.dispose();
      entryWatcher = undefined;
    },
  };
}
