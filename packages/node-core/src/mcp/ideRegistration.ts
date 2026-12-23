import { sanitizeMcpShortName } from '@ccb/core/config';
import '@ccb/core/version';
import type {
  CursorMcpApi,
  IdeDisposable,
  IdeNamespace,
  IdeUri,
  McpHttpServerDefinitionCtor,
  McpServerDefinitionProvider,
  VscodeLmMcpApi,
} from './ideApis';

export const MCP_PROVIDER_ID = 'codeContextBuilder.mcpProvider';
/** Cursor server id registered by v0.2.1. Unregistered once so an upgrade does not leave a duplicate. */
export const MCP_LEGACY_CURSOR_NAME = 'code-context-builder';
export const MCP_CURSOR_SERVER_NAME = MCP_LEGACY_CURSOR_NAME;
export const DEFAULT_MCP_SHORT_NAME = 'ccb';
export const MCP_HTTP_SERVER_VERSION = __CCB_VERSION__;

export interface McpEndpoint {
  url: string;
  token: string;
}

interface ChangeEmitter {
  event: McpServerDefinitionProvider['onDidChangeMcpServerDefinitions'];
  fire(): void;
}

/**
 * Feature-detected VS Code and Cursor registration.
 * This module does not import `vscode`. Missing APIs and thrown host calls are ignored.
 */
export class IdeRegistration {
  private readonly lm: VscodeLmMcpApi | undefined;
  private readonly HttpDef: McpHttpServerDefinitionCtor | undefined;
  private readonly cursor: CursorMcpApi | undefined;
  private readonly parseUri: ((value: string) => IdeUri) | undefined;
  private readonly changes: ChangeEmitter;
  private endpoint: McpEndpoint | undefined;
  private shortName = DEFAULT_MCP_SHORT_NAME;
  private cursorRegistered = false;
  /** True after a register attempt, including one that threw, so dispose still unregisters. */
  private cursorAttempted = false;
  private cursorName: string | undefined;
  private legacyDropped = false;
  private vscodeRegistration: IdeDisposable | undefined;
  private disposed = false;

  constructor(namespace: IdeNamespace) {
    const lm = namespace.lm;
    const HttpDef = namespace.McpHttpServerDefinition;
    const cursor = namespace.cursor?.mcp;
    this.lm =
      typeof lm?.registerMcpServerDefinitionProvider === 'function'
        ? lm
        : undefined;
    this.HttpDef = typeof HttpDef === 'function' ? HttpDef : undefined;
    this.cursor =
      typeof cursor?.registerServer === 'function' ? cursor : undefined;
    const parse = namespace.Uri?.parse;
    this.parseUri =
      typeof parse === 'function' ? (value) => parse(value) : undefined;
    this.changes = createEmitter();
    this.installProvider();
  }

  /**
   * Apply the MCP short name. Re-registers when the name changes.
   */
  configure(options: { shortName?: string }): void {
    if (this.disposed) {
      return;
    }
    if (options.shortName !== undefined) {
      this.setShortName(options.shortName);
    }
  }

  /** Cursor and VS Code label. Re-registers when the name changes. */
  setShortName(name: string): void {
    const next = name.trim() === '' ? DEFAULT_MCP_SHORT_NAME : name;
    if (this.disposed || next === this.shortName) {
      return;
    }
    this.shortName = next;
    this.changes.fire();
    this.syncCursor();
  }

  /** Replace the registered URL and bearer token. `undefined` clears both IDEs. */
  setEndpoint(endpoint: McpEndpoint | undefined): void {
    if (this.disposed) {
      return;
    }
    this.endpoint = endpoint;
    this.changes.fire();
    this.syncCursor();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.endpoint = undefined;
    this.changes.fire();
    this.dropCursor();
    this.dropLegacyOnce();
    const registration = this.vscodeRegistration;
    this.vscodeRegistration = undefined;
    try {
      registration?.dispose();
    } catch {
      // A future host signature must not crash deactivation.
    }
  }

  private installProvider(): void {
    const lm = this.lm;
    const register = lm?.registerMcpServerDefinitionProvider;
    if (
      lm === undefined ||
      typeof register !== 'function' ||
      this.HttpDef === undefined
    ) {
      return;
    }
    const provider: McpServerDefinitionProvider = {
      onDidChangeMcpServerDefinitions: this.changes.event,
      provideMcpServerDefinitions: () => this.definitions(),
    };
    try {
      this.vscodeRegistration = register.call(lm, MCP_PROVIDER_ID, provider);
    } catch {
      this.vscodeRegistration = undefined;
    }
  }

  private definitions(): unknown[] {
    const endpoint = this.endpoint;
    const HttpDef = this.HttpDef;
    if (endpoint === undefined || HttpDef === undefined) {
      return [];
    }
    const uri =
      this.parseUri !== undefined
        ? this.parseUri(endpoint.url)
        : { toString: () => endpoint.url };
    return [
      new HttpDef(
        this.shortName,
        uri,
        { Authorization: `Bearer ${endpoint.token}` },
        MCP_HTTP_SERVER_VERSION,
      ),
    ];
  }

  private syncCursor(): void {
    if (this.cursor === undefined) {
      return;
    }
    this.dropCursor();
    this.dropLegacyOnce();
    const endpoint = this.endpoint;
    if (endpoint === undefined || this.disposed) {
      return;
    }
    const register = this.cursor.registerServer;
    if (typeof register !== 'function') {
      return;
    }
    this.cursorAttempted = true;
    this.cursorName = this.shortName;
    try {
      register.call(this.cursor, {
        name: this.shortName,
        server: {
          // Cursor's $registerMCPServer forwards only `{ url }` and drops `headers`.
          // Authenticate via the capability path `/mcp/<token>` while also passing the header.
          url: cursorEndpointUrl(endpoint),
          headers: { Authorization: `Bearer ${endpoint.token}` },
        },
      });
      this.cursorRegistered = true;
    } catch {
      this.cursorRegistered = false;
    }
  }

  private dropCursor(): void {
    const cursor = this.cursor;
    const name = this.cursorName;
    const shouldDrop =
      (this.cursorRegistered || this.cursorAttempted) && name !== undefined;
    this.cursorRegistered = false;
    this.cursorAttempted = false;
    this.cursorName = undefined;
    if (
      !shouldDrop ||
      cursor === undefined ||
      name === undefined ||
      typeof cursor.unregisterServer !== 'function'
    ) {
      return;
    }
    try {
      cursor.unregisterServer(name);
    } catch {
      // Already gone, or the host rejected the name.
    }
  }

  private dropLegacyOnce(): void {
    if (this.legacyDropped || this.shortName === MCP_LEGACY_CURSOR_NAME) {
      this.legacyDropped = true;
      return;
    }
    this.legacyDropped = true;
    const cursor = this.cursor;
    if (cursor === undefined || typeof cursor.unregisterServer !== 'function') {
      return;
    }
    try {
      cursor.unregisterServer(MCP_LEGACY_CURSOR_NAME);
    } catch {
      // Already gone, or this host never registered the v0.2.1 name.
    }
  }
}

function commandShortName(rawShortName: string | undefined): string {
  const stripped = (rawShortName ?? '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .toLowerCase();
  if (stripped === '' || stripped.startsWith('-')) {
    return DEFAULT_MCP_SHORT_NAME;
  }
  return sanitizeMcpShortName(stripped);
}

function cursorEndpointUrl(endpoint: McpEndpoint): string {
  const base = endpoint.url.endsWith('/')
    ? endpoint.url.slice(0, -1)
    : endpoint.url;
  return `${base}/${encodeURIComponent(endpoint.token)}`;
}

/**
 * Formats a POSIX/PowerShell-safe `claude mcp add --transport http` CLI command
 * pointing at this window's live loopback MCP endpoint.
 */
export function mcpClaudeCliCommand(
  url: string,
  token: string,
  rawShortName?: string,
): string {
  const shortName = commandShortName(rawShortName);
  return `claude mcp add --transport http ${shortName} "${url}" --header "Authorization: Bearer ${token}"`;
}

/** Clipboard document for an external MCP client. The token stays out of the webview. */
export function mcpClientConfigJson(
  url: string,
  token: string,
  shortName = DEFAULT_MCP_SHORT_NAME,
): string {
  return JSON.stringify(
    {
      mcpServers: {
        [shortName]: {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}

function createEmitter(): ChangeEmitter {
  const listeners = new Set<() => void>();
  return {
    event: (listener) => {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    fire: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
