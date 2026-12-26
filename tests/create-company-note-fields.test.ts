// Regression tests for autotask_create_company_note.
// The tool sent a TicketNotes-shaped body to POST /Companies/{id}/Notes:
// `title`/`description` plus an optional `actionType`. CompanyNotes has
// different fields: its text is `name` (128) and `note` (32000), and
// actionType, assignedResourceID, startDateTime and endDateTime are all
// required. Autotask rejected every call with
// "HTTP 500: Missing Required Field: endDateTime".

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
    // Pre-set apiUrl so baseUrl() resolves without a zone-info network round-trip.
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

function mockFetch(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockImplementation((...args: any[]) => {
    const url = args[0] as string;
    const init = (args[1] || {}) as RequestInit;
    const ok = init.method === 'POST' && /v1\.0\/Companies\/\d+\/Notes$/.test(url);
    const status = ok ? 200 : 599;
    return Promise.resolve({
      ok,
      status,
      headers: { get: () => null },
      text: async () => (ok ? JSON.stringify({ itemId: 555 }) : `unexpected request: ${init.method} ${url}`),
    } as unknown as Response);
  });
}

function sent(fetchMock: jest.SpyInstance): Array<{ route: string; body: any }> {
  return fetchMock.mock.calls.map((c: any[]) => {
    const init = c[1] as RequestInit;
    return {
      route: `${init.method} ${new URL(c[0] as string).pathname}`,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
  });
}

function text(result: any): string {
  return (result.content?.[0] as { text: string }).text;
}

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('AutotaskService.createCompanyNote() body', () => {
  test('maps title/description to name/note and defaults both times to now', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);
    const before = Date.now();

    const id = await service.createCompanyNote(9, { title: 'Call', description: 'Spoke with Ada', actionType: 3, assignedResourceID: 29682886 });

    expect(id).toBe(555);
    const calls = sent(fetchMock);
    expect(calls.map(c => c.route)).toEqual(['POST /ATServicesRest/v1.0/Companies/9/Notes']);
    const body = calls[0]!.body;
    expect(body).toMatchObject({ companyID: 9, name: 'Call', note: 'Spoke with Ada', actionType: 3, assignedResourceID: 29682886 });
    expect(body).not.toHaveProperty('title');
    expect(body).not.toHaveProperty('description');
    expect(Date.parse(body.startDateTime)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(body.startDateTime)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(body.endDateTime).toBe(body.startDateTime);
  });

  test('keeps caller-supplied times', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createCompanyNote(9, {
      description: 'd', actionType: 3, assignedResourceID: 1,
      startDateTime: '2026-11-30T14:00:00Z', endDateTime: '2026-11-30T14:30:00Z',
    });

    const body = sent(fetchMock)[0]!.body;
    expect(body.startDateTime).toBe('2026-11-30T14:00:00Z');
    expect(body.endDateTime).toBe('2026-11-30T14:30:00Z');
  });

  test('endDateTime defaults to a supplied startDateTime', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createCompanyNote(9, { description: 'd', actionType: 3, assignedResourceID: 1, startDateTime: '2026-11-30T14:00:00Z' });

    expect(sent(fetchMock)[0]!.body.endDateTime).toBe('2026-11-30T14:00:00Z');
  });

  test('native name/note win over title/description', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createCompanyNote(9, { name: 'N', note: 'body', title: 'T', description: 'D', actionType: 3, assignedResourceID: 1 });

    const body = sent(fetchMock)[0]!.body;
    expect(body.name).toBe('N');
    expect(body.note).toBe('body');
  });
});

describe('autotask_create_company_note tool', () => {
  const base = { companyID: 9, title: 'Call', description: 'Spoke with Ada', actionType: 3, assignedResourceID: 29682886 };

  test('end to end: sends the CompanyNotes body', async () => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    const result = await handler.callTool('autotask_create_company_note', { ...base, startDateTime: '2026-11-30T14:00:00Z' });

    expect(result.isError).toBeFalsy();
    const body = sent(fetchMock)[0]!.body;
    expect(body).toMatchObject({
      companyID: 9, name: 'Call', note: 'Spoke with Ada', actionType: 3, assignedResourceID: 29682886,
      startDateTime: '2026-11-30T14:00:00Z', endDateTime: '2026-11-30T14:00:00Z',
    });
  });

  test('native name/note from the tool call win over title/description', async () => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    const result = await handler.callTool('autotask_create_company_note', {
      ...base, title: 'Alias title', description: 'Alias body', name: 'Native name', note: 'Native body',
    });

    expect(result.isError).toBeFalsy();
    const body = sent(fetchMock)[0]!.body;
    expect(body.name).toBe('Native name');
    expect(body.note).toBe('Native body');
  });

  test('a native name alone does not drop the description alias', async () => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    await handler.callTool('autotask_create_company_note', { ...base, name: 'Native name' });

    const body = sent(fetchMock)[0]!.body;
    expect(body.name).toBe('Native name');
    expect(body.note).toBe('Spoke with Ada');
  });

  test.each([
    ['actionType', /autotask_get_field_info/],
    ['assignedResourceID', /autotask_search_resources/],
  ])('rejects a missing %s with a discovery hint and makes no request', async (field, hint) => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);
    const args: Record<string, unknown> = { ...base };
    delete args[field];

    const result = await handler.callTool('autotask_create_company_note', args);

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(field));
    expect(text(result)).toMatch(hint);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['startDateTime', 'endDateTime'])('rejects an unparseable %s and makes no request', async (field) => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    const result = await handler.callTool('autotask_create_company_note', { ...base, [field]: 'next tuesday-ish' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(`${field} must be an ISO 8601`));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['startDateTime', 'endDateTime'])('rejects a parseable but non-ISO %s and makes no request', async (field) => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    const result = await handler.callTool('autotask_create_company_note', { ...base, [field]: 'Thu, 01 Jan 1970 00:00:00 GMT' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(field + ' must be an ISO 8601'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-11-30T24:00:00Z', '2026-11-30'])(
    'rejects the invalid ISO-shaped date-time %s and makes no request',
    async (value) => {
      const fetchMock = mockFetch();
      const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

      const result = await handler.callTool('autotask_create_company_note', { ...base, startDateTime: value });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(['2026-11-30T14:00:00Z', '2026-11-30T14:00:00.123Z', '2026-11-30T09:00:00-05:00', '2026-11-30T14:00', '2028-02-29T00:00:00Z'])(
    'accepts the ISO 8601 date-time %s',
    async (value) => {
      const fetchMock = mockFetch();
      const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

      const result = await handler.callTool('autotask_create_company_note', { ...base, startDateTime: value });

      expect(result.isError).toBeFalsy();
      expect(sent(fetchMock)[0]!.body.startDateTime).toBe(value);
    },
  );

  test('schema requires actionType and assignedResourceID and exposes the times', () => {
    const def = TOOL_DEFINITIONS.find(t => t.name === 'autotask_create_company_note')!;
    const schema = def.inputSchema as { required: string[]; properties: Record<string, { type: string; description: string }> };
    expect(schema.required).toEqual(expect.arrayContaining(['companyID', 'description', 'actionType', 'assignedResourceID']));
    expect(schema.properties.actionType!.description).toMatch(/autotask_get_field_info/);
    expect(schema.properties.startDateTime!.type).toBe('string');
    expect(schema.properties.endDateTime!.type).toBe('string');
    expect(schema.required).not.toContain('startDateTime');
    expect(schema.required).not.toContain('endDateTime');
  });
});

describe('autotask_search_company_notes honours pageSize', () => {
  const page = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, companyID: 0, name: `n${i}` }));

  function mockChildQuery(queryStatus: number): jest.SpyInstance {
    return jest.spyOn(global, 'fetch' as any).mockImplementation((...args: any[]) => {
      const url = args[0] as string;
      const init = (args[1] || {}) as RequestInit;
      let status = 599;
      let payload: unknown = `unexpected request: ${init.method} ${url}`;
      if (init.method === 'POST' && /\/Companies\/0\/Notes\/query$/.test(url)) {
        status = queryStatus;
        payload = queryStatus === 200 ? { items: page } : '<html><title>404 - File or directory not found.</title></html>';
      } else if ((init.method || 'GET') === 'GET' && /\/Companies\/0\/Notes$/.test(url)) {
        status = 200;
        payload = { items: page };
      }
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
      } as unknown as Response);
    });
  }

  test.each([
    ['the GET fallback (query route 404s)', 404],
    ['the query route (server ignores MaxRecords)', 200],
  ])('returns at most pageSize notes via %s', async (_label, queryStatus) => {
    const fetchMock = mockChildQuery(queryStatus);
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger, false);

    const result = await handler.callTool('autotask_search_company_notes', { companyID: 0, pageSize: 1 });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/Found 1 company notes/);
    const query = sent(fetchMock).find(c => c.route.endsWith('/Notes/query'));
    expect(query?.body.MaxRecords).toBe(1);
  });

  test('defaults to 25 when pageSize is omitted', async () => {
    mockChildQuery(404);
    const service = new AutotaskService(config, logger);

    const notes = await service.searchCompanyNotes(0);

    expect(notes).toHaveLength(25);
  });
});
