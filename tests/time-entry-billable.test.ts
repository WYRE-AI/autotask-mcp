// billable: true must return only billable time. Autotask's isNonBillable filter let through
// entries it reports as isNonBillable=true (seen live: time with no contract on an internal
// ticket), so the returned rows are checked too, and pages still fill after dropping them.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const config: McpServerConfig = {
  name: 'test-server',
  version: '1.0.0',
  autotask: {
    username: 'test-username',
    secret: 'test-secret',
    integrationCode: 'test-integration-code',
    apiUrl: 'https://example.autotask.net/atservicesrest/',
  },
};

function jsonResponse(body: any, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

/**
 * 300 entries. Every 10th is non-billable. Like the live tenant, the server's isNonBillable=false
 * filter still lets through every 30th entry even though it is non-billable.
 */
const ENTRIES = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, isNonBillable: (i + 1) % 10 === 0 }));
const leaky = (e: { id: number }) => e.id % 30 === 0;

function fakeTenant() {
  const reads: number[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const [, prefix, cursor] = url.match(/^(.*\/)TimeEntries\/query(?:\?cursor=(\d+))?$/) || [];
    const body = JSON.parse(init!.body as string);
    const f = (body.filter as any[]).find(x => x.field === 'isNonBillable');
    const matching = ENTRIES.filter(e => !f || e.isNonBillable === f.value || (f.value === false && leaky(e)));
    const start = cursor ? Number(cursor) : 0;
    const items = matching.slice(start, start + Math.min(body.MaxRecords, 500));
    reads.push(body.MaxRecords);
    const next = start + items.length;
    return jsonResponse({ items, pageDetails: { nextPageUrl: next < matching.length ? `${prefix}TimeEntries/query?cursor=${next}` : null } });
  });
  return reads;
}

const billableIds = ENTRIES.filter(e => !e.isNonBillable).map(e => e.id);

describe('autotask_search_time_entries billable filter', () => {
  afterEach(() => jest.restoreAllMocks());

  test('billable: true returns no non-billable entry, even ones Autotask lets through', async () => {
    fakeTenant();
    const r = await new AutotaskService(config, logger).searchTimeEntries({ billable: true, pageSize: 500 } as any);
    expect(r.every((e: any) => e.isNonBillable === false)).toBe(true);
    expect(r.map((e: any) => e.id)).toEqual(billableIds);
  });

  test('pages stay full and in order after dropping the leaked entries', async () => {
    fakeTenant();
    const s = new AutotaskService(config, logger);
    const one = await s.searchTimeEntries({ billable: true, pageSize: 100 } as any);
    const two = await s.searchTimeEntries({ billable: true, page: 2, pageSize: 100 } as any);
    expect(one.map((e: any) => e.id)).toEqual(billableIds.slice(0, 100));
    expect(two.map((e: any) => e.id)).toEqual(billableIds.slice(100, 200));
  });

  test('a page that needs more rows read than page*pageSize reads further', async () => {
    const reads = fakeTenant();
    const r = await new AutotaskService(config, logger).searchTimeEntries({ billable: true, page: 3, pageSize: 90 } as any);
    expect(r.map((e: any) => e.id)).toEqual(billableIds.slice(180, 270));
    expect(Math.max(...reads)).toBeGreaterThan(270);
  });

  test('billable: false returns only non-billable entries', async () => {
    fakeTenant();
    const r = await new AutotaskService(config, logger).searchTimeEntries({ billable: false, pageSize: 500 } as any);
    expect(r.length).toBe(30);
    expect(r.every((e: any) => e.isNonBillable === true)).toBe(true);
  });

  test('reaching the read limit before the page fills is an error, never a short final page', async () => {
    // 11,000 rows the server lets through; every 10th is non-billable, so page 19 of 500 kept
    // rows needs about 10,550 rows read, past MAX_PAGED_RECORDS.
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      const [, prefix, cursor] = url.match(/^(.*\/)TimeEntries\/query(?:\?cursor=(\d+))?$/) || [];
      const body = JSON.parse(init!.body as string);
      const start = cursor ? Number(cursor) : 0;
      const n = Math.max(0, Math.min(Math.min(body.MaxRecords, 500), 11000 - start));
      const items = Array.from({ length: n }, (_, i) => ({ id: start + i + 1, isNonBillable: (start + i + 1) % 10 === 0 }));
      const next = start + n;
      return jsonResponse({ items, pageDetails: { nextPageUrl: next < 11000 ? `${prefix}TimeEntries/query?cursor=${next}` : null } });
    });
    await expect(new AutotaskService(config, logger).searchTimeEntries({ billable: true, page: 19, pageSize: 500 } as any))
      .rejects.toThrow(/paging limit/);
  });

  test('exactly 10,000 rows: a short filtered last page is returned, not refused', async () => {
    // The result ends at exactly MAX_PAGED_RECORDS rows, 9,000 of them billable. Pages past the
    // kept rows are empty or partial last pages, as with any result that runs out.
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      const [, prefix, cursor] = url.match(/^(.*\/)TimeEntries\/query(?:\?cursor=(\d+))?$/) || [];
      const body = JSON.parse(init!.body as string);
      const start = cursor ? Number(cursor) : 0;
      const n = Math.max(0, Math.min(Math.min(body.MaxRecords, 500), 10000 - start));
      const items = Array.from({ length: n }, (_, i) => ({ id: start + i + 1, isNonBillable: (start + i + 1) % 10 === 0 }));
      const next = start + n;
      return jsonResponse({ items, pageDetails: { nextPageUrl: next < 10000 ? `${prefix}TimeEntries/query?cursor=${next}` : null } });
    });
    const s = new AutotaskService(config, logger);
    const empty = await s.searchTimeEntries({ billable: true, page: 19, pageSize: 500 } as any);
    expect(empty).toEqual([]);
    const partial = await s.searchTimeEntries({ billable: true, page: 23, pageSize: 400 } as any);
    expect(partial.length).toBe(200);
    expect(partial.every((e: any) => e.isNonBillable === false)).toBe(true);
    expect(partial[partial.length - 1].id).toBe(9999);
  });

  test('no billable filter: every entry, exactly as before', async () => {
    fakeTenant();
    const r = await new AutotaskService(config, logger).searchTimeEntries({ pageSize: 500 } as any);
    expect(r).toHaveLength(300);
  });
});
