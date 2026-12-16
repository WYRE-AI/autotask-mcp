// Regression tests for autotask_create_contact.
// AutotaskService.createContact() used to POST to the collection-level
// `/Contacts`, which is not a create route: Autotask answers with an IIS HTML
// 404 ("404 - File or directory not found."), so every contact create failed.
// Contacts are created through their parent company,
// `POST /Companies/{companyID}/Contacts`, and `isActive` is a required integer
// field that the tool never sent.

import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';
import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';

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

function res(status: number, body?: any, text?: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (text !== undefined ? text : body !== undefined ? JSON.stringify(body) : ''),
  } as unknown as Response;
}

/** Only POST /Companies/{id}/Contacts succeeds; anything else is a distinctive 599. */
function mockFetch(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockImplementation((...args: any[]) => {
    const url = args[0] as string;
    const init = (args[1] || {}) as RequestInit;
    if (init.method === 'POST' && /v1\.0\/Companies\/\d+\/Contacts$/.test(url)) {
      return Promise.resolve(res(200, { itemId: 4242 }));
    }
    if (init.method === 'POST' && /v1\.0\/Contacts$/.test(url)) {
      return Promise.resolve(
        res(404, undefined, '<html><head><title>404 - File or directory not found.</title></head></html>')
      );
    }
    return Promise.resolve(res(599, undefined, `unexpected request: ${init.method} ${url}`));
  });
}

function calls(fetchMock: jest.SpyInstance): Array<{ route: string; body: any }> {
  return fetchMock.mock.calls.map((c: any[]) => {
    const init = c[1] as RequestInit;
    return {
      route: `${init.method} ${new URL(c[0] as string).pathname}`,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
  });
}

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('AutotaskService.createContact() uses the Companies child route', () => {
  test('POSTs to /Companies/{companyID}/Contacts, never /Contacts, and returns the new id', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    const id = await service.createContact({ companyID: 777, firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@example.com' });

    expect(id).toBe(4242);
    const sent = calls(fetchMock);
    expect(sent.map(c => c.route)).toEqual(['POST /ATServicesRest/v1.0/Companies/777/Contacts']);
    expect(sent[0]!.body).toMatchObject({ companyID: 777, firstName: 'Ada', lastName: 'Lovelace', emailAddress: 'ada@example.com' });
  });

  test('defaults isActive to 1 when the caller omits it', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createContact({ companyID: 777, firstName: 'Ada', lastName: 'Lovelace' });

    expect(calls(fetchMock)[0]!.body.isActive).toBe(1);
  });

  test.each([
    [true, 1],
    [false, 0],
    [1, 1],
    [0, 0],
  ])('maps isActive=%p to %p', async (input, expected) => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createContact({ companyID: 777, firstName: 'Ada', lastName: 'Lovelace', isActive: input as any });

    expect(calls(fetchMock)[0]!.body.isActive).toBe(expected);
  });

  test('accepts an explicit companyID of 0 (the root company)', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createContact({ companyID: 0, firstName: 'Ada', lastName: 'Lovelace' });

    expect(calls(fetchMock)[0]!.route).toBe('POST /ATServicesRest/v1.0/Companies/0/Contacts');
  });

  test('accepts a numeric-string companyID and sends it as a number', async () => {
    const fetchMock = mockFetch();
    const service = new AutotaskService(config, logger);

    await service.createContact({ companyID: '777' as any, firstName: 'Ada', lastName: 'Lovelace' });

    const sent = calls(fetchMock);
    expect(sent[0]!.route).toBe('POST /ATServicesRest/v1.0/Companies/777/Contacts');
    expect(sent[0]!.body.companyID).toBe(777);
  });

  test.each([undefined, null, '', '   ', 'abc', -1, 1.5, false, true, []])(
    'rejects companyID=%p before any network call',
    async (companyID) => {
      const fetchMock = mockFetch();
      const service = new AutotaskService(config, logger);

      await expect(
        service.createContact({ companyID: companyID as any, firstName: 'Ada', lastName: 'Lovelace' })
      ).rejects.toThrow(/companyID is required/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  test('surfaces a parent-company 404 instead of retrying elsewhere', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(
      res(404, { errors: ['Parent entity not found'] }) as never
    );
    const service = new AutotaskService(config, logger);

    await expect(
      service.createContact({ companyID: 999999, firstName: 'Ada', lastName: 'Lovelace' })
    ).rejects.toThrow(/404/);
    expect(calls(fetchMock).map(c => c.route)).toEqual(['POST /ATServicesRest/v1.0/Companies/999999/Contacts']);
  });
});

describe('autotask_create_contact schema', () => {
  test('exposes an optional boolean isActive', () => {
    const tool = TOOL_DEFINITIONS.find(t => t.name === 'autotask_create_contact');
    expect(tool).toBeDefined();
    const schema = tool!.inputSchema as any;
    expect(schema.properties.isActive).toMatchObject({ type: 'boolean' });
    expect(schema.required).not.toContain('isActive');
  });
});
