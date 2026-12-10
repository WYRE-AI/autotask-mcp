// Issue #354: Tickets.resolution was writable but not advertised on
// autotask_update_ticket, and autotask_create_time_entry had no equivalent of
// the Autotask UI's "append to resolution" checkbox. These tests mock fetch and
// assert on the requests actually sent.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { AutotaskRateLimitError } from '../src/services/autotask-http';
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

type Reply = { status?: number; body?: unknown };

function res({ status = 200, body = {} }: Reply): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/**
 * Route fetch by "<METHOD> <path after /v1.0>". Ticket GETs consume `ticketGets`
 * in order (the last reply repeats).
 */
function mockApi(opts: { ticketGets?: Reply[]; post?: Reply; patch?: Reply } = {}) {
  const ticketGets = [...(opts.ticketGets ?? [{ body: { item: { id: 100, resolution: '' } } }])];
  return jest.spyOn(global, 'fetch' as any).mockImplementation((async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname.replace('/ATServicesRest/v1.0', '')}`;
    if (route.startsWith('POST ') && route.endsWith('/query')) return res({ body: { items: [] } });
    if (route === 'GET /Tickets/100') {
      return res(ticketGets.length > 1 ? ticketGets.shift()! : ticketGets[0]!);
    }
    if (route === 'POST /TimeEntries') return res(opts.post ?? { body: { itemId: 4242 } });
    if (route === 'PATCH /Tickets') return res(opts.patch ?? { body: { itemId: 100 } });
    throw new Error(`unexpected request ${route}`);
  }) as any);
}

// Ignores the mapping-cache warm-up queries (POST /<Entity>/query) that callTool()
// issues when formatting any object result; they are unrelated to this feature.
const routes = (f: jest.SpyInstance) =>
  f.mock.calls.map((c: any[]) => `${(c[1] as RequestInit).method} ${new URL(c[0] as string).pathname.replace('/ATServicesRest/v1.0', '')}`)
    .filter((r: string) => !r.endsWith('/query'));

const bodyOf = (f: jest.SpyInstance, route: string) => {
  const i = routes(f).indexOf(route);
  return JSON.parse((f.mock.calls[i][1] as RequestInit).body as string);
};

const ticketWith = (resolution: string): Reply => ({ body: { item: { id: 100, resolution } } });

const baseArgs = {
  ticketID: 100,
  resourceID: 12,
  roleID: 3,
  dateWorked: '2026-10-29',
  hoursWorked: 1,
  summaryNotes: 'B',
  internalNotes: 'secret internal',
  appendToResolution: true,
};

function makeHandler() {
  return new AutotaskToolHandler(new AutotaskService(config, logger), logger);
}

function payload(result: { content: Array<{ text: string }> }): any {
  return JSON.parse(result.content[0]!.text);
}

beforeEach(() => _resetZoneUrlCache());
afterEach(() => jest.restoreAllMocks());

describe('schema (issue #354)', () => {
  const def = (n: string) => TOOL_DEFINITIONS.find((t) => t.name === n)!;

  test('autotask_update_ticket exposes resolution with maxLength 32000 and replace semantics', () => {
    const prop = def('autotask_update_ticket').inputSchema.properties.resolution;
    expect(prop.type).toBe('string');
    expect(prop.maxLength).toBe(32000);
    expect(prop.description).toMatch(/REPLACES/);
    expect(prop.description).toMatch(/autotask_get_ticket_details/);
    expect(prop.description).toMatch(/appendToResolution/);
  });

  test('autotask_create_time_entry exposes appendToResolution as boolean', () => {
    const prop = def('autotask_create_time_entry').inputSchema.properties.appendToResolution;
    expect(prop.type).toBe('boolean');
    expect(prop.description).toMatch(/ticket/i);
  });
});

describe('autotask_update_ticket resolution', () => {
  test('passes resolution through to the PATCH body', async () => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_update_ticket', { ticketId: 100, resolution: 'Fixed it' });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['PATCH /Tickets']);
    expect(bodyOf(fetchMock, 'PATCH /Tickets')).toEqual({ id: 100, resolution: 'Fixed it' });
  });
});

describe('autotask_create_time_entry appendToResolution', () => {
  test('empty resolution: PATCH resolution is exactly summaryNotes, with only id + resolution', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith(''), ticketWith(''), ticketWith('B')] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBeFalsy();
    // preflight, create, reread, PATCH, read-back
    expect(routes(fetchMock)).toEqual(['GET /Tickets/100', 'POST /TimeEntries', 'GET /Tickets/100', 'PATCH /Tickets', 'GET /Tickets/100']);
    expect(bodyOf(fetchMock, 'PATCH /Tickets')).toEqual({ id: 100, resolution: 'B' });
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, resolutionAppended: true, resolutionVerified: true, resolutionLength: 1 });
  });

  test('a read-back that differs from what was written is reported, not hidden', async () => {
    mockApi({ ticketGets: [ticketWith('A'), ticketWith('A'), ticketWith('Edited elsewhere')] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, resolutionAppended: true, resolutionVerified: false });
    expect(data.warning).toMatch(/do NOT create the time entry again/i);
    expect(data.warning).toMatch(/reconcile/);
  });

  test('existing resolution: joined with a blank line, "A\\r\\n\\r\\nB"', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A')] });
    await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(bodyOf(fetchMock, 'PATCH /Tickets')).toEqual({ id: 100, resolution: 'A\r\n\r\nB' });
  });

  test('internalNotes are never appended', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A')] });
    await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(bodyOf(fetchMock, 'PATCH /Tickets').resolution).not.toContain('secret internal');
    // ...but the time entry itself still carries them.
    expect(bodyOf(fetchMock, 'POST /TimeEntries').internalNotes).toBe('secret internal');
  });

  test('appendToResolution is stripped from the TimeEntries POST body', async () => {
    const fetchMock = mockApi();
    await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    const body = bodyOf(fetchMock, 'POST /TimeEntries');
    expect(body).not.toHaveProperty('appendToResolution');
    expect(body).toMatchObject({ ticketID: 100, summaryNotes: 'B' });
  });

  test.each([
    ['absent', undefined],
    ['false', false],
  ])('appendToResolution %s: plain create, no ticket GET, no PATCH, numeric result', async (_l, flag) => {
    const fetchMock = mockApi();
    const args: Record<string, unknown> = { ...baseArgs };
    if (flag === undefined) delete args.appendToResolution; else args.appendToResolution = flag;
    const result = await makeHandler().callTool('autotask_create_time_entry', args);

    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['POST /TimeEntries']);
    expect(bodyOf(fetchMock, 'POST /TimeEntries')).not.toHaveProperty('appendToResolution');
    expect(payload(result).data).toBe(4242);
  });

  test.each([
    ['string "true"', 'true'],
    ['number 1', 1],
  ])('non-boolean appendToResolution (%s) is rejected before any network call', async (_l, flag) => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs, appendToResolution: flag });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/appendToResolution must be a boolean/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('taskID is rejected before any network call', async () => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_create_time_entry', {
      ...baseArgs, ticketID: undefined, taskID: 777,
    });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/appendToResolution only applies to ticket time entries/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Regular Time (no ticketID) is rejected before any network call', async () => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_create_time_entry', {
      ...baseArgs, ticketID: undefined, internalBillingCodeID: 3,
    });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/appendToResolution only applies to ticket time entries/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('overflow detected before creating: no time entry, no truncation, error names the numbers', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('x'.repeat(31999))] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBe(true);
    const error = payload(result).error as string;
    expect(error).toMatch(/current length 31999/);
    expect(error).toMatch(/added 5\b/); // "\r\n\r\n" + "B"
    expect(error).toMatch(/32000/);
    expect(error).toMatch(/NOT created/);
    expect(routes(fetchMock)).toEqual(['GET /Tickets/100']);
  });

  test('overflow only after create (resolution grew between reads): partial success, no PATCH', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A'), ticketWith('x'.repeat(31999))] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['GET /Tickets/100', 'POST /TimeEntries', 'GET /Tickets/100']);
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
    expect(data.warning).toMatch(/do NOT create it again/);
    expect(data.warning).toMatch(/32000-character limit/);
    // The recovery must fit the limit, not resubmit the same over-limit value.
    expect(data.warning).toMatch(/at most 32000 characters/);
    expect(data.warning).not.toMatch(/existing text \+/);
  });

  test('PATCH failure: partial success with the time entry id, vendor status, and manual recovery steps', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A')], patch: { status: 500, body: { errors: ['boom'] } } });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toContain('PATCH /Tickets');
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
    expect(data).toMatchObject({ resolutionWriteUnconfirmed: true });
    expect(data.warning).toMatch(/WAS created/);
    expect(data.warning).toMatch(/HTTP 500/);
    expect(data.warning).toMatch(/could not be confirmed/);
    expect(data.warning).toMatch(/autotask_get_ticket_details/);
    expect(data.warning).toMatch(/Do not rewrite the Resolution from this result/);
    expect(data.warning).not.toMatch(/If it is still the earlier text, call autotask_update_ticket/);
  });

  test('post-create GET failure: partial success, no PATCH attempted', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A'), { status: 503, body: {} }] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).not.toContain('PATCH /Tickets');
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, resolutionAppended: false });
    expect(data.warning).toMatch(/re-reading the ticket failed/);
    expect(data.warning).toMatch(/HTTP 503/);
  });

  test('pre-create ticket read failure: error, nothing created', async () => {
    const fetchMock = mockApi({ ticketGets: [{ status: 503, body: {} }] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });

    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/NOT created/);
    expect(routes(fetchMock)).not.toContain('POST /TimeEntries');
  });

  test('role lookup keeps HTTP 404 when the ticket is gone', async () => {
    mockApi({ ticketGets: [{ status: 404, body: { errors: ['not found'] } }] });
    const { roleID: _omit, ...noRole } = baseArgs as Record<string, unknown>;
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...noRole });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/No Ticket found matching "100" \(HTTP 404\)/);
  });

  test('a non-404 failure that mentions "HTTP 404" in its detail keeps its real status', async () => {
    mockApi({ ticketGets: [{ status: 500, body: { errors: ['upstream said HTTP 404 once'] } }] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/HTTP 500/);
    expect(payload(result).error).not.toMatch(/not found \(HTTP 404\)/);
  });

  test('taskID 0 is rejected before the preflight GET', async () => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs, taskID: 0 });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/appendToResolution only applies to ticket time entries/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a rate-limited preflight read keeps the typed rate_limited result', async () => {
    const fetchMock = mockApi();
    jest.spyOn(AutotaskService.prototype, 'getTicketWithStatus')
      .mockRejectedValue(new AutotaskRateLimitError('Autotask API threshold exceeded (HTTP 429)', 30));
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBe(true);
    const body = payload(result);
    expect(body.error_type).toBe('rate_limited');
    expect(body.retry_after_seconds).toBe(30);
    expect(body.error).not.toMatch(/safe to retry/);
    expect(routes(fetchMock)).not.toContain('POST /TimeEntries');
  });

  test('pre-create HTTP 404 keeps the status; an empty response is not called a 404', async () => {
    mockApi({ ticketGets: [{ status: 404, body: { errors: ['not found'] } }] });
    const r404 = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(r404.isError).toBe(true);
    expect(payload(r404).error).toMatch(/not found \(HTTP 404\).*NOT created/);

    jest.restoreAllMocks();
    _resetZoneUrlCache();
    mockApi({ ticketGets: [{ status: 204 }] }); // no body, no 404
    const empty = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(payload(empty).error).toMatch(/came back empty/);
    expect(payload(empty).error).not.toMatch(/404/);
  });

  test('post-create HTTP 404 on the re-read: partial success that names HTTP 404', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A'), { status: 404, body: {} }] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).not.toContain('PATCH /Tickets');
    expect(payload(result).data.warning).toMatch(/not found \(HTTP 404\)/);
  });

  test('PATCH 4xx is reported as NOT updated', async () => {
    mockApi({ ticketGets: [ticketWith('A')], patch: { status: 400, body: { errors: ['bad'] } } });
    const data = payload(await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs })).data;
    expect(data.resolutionAppended).toBe(false);
    expect(data.resolutionWriteUnconfirmed).toBeUndefined();
    expect(data.warning).toMatch(/was NOT updated/);
  });

  test('PATCH network error: write marked unconfirmed, append only if missing', async () => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A')] });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((async (url: string, init: RequestInit) => {
      if (init.method === 'PATCH') throw new TypeError('fetch failed: socket hang up');
      return base(url, init);
    }) as any);
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    const data = payload(result).data;
    expect(data).toMatchObject({
      timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false, resolutionWriteUnconfirmed: true,
      resolutionLengthBefore: 1, expectedResolutionLength: 6, // "A" + "\r\n\r\n" + "B"
    });
    expect(data.warning).toMatch(/could not be confirmed/);
    expect(data.warning).toMatch(/If it is still the earlier text/);
    expect(data.warning).toMatch(/Wait briefly|wait and read it again/i);
    expect(data.warning).toMatch(/Do not rewrite the Resolution from this result/);
    expect(data.warning).toMatch(/delayed first write/);
    expect(data.warning).toMatch(/does not prove this append landed/);
    expect(data.warning).not.toMatch(/was NOT updated/);
    // Must not tell the caller to replace Resolution while the first write may still land.
    expect(data.warning).not.toMatch(/If it is still the earlier text, call autotask_update_ticket/);
  });

  test.each([
    ['HTTP 503', { status: 503, body: {} }, /HTTP 503/],
    ['HTTP 404', { status: 404, body: { errors: ['not found'] } }, /not found \(HTTP 404\)/],
  ])('PATCH succeeds but verification GET fails (%s): warning with vendor status, still a non-error', async (_label, reply, statusRe) => {
    const fetchMock = mockApi({ ticketGets: [ticketWith('A'), ticketWith('A'), reply] });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['GET /Tickets/100', 'POST /TimeEntries', 'GET /Tickets/100', 'PATCH /Tickets', 'GET /Tickets/100']);
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, resolutionAppended: true, resolutionVerified: null, resolutionLength: 6 });
    expect(data.warning).toMatch(/WAS created/);
    expect(data.warning).toMatch(/reading it back failed/);
    expect(data.warning).toMatch(statusRe);
    expect(data.warning).toMatch(/do NOT create the time entry again/i);
    expect(data.warning).toMatch(/resolutionVerified is unset/);
  });

  const VENDOR_BODY = 'VENDORSECRET-internal-host-10.1.2.3 token=abc123';

  test.each([
    ['verify GET 503', { ticketGets: [ticketWith('A'), ticketWith('A'), { status: 503, body: { errors: [VENDOR_BODY] } }], expectStatus: /HTTP 503/, expectUnconfirmed: false }],
    ['unconfirmed PATCH 503', { ticketGets: [ticketWith('A')], patch: { status: 503, body: { errors: [VENDOR_BODY] } }, expectStatus: /HTTP 503/, expectUnconfirmed: true }],
  ])('vendor response body never appears in the result (%s)', async (_label, opts: any) => {
    mockApi({ ticketGets: opts.ticketGets, patch: opts.patch });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    const text = result.content.map((c: { text: string }) => c.text).join('\n');
    expect(text).not.toContain(VENDOR_BODY);
    const data = payload(result).data;
    expect(JSON.stringify(data)).not.toContain(VENDOR_BODY);
    expect(data.warning).toMatch(opts.expectStatus);
    if (opts.expectUnconfirmed) {
      expect(data.resolutionWriteUnconfirmed).toBe(true);
      expect(data.warning).toMatch(/could not be confirmed/);
    } else {
      expect(data.resolutionVerified).toBeNull();
      expect(data.warning).toMatch(/reading it back failed/);
    }
  });

  test.each([[''], ['   \n']])('empty/whitespace summaryNotes %j: creates entry, skips append', async (notes) => {
    const fetchMock = mockApi();
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: notes });

    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['POST /TimeEntries']);
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, resolutionAppended: false });
    expect(data.reason).toMatch(/summaryNotes is empty/);
  });
});

/** Stateful ticket 100/101: GET returns the latest PATCHed/PUT value, every call is async-delayed. */
function mockStatefulApi(opts: { patchStatus?: (n: number, id: number) => number; putStatus?: number; patchGate?: (id: number) => Promise<void> } = {}) {
  const state: Record<number, string> = { 100: 'A', 101: 'Z' };
  const sent: Array<{ route: string; body?: any }> = [];
  let patches = 0;
  const delay = () => new Promise((r) => setTimeout(r, 5));
  const spy = jest.spyOn(global, 'fetch' as any).mockImplementation((async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname.replace('/ATServicesRest/v1.0', '')}`;
    if (route.endsWith('/query')) return res({ body: { items: [] } });
    await delay();
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ route, body });
    const get = route.match(/^GET \/Tickets\/(\d+)$/);
    if (get) return res({ body: { item: { id: Number(get[1]), resolution: state[Number(get[1])] } } });
    if (route === 'POST /TimeEntries') return res({ body: { itemId: 4242 } });
    if (route === 'PATCH /Tickets') {
      if (opts.patchGate) await opts.patchGate(body.id);
      const status = opts.patchStatus?.(++patches, body.id) ?? 200;
      if (status === 200) state[body.id] = body.resolution;
      return res({ status, body: { itemId: body.id } });
    }
    if (route.startsWith('PUT /Tickets/')) {
      const status = opts.putStatus ?? 200;
      if (status === 200) state[body.id] = body.resolution;
      return res({ status, body: { itemId: body.id } });
    }
    throw new Error(`unexpected request ${route}`);
  }) as any);
  return { spy, state, sent };
}

describe('serialized appends and PATCH-only write (issue #354 review)', () => {
  const patchBodies = (sent: Array<{ route: string; body?: any }>) =>
    sent.filter((r) => r.route === 'PATCH /Tickets').map((r) => r.body);

  test('(a) concurrent appends on one ticket both land, in call order', async () => {
    const { state, sent } = mockStatefulApi();
    const h = makeHandler();
    const [r1, r2] = await Promise.all([
      h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B1' }),
      // started a moment later so B1 deterministically reaches the lock first
      new Promise((r) => setTimeout(r, 2)).then(() => h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B2' })),
    ]);
    expect(payload(r1).data.resolutionAppended).toBe(true);
    expect(payload(r2).data.resolutionAppended).toBe(true);
    expect(patchBodies(sent).map((b) => b.resolution)).toEqual(['A\r\n\r\nB1', 'A\r\n\r\nB1\r\n\r\nB2']);
    expect(state[100]).toBe('A\r\n\r\nB1\r\n\r\nB2');
  });

  test('(a) the lock is shared across handler instances (per-request servers)', async () => {
    const { state } = mockStatefulApi();
    await Promise.all([
      makeHandler().callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B1' }),
      makeHandler().callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B2' }),
    ]);
    expect(state[100]).toBe('A\r\n\r\nB1\r\n\r\nB2');
  });

  test('(b) PATCH 404 on the append: partial success, PUT never called', async () => {
    const { sent } = mockStatefulApi({ patchStatus: () => 404 });
    const result = await makeHandler().callTool('autotask_create_time_entry', { ...baseArgs });
    expect(result.isError).toBeFalsy();
    const data = payload(result).data;
    expect(data).toMatchObject({ timeEntryId: 4242, timeEntryCreated: true, resolutionAppended: false });
    expect(data.warning).toMatch(/WAS created/);
    expect(sent.some((r) => r.route.startsWith('PUT '))).toBe(false);
  });

  test('(c) autotask_update_ticket with resolution never falls back to PUT on PATCH 404', async () => {
    const { sent, state } = mockStatefulApi({ patchStatus: () => 404 });
    const result = await makeHandler().callTool('autotask_update_ticket', { ticketId: 100, resolution: 'New' });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatch(/404/);
    expect(sent.map((r) => r.route)).toEqual(['PATCH /Tickets']);
    expect(state[100]).toBe('A');
  });

  test('(c) autotask_update_ticket without resolution still falls back to PUT on PATCH 404', async () => {
    const { sent } = mockStatefulApi({ patchStatus: () => 404 });
    const result = await makeHandler().callTool('autotask_update_ticket', { ticketId: 100, status: 5 });
    expect(result.isError).toBeFalsy();
    expect(sent.map((r) => r.route)).toEqual(['PATCH /Tickets', 'PUT /Tickets/100']);
  });

  test('(d) a failed holder does not block the next append on the same ticket', async () => {
    const { state } = mockStatefulApi({ patchStatus: (n) => (n === 1 ? 500 : 200) });
    const h = makeHandler();
    const [r1, r2] = await Promise.all([
      h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B1' }),
      new Promise((r) => setTimeout(r, 2)).then(() => h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B2' })),
    ]);
    expect(payload(r1).data.resolutionAppended).toBe(false);
    expect(payload(r2).data.resolutionAppended).toBe(true);
    expect(state[100]).toBe('A\r\n\r\nB2');
    // and a later call is not stuck behind a leaked lock entry
    const r3 = await h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B3' });
    expect(payload(r3).data.resolutionAppended).toBe(true);
    expect(state[100]).toBe('A\r\n\r\nB2\r\n\r\nB3');
  });

  /** A gate that holds ticket `held`'s PATCH until released, and records PATCH arrivals. */
  function holdPatch(held: number) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const arrived: number[] = [];
    const waiters: Array<{ id: number; resolve: () => void }> = [];
    const patchGate = async (id: number) => {
      arrived.push(id);
      waiters.filter((w) => w.id === id).forEach((w) => w.resolve());
      if (id === held) await gate;
    };
    // Bounded: a missing arrival fails the test instead of hanging it.
    const arrival = (id: number, ms = 2000) => arrived.includes(id)
      ? Promise.resolve()
      : Promise.race([
        new Promise<void>((resolve) => waiters.push({ id, resolve })),
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`PATCH for ticket ${id} never arrived`)), ms).unref?.()),
      ]);
    return { patchGate, release, arrived, arrival };
  }

  test('different tickets do not serialize: ticket 101 proceeds while 100 holds its lock', async () => {
    const g = holdPatch(100);
    const { state } = mockStatefulApi({ patchGate: g.patchGate });
    const h = makeHandler();
    const p100 = h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B1' });
    let p101: Promise<unknown> | undefined;
    try {
      await g.arrival(100); // ticket 100 now holds its lock, paused inside the PATCH
      p101 = h.callTool('autotask_create_time_entry', { ...baseArgs, ticketID: 101, summaryNotes: 'B2' });
      await g.arrival(101); // times out with a global lock
      expect(g.arrived).toEqual([100, 101]);
      expect(state[100]).toBe('A'); // 100 still held
    } finally {
      g.release();
      await Promise.allSettled([p100, p101]);
    }
    expect(state[100]).toBe('A\r\n\r\nB1');
    expect(state[101]).toBe('Z\r\n\r\nB2');
  });

  test('autotask_update_ticket with resolution waits for an in-flight append on that ticket', async () => {
    const g = holdPatch(100);
    const { state, sent } = mockStatefulApi({ patchGate: g.patchGate });
    const h = makeHandler();
    const append = h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B' });
    let replace: Promise<unknown> | undefined;
    try {
      await g.arrival(100);
      replace = h.callTool('autotask_update_ticket', { ticketId: 100, resolution: 'R' });
      await new Promise((r) => setTimeout(r, 30));
      // The replacement has not reached Autotask while the append holds the lock.
      expect(sent.filter((r) => r.route === 'PATCH /Tickets').map((r) => r.body.resolution)).toEqual(['A\r\n\r\nB']);
    } finally {
      g.release();
      await Promise.allSettled([append, replace]);
    }
    expect(state[100]).toBe('R'); // sequential order append -> replace, nothing erased
  });

  test('autotask_update_ticket without resolution does not wait for the lock', async () => {
    const g = holdPatch(100);
    const { sent } = mockStatefulApi({ patchGate: async (id) => { if (sent.filter((r) => r.route === 'PATCH /Tickets').length === 1) await g.patchGate(id); } });
    const h = makeHandler();
    const append = h.callTool('autotask_create_time_entry', { ...baseArgs, summaryNotes: 'B' });
    try {
      await g.arrival(100);
      const status = await h.callTool('autotask_update_ticket', { ticketId: 100, status: 5 });
      expect(status.isError).toBeFalsy();
    } finally {
      g.release();
      await Promise.allSettled([append]);
    }
  });
});
