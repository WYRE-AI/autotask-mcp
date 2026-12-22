// The picklist cache is shared across per-request tool handlers that hold the
// same credentials (gateway mode builds a handler per request), and never
// across different credentials, API URLs or impersonated resources.

import { createHash } from 'node:crypto';
import { PicklistCache, _resetSharedPicklistStore, _sharedDenialRecordCount, FieldInfo } from '../src/services/picklist.cache';
import { AutotaskRateLimitError } from '../src/services/autotask-http';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import { _resetTenantCacheStore, type MappingCache, type MappingService } from '../src/utils/mapping.service';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const TTL_MS = 30 * 60 * 1000;

const fields = (label: string): FieldInfo[] => [
  {
    name: 'status',
    dataType: 'integer',
    isRequired: true,
    isReadOnly: false,
    isQueryable: true,
    isReference: false,
    isPickList: true,
    picklistValues: [{ value: '1', label }],
  },
];
const labelOf = (f: FieldInfo[]) => f[0]?.picklistValues?.[0]?.label;

beforeEach(() => _resetSharedPicklistStore());

describe('AutotaskService.getPicklistStoreKey', () => {
  const key = (autotask: McpServerConfig['autotask']) =>
    new AutotaskService({ name: 't', version: '1', autotask }, logger).getPicklistStoreKey();
  const base = { username: 'API@example.com', secret: 's3cret', integrationCode: 'CODE' };

  it('is stable for the same credentials and ignores username case', () => {
    expect(key(base)).toBe(key({ ...base, username: 'api@example.com' }));
  });

  it('differs when the secret, integration code or API URL differs', () => {
    const k = key(base);
    expect(key({ ...base, secret: 'wrong' })).not.toBe(k);
    expect(key({ ...base, integrationCode: 'OTHER' })).not.toBe(k);
    expect(key({ ...base, apiUrl: 'https://attacker.example' })).not.toBe(k);
  });

  it('differs when only the username differs', () => {
    const customer = { ...base, apiUrl: 'https://api.example.com' };
    expect(key({ ...customer, username: 'other@example.com' })).not.toBe(key(customer));
  });

  it('contains no raw credentials and differs from the legacy SHA-256 digest', () => {
    const apiUrl = 'https://api.example.com';
    const { username, secret, integrationCode } = base;
    const storeKey = key({ ...base, apiUrl });
    const legacyDigest = createHash('sha256')
      .update([username.toLowerCase(), secret, integrationCode, apiUrl].join('\u0000'))
      .digest('hex');

    expect(storeKey).toMatch(/^[a-f0-9]{64}$/);
    expect(storeKey).not.toContain(username);
    expect(storeKey).not.toContain(username.toLowerCase());
    expect(storeKey).not.toContain(integrationCode);
    expect(storeKey).not.toContain(secret);
    expect(storeKey).not.toBe(legacyDigest);
  });

  it('gives an impersonated resource its own key', () => {
    expect(key({ ...base, impersonationResourceId: 42 })).not.toBe(key(base));
  });

  it('does not contain the secret, and is null without full credentials', () => {
    expect(key(base)).not.toContain('s3cret');
    expect(key({ username: 'a@b.c' })).toBeNull();
  });
});

describe('PicklistCache shared store', () => {
  it('shares loaded fields between instances with the same key', async () => {
    const load = jest.fn().mockResolvedValue(fields('New'));
    await new PicklistCache(logger, load, 'k').getFields('Tickets');
    expect(labelOf(await new PicklistCache(logger, load, 'k').getFields('Tickets'))).toBe('New');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent loads across instances', async () => {
    let resolve!: (f: FieldInfo[]) => void;
    const load = jest.fn().mockReturnValue(new Promise<FieldInfo[]>((r) => (resolve = r)));
    const a = new PicklistCache(logger, load, 'k').getFields('Tickets');
    const b = new PicklistCache(logger, load, 'k').getFields('Tickets');
    resolve(fields('New'));
    await Promise.all([a, b]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('never serves one key\'s fields under another', async () => {
    await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('A')), 'key-a').getFields('Tickets');
    const other = jest.fn().mockResolvedValue(fields('B'));
    expect(labelOf(await new PicklistCache(logger, other, 'key-b').getFields('Tickets'))).toBe('B');
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('keeps instances without a key isolated', async () => {
    const load = jest.fn().mockResolvedValue(fields('New'));
    await new PicklistCache(logger, load).getFields('Tickets');
    await new PicklistCache(logger, load).getFields('Tickets');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stores nothing for a failed load, so rejected credentials leave no entry', async () => {
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('HTTP 401'))
      .mockResolvedValueOnce(fields('New'));
    expect(await new PicklistCache(logger, load, 'k').getFields('Tickets')).toEqual([]);
    expect(labelOf(await new PicklistCache(logger, load, 'k').getFields('Tickets'))).toBe('New');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('after the TTL the first caller waits for one refresh; a concurrent caller gets the cached copy at once', async () => {
    let resolve!: (f: FieldInfo[]) => void;
    const load = jest
      .fn()
      .mockResolvedValueOnce(fields('Old'))
      .mockReturnValueOnce(new Promise<FieldInfo[]>((r) => (resolve = r)));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await new PicklistCache(logger, load, 'k').getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      const first = new PicklistCache(logger, load, 'k').getFields('Tickets');
      expect(labelOf(await new PicklistCache(logger, load, 'k').getFields('Tickets'))).toBe('Old');
      resolve(fields('New'));
      expect(labelOf(await first)).toBe('New');
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('replaces an in-flight load that looks dead', async () => {
    const hung = jest.fn().mockReturnValue(new Promise<FieldInfo[]>(() => {}));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      void new PicklistCache(logger, hung, 'k').getFields('Tickets'); // never settles
      now.mockReturnValue(1_000 + 91_000);
      const fresh = jest.fn().mockResolvedValue(fields('New'));
      expect(labelOf(await new PicklistCache(logger, fresh, 'k').getFields('Tickets'))).toBe('New');
      expect(fresh).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('a caller that joined a load that never settles waits 10 s, then loads afresh; a second joiner joins that load', async () => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      void new PicklistCache(logger, jest.fn().mockReturnValue(new Promise<FieldInfo[]>(() => {})), 'k').getFields('Tickets');
      let finish!: (f: FieldInfo[]) => void;
      const fresh = jest.fn().mockImplementation(() => new Promise<FieldInfo[]>((resolve) => (finish = resolve)));
      const first = new PicklistCache(logger, fresh, 'k').getFields('Tickets');
      await jest.advanceTimersByTimeAsync(2_000);
      const second = new PicklistCache(logger, fresh, 'k').getFields('Tickets');
      await jest.advanceTimersByTimeAsync(7_999);
      expect(fresh).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(fresh).toHaveBeenCalledTimes(1); // the first joiner's own load
      await jest.advanceTimersByTimeAsync(2_000); // the second joiner's 10 s are up: it joins that load
      expect(fresh).toHaveBeenCalledTimes(1);
      finish(fields('New'));
      expect(labelOf(await first)).toBe('New');
      expect(labelOf(await second)).toBe('New');
    } finally {
      now.mockRestore();
      jest.useRealTimers();
    }
  });

  it('a 429 keeps when Autotask said to retry', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const load = jest.fn().mockRejectedValue(new AutotaskRateLimitError('HTTP 429', 45));
      expect(await new PicklistCache(logger, load, 'k').lookupFields('Tickets')).toEqual({
        fields: [],
        unavailable: { status: 429, rateLimitedUntil: 1_000 + 45_000 },
      });
    } finally {
      now.mockRestore();
    }
  });

  it('a short 429 Retry-After is reported as the 30 s backoff the cache enforces', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const load = jest.fn().mockRejectedValue(new AutotaskRateLimitError('HTTP 429', 1));
      const cache = new PicklistCache(logger, load, 'k');
      const first = await cache.lookupFields('Tickets');
      expect(first.unavailable).toEqual({ status: 429, rateLimitedUntil: 1_000 + 30_000 });

      // Autotask's 1 s is over, but the cache still refuses to reload, so the
      // wait reported to the caller has to cover the full 30 s.
      now.mockReturnValue(2_000);
      expect(await cache.lookupFields('Tickets')).toEqual(first);
      expect(load).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000 + 30_000);
      await cache.lookupFields('Tickets');
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('getPicklistValueSets reads every field from one snapshot, even when the entry has expired', async () => {
    const pick = (name: string, label: string): FieldInfo => ({
      name,
      dataType: 'integer',
      isRequired: false,
      isReadOnly: false,
      isQueryable: true,
      isReference: false,
      isPickList: true,
      picklistValues: [{ value: '1', label }],
    });
    const noteFields = (label: string): FieldInfo[] => [pick('noteType', label), pick('publish', label)];
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const load = jest.fn().mockResolvedValueOnce(noteFields('Old')).mockResolvedValueOnce(noteFields('New'));
      await new PicklistCache(logger, load, 'k').getFields('TicketNotes');

      now.mockReturnValue(1_000 + TTL_MS);
      const [noteTypes, publish] = await new PicklistCache(logger, load, 'k').getPicklistValueSets('TicketNotes', ['noteType', 'publish']);

      expect(load).toHaveBeenCalledTimes(2);
      expect(noteTypes?.[0]?.label).toBe('New');
      expect(publish?.[0]?.label).toBe('New');
    } finally {
      now.mockRestore();
    }
  });

  it('getPicklistValueSets returns [] for a field that is missing or not a picklist', async () => {
    const load = jest.fn().mockResolvedValue(fields('X'));
    const sets = await new PicklistCache(logger, load, 'k').getPicklistValueSets('Tickets', ['status', 'nope']);
    expect(sets).toHaveLength(2);
    expect(sets[0]?.[0]?.label).toBe('X');
    expect(sets[1]).toEqual([]);
  });

  it.each([false, true])('a timed-out joiner reuses fresh replacement fields (signalled: %s)', async (signalled) => {
    jest.useFakeTimers();
    try {
      void new PicklistCache(logger, jest.fn().mockReturnValue(new Promise<FieldInfo[]>(() => {})), 'k').lookupFields('Tickets');
      const load = jest.fn().mockResolvedValue(fields('New'));
      const first = new PicklistCache(logger, load, 'k').lookupFields('Tickets');
      await jest.advanceTimersByTimeAsync(2_000);
      const signal = signalled ? new AbortController().signal : undefined;
      const joined = new PicklistCache(logger, load, 'k').lookupFields('Tickets', signal ? { signal } : undefined);
      await jest.advanceTimersByTimeAsync(8_000);
      expect(await first).toEqual({ fields: fields('New') });
      expect(load).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(2_000);
      expect(await joined).toEqual({ fields: fields('New') });
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a load replaced as dead neither overwrites nor marks the newer entry when it settles', async () => {
    let settleOld!: { resolve: (f: FieldInfo[]) => void; reject: (e: Error) => void };
    const slow = () => new Promise<FieldInfo[]>((resolve, reject) => (settleOld = { resolve, reject }));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      for (const outcome of ['fail', 'succeed'] as const) {
        _resetSharedPicklistStore();
        now.mockReturnValue(1_000);
        const old = new PicklistCache(logger, jest.fn().mockImplementation(slow), 'k').getFields('Tickets');
        now.mockReturnValue(1_000 + 91_000);
        await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('New')), 'k').getFields('Tickets');
        if (outcome === 'fail') settleOld.reject(new Error('HTTP 500'));
        else settleOld.resolve(fields('Old'));
        await old;
        const after = await new PicklistCache(logger, jest.fn(), 'k').lookupFields('Tickets');
        expect(labelOf(after.fields)).toBe('New');
        expect(after.unavailable).toBeUndefined();
      }
    } finally {
      now.mockRestore();
    }
  });

  it('remembers a cold failure for the instance, so one request makes one failing call', async () => {
    const load = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 429'), { status: 429 }));
    const cache = new PicklistCache(logger, load, 'k');
    for (const field of ['status', 'priority', 'queueID']) await cache.getPicklistValues('Tickets', field);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await cache.lookupPicklistValues('Tickets', 'status')).toEqual({ values: [], unavailable: { status: 429 } });
    // Another instance (the next request) tries again: nothing went into the shared store.
    await new PicklistCache(logger, load, 'k').getFields('Tickets');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('after a failed refresh, serves the last good copy with the status and backs off', async () => {
    const load = jest
      .fn()
      .mockResolvedValueOnce(fields('Old'))
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 429'), { status: 429 }))
      .mockResolvedValueOnce(fields('New'));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const cache = () => new PicklistCache(logger, load, 'k');
      await cache().getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      const failed = await cache().lookupFields('Tickets'); // waits for the refresh, which fails
      expect(labelOf(failed.fields)).toBe('Old');
      expect(failed.unavailable).toEqual({ status: 429 });

      // Within the backoff: no new request, old copy plus the failure.
      now.mockReturnValue(1_000 + TTL_MS + 10_000);
      const during = await cache().lookupFields('Tickets');
      expect(labelOf(during.fields)).toBe('Old');
      expect(during.unavailable).toEqual({ status: 429 });
      expect(load).toHaveBeenCalledTimes(2);

      // After it: one retry, which succeeds and clears the failure.
      now.mockReturnValue(1_000 + TTL_MS + 31_000);
      const after = await cache().lookupFields('Tickets');
      expect(labelOf(after.fields)).toBe('New');
      expect(after.unavailable).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it('with nothing cached, a failure returns [] with the status', async () => {
    const load = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }));
    expect(await new PicklistCache(logger, load, 'k').lookupFields('Tickets')).toEqual({ fields: [], unavailable: { status: 500 } });
  });

  it('a caller joining a failed refresh after its entry was evicted still gets the last good copy', async () => {
    let reject!: (e: Error) => void;
    const load = jest.fn().mockImplementation(async (entity: string) => fields(entity));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('Old')), 'k').getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      const failing = jest.fn().mockReturnValue(new Promise<FieldInfo[]>((_, r) => (reject = r)));
      const starter = new PicklistCache(logger, failing, 'k').lookupFields('Tickets'); // refresh in flight
      for (let i = 0; i < 1000; i++) await new PicklistCache(logger, load, `k${i}`).getFields('Tickets'); // evicts 'k'
      const joined = new PicklistCache(logger, failing, 'k').lookupFields('Tickets');
      reject(new Error('HTTP 503'));
      const got = await joined;
      expect(labelOf((await starter).fields)).toBe('Old');
      expect(labelOf(got.fields)).toBe('Old');
      expect(got.unavailable).toEqual({});
      expect(failing).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('a joiner whose 10 s run out gets the last good copy from the stalled refresh, even after eviction', async () => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    const load = jest.fn().mockImplementation(async (entity: string) => fields(entity));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('Old')), 'k').getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      void new PicklistCache(logger, jest.fn().mockReturnValue(new Promise<FieldInfo[]>(() => {})), 'k').lookupFields('Tickets'); // stalls
      for (let i = 0; i < 1000; i++) await new PicklistCache(logger, load, `k${i}`).getFields('Tickets'); // evicts 'k'
      const failing = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 503'), { status: 503 }));
      const joined = new PicklistCache(logger, failing, 'k').lookupFields('Tickets');
      await jest.advanceTimersByTimeAsync(10_000);
      const got = await joined;
      expect(failing).toHaveBeenCalledTimes(1);
      expect(labelOf(got.fields)).toBe('Old');
      expect(got.unavailable).toEqual({ status: 503 });
    } finally {
      now.mockRestore();
      jest.useRealTimers();
    }
  });

  it('a replacement for a dead load whose entry was evicted still falls back to its last good copy', async () => {
    const load = jest.fn().mockImplementation(async (entity: string) => fields(entity));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('Old')), 'k').getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      void new PicklistCache(logger, jest.fn().mockReturnValue(new Promise<FieldInfo[]>(() => {})), 'k').lookupFields('Tickets'); // stalls
      for (let i = 0; i < 1000; i++) await new PicklistCache(logger, load, `k${i}`).getFields('Tickets'); // evicts 'k'
      now.mockReturnValue(1_000 + TTL_MS + 1 + 91_000); // the stalled load now counts as dead
      const failing = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 503'), { status: 503 }));
      const got = await new PicklistCache(logger, failing, 'k').lookupFields('Tickets');
      expect(failing).toHaveBeenCalledTimes(1);
      expect(labelOf(got.fields)).toBe('Old');
      expect(got.unavailable).toEqual({ status: 503 });
    } finally {
      now.mockRestore();
    }
  });

  it('a refresh refused with 401/403 drops the cached copy instead of serving it', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      for (const status of [401, 403]) {
        _resetSharedPicklistStore();
        now.mockReturnValue(1_000);
        await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('Old')), 'k').getFields('Tickets');
        now.mockReturnValue(1_000 + TTL_MS + 1);
        const denied = jest.fn().mockRejectedValue(Object.assign(new Error(`HTTP ${status}`), { status }));
        expect(await new PicklistCache(logger, denied, 'k').lookupFields('Tickets')).toEqual({ fields: [], unavailable: { status } });
        // Nothing left to serve: the next request loads again rather than getting the old copy.
        const next = jest.fn().mockResolvedValue(fields('New'));
        expect(labelOf(await new PicklistCache(logger, next, 'k').getFields('Tickets'))).toBe('New');
        expect(next).toHaveBeenCalledTimes(1);
      }
    } finally {
      now.mockRestore();
    }
  });

  it('releases denial records once the loads for a key have settled', async () => {
    const denied = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 401'), { status: 401 }));
    for (let i = 0; i < 1001; i++) {
      await new PicklistCache(logger, denied, 'rejected' + i).lookupFields('Tickets');
    }
    expect(_sharedDenialRecordCount()).toBe(0);
  });

  it('keeps the denial visible to an overlapping load until that load settles', async () => {
    let rejectOwn!: (e: Error) => void;
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await new PicklistCache(logger, jest.fn().mockResolvedValue(fields('Old')), 'k').getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS + 1);
      const own = new PicklistCache(
        logger,
        jest.fn().mockReturnValue(new Promise<FieldInfo[]>((_, r) => (rejectOwn = r))),
        'k'
      ).lookupFields('Tickets', { signal: new AbortController().signal });
      const denied = jest.fn().mockRejectedValue(Object.assign(new Error('HTTP 403'), { status: 403 }));
      expect(await new PicklistCache(logger, denied, 'k').lookupFields('Tickets')).toEqual({ fields: [], unavailable: { status: 403 } });
      expect(_sharedDenialRecordCount()).toBe(1); // the own load is still running
      rejectOwn(Object.assign(new Error('HTTP 503'), { status: 503 }));
      // The own load started before the denial, so it must not serve the pre-denial copy.
      expect((await own).fields).toEqual([]);
      expect(_sharedDenialRecordCount()).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('honours a 429 Retry-After longer than the 30 s backoff, cold and cached', async () => {
    const limited = () => new AutotaskRateLimitError('HTTP 429', 45);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      // Cold: the instance does not call again until 45 s have passed.
      const cold = jest.fn().mockRejectedValue(limited());
      const cache = new PicklistCache(logger, cold, 'cold');
      await cache.lookupFields('Tickets');
      now.mockReturnValue(1_000 + 31_000);
      await cache.lookupFields('Tickets');
      expect(cold).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000 + 45_000);
      await cache.lookupFields('Tickets');
      expect(cold).toHaveBeenCalledTimes(2);

      // Cached: the shared entry is not refreshed again until 45 s have passed.
      now.mockReturnValue(1_000);
      const warm = jest.fn().mockResolvedValueOnce(fields('Old')).mockRejectedValueOnce(limited()).mockResolvedValue(fields('New'));
      const shared = () => new PicklistCache(logger, warm, 'warm');
      await shared().getFields('Tickets');
      now.mockReturnValue(1_000 + TTL_MS);
      expect((await shared().lookupFields('Tickets')).unavailable).toEqual({ status: 429, rateLimitedUntil: 1_000 + TTL_MS + 45_000 });
      now.mockReturnValue(1_000 + TTL_MS + 31_000);
      expect(labelOf(await shared().getFields('Tickets'))).toBe('Old');
      expect(warm).toHaveBeenCalledTimes(2);
      now.mockReturnValue(1_000 + TTL_MS + 45_000);
      expect(labelOf(await shared().getFields('Tickets'))).toBe('New');
      expect(warm).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a longer Retry-After when a concurrent signalled load fails', async () => {
    let rejectOwn!: (error: Error) => void;
    const load = jest.fn()
      .mockResolvedValueOnce(fields('Old'))
      .mockReturnValueOnce(new Promise<FieldInfo[]>((_, reject) => (rejectOwn = reject)))
      .mockRejectedValueOnce(new AutotaskRateLimitError('HTTP 429', 120))
      .mockResolvedValueOnce(fields('New'));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const cache = () => new PicklistCache(logger, load, 'k');
      await cache().getFields('Tickets');
      const expiredAt = 1_000 + TTL_MS;
      now.mockReturnValue(expiredAt);
      const own = cache().lookupFields('Tickets', { signal: new AbortController().signal });
      const retryAt = expiredAt + 120_000;
      const limited = { fields: fields('Old'), unavailable: { status: 429, rateLimitedUntil: retryAt } };
      expect(await cache().lookupFields('Tickets')).toEqual(limited);

      rejectOwn(Object.assign(new Error('HTTP 503'), { status: 503 }));
      expect(await own).toEqual(limited);

      now.mockReturnValue(expiredAt + 31_000);
      expect(await cache().lookupFields('Tickets')).toEqual(limited);
      expect(load).toHaveBeenCalledTimes(3);

      now.mockReturnValue(retryAt);
      expect(await cache().lookupFields('Tickets')).toEqual({ fields: fields('New') });
      expect(load).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
    }
  });

  it('caps the shared store, evicting the least recently used entry', async () => {
    const load = jest.fn().mockImplementation(async (entity: string) => fields(entity));
    const keep = new PicklistCache(logger, load, 'keep');
    await keep.getFields('Tickets');
    for (let i = 0; i < 1000; i++) {
      await new PicklistCache(logger, load, `k${i}`).getFields('Tickets');
      if (i === 500) await keep.getFields('Tickets'); // refresh recency
    }
    const calls = load.mock.calls.length;
    await keep.getFields('Tickets'); // still cached: used recently
    expect(load.mock.calls.length).toBe(calls);
    await new PicklistCache(logger, load, 'k0').getFields('Tickets'); // evicted
    expect(load.mock.calls.length).toBe(calls + 1);
  });
});

describe('AutotaskToolHandler', () => {
  const service = (autotask: McpServerConfig['autotask'], label = 'New') => {
    const svc = new AutotaskService({ name: 't', version: '1', autotask }, logger);
    jest.spyOn(svc, 'getFieldInfo').mockResolvedValue(fields(label) as never);
    return svc;
  };
  const cacheOf = (svc: AutotaskService) =>
    (new AutotaskToolHandler(svc, logger) as unknown as { picklistCache: PicklistCache }).picklistCache;
  const creds = { username: 'api@example.com', secret: 's3cret', integrationCode: 'CODE' };

  describe('mapping cache', () => {
    beforeEach(() => _resetTenantCacheStore());

    it('shares the cache only when the full credentials match', async () => {
      const mappingCacheOf = async (svc: AutotaskService) => {
        const handler = new AutotaskToolHandler(svc, logger, true);
        const mapping = await (handler as unknown as { getMappingService(): Promise<MappingService> }).getMappingService();
        return (mapping as unknown as { cache: MappingCache }).cache;
      };
      const first = await mappingCacheOf(service(creds));
      expect(await mappingCacheOf(service(creds))).toBe(first);
      expect(await mappingCacheOf(service({ ...creds, secret: 'guess' }))).not.toBe(first);
    });
  });

  it('reuses field info across per-request handlers with the same credentials', async () => {
    const first = service(creds);
    await cacheOf(first).getFields('Tickets');
    const second = service(creds);
    await cacheOf(second).getFields('Tickets');
    expect(first.getFieldInfo).toHaveBeenCalledTimes(1);
    expect(second.getFieldInfo).not.toHaveBeenCalled();
  });

  it('does not serve cached field info to the same username with a wrong secret', async () => {
    await cacheOf(service(creds)).getFields('Tickets');
    const wrong = service({ ...creds, secret: 'guess' }, 'Fetched');
    expect(labelOf(await cacheOf(wrong).getFields('Tickets'))).toBe('Fetched');
    expect(wrong.getFieldInfo).toHaveBeenCalledTimes(1);
  });

  it('fetches field info for a different username with the same integration code and secret', async () => {
    const customer = { ...creds, apiUrl: 'https://api.example.com' };
    const first = service(customer);
    expect(labelOf(await cacheOf(first).getFields('Tickets'))).toBe('New');
    const second = service({ ...customer, username: 'other@example.com' }, 'Fetched');
    expect(labelOf(await cacheOf(second).getFields('Tickets'))).toBe('Fetched');
    expect(second.getFieldInfo).toHaveBeenCalledTimes(1);
  });

  it('gives an impersonated handler its own entries', async () => {
    await cacheOf(service(creds)).getFields('Tickets');
    const impersonated = service({ ...creds, impersonationResourceId: 42 }, 'Narrow');
    expect(labelOf(await cacheOf(impersonated).getFields('Tickets'))).toBe('Narrow');
    expect(impersonated.getFieldInfo).toHaveBeenCalledTimes(1);
  });
});
