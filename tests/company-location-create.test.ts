// Creating company locations (with the duplicate check shared by autotask_check_company_location): routes,
// bodies, refusals. fetch is mocked.

import { AutotaskService } from '../src/services/autotask.service';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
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

const BASE = '/ATServicesRest/v1.0';

function okResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function mockFetch(...responses: Response[]): jest.SpyInstance {
  const spy = jest.spyOn(global, 'fetch' as any);
  for (const r of responses) spy.mockResolvedValueOnce(r);
  return spy;
}

function routes(fetchMock: jest.SpyInstance): string[] {
  return fetchMock.mock.calls.map(
    (c: any[]) => `${(c[1] as RequestInit).method} ${new URL(c[0] as string).pathname}`
  );
}

// The handler's name lookup (Companies, Resources) runs on object results; leave it out.
function entityRoutes(fetchMock: jest.SpyInstance): string[] {
  return routes(fetchMock).filter(r => !/\/(Companies|Resources)\/query$/.test(r));
}

function body(fetchMock: jest.SpyInstance, i = 0): any {
  return JSON.parse((fetchMock.mock.calls[i][1] as RequestInit).body as string);
}

function handler(): AutotaskToolHandler {
  return new AutotaskToolHandler(new AutotaskService(config, logger), logger);
}

function parse(result: { content: Array<{ text: string }> }): any {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const COMPANY = { id: 619, companyName: 'CAGROUP PTY LTD', countryID: 13 };
const ARGS = { companyID: 619, name: '  Geelong   Office ', address1: '1 Example St', city: 'Geelong', state: 'VIC', postalCode: '3220' };

function withDefault(spy: jest.SpyInstance): jest.SpyInstance {
  // Any later lookup (the handler's name enrichment) gets an empty result.
  spy.mockResolvedValue(okResponse({ items: [] }));
  return spy;
}

describe('company location definitions', () => {
  const byName = new Map(TOOL_DEFINITIONS.map(t => [t.name, t]));
  test('check is read-only; create is an idempotent write; both are in the companies category', () => {
    expect(byName.get('autotask_check_company_location')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('autotask_create_company_location')?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, idempotentHint: true,
    });
    expect(TOOL_CATEGORIES.companies.tools).toEqual(
      expect.arrayContaining(['autotask_check_company_location', 'autotask_create_company_location'])
    );
  });
});

describe('autotask_create_company_location', () => {
  test('reads the company and its locations, then creates under the company with its country', async () => {
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: [{ id: 1, name: 'Head Office', isActive: true, isPrimary: true }] }),
      okResponse({ itemId: 77 }),
    ));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(result.isError).toBeFalsy();
    expect(entityRoutes(fetchMock)).toEqual(expect.arrayContaining([
      `GET ${BASE}/Companies/619`,
      `POST ${BASE}/CompanyLocations/query`,
      `POST ${BASE}/Companies/619/Locations`,
    ]));
    const createIdx = routes(fetchMock).indexOf(`POST ${BASE}/Companies/619/Locations`);
    expect(body(fetchMock, createIdx)).toEqual({
      name: 'Geelong Office', isActive: true, isPrimary: false, address1: '1 Example St', city: 'Geelong',
      state: 'VIC', postalCode: '3220', countryID: 13, companyID: 619,
    });
    expect(JSON.stringify(parse(result))).toMatch(/Created location 77 \\"Geelong Office\\" at CAGROUP PTY LTD \(619\)/);
  });

  test('does not create when the company already has a location with that name (any case)', async () => {
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: [{ id: 5, name: 'geelong office', isActive: false }] }),
    ));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/619/Locations`);
    expect(JSON.stringify(parse(result))).toMatch(/Location 5 \\"geelong office\\" \(inactive\) already exists/);
  });

  test('refuses when the company has more locations than the check can read', async () => {
    const many = Array.from({ length: 5001 }, (_, i) => ({ id: i + 1, name: `Site ${i + 1}`, isActive: true }));
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: many, pageDetails: { nextPageUrl: null } }),
    ));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(result.isError).toBe(true);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/619/Locations`);
    expect(result.content[0].text).toMatch(/more than 5000 locations/);
  });

  test('refuses an unknown company without creating', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: null })));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(result.isError).toBe(true);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/619/Locations`);
    expect(result.content[0].text).toMatch(/Company 619 was not found/);
  });

  test('refuses bad arguments before any call', async () => {
    const fetchMock = withDefault(mockFetch());
    const result = await handler().callTool('autotask_create_company_location', { companyID: 'x', name: ' ' });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.content[0].text).toMatch(/companyID is required/);
    expect(result.content[0].text).toMatch(/name is required/);
  });
});

describe('autotask_check_company_location', () => {
  test('reports canCreate and what would be sent, and never creates', async () => {
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: [] }),
    ));
    const result = await handler().callTool('autotask_check_company_location', { ...ARGS, countryID: 99, isPrimary: true });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/619/Locations`);
    const out = JSON.stringify(parse(result));
    expect(out).toMatch(/"canCreate":true/);
    expect(out).toMatch(/"countryID":99/);
    expect(out).toMatch(/"isPrimary":true/);
  });
});

describe('autotask_update_company_location', () => {
  const LOC = { id: 502, companyID: 619, name: 'CAG - Malaga (WA)', city: 'Malaga', state: '', isActive: true };

  test('reads the location, then patches only the changed field under its company', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: LOC }), okResponse({ itemId: 502 })));
    const result = await handler().callTool('autotask_update_company_location', { id: 502, state: ' WA ', city: 'Malaga' });
    expect(result.isError).toBeFalsy();
    const idx = routes(fetchMock).indexOf(`PATCH ${BASE}/Companies/619/Locations`);
    expect(idx).toBeGreaterThan(-1);
    expect(body(fetchMock, idx)).toEqual({ id: 502, state: 'WA' });
    expect(JSON.stringify(parse(result))).toMatch(/state \\"\\" -> \\"WA\\"/);
  });

  test('refuses when nothing would change', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: { ...LOC, state: 'WA' } })));
    const result = await handler().callTool('autotask_update_company_location', { id: 502, state: 'WA' });
    expect(result.isError).toBe(true);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    expect(result.content[0].text).toMatch(/Nothing to change/);
  });

  test('refuses a new name another location at the company already has', async () => {
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: LOC }),
      okResponse({ items: [LOC, { id: 503, name: 'Perth', isActive: true }] }),
    ));
    const result = await handler().callTool('autotask_update_company_location', { id: 502, name: 'perth' });
    expect(result.isError).toBe(true);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    expect(result.content[0].text).toMatch(/Location 503 .*Perth.* at company 619 already has that name/);
  });

  test('refuses a rename when the company has more locations than the check can read', async () => {
    const many = Array.from({ length: 5001 }, (_, i) => ({ id: i + 1000, name: `Site ${i}`, isActive: true }));
    const fetchMock = withDefault(mockFetch(okResponse({ item: LOC }), okResponse({ items: many, pageDetails: { nextPageUrl: null } })));
    const result = await handler().callTool('autotask_update_company_location', { id: 502, name: 'New name' });
    expect(result.isError).toBe(true);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    expect(result.content[0].text).toMatch(/more than 5000 locations/);
  });

  test('refuses an unknown location', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: null })));
    const result = await handler().callTool('autotask_update_company_location', { id: 999, state: 'VIC' });
    expect(result.isError).toBe(true);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    expect(result.content[0].text).toMatch(/Location 999 was not found/);
  });

  test('get_company_location reads one location and refuses an unknown ID', async () => {
    withDefault(mockFetch(okResponse({ item: LOC })));
    const ok = await handler().callTool('autotask_get_company_location', { id: 502 });
    expect(ok.isError).toBeFalsy();
    expect(JSON.stringify(parse(ok))).toMatch(/CAG - Malaga/);
    jest.restoreAllMocks();
    withDefault(mockFetch(okResponse({ item: null })));
    const missing = await handler().callTool('autotask_get_company_location', { id: 999 });
    expect(missing.isError).toBe(true);
    expect(TOOL_DEFINITIONS.find(t => t.name === 'autotask_get_company_location')?.annotations?.readOnlyHint).toBe(true);
  });

  test('is an idempotent write in the companies category', () => {
    const def = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_company_location');
    expect(def?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect((def?.inputSchema as any).properties.companyID).toBeUndefined();
    expect(TOOL_CATEGORIES.companies.tools).toContain('autotask_update_company_location');
  });
});
