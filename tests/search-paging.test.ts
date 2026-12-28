// Every search tool that advertises `page` honours it. Before this, only searchCompanies and
// searchTasks did: the others always returned the first pageSize rows, so "page 2" of time
// entries was page 1 again (a caller paging unapproved time saw the same 500 rows every time).

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { AutotaskService, MAX_PAGED_RECORDS } from '../src/services/autotask.service';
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

const TOTAL = 1200;   // records the fake tenant holds for every entity
const BATCH = 500;    // Autotask's largest page

/** A fake Autotask: every /{Entity}/query walks TOTAL records in cursor pages of up to BATCH. */
function fakeTenant() {
  const posts: { entity: string; max: number }[] = [];
  const spy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const m = url.match(/^(.*\/)(\w+)\/query(?:\?cursor=(\d+))?$/);
    if (!m || (init?.method || 'GET').toUpperCase() !== 'POST') {
      throw new Error(`unexpected fetch ${init?.method} ${url}`);
    }
    const [, prefix, entity, cursor] = m;
    const body = JSON.parse(init!.body as string);
    const size = Math.min(body.MaxRecords, BATCH);
    const start = cursor ? Number(cursor) : 0;
    posts.push({ entity, max: body.MaxRecords });
    const items = Array.from({ length: Math.max(0, Math.min(size, TOTAL - start)) }, (_, i) => ({
      id: start + i + 1, resourceID: 7, dateWorked: '2026-10-01', companyName: `C${start + i + 1}`,
    }));
    const next = start + items.length;
    return jsonResponse({
      items,
      pageDetails: { nextPageUrl: next < TOTAL ? `${prefix}${entity}/query?cursor=${next}` : null },
    });
  });
  return { spy, posts };
}

type Search = (s: AutotaskService, o: any) => Promise<any[]>;
const SEARCHES: [string, string, Search, number][] = [
  ['searchTimeEntries', 'TimeEntries', (s, o) => s.searchTimeEntries(o), 500],
  ['searchTickets', 'Tickets', (s, o) => s.searchTickets(o), 500],
  ['searchContacts', 'Contacts', (s, o) => s.searchContacts(o), 200],
  ['searchProjects', 'Projects', (s, o) => s.searchProjects(o), 100],
  ['searchResources', 'Resources', (s, o) => s.searchResources(o), 500],
  ['searchBillingItems', 'BillingItems', (s, o) => s.searchBillingItems(o), 500],
  ['searchBillingItemApprovalLevels', 'BillingItemApprovalLevels', (s, o) => s.searchBillingItemApprovalLevels(o), 500],
];

describe('search tools honour page (fetch and slice over the cursor)', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each(SEARCHES)('%s: page 2 is the next records, not page 1 again', async (_name, entity, run, max) => {
    const { posts } = fakeTenant();
    const service = new AutotaskService(config, logger);
    const size = Math.min(100, max);
    const one = await run(service, { page: 1, pageSize: size });
    const two = await run(service, { page: 2, pageSize: size });
    expect(one.map(r => r.id)).toEqual(Array.from({ length: size }, (_, i) => i + 1));
    expect(two.map(r => r.id)).toEqual(Array.from({ length: size }, (_, i) => size + i + 1));
    expect(posts.every(p => p.entity === entity)).toBe(true);
  });

  test.each(SEARCHES)('%s: defaults to page 1 and its pageSize cap still applies', async (_name, _entity, run, max) => {
    fakeTenant();
    const service = new AutotaskService(config, logger);
    expect((await run(service, {})).map(r => r.id)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    const capped = await run(service, { pageSize: 100000 });
    expect(capped).toHaveLength(max);
  });

  test('time entries: a page that spans Autotask cursor pages (page 3 of 500 = records 1001..1200)', async () => {
    const { posts } = fakeTenant();
    const service = new AutotaskService(config, logger);
    const three = await service.searchTimeEntries({ page: 3, pageSize: 500 } as any);
    expect(three).toHaveLength(TOTAL - 1000);
    expect(three[0].id).toBe(1001);
    expect(three[three.length - 1].id).toBe(TOTAL);
    expect(posts.length).toBe(3);   // walked the cursor three times
  });

  test('time entries: a page past the end is empty, not page 1', async () => {
    fakeTenant();
    const service = new AutotaskService(config, logger);
    expect(await service.searchTimeEntries({ page: 4, pageSize: 500 } as any)).toEqual([]);
  });

  test('a bad page or pageSize falls back to the defaults', async () => {
    fakeTenant();
    const service = new AutotaskService(config, logger);
    for (const o of [{ page: 0 }, { page: -3 }, { page: 'x' }, { page: 1.7 }]) {
      expect((await service.searchTimeEntries(o as any))[0].id).toBe(1);
    }
    expect(await service.searchTimeEntries({ pageSize: 0 } as any)).toHaveLength(25);
  });

  test('paging past MAX_PAGED_RECORDS is refused with advice, before any request', async () => {
    const { posts } = fakeTenant();
    const service = new AutotaskService(config, logger);
    const page = Math.floor(MAX_PAGED_RECORDS / 500) + 1;
    await expect(service.searchTimeEntries({ page, pageSize: 500 } as any)).rejects.toThrow(/Narrow the search/);
    expect(posts).toEqual([]);
  });
});
