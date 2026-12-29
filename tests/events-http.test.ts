import { createHmac } from 'node:crypto';
import { AutotaskMcpServer } from '../src/mcp/server.js';
import { Logger } from '../src/utils/logger.js';
import type { EnvironmentConfig } from '../src/utils/config.js';

import { AutotaskService } from '../src/services/autotask.service.js';

const S2S_SECRET = 'events-test-s2s-secret';
const ENV_USERNAME = 'env-user-must-not-be-used@example.com';
const ENV_SECRET = 'env-secret-must-not-be-used';
const ENV_CODE = 'env-integration-code-must-not-be-used';
const ENV_KEYS = [
  'CONDUIT_S2S_SECRET',
  'MCP_ALLOW_INSECURE_DEV',
  'MCP_HTTP_HOST',
  'AUTH_MODE',
  'AUTOTASK_USERNAME',
  'AUTOTASK_SECRET',
  'AUTOTASK_INTEGRATION_CODE',
] as const;

const savedEnv = new Map<string, string | undefined>();

function mintS2sHeader(secret: string, unixSeconds = Math.floor(Date.now() / 1000)): string {
  const message = `t=${unixSeconds}`;
  const hex = createHmac('sha256', secret).update(message).digest('hex');
  return `${message},v1=${hex}`;
}

function captureStderr(): { text: () => string; restore: () => void } {
  const lines: string[] = [];
  const record = (chunk: unknown) => {
    if (typeof chunk === 'string') lines.push(chunk);
    else if (Buffer.isBuffer(chunk)) lines.push(chunk.toString('utf8'));
  };
  // Winston writes stderrLevels through console._stderr.write. Under Jest that
  // stream is not always process.stderr, so spy on whichever object is live.
  const stderrStream = (console as unknown as { _stderr?: NodeJS.WriteStream })._stderr ?? process.stderr;
  const writeSpy = jest.spyOn(stderrStream, 'write').mockImplementation((chunk: string | Uint8Array) => {
    record(chunk);
    return true;
  });
  const logSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  });
  return {
    text: () => lines.join('\n'),
    restore: () => {
      writeSpy.mockRestore();
      logSpy.mockRestore();
    },
  };
}

function envConfig(host: string, mode: 'env' | 'gateway'): EnvironmentConfig {
  return {
    autotask: {},
    server: { name: 'autotask-mcp-test', version: '0.0.0-test' },
    transport: { type: 'http', port: 0, host },
    logging: { level: 'info', format: 'simple' },
    auth: { mode },
  };
}

function buildServer(host: string, mode: 'env' | 'gateway' = 'env'): AutotaskMcpServer {
  return new AutotaskMcpServer(
    {
      name: 'autotask-mcp-test',
      version: '0.0.0-test',
      autotask: {
        username: ENV_USERNAME,
        secret: ENV_SECRET,
        integrationCode: ENV_CODE,
      },
    },
    new Logger('debug', 'simple'),
    envConfig(host, mode),
  );
}

async function listen(host: string, mode: 'env' | 'gateway' = 'env'): Promise<{
  port: number;
  address: string;
  close: () => Promise<void>;
}> {
  const server = buildServer(host, mode);
  await server.start();
  const bound = server.boundHttpAddress();
  if (!bound) throw new Error('HTTP server did not bind a TCP port');
  return {
    port: bound.port,
    address: bound.address,
    close: () => server.stop(),
  };
}

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...extra,
  };
}

const toolsList = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/list',
  params: {},
});

async function mcpBody(res: Response): Promise<unknown> {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const dataLines = text.split('\n').filter((line) => line.startsWith('data:'));
    const last = dataLines[dataLines.length - 1];
    if (!last) return text;
    return JSON.parse(last.slice('data:'.length).trim()) as unknown;
  }
  return text ? JSON.parse(text) as unknown : text;
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
  delete process.env.MCP_ALLOW_INSECURE_DEV;
  delete process.env.MCP_HTTP_HOST;
  delete process.env.AUTH_MODE;
  delete process.env.AUTOTASK_USERNAME;
  delete process.env.AUTOTASK_SECRET;
  delete process.env.AUTOTASK_INTEGRATION_CODE;
});

const scope = '5b0f'.padEnd(32, '0');
const name = 'ticket.created';
const vendorHeaders = {
  'X-API-Key': 'test-user@example.com',
  'X-API-Secret': 'test-secret-not-real',
  'X-Integration-Code': 'TESTCODE',
  'X-API-Url': 'https://example.test/atservicesrest',
};

function pollBody(params: Record<string, unknown> = {}) {
  return JSON.stringify({
    jsonrpc: '2.0', id: 7, method: 'events/poll',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }, name, arguments: {}, cursor: null, maxEvents: 50, ...params },
  });
}

let server: Awaited<ReturnType<typeof listen>> | undefined;
let query: jest.SpiedFunction<AutotaskService['queryTicketsCreatedSince']>;

beforeEach(() => {
  query = jest.spyOn(AutotaskService.prototype, 'queryTicketsCreatedSince')
    .mockResolvedValue({ items: [], complete: true });
});

afterEach(async () => {
  query.mockRestore();
  await server?.close();
  server = undefined;
});

function post(body = pollBody(), headers: Record<string, string | undefined> = {}) {
  const requestHeaders = new Headers(mcpHeaders({
    ...vendorHeaders,
    'X-Gateway-S2S': mintS2sHeader(S2S_SECRET),
    'Mcp-Method': 'events/poll',
    'Mcp-Name': name,
    'X-Conduit-Event-Scope': scope,
  }));
  for (const [header, value] of Object.entries(headers)) {
    if (value === undefined) requestHeaders.delete(header);
    else requestHeaders.set(header, value);
  }
  return fetch(`http://127.0.0.1:${server!.port}/mcp`, { method: 'POST', headers: requestHeaders, body });
}

type PollResponse = { result: { cursor: string; events: Array<{ eventId: string }> } };

async function initialCursor() {
  const response = await post();
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/json');
  const body = await response.json() as PollResponse;
  expect(body).toEqual({
    jsonrpc: '2.0', id: 7,
    result: { resultType: 'complete', events: [], cursor: expect.any(String), truncated: false, hasMore: false, nextPollMs: 30000 },
  });
  const cursor = body.result.cursor;
  expect(Buffer.byteLength(cursor)).toBeLessThanOrEqual(1024);
  expect(query).not.toHaveBeenCalled();
  return cursor;
}

it('serves the bare transcript, orders and replays events, and keeps private data out of logs', async () => {
  const logs = captureStderr();
  try {
    server = await listen('127.0.0.1', 'gateway');
    const cursor = await initialCursor();
    const createDate = new Date(Date.now() + 1000).toISOString();
    const titles = ['private-ticket-title-alpha', 'private-ticket-title-beta'];
    query.mockResolvedValue({
      items: [{ id: 100, createDate, title: titles[0]! }, { id: 20, createDate, title: titles[1]! }],
      complete: true,
    });
    const replay = async () => await (await post(pollBody({ cursor }))).json() as PollResponse;
    const first = await replay();
    expect(first.result.events.map(event => event.eventId))
      .toEqual(['ticket:20:created', 'ticket:100:created']);
    expect((await replay()).result.events).toEqual(first.result.events);
    expect((query.mock.contexts[0] as unknown as AutotaskService).getTenantKey()).toBe(vendorHeaders['X-API-Key']);
    expect(query.mock.contexts[0]).not.toBe(query.mock.contexts[1]);

    const otherScope = await post(pollBody({ cursor }), { 'X-Conduit-Event-Scope': 'a'.repeat(32) });
    expect(await otherScope.json()).toMatchObject({ error: { code: -32602 } });
    const last = cursor.slice(-1);
    const altered = cursor.slice(0, -1) + (last === 'A' ? 'B' : 'A');
    expect(await (await post(pollBody({ cursor: altered }))).json()).toMatchObject({ error: { code: -32602 } });

    const output = logs.text();
    expect(output).toContain('events/poll name=ticket.created events=2');
    for (const value of [scope, cursor, first.result.cursor, ...titles, ...Object.values(vendorHeaders), S2S_SECRET]) {
      expect(output).not.toContain(value);
    }
  } finally {
    logs.restore();
  }
});

it('lists descriptors without initializing and rejects missing authentication', async () => {
  server = await listen('127.0.0.1', 'gateway');
  const response = await post(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'events/list' }), {
    'Mcp-Method': 'events/list', 'Mcp-Name': undefined, 'X-Conduit-Event-Scope': undefined,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    jsonrpc: '2.0', id: 8, result: { resultType: 'complete', events: [{ name, delivery: ['poll'] }] },
  });
  const unauthorized = await post(pollBody(), { 'X-Gateway-S2S': undefined });
  expect(unauthorized.status).toBe(401);
  await unauthorized.arrayBuffer();
  const missingCredentials = await post(pollBody(), { 'X-API-Secret': undefined });
  expect(missingCredentials.status).toBe(401);
  await missingCredentials.arrayBuffer();
  expect(query).not.toHaveBeenCalled();
});

it('rejects unknown arguments, unknown names, and missing scopes', async () => {
  server = await listen('127.0.0.1', 'gateway');
  const cases = [
    { body: pollBody({ arguments: { queueId: 1 } }), headers: {}, code: -32602 },
    { body: pollBody({ name: 'unknown.event' }), headers: { 'Mcp-Name': 'unknown.event' }, code: -32023 },
    { body: pollBody(), headers: { 'X-Conduit-Event-Scope': undefined }, code: -32602 },
  ];
  for (const { body, headers, code } of cases) {
    expect(await (await post(body, headers)).json()).toMatchObject({ id: 7, error: { code } });
  }
  expect(query).not.toHaveBeenCalled();
});

it('passes priority to the vendor and drops a non-matching row', async () => {
  server = await listen('127.0.0.1', 'gateway');
  const cursor = await initialCursor();
  const createDate = new Date(Date.now() + 1000).toISOString();
  query.mockResolvedValue({ items: [{ id: 1, createDate, priority: 2 }, { id: 2, createDate, priority: 1 }], complete: true });
  const response = await post(pollBody({ cursor, arguments: { priority: 1 } }));
  expect(await response.json()).toMatchObject({ result: { events: [{ eventId: 'ticket:2:created' }] } });
  expect(query).toHaveBeenCalledWith({ since: expect.any(String), priorityIds: [1], limit: 200 });
});

it('preserves tools/list, including fallback with a pre-parsed body', async () => {
  server = await listen('127.0.0.1', 'gateway');
  for (const method of ['tools/list', 'events/list']) {
    const response = await post(toolsList, { 'Mcp-Method': method, 'Mcp-Name': undefined });
    expect(response.status).toBe(200);
    expect(await mcpBody(response)).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'autotask_search_tickets' })]) } });
  }
});

it('answers malformed and oversized event bodies with JSON-RPC errors', async () => {
  server = await listen('127.0.0.1', 'gateway');
  const malformed = await post('{');
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  const oversized = await post(' '.repeat(1024 * 1024 + 1));
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ id: null, error: { code: -32600 } });
});

it('falls through to the transport in insecure development mode', async () => {
  delete process.env.CONDUIT_S2S_SECRET;
  process.env.MCP_ALLOW_INSECURE_DEV = '1';
  server = await listen('127.0.0.1', 'gateway');
  const response = await post(pollBody({ _meta: {} }), { 'X-Gateway-S2S': undefined });
  expect(await mcpBody(response)).toMatchObject({ error: { code: -32601 } });
  expect(query).not.toHaveBeenCalled();
});
