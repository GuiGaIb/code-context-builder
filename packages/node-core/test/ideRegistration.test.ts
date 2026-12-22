import { describe, expect, it } from 'vitest';
import type { McpServerDefinitionProvider } from '../src/mcp/ideApis';
import {
  DEFAULT_MCP_SHORT_NAME,
  IdeRegistration,
  MCP_HTTP_SERVER_VERSION,
  MCP_LEGACY_CURSOR_NAME,
  MCP_PROVIDER_ID,
  mcpClaudeCliCommand,
  mcpClientConfigJson,
} from '../src/mcp/ideRegistration';

class HttpDefinition {
  constructor(
    readonly label: string,
    readonly uri: { toString(): string },
    readonly headers: Record<string, string>,
    readonly version: string,
  ) {}
}

describe('vscode.lm registration', () => {
  it('publishes an empty list, then swaps the bearer token, and disposes', () => {
    let provider: McpServerDefinitionProvider | undefined;
    let providerDisposed = false;
    const parsed: string[] = [];
    const registration = new IdeRegistration({
      lm: {
        registerMcpServerDefinitionProvider(id, next) {
          expect(id).toBe(MCP_PROVIDER_ID);
          provider = next;
          return {
            dispose() {
              providerDisposed = true;
            },
          };
        },
      },
      McpHttpServerDefinition: HttpDefinition,
      Uri: {
        parse(value) {
          parsed.push(value);
          return { toString: () => value };
        },
      },
    });
    if (provider === undefined) {
      throw new Error('provider was not registered');
    }
    const installed: McpServerDefinitionProvider = provider;
    expect(installed.provideMcpServerDefinitions()).toEqual([]);

    let fires = 0;
    installed.onDidChangeMcpServerDefinitions(() => {
      fires += 1;
    });
    registration.setEndpoint({ url: 'http://127.0.0.1:9/mcp', token: 'one' });
    const first = definitionAt(installed, 0);
    expect(first.label).toBe(DEFAULT_MCP_SHORT_NAME);
    expect(first.version).toBe(MCP_HTTP_SERVER_VERSION);
    expect(first.uri.toString()).toBe('http://127.0.0.1:9/mcp');
    expect(first.headers).toEqual({ Authorization: 'Bearer one' });
    expect(parsed).toEqual(['http://127.0.0.1:9/mcp']);

    registration.setEndpoint({ url: 'http://127.0.0.1:10/mcp', token: 'two' });
    expect(fires).toBe(2);
    expect(definitionAt(installed, 0).headers.Authorization).toBe('Bearer two');
    expect(parsed).toEqual([
      'http://127.0.0.1:9/mcp',
      'http://127.0.0.1:10/mcp',
    ]);

    registration.setEndpoint(undefined);
    expect(installed.provideMcpServerDefinitions()).toEqual([]);
    expect(() => {
      registration.dispose();
      registration.setEndpoint({
        url: 'http://127.0.0.1:11/mcp',
        token: 'three',
      });
    }).not.toThrow();
    expect(providerDisposed).toBe(true);
    expect(installed.provideMcpServerDefinitions()).toEqual([]);
  });
});

describe('cursor mcp registration', () => {
  it('registers, replaces the token, and unregisters', () => {
    const calls: string[] = [];
    const registration = new IdeRegistration({
      cursor: {
        mcp: {
          registerServer(config) {
            calls.push(
              `register:${config.name}:${config.server.url}:${config.server.headers.Authorization}`,
            );
          },
          unregisterServer(name) {
            calls.push(`unregister:${name}`);
          },
        },
      },
    });
    registration.setEndpoint({ url: 'http://127.0.0.1:1/mcp', token: 'one' });
    registration.setEndpoint({ url: 'http://127.0.0.1:2/mcp', token: 'two' });
    registration.dispose();
    expect(calls).toEqual([
      `unregister:${MCP_LEGACY_CURSOR_NAME}`,
      `register:${DEFAULT_MCP_SHORT_NAME}:http://127.0.0.1:1/mcp/one:Bearer one`,
      `unregister:${DEFAULT_MCP_SHORT_NAME}`,
      `register:${DEFAULT_MCP_SHORT_NAME}:http://127.0.0.1:2/mcp/two:Bearer two`,
      `unregister:${DEFAULT_MCP_SHORT_NAME}`,
    ]);
  });

  it('renames the Cursor server when shortName changes', () => {
    const calls: string[] = [];
    const registration = new IdeRegistration({
      cursor: {
        mcp: {
          registerServer(config) {
            calls.push(`register:${config.name}`);
          },
          unregisterServer(name) {
            calls.push(`unregister:${name}`);
          },
        },
      },
      McpHttpServerDefinition: HttpDefinition,
      Uri: { parse: (value) => ({ toString: () => value }) },
      lm: {
        registerMcpServerDefinitionProvider(_id, next) {
          return {
            dispose() {
              void next;
            },
          };
        },
      },
    });
    registration.setEndpoint({ url: 'http://127.0.0.1:3/mcp', token: 'tok' });
    registration.setShortName('ctx');
    registration.dispose();
    expect(calls).toEqual([
      `unregister:${MCP_LEGACY_CURSOR_NAME}`,
      'register:ccb',
      'unregister:ccb',
      'register:ctx',
      'unregister:ctx',
    ]);
  });

  it('does not throw when registerServer fails and still unregisters on dispose', () => {
    const calls: string[] = [];
    const registration = new IdeRegistration({
      cursor: {
        mcp: {
          registerServer() {
            calls.push('register');
            throw new Error('signature changed');
          },
          unregisterServer() {
            calls.push('unregister');
            throw new Error('already gone');
          },
        },
      },
    });
    expect(() => {
      registration.setEndpoint({
        url: 'http://127.0.0.1:4/mcp',
        token: 'token',
      });
      registration.dispose();
    }).not.toThrow();
    expect(calls).toEqual(['unregister', 'register', 'unregister']);
  });
});

describe('VS Code 1.95 without MCP APIs', () => {
  it('activates, updates, and disposes without throwing', () => {
    const registration = new IdeRegistration({
      lm: {
        registerMcpServerDefinitionProvider() {
          throw new Error(
            'McpHttpServerDefinition is absent, so this must not run',
          );
        },
      },
      cursor: { mcp: {} },
    });
    expect(() => {
      registration.setEndpoint({
        url: 'http://127.0.0.1:1/mcp',
        token: 'token',
      });
      registration.setEndpoint(undefined);
      registration.dispose();
      registration.dispose();
    }).not.toThrow();
  });
});

describe('mcpClaudeCliCommand', () => {
  it('formats a quoted loopback command and strips shell metacharacters from the short name', () => {
    expect(
      mcpClaudeCliCommand('http://127.0.0.1:54321/mcp', 'tok_123', 'ccb'),
    ).toBe(
      'claude mcp add --transport http ccb "http://127.0.0.1:54321/mcp" --header "Authorization: Bearer tok_123"',
    );
    const hostile = mcpClaudeCliCommand(
      'http://127.0.0.1:54321/mcp',
      'tok_123',
      'ccb; rm -rf /',
    );
    expect(hostile).toBe(
      'claude mcp add --transport http ccbrm-rf "http://127.0.0.1:54321/mcp" --header "Authorization: Bearer tok_123"',
    );
    expect(hostile.includes(';')).toBe(false);
    expect(hostile.includes('rm -rf')).toBe(false);
  });
});

describe('mcpClientConfigJson', () => {
  it('matches the external HTTP client document', () => {
    const json = mcpClientConfigJson('http://127.0.0.1:9/mcp', 'abc');
    expect(JSON.parse(json)).toEqual({
      mcpServers: {
        ccb: {
          type: 'http',
          url: 'http://127.0.0.1:9/mcp',
          headers: { Authorization: 'Bearer abc' },
        },
      },
    });
    expect(json).toContain('"type": "http"');
  });
});

function definitionAt(
  provider: McpServerDefinitionProvider,
  index: number,
): HttpDefinition {
  const definition = provider.provideMcpServerDefinitions()[index];
  if (!(definition instanceof HttpDefinition)) {
    throw new Error('expected an HTTP server definition');
  }
  return definition;
}
