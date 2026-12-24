// AUTOTASK_DEFAULT_QUEUE_ID: autotask_create_ticket uses this queue when the
// caller gives no queueID. An explicit queueID always wins, a malformed value
// is logged as a warning and ignored (no default queue; nothing else breaks),
// and gateway mode ignores it because a queue ID belongs to one tenant.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskMcpServer } from '../src/mcp/server';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import {
  _resetZoneUrlCache,
  loadEnvironmentConfig,
  parseDefaultQueueId,
  type EnvironmentConfig,
} from '../src/utils/config';

const logger = new Logger('error');

const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com',
    secret: 'secret',
    integrationCode: 'integration-code',
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

function mockFetchOk(body: unknown): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response);
}

function ticketPost(fetchMock: jest.SpyInstance): any {
  const call = fetchMock.mock.calls.find(
    ([url, init]) => String(url).endsWith('/Tickets') && (init as RequestInit)?.method === 'POST'
  );
  expect(call).toBeDefined();
  return JSON.parse((call![1] as RequestInit).body as string);
}

const baseTicket = {
  companyID: 1,
  title: 'Printer offline',
  description: 'The printer is offline',
  status: 1,
  priority: 2,
  dueDateTime: '2099-12-01T05:00:00Z',
};

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('parseDefaultQueueId', () => {
  test('unset or empty means no default', () => {
    expect(parseDefaultQueueId(undefined)).toBeUndefined();
    expect(parseDefaultQueueId('')).toBeUndefined();
    expect(parseDefaultQueueId('   ')).toBeUndefined();
  });

  test('a positive integer is accepted (surrounding whitespace trimmed)', () => {
    expect(parseDefaultQueueId('12345')).toBe(12345);
    expect(parseDefaultQueueId(' 8 ')).toBe(8);
  });

  test('a number (a Worker binding written as a JSON number) is accepted', () => {
    expect(parseDefaultQueueId(12345)).toBe(12345);
    const warn = jest.fn();
    expect(parseDefaultQueueId(1.5, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('a number is checked as the number that arrives: 1e3 is 1000', () => {
    const warn = jest.fn();
    expect(parseDefaultQueueId(1e3, warn)).toBe(1000);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])('refuses the number %p with a warning', (raw) => {
    const warn = jest.fn();
    expect(parseDefaultQueueId(raw, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test.each([[[12345]], [true], [{}], [['12345']]])('refuses a non-string, non-number binding %p with a warning', (raw) => {
    const warn = jest.fn();
    expect(parseDefaultQueueId(raw, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/Invalid AUTOTASK_DEFAULT_QUEUE_ID/);
  });

  test.each(['abc', '0', '-1', '1.5', '1e3', '0x10', '12abc', '+5', '99999999999999999999'])(
    'ignores %p with a warning naming the setting, instead of throwing',
    (raw) => {
      const warn = jest.fn();
      expect(parseDefaultQueueId(raw, warn)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/Invalid AUTOTASK_DEFAULT_QUEUE_ID/);
      expect(String(warn.mock.calls[0][0])).toMatch(/no default queue/);
    }
  );

  test('never logs the rejected value, in case a secret was pasted into the setting', () => {
    const warn = jest.fn();
    expect(parseDefaultQueueId('pasted-secret-value-123', warn)).toBeUndefined();
    expect(String(warn.mock.calls[0][0])).not.toContain('pasted-secret');
  });

  test('a valid value logs nothing', () => {
    const warn = jest.fn();
    expect(parseDefaultQueueId('12345', warn)).toBe(12345);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('loadEnvironmentConfig', () => {
  const saved = process.env.AUTOTASK_DEFAULT_QUEUE_ID;
  afterEach(() => {
    if (saved === undefined) delete process.env.AUTOTASK_DEFAULT_QUEUE_ID;
    else process.env.AUTOTASK_DEFAULT_QUEUE_ID = saved;
  });

  test('reads AUTOTASK_DEFAULT_QUEUE_ID', () => {
    process.env.AUTOTASK_DEFAULT_QUEUE_ID = '12345';
    expect(loadEnvironmentConfig().autotask.defaultQueueId).toBe(12345);
  });

  test('leaves it unset when the variable is absent', () => {
    delete process.env.AUTOTASK_DEFAULT_QUEUE_ID;
    expect(loadEnvironmentConfig().autotask.defaultQueueId).toBeUndefined();
  });

  test('a malformed value is ignored with a warning, so startup still succeeds with no default queue', () => {
    process.env.AUTOTASK_DEFAULT_QUEUE_ID = 'triage';
    const warn = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const loaded = loadEnvironmentConfig();
      expect(loaded.autotask.defaultQueueId).toBeUndefined();
      expect(warn.mock.calls.some(c => String(c[0]).includes('Invalid AUTOTASK_DEFAULT_QUEUE_ID'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test('gateway mode does not parse it: a malformed value is ignored with a warning, not a startup error', () => {
    const savedMode = process.env.AUTH_MODE;
    const warn = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.env.AUTH_MODE = 'gateway';
      process.env.AUTOTASK_DEFAULT_QUEUE_ID = 'triage';
      const loaded = loadEnvironmentConfig();
      expect(loaded.autotask.defaultQueueId).toBeUndefined();
      expect(warn.mock.calls.some(c => String(c[0]).includes('AUTOTASK_DEFAULT_QUEUE_ID is ignored in gateway mode'))).toBe(true);
    } finally {
      if (savedMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = savedMode;
    }
  });
});

describe('autotask_create_ticket with a default queue', () => {
  test('uses the default queue when queueID is omitted', async () => {
    const fetchMock = mockFetchOk({ itemId: 501 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false, false, {
      defaultQueueId: 12345,
    });

    const result = await handler.callTool('autotask_create_ticket', { ...baseTicket });

    expect(result.isError).toBeFalsy();
    expect(ticketPost(fetchMock).queueID).toBe(12345);
    expect(result.content[0].text).toContain('default queue (queueID 12345)');
  });

  test('an explicit queueID always wins', async () => {
    const fetchMock = mockFetchOk({ itemId: 502 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false, false, {
      defaultQueueId: 12345,
    });

    const result = await handler.callTool('autotask_create_ticket', { ...baseTicket, queueID: 8 });

    expect(result.isError).toBeFalsy();
    expect(ticketPost(fetchMock).queueID).toBe(8);
    expect(result.content[0].text).not.toContain('default queue');
  });

  test('an explicit null queueID is passed through, not replaced', async () => {
    const fetchMock = mockFetchOk({ itemId: 503 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false, false, {
      defaultQueueId: 12345,
    });

    await handler.callTool('autotask_create_ticket', { ...baseTicket, queueID: null });

    // buildTicketPayload keeps an explicit null, so the POST /Tickets body
    // carries "queueID": null (the key is present, not dropped).
    const body = ticketPost(fetchMock);
    expect(Object.prototype.hasOwnProperty.call(body, 'queueID')).toBe(true);
    expect(body.queueID).toBeNull();
  });

  test('without a default, an omitted queueID stays omitted', async () => {
    const fetchMock = mockFetchOk({ itemId: 504 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);

    await handler.callTool('autotask_create_ticket', { ...baseTicket });

    expect('queueID' in ticketPost(fetchMock)).toBe(false);
  });

  test('autotask_update_ticket never applies the default', async () => {
    const fetchMock = mockFetchOk({ itemId: 505 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false, false, {
      defaultQueueId: 12345,
    });

    const result = await handler.callTool('autotask_update_ticket', { ticketId: 505, title: 'Renamed' });

    const bodies = fetchMock.mock.calls
      .map(([, init]) => (init as RequestInit)?.body)
      .filter((b): b is string => typeof b === 'string');
    // The update must really be sent, or "no queueID" proves nothing.
    expect(result.isError).toBeFalsy();
    expect(bodies.some(b => JSON.parse(b).title === 'Renamed')).toBe(true);
    expect(bodies.every(b => !('queueID' in JSON.parse(b)))).toBe(true);
  });
});

describe('tool description', () => {
  test('stays static: it never names the configured queue', () => {
    const create = TOOL_DEFINITIONS.find(t => t.name === 'autotask_create_ticket')!;
    const desc = (create.inputSchema.properties as any).queueID.description as string;
    expect(desc).toMatch(/configured default queue/);
    expect(desc).not.toMatch(/[0-9]/);
    expect(desc).toMatch(/Pass null/);
  });

  // The null opt-out must be valid against the schema clients see in
  // tools/list, not only when callTool is invoked directly.
  test('the published schema accepts queueID: null and keeps queueID optional', async () => {
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false, false, {
      defaultQueueId: 12345,
    });
    const published = (await handler.listTools()).find(t => t.name === 'autotask_create_ticket')!;
    const queueID = published.inputSchema.properties.queueID;
    expect(queueID.type).toEqual(['number', 'null']);
    expect(published.inputSchema.required ?? []).not.toContain('queueID');

    // Validate with Ajv (the validator the MCP SDK ships), as a
    // schema-validating client would before calling the tool.
    const validate = new AjvJsonSchemaValidator().getValidator(published.inputSchema as any);
    expect(validate({ ...baseTicket, queueID: null }).valid).toBe(true);
    expect(validate({ ...baseTicket, queueID: 12345 }).valid).toBe(true);
    expect(validate({ ...baseTicket }).valid).toBe(true);
    expect(validate({ ...baseTicket, queueID: '12345' }).valid).toBe(false);

    // Same schema with and without a configured default.
    const plain = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const unconfigured = (await plain.listTools()).find(t => t.name === 'autotask_create_ticket')!;
    expect(unconfigured.inputSchema).toEqual(published.inputSchema);
  });
});

describe('AutotaskMcpServer wiring', () => {
  function envConfig(mode: 'env' | 'gateway'): EnvironmentConfig {
    return {
      autotask: { ...config.autotask, defaultQueueId: 12345 },
      server: { name: 'test-server', version: '0.0.0' },
      transport: { type: 'stdio', port: 8080, host: '127.0.0.1' },
      logging: { level: 'error', format: 'simple' },
      auth: { mode },
    };
  }

  test('env mode passes the default to the shared and per-request tool handlers', () => {
    const server = new AutotaskMcpServer(config, logger, envConfig('env')) as any;
    expect(server.toolHandler.defaultQueueId).toBe(12345);
    const perRequest = server.buildPerRequestHandlers({ ...config.autotask, impersonationResourceId: 7 });
    expect(perRequest.toolHandler.defaultQueueId).toBe(12345);
  });

  test('gateway mode ignores it (queue IDs are tenant-specific)', () => {
    const server = new AutotaskMcpServer(config, logger, envConfig('gateway')) as any;
    expect(server.toolHandler.defaultQueueId).toBeUndefined();
    const perRequest = server.buildPerRequestHandlers({ ...config.autotask, impersonationResourceId: undefined });
    expect(perRequest.toolHandler.defaultQueueId).toBeUndefined();
  });

  test('env mode keeps the default on the handler built for a change-receipts header request', () => {
    const server = new AutotaskMcpServer(config, logger, { ...envConfig('env'), changeReceipts: 'header' }) as any;
    const fresh = jest.spyOn(server, 'createFreshServer').mockReturnValue({});
    server.createRequestServer(undefined, true);
    const handler = fresh.mock.calls[0]?.[0] as any;
    expect(handler.changeReceipts).toBe(true);
    expect(handler.defaultQueueId).toBe(12345);
  });
});
