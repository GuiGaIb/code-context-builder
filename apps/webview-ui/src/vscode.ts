import type { WebviewToHostMessage } from '@ccb/core/protocol';

export const vscode = acquireVsCodeApi();

export function post(message: WebviewToHostMessage): void {
  vscode.postMessage(message);
}
