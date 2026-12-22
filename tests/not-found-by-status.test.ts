// "Not found" is decided by the HTTP status, never by text in the vendor's
// error: a 500 whose body mentions "HTTP 404" must surface as a 500.

import {
  AutotaskHttpClient,
  _resetRateLimitCooldowns,
  _resetTenantSemaphores,
  _setAutotaskSleepForTests,
} from '../src/services/autotask-http';
import { _resetZoneUrlCache } from '../src/utils/config';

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
