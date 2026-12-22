// "Not found" is decided by the HTTP status, never by text in the vendor's
// error: a 500 whose body mentions "HTTP 404" must surface as a 500.

import {
  AutotaskHttpClient,
  _resetRateLimitCooldowns,
  _resetTenantSemaphores,
  _setAutotaskSleepForTests,
} from '../src/services/autotask-http';
import { _resetZoneUrlCache } from '../src/utils/config';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com', secret: 'secret', integrationCode: 'integration-code',
    apiUrl: 'https://webservices28.autotask.net/ATServicesRest/',
  },
};

const logger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
const realFetch = global.fetch;

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const makeClient = () =>
  new AutotaskHttpClient(
    'user@example.com', 'secret', 'integration-code',
    'https://webservices28.autotask.net/ATServicesRest/', logger as any
  );

const misleading500 = () => respond(500, { errors: ['Dependent service returned HTTP 404'] });

beforeEach(() => {
  _resetRateLimitCooldowns();
  _resetTenantSemaphores();
  _resetZoneUrlCache();
  _setAutotaskSleepForTests(async () => {});
});

afterEach(() => {
  global.fetch = realFetch;
  _setAutotaskSleepForTests(null);
});

describe('an empty item is not found', () => {
  it.each([
    ['get', (c: AutotaskHttpClient) => c.get('Tickets', 1)],
    ['childGet', (c: AutotaskHttpClient) => c.childGet('Tickets', 1, 'Notes', 2)],
  ])('%s: null for 200 { item: null }; unwraps an item or a top-level entity', async (_name, call) => {
    global.fetch = jest.fn(async () => respond(200, { item: null })) as any;
    await expect(call(makeClient())).resolves.toBeNull();

    global.fetch = jest.fn(async () => respond(200, { item: { id: 5 } })) as any;
    await expect(call(makeClient())).resolves.toEqual({ id: 5 });

    global.fetch = jest.fn(async () => respond(200, { id: 5 })) as any;
    await expect(call(makeClient())).resolves.toEqual({ id: 5 });
  });

  it.each([
    ['autotask_get_ticket_details', { ticketID: 999999999 }],
    ['autotask_get_ticket_note', { ticketId: 999999999, noteId: 999999999 }],
    ['autotask_get_company', { companyID: 999999999 }],
  ])('%s says the record was not found', async (tool, args) => {
    global.fetch = jest.fn(async () => respond(200, { item: null })) as any;
    const handler = new AutotaskToolHandler(new AutotaskService(config, new Logger('error')), new Logger('error'));
    const text = JSON.stringify(await handler.callTool(tool, args));
    expect(text).toMatch(/No .* found with .*999999999/);
    expect(text).not.toContain('retrieved successfully');
  });

  it('autotask_get_entity answers found: false', async () => {
    global.fetch = jest.fn(async () => respond(200, { item: null })) as any;
    const handler = new AutotaskToolHandler(new AutotaskService(config, new Logger('error')), new Logger('error'));
    const result = await handler.callTool('autotask_get_entity', { entity: 'Tickets', id: 999999999 });
    const body = JSON.parse((result.content[0] as { text: string }).text);
    expect(body.data).toMatchObject({ entity: 'Tickets', id: 999999999, found: false });
  });
});

describe('not found is decided by status', () => {
  it.each([
    ['get', (c: AutotaskHttpClient) => c.get('Tickets', 1)],
    ['childGet', (c: AutotaskHttpClient) => c.childGet('Tickets', 1, 'Notes', 2)],
  ])('%s: null on a real 404, throws a 500 that mentions 404', async (_name, call) => {
    global.fetch = jest.fn(async () => respond(404, { errors: ['no such record'] })) as any;
    await expect(call(makeClient())).resolves.toBeNull();

    global.fetch = jest.fn(async () => misleading500()) as any;
    await expect(call(makeClient())).rejects.toMatchObject({ status: 500 });
  });

  it('childQuery: falls back to GET on a real 404 only', async () => {
    const methods: string[] = [];
    global.fetch = jest.fn(async (_url: unknown, init?: { method?: string }) => {
      methods.push(init?.method ?? 'GET');
      return init?.method === 'POST' ? respond(404, { errors: ['no route'] }) : respond(200, { items: [{ id: 7 }] });
    }) as any;
    await expect(makeClient().childQuery('Tickets', 1, 'Notes', [])).resolves.toEqual([{ id: 7 }]);
    expect(methods).toEqual(['POST', 'GET']);

    const failing = jest.fn(async (_url: unknown, _init?: { method?: string }) => misleading500());
    global.fetch = failing as any;
    await expect(makeClient().childQuery('Tickets', 1, 'Notes', [])).rejects.toMatchObject({ status: 500 });
    expect(failing.mock.calls.every(([, init]) => init?.method === 'POST')).toBe(true);
  });
});
