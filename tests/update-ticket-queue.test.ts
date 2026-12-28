// autotask_update_ticket could not move a ticket to another queue: queueID was
// in TICKET_WRITABLE_FIELDS but not in the tool's inputSchema, so MCP clients
// never saw it or sent it. The triage fields ticketCategory, ticketType and
// source had the same gap.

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

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const TRIAGE_FIELDS = ['queueID', 'ticketCategory', 'ticketType', 'source'];

describe('autotask_update_ticket triage fields', () => {
  test('are advertised on the tool schema', () => {
    const update = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_ticket');
    const props = update!.inputSchema.properties as Record<string, any>;
    for (const field of TRIAGE_FIELDS) {
      expect(props[field]).toMatchObject({ type: 'number' });
    }
    expect(props.queueID.description).toMatch(/autotask_list_queues/);
  });

  test('does not advertise fields that re-home or re-bill a ticket', () => {
    const update = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_ticket');
    const props = update!.inputSchema.properties as Record<string, any>;
    for (const field of ['companyID', 'billingCodeID', 'projectID']) {
      expect(props).not.toHaveProperty(field);
    }
  });

  test('queueID reaches the PATCH /Tickets payload', async () => {
    const fetchMock = mockFetchOk({ itemId: 12345 });
    const service = new AutotaskService(config, logger);
    const handler = new AutotaskToolHandler(service, logger);

    const result = await handler.callTool('autotask_update_ticket', {
      ticketId: 12345,
      queueID: 29683461,
      ticketCategory: 3,
      ticketType: 1,
      source: 4,
    });

    expect(result.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(url).toMatch(/\/Tickets$/);
    expect(JSON.parse(init.body as string)).toEqual({
      id: 12345,
      queueID: 29683461,
      ticketCategory: 3,
      ticketType: 1,
      source: 4,
    });
  });
});
