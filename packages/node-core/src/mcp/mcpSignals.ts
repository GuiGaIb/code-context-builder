import type { IdeDisposable } from './ideApis';

/** Loopback server is listening. The bearer token is not part of this flag. */
let active = false;
/** Listen port for the status bar. The bearer token is not stored here. */
let listenPort: number | undefined;
const listeners = new Set<(active: boolean) => void>();
let copyHandler: (() => Promise<void>) | undefined;
let copyCliHandler: (() => Promise<void>) | undefined;
let restartHandler: (() => Promise<void>) | undefined;

export function isMcpActive(): boolean {
  return active;
}

export function mcpListenPort(): number | undefined {
  return listenPort;
}

export function setMcpListenPort(port: number | undefined): void {
  listenPort = port;
}

export function setMcpActive(next: boolean): void {
  if (active === next) {
    return;
  }
  active = next;
  for (const listener of listeners) {
    listener(next);
  }
}

export function onMcpActiveChanged(
  listener: (active: boolean) => void,
): IdeDisposable {
  listeners.add(listener);
  return {
    dispose: () => {
      listeners.delete(listener);
    },
  };
}

export function setMcpCommandHandlers(
  handlers:
    | {
        copy: () => Promise<void>;
        copyCli: () => Promise<void>;
        restart: () => Promise<void>;
      }
    | undefined,
): void {
  copyHandler = handlers?.copy;
  copyCliHandler = handlers?.copyCli;
  restartHandler = handlers?.restart;
}

/** Copy the Claude Code `mcp add` command. Does not bypass `mcp.enabled`. The token is not logged. */
export async function copyMcpCliCommand(): Promise<void> {
  const handler = copyCliHandler;
  if (handler === undefined) {
    throw new Error('Code Context Builder MCP is not running.');
  }
  await handler();
}

/** Copy the client JSON, or report that MCP is disabled. Does not bypass `mcp.enabled`. */
export async function copyMcpConfig(): Promise<void> {
  const handler = copyHandler;
  if (handler === undefined) {
    throw new Error('Code Context Builder MCP is not running.');
  }
  await handler();
}

/** Stop, rotate the bearer token, and register the new endpoint. */
export async function restartMcpServer(): Promise<void> {
  const handler = restartHandler;
  if (handler === undefined) {
    throw new Error('Code Context Builder MCP is not running.');
  }
  await handler();
}
