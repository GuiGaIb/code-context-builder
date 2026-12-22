/** Structural VS Code and Cursor MCP APIs. Compilation does not depend on newer `@types/vscode`. */

export interface IdeDisposable {
  dispose(): void;
}

export interface IdeEvent<T> {
  (listener: (event: T) => void): IdeDisposable;
}

export interface IdeUri {
  toString(): string;
}

export interface IdeUriNamespace {
  parse(value: string): IdeUri;
}

export interface McpServerDefinitionProvider {
  onDidChangeMcpServerDefinitions: IdeEvent<void>;
  provideMcpServerDefinitions(): unknown[];
}

export interface VscodeLmMcpApi {
  registerMcpServerDefinitionProvider?(
    id: string,
    provider: McpServerDefinitionProvider,
  ): IdeDisposable;
}

export interface McpHttpServerDefinitionCtor {
  new (
    label: string,
    uri: IdeUri,
    headers: Record<string, string>,
    version: string,
  ): unknown;
}

export interface CursorMcpServerConfig {
  name: string;
  server: {
    url: string;
    headers: Record<string, string>;
  };
}

export interface CursorMcpApi {
  registerServer?(config: CursorMcpServerConfig): void;
  unregisterServer?(name: string): void;
}

/** The slice of the `vscode` module this extension feature-detects. */
export interface IdeNamespace {
  lm?: VscodeLmMcpApi;
  McpHttpServerDefinition?: McpHttpServerDefinitionCtor;
  Uri?: IdeUriNamespace;
  cursor?: {
    mcp?: CursorMcpApi;
  };
}
