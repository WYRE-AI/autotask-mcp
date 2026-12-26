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

const COMPANY = { id: 1001, companyName: 'Example Pty Ltd', countryID: 13 };
const ARGS = { companyID: 1001, name: '  Sampletown   Office ', address1: '1 Example St', city: 'Sampletown', state: 'VIC', postalCode: '3220' };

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
      `GET ${BASE}/Companies/1001`,
      `POST ${BASE}/CompanyLocations/query`,
      `POST ${BASE}/Companies/1001/Locations`,
    ]));
    const createIdx = routes(fetchMock).indexOf(`POST ${BASE}/Companies/1001/Locations`);
    expect(body(fetchMock, createIdx)).toEqual({
      name: 'Sampletown Office', isActive: true, isPrimary: false, address1: '1 Example St', city: 'Sampletown',
      state: 'VIC', postalCode: '3220', countryID: 13, companyID: 1001,
    });
    expect(JSON.stringify(parse(result))).toMatch(/Created location 77 \\"Sampletown Office\\" at Example Pty Ltd \(1001\)/);
  });

  test('does not create when the company already has a location with that name (any case)', async () => {
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: [{ id: 5, name: 'sampletown office', isActive: false }] }),
    ));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/1001/Locations`);
    expect(JSON.stringify(parse(result))).toMatch(/Location 5 \\"sampletown office\\" \(inactive\) already exists/);
  });

  test('refuses when the company has more locations than the check can read', async () => {
    const many = Array.from({ length: 5001 }, (_, i) => ({ id: i + 1, name: `Site ${i + 1}`, isActive: true }));
    const fetchMock = withDefault(mockFetch(
      okResponse({ item: COMPANY }),
      okResponse({ items: many, pageDetails: { nextPageUrl: null } }),
    ));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(result.isError).toBe(true);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/1001/Locations`);
    expect(result.content[0].text).toMatch(/more than 5000 locations/);
  });

  test('refuses an unknown company without creating', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: null })));
    const result = await handler().callTool('autotask_create_company_location', ARGS);
    expect(result.isError).toBe(true);
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/1001/Locations`);
    expect(result.content[0].text).toMatch(/Company 1001 was not found/);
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
    const result = await handler().callTool('autotask_check_company_location', { ...ARGS, countryID: 99, isPrimary: true, phone: '03 5550 0000' });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/1001/Locations`);
    const out = JSON.stringify(parse(result));
    expect(out).toMatch(/"canCreate":true/);
    expect(out).toMatch(/"countryID":99/);
    expect(out).toMatch(/"isPrimary":true/);
  });
});

describe('a primary location needs a phone number', () => {
  const PRIMARY = { id: 502, companyID: 1001, name: 'Head Office', city: 'Sampletown', state: '', phone: '', isActive: true, isPrimary: true };
  const NEEDS = /needs a phone number/;

  test('create and its check refuse a primary location without one, before anything is sent', async () => {
    for (const phone of [undefined, '  ']) {
      const fetchMock = withDefault(mockFetch(okResponse({ item: COMPANY }), okResponse({ items: [] })));
      const result = await handler().callTool('autotask_create_company_location', { ...ARGS, isPrimary: true, phone });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(NEEDS);
      expect(routes(fetchMock)).not.toContain(`POST ${BASE}/Companies/1001/Locations`);
      jest.restoreAllMocks();
    }
    withDefault(mockFetch(okResponse({ item: COMPANY }), okResponse({ items: [] })));
    const check = JSON.stringify(parse(await handler().callTool('autotask_check_company_location', { ...ARGS, isPrimary: true })));
    expect(check).toMatch(/"canCreate":false/);
    expect(check).toMatch(NEEDS);
  });

  test('update refuses when the location would be primary with no phone, before the PATCH', async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [PRIMARY, { state: 'VIC' }], // already primary, no phone on record
      [{ ...PRIMARY, isPrimary: false }, { isPrimary: true }], // made primary
      [{ ...PRIMARY, phone: '03 5550 0000' }, { phone: '' }], // phone removed
    ];
    for (const [loc, change] of cases) {
      const fetchMock = withDefault(mockFetch(okResponse({ item: loc })));
      const result = await handler().callTool('autotask_update_company_location', { id: 502, ...change });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(NEEDS);
      expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
      jest.restoreAllMocks();
    }
  });

  test('update goes ahead when the phone is given or the location stops being primary', async () => {
    for (const change of [{ state: 'VIC', phone: '03 5550 0000' }, { isPrimary: false }]) {
      const fetchMock = withDefault(mockFetch(okResponse({ item: PRIMARY }), okResponse({ itemId: 502 })));
      const result = await handler().callTool('autotask_update_company_location', { id: 502, ...change });
      expect(result.isError).toBeFalsy();
      expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(true);
      jest.restoreAllMocks();
    }
  });

  test('autotask_check_company_location_update says canUpdate, takes the same arguments and never writes', async () => {
    let fetchMock = withDefault(mockFetch(okResponse({ item: PRIMARY })));
    const no = await handler().callTool('autotask_check_company_location_update', { id: 502, state: 'VIC' });
    expect(no.isError).toBeFalsy();
    expect(JSON.stringify(parse(no))).toMatch(/"canUpdate":false/);
    expect(JSON.stringify(parse(no))).toMatch(NEEDS);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    jest.restoreAllMocks();
    fetchMock = withDefault(mockFetch(okResponse({ item: PRIMARY })));
    const yes = JSON.stringify(parse(await handler().callTool('autotask_check_company_location_update', { id: 502, phone: '03 5550 0000' })));
    expect(yes).toMatch(/"canUpdate":true/);
    expect(yes).toMatch(/"field":"phone"/);
    expect(routes(fetchMock).some(r => r.startsWith('PATCH'))).toBe(false);
    const def = (n: string) => TOOL_DEFINITIONS.find(t => t.name === n);
    expect(def('autotask_check_company_location_update')?.annotations?.readOnlyHint).toBe(true);
    expect(def('autotask_check_company_location_update')?.inputSchema).toEqual(def('autotask_update_company_location')?.inputSchema);
    expect(TOOL_CATEGORIES.companies.tools).toContain('autotask_check_company_location_update');
  });
});

describe('autotask_update_company_location', () => {
  const LOC = { id: 502, companyID: 1001, name: 'Example - Depot (WA)', city: 'Exampleville', state: '', isActive: true };

  test('reads the location, then patches only the changed field under its company', async () => {
    const fetchMock = withDefault(mockFetch(okResponse({ item: LOC }), okResponse({ itemId: 502 })));
    const result = await handler().callTool('autotask_update_company_location', { id: 502, state: ' WA ', city: 'Exampleville' });
    expect(result.isError).toBeFalsy();
    const idx = routes(fetchMock).indexOf(`PATCH ${BASE}/Companies/1001/Locations`);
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
    expect(result.content[0].text).toMatch(/Location 503 .*Perth.* at company 1001 already has that name/);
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
    expect(JSON.stringify(parse(ok))).toMatch(/Example - Depot/);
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
