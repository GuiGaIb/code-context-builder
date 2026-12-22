import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export type WebviewViewKind = 'builder' | 'settings';

export async function loadWebviewHtml(
  webview: vscode.Webview,
  webviewRoot: vscode.Uri,
  viewKind: WebviewViewKind = 'builder',
): Promise<string> {
  try {
    const bytes = await vscode.workspace.fs.readFile(
      vscode.Uri.joinPath(webviewRoot, 'index.html'),
    );
    return renderWebviewHtml(
      Buffer.from(bytes).toString('utf8'),
      webview,
      webviewRoot,
      viewKind,
    );
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : 'Webview build was not found.';
    return `<!DOCTYPE html><html><body><p>${escapeHtml(detail)}. Run pnpm nx build extension.</p></body></html>`;
  }
}

export function renderWebviewHtml(
  html: string,
  webview: vscode.Webview,
  webviewRoot: vscode.Uri,
  viewKind: WebviewViewKind = 'builder',
): string {
  const nonce = randomBytes(16).toString('base64url');
  // Vite marks scripts as crossorigin. The webview resource host rejects that CORS mode.
  const withoutCrossorigin = html.replace(/\s+crossorigin(?:="[^"]*")?/g, '');
  const withView = withoutCrossorigin.replace(
    /<div\s+id="root"\s*><\/div>/,
    `<div id="root" data-view="${viewKind}"></div>`,
  );
  const withAssets = withView.replace(
    /(src|href)="(\.[^"]+)"/g,
    (_match, attr: string, relative: string) => {
      const cleaned = relative.replace(/^\.\//, '');
      const assetUri = webview.asWebviewUri(
        vscode.Uri.joinPath(webviewRoot, ...cleaned.split('/')),
      );
      return `${attr}="${assetUri}"`;
    },
  );
  const withNonce = withAssets.replace(
    /<script\b/g,
    `<script nonce="${nonce}"`,
  );
  const policy = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
    `style-src ${webview.cspSource}`,
    `style-src-attr 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    `worker-src ${webview.cspSource} blob:`,
  ].join('; ');
  return withNonce.replace(
    '<head>',
    `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`,
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, (char) => {
    if (char === '&') {
      return '&amp;';
    }
    if (char === '<') {
      return '&lt;';
    }
    return '&gt;';
  });
}
