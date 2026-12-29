// Cancellable PicklistCache loads: an abort must never be cached as [] and
// must never poison a load other callers are sharing.

import { PicklistCache, FieldInfo } from '../src/services/picklist.cache';

const logger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };

const FIELDS: FieldInfo[] = [
  { name: 'companyType', dataType: 'integer', isRequired: false, isReadOnly: false, isQueryable: true, isReference: false, isPickList: true },
];

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

function abortable(signal?: AbortSignal): Promise<FieldInfo[]> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

describe('PicklistCache empty results', () => {
  const START = 1_000_000;
  const TTL_MS = 30 * 60 * 1000;
  const BACKOFF_MS = 30 * 1000;
  let now: jest.SpyInstance;
  beforeEach(() => {
    now = jest.spyOn(Date, 'now').mockReturnValue(START);
  });
  afterEach(() => now.mockRestore());

  it.each([['unsignalled', false], ['signalled', true]])('an empty %s load backs off, then reloads', async (_name, signalled) => {
    const fn = jest.fn(async (): Promise<FieldInfo[]> => []);
    const cache = new PicklistCache(logger as any, fn);
    const opts = signalled ? { signal: new AbortController().signal } : undefined;

    await expect(cache.lookupFields('Tickets', opts)).resolves.toEqual({ fields: [], unavailable: {} });
    fn.mockImplementation(async () => FIELDS);
    await expect(cache.lookupFields('Tickets', opts)).resolves.toEqual({ fields: [], unavailable: {} });
    expect(fn).toHaveBeenCalledTimes(1);

    now.mockReturnValue(START + BACKOFF_MS + 1);
    await expect(cache.lookupFields('Tickets', opts)).resolves.toEqual({ fields: FIELDS });
    await expect(cache.lookupFields('Tickets', opts)).resolves.toEqual({ fields: FIELDS });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('an empty refresh serves the last good copy and backs off', async () => {
    const fn = jest.fn(async (): Promise<FieldInfo[]> => FIELDS);
    const cache = new PicklistCache(logger as any, fn);
    await cache.lookupFields('Tickets');
    now.mockReturnValue(START + TTL_MS + 1);
    fn.mockImplementation(async () => []);
    await expect(cache.lookupFields('Tickets')).resolves.toEqual({ fields: FIELDS, unavailable: {} });
    await expect(cache.lookupFields('Tickets')).resolves.toEqual({ fields: FIELDS, unavailable: {} });
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('PicklistCache signalled loads', () => {
  it('does not cache an aborted load; the next call reloads and caches', async () => {
    const fn = jest.fn((_entity: string, opts?: { signal?: AbortSignal }) => abortable(opts?.signal));
    const cache = new PicklistCache(logger as any, fn);

    const controller = new AbortController();
    const first = cache.getFields('Companies', { signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    fn.mockImplementation(async () => FIELDS);
    await expect(cache.getFields('Companies', { signal: new AbortController().signal })).resolves.toEqual(FIELDS);
    expect(fn).toHaveBeenCalledTimes(2);

    // Cached now: no third fetch.
    await expect(cache.getFields('Companies')).resolves.toEqual(FIELDS);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('an abort does not abort or poison a concurrent unsignalled load', async () => {
    let resolveShared!: (f: FieldInfo[]) => void;
    const fn = jest.fn(
      (_entity: string, _opts?: { signal?: AbortSignal }) =>
        new Promise<FieldInfo[]>((resolve) => {
          resolveShared = resolve;
        })
    );
    const cache = new PicklistCache(logger as any, fn);

    const shared = cache.getFields('Companies'); // unsignalled, registered in `loading`
    const controller = new AbortController();
    const signalled = cache.getFields('Companies', { signal: controller.signal });
    controller.abort();

    resolveShared(FIELDS);
    await expect(shared).resolves.toEqual(FIELDS);
    await expect(signalled).resolves.toEqual(FIELDS); // awaited the shared load
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('rejects a signalled load that fails with nothing cached, carrying the HTTP status', async () => {
    const fn = jest.fn(async () => {
      throw Object.assign(new Error('boom'), { status: 503 });
    });
    const cache = new PicklistCache(logger as any, fn);
    await expect(cache.getFields('Companies', { signal: new AbortController().signal })).rejects.toMatchObject({
      name: 'FieldsUnavailableError',
      status: 503,
    });
  });
});

describe('PicklistCache vendor failures', () => {
  // Unsignalled lookups never reject (a shared load must not), so a failure
  // comes back as [] with the status on lookupFields, and nothing is cached.
  it('reports a vendor failure without rejecting and does not cache an empty result', async () => {
    const vendorErr = Object.assign(new Error('HTTP 500'), { status: 500 });
    const fn = jest.fn(async (_e: string, _o?: { signal?: AbortSignal }) => {
      if (fn.mock.calls.length === 1) throw vendorErr;
      return FIELDS;
    });
    const first = new PicklistCache(logger as any, fn);
    await expect(first.lookupFields('Companies')).resolves.toEqual({ fields: [], unavailable: { status: 500 } });
    // A fresh instance, as gateway mode builds per request, retries at once.
    await expect(new PicklistCache(logger as any, fn).getFields('Companies')).resolves.toEqual(FIELDS);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('serves the last good copy to a signalled caller when a refresh fails', async () => {
    jest.useFakeTimers();
    try {
      const fn = jest.fn(async (_e: string, _o?: { signal?: AbortSignal }) => FIELDS);
      const cache = new PicklistCache(logger as any, fn);
      await cache.getFields('Companies');
      jest.setSystemTime(Date.now() + 31 * 60 * 1000); // past the TTL
      fn.mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { status: 503 }));
      await expect(cache.getFields('Companies', { signal: new AbortController().signal })).resolves.toEqual(FIELDS);
      expect(fn).toHaveBeenCalledTimes(2);
      // The stale entry is marked: within the backoff it is served with the failure, without a refetch.
      await expect(cache.lookupFields('Companies')).resolves.toEqual({ fields: FIELDS, unavailable: { status: 503 } });
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('PicklistCache own-load failure', () => {
  it('does not mark an entry another load stored while the own load ran', async () => {
    let failOwn!: (e: Error) => void;
    const fn = jest.fn((_e: string, opts?: { signal?: AbortSignal }) =>
      opts?.signal
        ? new Promise<FieldInfo[]>((_resolve, reject) => {
            failOwn = reject;
          })
        : Promise.resolve(FIELDS)
    );
    const cache = new PicklistCache(logger as any, fn);
    const own = cache.lookupFields('Companies', { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 5)); // a later request stores a fresh copy
    await expect(cache.lookupFields('Companies')).resolves.toEqual({ fields: FIELDS });
    failOwn(Object.assign(new Error('HTTP 503'), { status: 503 }));
    await expect(own).resolves.toEqual({ fields: FIELDS, unavailable: { status: 503 } });
    await expect(cache.lookupFields('Companies')).resolves.toEqual({ fields: FIELDS });
  });
});

describe('PicklistCache overlapping denial', () => {
  it.each([401, 403])('HTTP %i drops a copy another load stored while the denied load ran', async (status) => {
    let failOwn!: (e: Error) => void;
    const fn = jest.fn((_e: string, opts?: { signal?: AbortSignal }) =>
      opts?.signal
        ? new Promise<FieldInfo[]>((_resolve, reject) => {
            failOwn = reject;
          })
        : Promise.resolve(FIELDS)
    );
    const cache = new PicklistCache(logger as any, fn);
    const own = cache.lookupFields('Tickets', { signal: new AbortController().signal });
    await expect(cache.lookupFields('Tickets')).resolves.toEqual({ fields: FIELDS });
    failOwn(Object.assign(new Error('denied'), { status }));
    await expect(own).resolves.toEqual({ fields: [], unavailable: { status } });
    // Not served as fresh: the next lookup asks Autotask again.
    fn.mockImplementation(() => Promise.reject(Object.assign(new Error('denied'), { status })));
    await expect(new PicklistCache(logger as any, fn).lookupFields('Tickets')).resolves.toEqual({ fields: [], unavailable: { status } });
    await expect(cache.lookupFields('Tickets')).resolves.toEqual({ fields: [], unavailable: { status } });
  });
});

describe('PicklistCache shared-load failure', () => {
  it('does not mark an entry an own load stored while the shared load ran', async () => {
    let resolveOwn!: (f: FieldInfo[]) => void;
    let failShared!: (e: Error) => void;
    const fn = jest.fn((_e: string, opts?: { signal?: AbortSignal }) =>
      opts?.signal
        ? new Promise<FieldInfo[]>((resolve) => {
            resolveOwn = resolve;
          })
        : new Promise<FieldInfo[]>((_resolve, reject) => {
            failShared = reject;
          })
    );
    const cache = new PicklistCache(logger as any, fn);
    // The own load isn't in `loading`, so the unsignalled caller starts a shared load beside it.
    const own = cache.lookupFields('Companies', { signal: new AbortController().signal });
    const shared = cache.lookupFields('Companies');
    expect(fn).toHaveBeenCalledTimes(2);
    resolveOwn(FIELDS);
    await expect(own).resolves.toEqual({ fields: FIELDS });
    failShared(Object.assign(new Error('HTTP 429'), { status: 429 }));
    await shared;
    await expect(cache.lookupFields('Companies')).resolves.toEqual({ fields: FIELDS });
  });
});

describe('PicklistCache signalled loads with a shared store', () => {
  it('an aborted own load leaves the shared store empty for other requests', async () => {
    const { _resetSharedPicklistStore } = await import('../src/services/picklist.cache');
    _resetSharedPicklistStore();
    const fn = jest.fn((_entity: string, opts?: { signal?: AbortSignal }) => abortable(opts?.signal));
    const controller = new AbortController();
    const first = new PicklistCache(logger as any, fn, 'tenant-a').getFields('Companies', { signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    fn.mockImplementation(async () => FIELDS);
    await expect(new PicklistCache(logger as any, fn, 'tenant-a').getFields('Companies')).resolves.toEqual(FIELDS);
    expect(fn).toHaveBeenCalledTimes(2);
    _resetSharedPicklistStore();
  });

  it('clearCache drops only its own credential set from the shared store', async () => {
    const { _resetSharedPicklistStore } = await import('../src/services/picklist.cache');
    _resetSharedPicklistStore();
    const fn = jest.fn(async (_e: string, _o?: { signal?: AbortSignal }) => FIELDS);
    await new PicklistCache(logger as any, fn, 'tenant-a').getFields('Companies');
    await new PicklistCache(logger as any, fn, 'tenant-b').getFields('Companies');
    new PicklistCache(logger as any, fn, 'tenant-a').clearCache();
    await new PicklistCache(logger as any, fn, 'tenant-b').getFields('Companies');
    expect(fn).toHaveBeenCalledTimes(2);
    await new PicklistCache(logger as any, fn, 'tenant-a').getFields('Companies');
    expect(fn).toHaveBeenCalledTimes(3);
    _resetSharedPicklistStore();
  });
});
