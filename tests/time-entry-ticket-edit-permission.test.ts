jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskHttpClient, _resetRateLimitCooldowns } from '../src/services/autotask-http';
import { AutotaskService } from '../src/services/autotask.service';
import {
  __resetImpersonationCacheForTests,
  isImpersonationRejected,
  markImpersonationRejected,
} from '../src/services/impersonation-resolver';
import { _resetZoneUrlCache } from '../src/utils/config';
import { Logger } from '../src/utils/logger';

const logger = new Logger('error');
const username = 'api@tenant.example';
const email = 'tech@example.com';
const apiUrl = 'https://webservices2.autotask.net/ATServicesRest/';
const operation = 'PATCH /Tickets';
const args = {
  ticketID: 100,
  resourceID: 12,
  roleID: 3,
  dateWorked: '2026-10-29',
  hoursWorked: 1,
  summaryNotes: 'Work completed',
  appendToResolution: true,
};

function append(actingUserEmail?: string, impersonationResourceId?: number) {
  const service = new AutotaskService({
    name: 'test-server',
    version: '0.0.0',
    autotask: {
      username, secret: 'secret', integrationCode: 'code', apiUrl,
      ...(actingUserEmail !== undefined && { actingUserEmail }),
      ...(impersonationResourceId !== undefined && { impersonationResourceId }),
    },
  }, logger);
  return new AutotaskToolHandler(service, logger).callTool('autotask_create_time_entry', { ...args });
}

function mockApi({
  resources = [{ id: 77, email, isActive: true }],
  resourceLookupStatus,
  denial,
  afterCreate,
}: {
  resources?: Array<{ id: number; email: string; isActive: boolean }>;
  resourceLookupStatus?: number;
  denial?: { status: number; detail: string; forHeader?: string };
  afterCreate?: () => void;
} = {}) {
  const writes: Array<{ route: string; impersonation: string | undefined }> = [];
  let resolution = '';
  jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.replace('/ATServicesRest/v1.0', '');
    const route = `${init?.method} ${path}`;
    const impersonation = new Headers(init?.headers).get('ImpersonationResourceId') ?? undefined;
    if (route === 'POST /Resources/query' && resourceLookupStatus) {
      return Response.json({ errors: ['lookup failed'] }, { status: resourceLookupStatus });
    }
    if (route.endsWith('/query')) {
      return Response.json({ items: route === 'POST /Resources/query' ? resources : [] });
    }
    if (route === 'GET /Tickets/100') return Response.json({ item: { id: 100, resolution } });
    writes.push({ route, impersonation });
    if (route === 'POST /TimeEntries') {
      afterCreate?.();
      return Response.json({ itemId: 4242 });
    }
    if (route === operation) {
      if (impersonation && denial && (denial.forHeader === undefined || denial.forHeader === impersonation)) return Response.json({ errors: [denial.detail] }, { status: denial.status });
      resolution = JSON.parse(String(init?.body)).resolution;
      return Response.json({ itemId: 100 });
    }
    throw new Error(`Unexpected request ${route}`);
  });
  return writes;
}

beforeEach(() => {
  _resetZoneUrlCache();
  _resetRateLimitCooldowns();
  __resetImpersonationCacheForTests();
});
afterEach(() => jest.restoreAllMocks());

test('no acting-user resource match prevents both writes', async () => {
  const writes = mockApi({ resources: [] });
  const result = await append(email);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toMatch(/identity could not be verified.*Nothing was created/);
  expect(result.content[0]?.text).not.toContain(email);
  expect(writes).toEqual([]);
});

test.each([
  { status: 403, detail: 'Forbidden' },
  { status: 500, detail: 'The logged in Resource does not have the adequate permissions to update this entity type.' },
])('impersonation rejected with HTTP $status ($detail) keeps the time entry', async (denial) => {
  const writes = mockApi({ denial });
  const result = await append(email);
  expect(result.isError).toBeFalsy();
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
  expect(data.resolutionWriteUnconfirmed).toBeUndefined();
  expect(data.warning).toMatch(/do NOT create it again.*caller lacks edit rights/);
  expect(writes).toEqual([
    { route: 'POST /TimeEntries', impersonation: '77' },
    { route: operation, impersonation: '77' },
  ]);
  expect(isImpersonationRejected(username, email, operation)).toBe(false);
});

test.each([
  { mode: 'acting user', actingEmail: email, explicitId: undefined, header: '77' },
  { mode: 'API user', actingEmail: undefined, explicitId: undefined, header: undefined },
  { mode: 'explicit resource takes precedence', actingEmail: email, explicitId: 88, header: '88' },
])('successful append as $mode', async ({ actingEmail, explicitId, header }) => {
  const writes = mockApi();
  const result = await append(actingEmail, explicitId);
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(result.content[0]!.text).data).toMatchObject({
    timeEntryId: 4242,
    resolutionAppended: true,
    resolutionVerified: true,
  });
  expect(writes).toEqual([
    { route: 'POST /TimeEntries', impersonation: header },
    { route: operation, impersonation: header },
  ]);
});

test('previous impersonation rejection prevents both writes', async () => {
  const writes = mockApi();
  markImpersonationRejected(username, email, operation);
  const result = await append(email);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toMatch(/identity could not be verified.*Nothing was created/);
  expect(writes).toEqual([]);
});

test('identity becoming unverified after creation prevents the PATCH', async () => {
  const writes = mockApi({ afterCreate: () => markImpersonationRejected(username, email, operation) });
  const result = await append(email);
  expect(result.isError).toBeFalsy();
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
  expect(data.resolutionWriteUnconfirmed).toBeUndefined();
  expect(data.warning).toMatch(/do NOT create it again.*identity could not be verified/);
  expect(writes).toEqual([{ route: 'POST /TimeEntries', impersonation: '77' }]);
});

test('ordinary HTTP updates still retry a 403 as the API user', async () => {
  const writes = mockApi({ denial: { status: 403, detail: 'Forbidden' } });
  const http = new AutotaskHttpClient(username, 'secret', 'code', apiUrl, logger, undefined, email);
  await http.update('Tickets', 100, { resolution: 'Updated' });
  expect(writes).toEqual([
    { route: operation, impersonation: '77' },
    { route: operation, impersonation: undefined },
  ]);
  expect(isImpersonationRejected(username, email, operation)).toBe(true);
});

test('a structured 500 that only mentions impersonation is unconfirmed, not "not updated"', async () => {
  const writes = mockApi({ denial: { status: 500, detail: 'Impersonation is not permitted for this resource.' } });
  const result = await append(email);
  expect(result.isError).toBeFalsy();
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false, resolutionWriteUnconfirmed: true });
  expect(data.warning).toMatch(/could not be confirmed/);
  expect(data.warning).not.toMatch(/was NOT updated/);
  // Sent once, with the header; never re-sent as the API user.
  expect(writes).toEqual([
    { route: 'POST /TimeEntries', impersonation: '77' },
    { route: operation, impersonation: '77' },
  ]);
  expect(isImpersonationRejected(username, email, operation)).toBe(false);
});


test.each([429, 500])('a failed acting-user lookup (HTTP %s) reports the vendor status and creates nothing', async (status) => {
  const writes = mockApi({ resourceLookupStatus: status });
  const result = await append(email);
  expect(result.isError).toBe(true);
  const text = result.content[0]!.text;
  expect(text).toContain('Could not look up the acting user');
  expect(text).toContain('HTTP ' + status);
  expect(text).toContain('Nothing was created');
  expect(text).not.toMatch(/identity could not be verified/);
  expect(text).not.toContain('lookup failed');
  expect(writes).toEqual([]);
});

test('a cached failed lookup keeps its vendor status for the next required write', async () => {
  mockApi({ resourceLookupStatus: 429 });
  await append(email);
  const http = new AutotaskHttpClient(username, 'secret', 'code', apiUrl, logger, undefined, email);
  await expect(http.assertCallerIdentityForWrite('PATCH', '/Tickets')).rejects.toMatchObject({
    name: 'CallerIdentityLookupError',
    status: 429,
  });
});

test('an ordinary write still falls back to the API user when the acting-user lookup fails', async () => {
  const writes = mockApi({ resourceLookupStatus: 500 });
  const http = new AutotaskHttpClient(username, 'secret', 'code', apiUrl, logger, undefined, email);
  await http.update('Tickets', 100, { resolution: 'Updated' });
  expect(writes).toEqual([{ route: operation, impersonation: undefined }]);
});

test('the acting-user lookup failing after the time entry was created leaves the Resolution not updated, with the vendor status', async () => {
  let created = false;
  const writes = mockApi({ afterCreate: () => { created = true; __resetImpersonationCacheForTests(); } });
  const inner = jest.mocked(global.fetch).getMockImplementation()!;
  jest.mocked(global.fetch).mockImplementation(async (url, init) => {
    if (created && new URL(String(url)).pathname.endsWith('/Resources/query')) {
      return Response.json({ errors: ['lookup failed'] }, { status: 503 });
    }
    return inner(url, init);
  });
  const result = await append(email);
  expect(result.isError).toBeFalsy();
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
  expect(data.resolutionWriteUnconfirmed).toBeUndefined();
  expect(data.warning).toMatch(/was NOT updated: looking up the acting user's Autotask resource failed \(HTTP 503\)/);
  expect(data.warning).toMatch(/do NOT create it again/);
  expect(writes).toEqual([{ route: 'POST /TimeEntries', impersonation: '77' }]);
});

test.each([
  { status: 403, detail: 'Forbidden' },
  { status: 500, detail: 'The logged in Resource does not have the adequate permissions to update this entity type.' },
])('a refused impersonated edit (HTTP $status) reports the vendor status without the vendor body', async (denial) => {
  mockApi({ denial });
  const result = await append(email);
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data.warning).toContain('caller lacks edit rights on the ticket (HTTP ' + denial.status + ')');
  expect(data.warning).not.toContain(denial.detail);
});

test('more than one active resource with the email prevents both writes', async () => {
  const writes = mockApi({ resources: [{ id: 77, email, isActive: true }, { id: 78, email, isActive: true }] });
  const result = await append(email);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toMatch(/identity could not be verified.*Nothing was created/);
  expect(writes).toEqual([]);
});

test('a 403 with an explicit impersonation ID never falls back to the API user', async () => {
  const writes = mockApi({ denial: { status: 403, detail: 'Forbidden', forHeader: '88' } });
  const result = await append(email, 88);
  expect(result.isError).toBeFalsy();
  const { data } = JSON.parse(result.content[0]!.text);
  expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
  expect(data.resolutionWriteUnconfirmed).toBeUndefined();
  expect(data.warning).toMatch(/was NOT updated/);
  expect(writes).toEqual([
    { route: 'POST /TimeEntries', impersonation: '88' },
    { route: operation, impersonation: '88' },
  ]);
});
