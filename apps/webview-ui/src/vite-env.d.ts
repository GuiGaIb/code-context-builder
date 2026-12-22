/// <reference types="vite/client" />

import type { WebviewToHostMessage } from '@ccb/core/protocol';
import type { SettingsWebviewToHostMessage } from '@ccb/core/settingsProtocol';

interface CodeContextVsCodeApi {
  postMessage(
    message: WebviewToHostMessage | SettingsWebviewToHostMessage,
  ): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  function acquireVsCodeApi(): CodeContextVsCodeApi;
}

/** Same-origin inline worker. A `new URL(..., import.meta.url)` worker is cross-origin inside a webview. */
declare module '*?worker&inline' {
  const workerConstructor: new () => Worker;
  export default workerConstructor;
}
