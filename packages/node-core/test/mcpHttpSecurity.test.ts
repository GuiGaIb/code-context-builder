import { connect, Socket } from 'node:net';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultMcpServer,
  disposeMcpHttpServer,
  loopbackDeniedStatus,
  MCP_MAX_BODY_BYTES,
  McpHttpServer,
  startMcpHttpServer,
} from '../src/mcp/mcpHttpServer';

describe('loopbackDeniedStatus', () => {
  it('rejects every address except IPv4 loopback', () => {
    expect(loopbackDeniedStatus('8.8.8.8')).toBe(403);
    expect(loopbackDeniedStatus('::1')).toBe(403);
    expect(loopbackDeniedStatus(undefined)).toBe(403);
    expect(loopbackDeniedStatus('127.0.0.1')).toBeUndefined();
    expect(loopbackDeniedStatus('::ffff:127.0.0.1')).toBeUndefined();
  });
});

describe('startMcpHttpServer', () => {
  it('resolves concurrent callers only after port and url are bound', async () => {
    const [first, second] = await Promise.all([
      startMcpHttpServer(),
      startMcpHttpServer(),
    ]);
    try {
      expect(second).toBe(first);
      expect(first.port).toBeGreaterThan(0);
      expect(first.url).toBe(`http://127.0.0.1:${first.port}/mcp`);
    } finally {
      await disposeMcpHttpServer();
    }
  });
});

describe('mcp loopback http security', () => {
  let server: McpHttpServer | undefined;

  afterEach(async () => {
    const current = server;
    server = undefined;
    if (current !== undefined) {
      await current.stop();
    }
  });

  it('answers 401 when the bearer token is missing or wrong', async () => {
    const running = await listen();
    const missing = await post(running, initializeBody(), {
      authorization: null,
    });
    expect(missing.status).toBe(401);
    const wrong = await post(running, initializeBody(), {
      authorization: 'Bearer wrong',
    });
    expect(wrong.status).toBe(401);
  });

  it('answers 403 when Host is not the loopback listener', async () => {
    const running = await listen();
    const spoofed = await post(running, initializeBody(), { host: 'evil.com' });
    expect(spoofed.status).toBe(403);
    const localhost = await post(running, initializeBody(), {
      host: `localhost:${running.port}`,
    });
    expect(localhost.status).toBe(403);
  });

  it('answers 403 when any Origin header is present', async () => {
    const running = await listen();
    const browser = await post(running, initializeBody(), {
      origin: 'http://localhost:3000',
    });
    expect(browser.status).toBe(403);
    const loopbackOrigin = await post(running, initializeBody(), {
      origin: 'http://127.0.0.1',
    });
    expect(loopbackOrigin.status).toBe(403);
  });

  it('answers 404 for any path other than /mcp or /mcp/<token>', async () => {
    const running = await listen();
    const health = await post(running, initializeBody(), {
      path: '/health',
      method: 'GET',
    });
    expect(health.status).toBe(404);
    const trailingSlash = await post(running, initializeBody(), {
      path: '/mcp/',
      authorization: null,
    });
    expect(trailingSlash.status).toBe(404);
    const nested = await post(running, initializeBody(), {
      path: `/mcp/${running.token}/extra`,
      authorization: null,
    });
    expect(nested.status).toBe(404);
  });

  it('authorizes /mcp/<token> without an Authorization header and still enforces token, Host, and Origin', async () => {
    const running = await listen();
    const ok = await post(running, initializeBody(), {
      path: `/mcp/${running.token}`,
      authorization: null,
    });
    expect(ok.status).toBe(200);
    expect(jsonRpcResult(ok.body)).toBeDefined();

    const okWithMatchingHeader = await post(running, rpc('tools/list', 2), {
      path: `/mcp/${running.token}`,
    });
    expect(okWithMatchingHeader.status).toBe(200);
    expect(jsonRpcResult(okWithMatchingHeader.body)).toMatchObject({
      tools: [],
    });

    const wrongPathToken = await post(running, initializeBody(), {
      path: '/mcp/wrong',
      authorization: null,
    });
    expect(wrongPathToken.status).toBe(401);

    const mismatchedHeader = await post(running, initializeBody(), {
      path: `/mcp/${running.token}`,
      authorization: 'Bearer wrong',
    });
    expect(mismatchedHeader.status).toBe(401);

    const badHost = await post(running, initializeBody(), {
      path: `/mcp/${running.token}`,
      authorization: null,
      host: 'evil.com',
    });
    expect(badHost.status).toBe(403);

    const withOrigin = await post(running, initializeBody(), {
      path: `/mcp/${running.token}`,
      authorization: null,
      origin: 'http://localhost:3000',
    });
    expect(withOrigin.status).toBe(403);
  });

  it('answers 405 for methods other than POST, GET, and DELETE', async () => {
    const running = await listen();
    const put = await post(running, initializeBody(), { method: 'PUT' });
    expect(put.status).toBe(405);
  });

  it('serves initialize, tools/list, and prompts/list for a valid bearer token', async () => {
    const running = await listen();
    const initialize = await post(running, initializeBody());
    expect(initialize.status).toBe(200);
    expect(jsonRpcResult(initialize.body)).toBeDefined();

    const tools = await post(running, rpc('tools/list', 2));
    expect(tools.status).toBe(200);
    expect(jsonRpcResult(tools.body)).toMatchObject({ tools: [] });

    const prompts = await post(running, rpc('prompts/list', 3));
    expect(prompts.status).toBe(200);
    expect(jsonRpcResult(prompts.body)).toMatchObject({ prompts: [] });
  });

  it('answers 413 when Content-Length exceeds 1 MiB', async () => {
    const running = await listen();
    const response = await rawHttp(
      running.port,
      [
        `POST /mcp HTTP/1.1`,
        `Host: 127.0.0.1:${running.port}`,
        `Authorization: Bearer ${running.token}`,
        `Content-Type: application/json`,
        `Content-Length: ${MCP_MAX_BODY_BYTES + 1}`,
        `Connection: close`,
        ``,
        ``,
      ].join('\r\n'),
    );
    expect(response.status).toBe(413);
  });

  it('answers 413 when a chunked body exceeds 1 MiB', async () => {
    const running = await listen();
    const response = await chunkedOverLimit(running);
    expect(response.status).toBe(413);
  });

  it('stop closes the port', async () => {
    const running = await listen();
    const port = running.port;
    await expect(running.stop()).resolves.toBeUndefined();
    server = undefined;
    await expect(
      post({ port, token: 'ignored' }, initializeBody()),
    ).rejects.toThrow();
  });

  it('does not leave a listener when stop wins the start race', async () => {
    const created = new McpHttpServer();
    server = created;
    const starting = created.start();
    await created.stop();
    await starting.catch(() => undefined);
    expect(() => created.port).toThrow(/not listening/);
    expect(() => created.token).toThrow(/not started/);
    server = undefined;
  });

  it('disables the idle timeout for an authorized GET and keeps it for POST', async () => {
    const running = await listen();
    const calls = await captureSocketTimeouts(async () => {
      await authorizedGet(running);
    });
    expect(calls).toContain(0);

    const posted = await captureSocketTimeouts(async () => {
      await post(running, initializeBody());
    });
    expect(posted).not.toContain(0);
  });

  it('uses a factory supplied while the server is already running', async () => {
    let calls = 0;
    const first = await startMcpHttpServer(() => {
      calls += 1;
      return createDefaultMcpServer();
    });
    server = first;
    try {
      const second = await startMcpHttpServer(() => {
        calls += 10;
        return createDefaultMcpServer();
      });
      expect(second).toBe(first);
      const response = await post(first, initializeBody());
      expect(response.status).toBe(200);
      expect(calls).toBeGreaterThan(0);
      expect(calls % 10).toBe(0);
    } finally {
      await disposeMcpHttpServer();
      server = undefined;
    }
  });

  async function listen(): Promise<McpHttpServer> {
    const created = new McpHttpServer();
    server = created;
    await created.start();
    return created;
  }
});

interface Running {
  port: number;
  token: string;
}

interface Reply {
  status: number;
  body: string;
}

function initializeBody(): string {
  return rpc('initialize', 1, {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'mcp-http-security-test', version: '0.0.0' },
  });
}

function rpc(method: string, id: number, params: unknown = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function jsonRpcResult(body: string): unknown {
  const payload = JSON.parse(jsonRpcBody(body)) as {
    result?: unknown;
    error?: unknown;
  };
  expect(payload.error).toBeUndefined();
  expect(payload.result).toBeDefined();
  return payload.result;
}

/** Streamable HTTP may answer with one JSON body or an SSE `data` frame. */
function jsonRpcBody(body: string): string {
  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((line) => line.length > 0 && line !== '[DONE]');
  const last = data[data.length - 1];
  return last ?? body;
}

async function captureSocketTimeouts(
  run: () => Promise<void>,
): Promise<number[]> {
  const calls: number[] = [];
  const original = Socket.prototype.setTimeout;
  Socket.prototype.setTimeout = function (
    this: Socket,
    msecs: number,
    callback?: () => void,
  ): Socket {
    calls.push(msecs);
    return original.call(this, msecs, callback);
  };
  try {
    await run();
  } finally {
    Socket.prototype.setTimeout = original;
  }
  return calls;
}

function authorizedGet(running: Running): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    };
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: running.port,
        path: '/mcp',
        method: 'GET',
        headers: {
          Host: `127.0.0.1:${running.port}`,
          Authorization: `Bearer ${running.token}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        res.resume();
        req.destroy();
        finish();
      },
    );
    req.on('error', (error) => {
      if (req.destroyed) {
        finish();
        return;
      }
      reject(error);
    });
    req.end();
  });
}

function post(
  running: Running,
  body: string,
  override: {
    host?: string;
    origin?: string;
    authorization?: string | null;
    path?: string;
    method?: string;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    Host: override.host ?? `127.0.0.1:${running.port}`,
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };
  if (typeof override.authorization === 'string') {
    headers.Authorization = override.authorization;
  } else if (override.authorization === undefined) {
    headers.Authorization = `Bearer ${running.token}`;
  }
  if (override.origin !== undefined) {
    headers.Origin = override.origin;
  }
  const method = override.method ?? 'POST';
  const payload = method === 'POST' ? body : undefined;
  return nodeRequest({
    port: running.port,
    path: override.path ?? '/mcp',
    method,
    headers,
    body: payload,
  });
}

function nodeRequest(options: {
  port: number;
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        settled = true;
        collect(res).then(resolve, reject);
      },
    );
    req.setTimeout(3000, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => {
      if (!settled) {
        reject(error);
      }
    });
    req.end(options.body);
  });
}

function collect(res: IncomingMessage): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    res.on('error', reject);
    res.on('end', () => {
      resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

function rawHttp(port: number, raw: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (reply: Reply): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(reply);
    };
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error('timeout'));
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const splitAt = text.indexOf('\r\n\r\n');
      if (splitAt === -1) {
        return;
      }
      const head = text.slice(0, splitAt);
      const status = statusCode(head);
      const match = /content-length:\s*(\d+)/i.exec(head);
      const body = text.slice(splitAt + 4);
      if (match !== null && Buffer.byteLength(body) >= Number(match[1])) {
        finish({ status, body });
      }
    });
    socket.on('error', (error) => {
      if (!settled) {
        reject(error);
      }
    });
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const splitAt = text.indexOf('\r\n\r\n');
      const head = splitAt === -1 ? text : text.slice(0, splitAt);
      const body = splitAt === -1 ? '' : text.slice(splitAt + 4);
      finish({ status: statusCode(head), body });
    });
    socket.end(raw);
  });
}

function chunkedOverLimit(running: Running): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: running.port,
        path: '/mcp',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${running.port}`,
          Authorization: `Bearer ${running.token}`,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        agent: false,
      },
      (res) => {
        settled = true;
        collect(res).then(resolve, reject);
      },
    );
    req.setTimeout(5000, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => {
      if (!settled) {
        reject(error);
      }
    });
    req.write(Buffer.alloc(MCP_MAX_BODY_BYTES));
    req.end(Buffer.alloc(1, 0x7b));
  });
}

function statusCode(head: string): number {
  return Number(/^HTTP\/1\.[01] (\d+)/.exec(head)?.[1] ?? 0);
}
