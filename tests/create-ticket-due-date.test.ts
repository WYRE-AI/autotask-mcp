// autotask_create_ticket dropped dueDateTime: it was neither advertised in the
// tool schema nor in TICKET_WRITABLE_FIELDS, so a caller that supplied it had it
// silently stripped from the payload — and Autotask answered
// "dueDateTime is required.; on record number [0]" (HTTP 500), because the field
// is required on every new ticket unless the ticket category defaults it.
// (FellowHire: Synergy Solution IT, sansa-stark, 2026-09-09.)

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';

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

function firstRequestBody(fetchMock: jest.SpyInstance): any {
  return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
}

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('autotask_create_ticket dueDateTime', () => {
  test('is advertised on the tool, as it is on autotask_update_ticket', () => {
    const create = TOOL_DEFINITIONS.find(t => t.name === 'autotask_create_ticket');
    const update = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_ticket');
    expect((create!.inputSchema.properties as any).dueDateTime).toMatchObject({ type: 'string' });
    expect((update!.inputSchema.properties as any).dueDateTime).toMatchObject({ type: 'string' });
    expect((create!.inputSchema.properties as any).dueDateTime.description).toMatch(/REQUIRES/);
  });

  test('reaches the POST /Tickets payload instead of being stripped', async () => {
    const fetchMock = mockFetchOk({ itemId: 19999 });
    const service = new AutotaskService(config, logger);
    const handler = new AutotaskToolHandler(service, logger);

    const result = await handler.callTool('autotask_create_ticket', {
      companyID: 1,
      title: 'Dispatch Time Entry August',
      description: 'Monthly dispatch time',
      status: 1,
      priority: 2,
      dueDateTime: '2099-08-31T23:59:00Z',
    });

    expect(result.isError).toBeFalsy();
    const body = firstRequestBody(fetchMock);
    expect(body.dueDateTime).toBe('2099-08-31T23:59:00Z');
    expect(body.title).toBe('Dispatch Time Entry August');
  });

  test('is optional: a call without it sends no dueDateTime key', async () => {
    const fetchMock = mockFetchOk({ itemId: 20000 });
    const service = new AutotaskService(config, logger);
    const handler = new AutotaskToolHandler(service, logger);

    await handler.callTool('autotask_create_ticket', {
      companyID: 1, title: 't', description: 'd', status: 1, priority: 2,
    });

    expect(firstRequestBody(fetchMock)).not.toHaveProperty('dueDateTime');
  });
});

describe('autotask_create_ticket refuses a due date in the past', () => {
  const { assertDueDateNotPast, DUE_DATE_PAST_GRACE_MS } = require('../src/handlers/tool.handler');
  const NOW = Date.parse('2026-11-30T11:00:00Z');   // 10 pm in Melbourne (AEDT)

  test('a past due date is refused, saying why and what to use', () => {
    // The live case: created at 10 pm with "today 5:00 pm" (Melbourne).
    expect(() => assertDueDateNotPast('2026-11-30T17:00:00+11:00', NOW)).toThrow(/in the past.*Nothing was created.*next business day/s);
  });

  test('now, the future, a few minutes of clock skew, nothing, or an unparseable value pass', () => {
    expect(() => assertDueDateNotPast('2026-12-01T17:00:00+11:00', NOW)).not.toThrow();
    expect(() => assertDueDateNotPast(new Date(NOW).toISOString(), NOW)).not.toThrow();
    expect(() => assertDueDateNotPast(new Date(NOW - DUE_DATE_PAST_GRACE_MS + 1000).toISOString(), NOW)).not.toThrow();
    expect(() => assertDueDateNotPast(undefined, NOW)).not.toThrow();
    expect(() => assertDueDateNotPast('', NOW)).not.toThrow();
    expect(() => assertDueDateNotPast('not a date', NOW)).not.toThrow();
  });

  test('the tool call is refused before anything is sent to Autotask', async () => {
    const fetchMock = mockFetchOk({ itemId: 1 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const result = await handler.callTool('autotask_create_ticket', {
      companyID: 1, title: 'x', description: 'y', status: 1, priority: 2,
      dueDateTime: '2020-01-01T00:00:00Z',
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/in the past/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the description tells the model the due date must be after now', () => {
    const create = TOOL_DEFINITIONS.find(t => t.name === 'autotask_create_ticket');
    expect((create!.inputSchema.properties as any).dueDateTime.description).toMatch(/Must be after the current time/);
  });
});
