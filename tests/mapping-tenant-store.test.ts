/**
 * Regression tests for a gateway-timeout incident: in gateway mode a fresh
 * MappingService per request re-ran the full company pre-warm (30s+ on
 * tenants with thousands of companies) inside the tool-call response path,
 * so every call for a large tenant exceeded the gateway timeout (-32603)
 * while the Autotask API work itself succeeded.
 *
 * Fixes under test:
 *  1. Cache DATA is shared across requests per tenant (keyed by lowercased
 *     username) so the pre-warm runs once per expiry window, not per request.
 *  2. Callers block on warm-up/refresh only up to a bounded budget; past it
 *     they proceed with fallback lookups (cold) or stale entries (expired).
 *  3. Tenant isolation still holds: different tenant keys never share data
 *     (incident 2026-06-03).
 */

import {
  MappingService,
  _resetTenantCacheStore,
  _tenantCacheStoreSize,
} from '../src/utils/mapping.service';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';

jest.mock('../src/services/autotask.service');

const mockLogger = new Logger('error');

function makeMockService(overrides: Partial<Record<string, jest.Mock>> = {}): jest.Mocked<AutotaskService> {
  return {
    listAllCompanies: jest.fn().mockResolvedValue([
      { id: 1, companyName: 'Acme Corp' },
      { id: 2, companyName: 'Widget Inc' },
    ]),
    searchResources: jest.fn().mockResolvedValue([
      { id: 10, firstName: 'John', lastName: 'Doe' },
    ]),
    getCompany: jest.fn().mockResolvedValue({ id: 3, companyName: 'Direct-Fetched Co' }),
    getResource: jest.fn().mockResolvedValue({ id: 10, firstName: 'John', lastName: 'Doe' }),
    ...overrides,
  } as unknown as jest.Mocked<AutotaskService>;
}

/** A promise that never resolves — simulates a 30s+ company walk. */
const hang = () => new Promise(() => { /* never settles */ });

beforeEach(() => {
  _resetTenantCacheStore();
});

describe('per-tenant shared cache store', () => {
  it('reuses warmed data across create() calls for the SAME tenant (no re-walk)', async () => {
    const svc1 = makeMockService();
    const a = await MappingService.create(svc1, mockLogger, { tenantKey: 'user@tenant-a.com' });
    expect(await a.getCompanyName(1)).toBe('Acme Corp');
    expect(svc1.listAllCompanies).toHaveBeenCalledTimes(1);

    // Simulates the next gateway request: new service + new MappingService,
    // same tenant credentials.
    const svc2 = makeMockService();
    const b = await MappingService.create(svc2, mockLogger, { tenantKey: 'USER@TENANT-A.COM' });
    expect(await b.getCompanyName(1)).toBe('Acme Corp');
    // The second request must NOT have re-run the full walk.
    expect(svc2.listAllCompanies).not.toHaveBeenCalled();
  });

  it('never shares data across DIFFERENT tenants (2026-06-03 isolation invariant)', async () => {
    const svcA = makeMockService({
      listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'Tenant A Co' }]),
    });
    const svcB = makeMockService({
      listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'Tenant B Co' }]),
    });

    const a = await MappingService.create(svcA, mockLogger, { tenantKey: 'user@tenant-a.com' });
    const b = await MappingService.create(svcB, mockLogger, { tenantKey: 'user@tenant-b.com' });

    expect(await a.getCompanyName(1)).toBe('Tenant A Co');
    expect(await b.getCompanyName(1)).toBe('Tenant B Co');
    expect(svcA.listAllCompanies).toHaveBeenCalledTimes(1);
    expect(svcB.listAllCompanies).toHaveBeenCalledTimes(1);
  });

  it('keeps instance-local data when no tenantKey is provided', async () => {
    const svc1 = makeMockService();
    const svc2 = makeMockService();
    await MappingService.create(svc1, mockLogger);
    await MappingService.create(svc2, mockLogger);
    // Without a key there is nothing to share — both instances walk.
    expect(svc1.listAllCompanies).toHaveBeenCalledTimes(1);
    expect(svc2.listAllCompanies).toHaveBeenCalledTimes(1);
  });

  it('caps the store at 500 entries and evicts the least recently used tenant', async () => {
    const svc = makeMockService();
    const recentKey = 'recent';
    const oldestKey = 'oldest';
    await MappingService.create(svc, mockLogger, { tenantKey: recentKey });
    const oldest = await MappingService.create(svc, mockLogger, { tenantKey: oldestKey });

    for (let i = 0; i < 498; i++) {
      new MappingService(svc, mockLogger, undefined, true, `tenant-${i}`);
    }
    new MappingService(svc, mockLogger, undefined, true, recentKey);
    new MappingService(svc, mockLogger, undefined, true, 'overflow');
    expect(_tenantCacheStoreSize()).toBe(500);

    const nextSvc = makeMockService();
    await MappingService.create(nextSvc, mockLogger, { tenantKey: recentKey });
    expect(nextSvc.listAllCompanies).not.toHaveBeenCalled();
    await MappingService.create(nextSvc, mockLogger, { tenantKey: oldestKey });
    expect(nextSvc.listAllCompanies).toHaveBeenCalledTimes(1);
    expect(await oldest.getCompanyName(1)).toBe('Acme Corp');
    expect(svc.getCompany).not.toHaveBeenCalled();
    expect(_tenantCacheStoreSize()).toBe(500);
  });

  it('drops entries idle for more than two hours and keeps recently accessed entries', async () => {
    // Advance the store's idle clock independently of the name data's freshness clock.
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    const idleTtlMs = 2 * 60 * 60 * 1000;
    try {
      const svc = makeMockService();
      await MappingService.create(svc, mockLogger, { tenantKey: 'idle' });
      await MappingService.create(svc, mockLogger, { tenantKey: 'active' });

      now.mockReturnValue(idleTtlMs);
      new MappingService(svc, mockLogger, undefined, true, 'active');
      expect(_tenantCacheStoreSize()).toBe(2);

      now.mockReturnValue(idleTtlMs + 1);
      const nextSvc = makeMockService();
      await MappingService.create(nextSvc, mockLogger, { tenantKey: 'active' });
      expect(nextSvc.listAllCompanies).not.toHaveBeenCalled();
      expect(_tenantCacheStoreSize()).toBe(1);

      await MappingService.create(nextSvc, mockLogger, { tenantKey: 'idle' });
      expect(nextSvc.listAllCompanies).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });
});

describe('bounded warm-up budget', () => {
  it('create() returns within the budget even when the company walk hangs', async () => {
    const svc = makeMockService({
      listAllCompanies: jest.fn().mockImplementation(hang),
      searchResources: jest.fn().mockImplementation(hang),
    });

    const started = Date.now();
    const instance = await MappingService.create(svc, mockLogger, {
      tenantKey: 'user@big-tenant.com',
      warmWaitMs: 50,
    });
    // Generous ceiling — the point is it doesn't wait for the hung walk.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(instance).toBeInstanceOf(MappingService);
  });

  it('falls back to a direct per-ID lookup while the cold warm-up is still running', async () => {
    const svc = makeMockService({
      listAllCompanies: jest.fn().mockImplementation(hang),
      searchResources: jest.fn().mockImplementation(hang),
      getCompany: jest.fn().mockResolvedValue({ id: 7, companyName: 'Directly Fetched Co' }),
    });

    const instance = await MappingService.create(svc, mockLogger, {
      tenantKey: 'user@big-tenant.com',
      warmWaitMs: 50,
    });
    // Cache is cold (walk hung) — the name must still resolve via getCompany.
    expect(await instance.getCompanyName(7)).toBe('Directly Fetched Co');
    expect(svc.getCompany).toHaveBeenCalledWith(7);
  });

  it('serves stale entries instead of stalling when the cache has expired mid-refresh', async () => {
    // Warm normally first.
    const svc = makeMockService();
    const warmed = new MappingService(svc, mockLogger, 1 /* 1ms expiry */, false, 'user@stale.com', 50);
    await warmed.ensureInitialized();
    expect(await warmed.getCompanyName(1)).toBe('Acme Corp');

    // Expiry (1ms) has long passed; make the re-walk hang. A new request's
    // instance shares the same tenant store entry.
    const slowSvc = makeMockService({
      listAllCompanies: jest.fn().mockImplementation(hang),
      searchResources: jest.fn().mockImplementation(hang),
    });
    const next = new MappingService(slowSvc, mockLogger, 1, false, 'user@stale.com', 50);
    const started = Date.now();
    // Stale-while-revalidate: previous entries are still served.
    expect(await next.getCompanyName(1)).toBe('Acme Corp');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a failed warm-up is not stamped valid — the next call retries the refresh', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('zone down'));
    const svc = makeMockService({
      listAllCompanies: failing,
      searchResources: jest.fn().mockRejectedValue(new Error('zone down')),
    });

    const instance = await MappingService.create(svc, mockLogger, { tenantKey: 'user@flaky.com' });
    expect(failing).toHaveBeenCalledTimes(1);

    // The failure must not have marked companies as fresh: a subsequent
    // lookup should attempt the walk again (previously initializeCache
    // stamped lastUpdated unconditionally, pinning an empty cache for 30min).
    failing.mockResolvedValue([{ id: 5, companyName: 'Recovered Co' }]);
    expect(await instance.getCompanyName(5)).toBe('Recovered Co');
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe('single-flight in-flight deduplication and auth denial handling', () => {
  it('coalesces concurrent MappingService.create() calls for the same tenant when warm-up exceeds budget', async () => {
    let resolveCompanies!: (v: Array<{ id: number; companyName: string }>) => void;
    let resolveResources!: (v: Array<{ id: number; firstName: string; lastName: string }>) => void;

    const listAllCompanies = jest.fn().mockImplementation(
      () => new Promise((r) => { resolveCompanies = r; })
    );
    const searchResources = jest.fn().mockImplementation(
      () => new Promise((r) => { resolveResources = r; })
    );

    const services = Array.from({ length: 10 }, () =>
      makeMockService({ listAllCompanies, searchResources })
    );

    // Fire 10 concurrent gateway-mode requests for the same tenant while
    // pagination is slower than the 30ms warm-up budget.
    const instances = await Promise.all(
      services.map((svc) =>
        MappingService.create(svc, mockLogger, {
          tenantKey: 'hmac-tenant-singleflight',
          warmWaitMs: 30,
        })
      )
    );

    // Only ONE background company walk and ONE resource walk should have started.
    expect(listAllCompanies).toHaveBeenCalledTimes(1);
    expect(searchResources).toHaveBeenCalledTimes(1);

    // Complete the single in-flight walks; every instance shares the populated cache.
    resolveCompanies([{ id: 42, companyName: 'Coalesced Corp' }]);
    resolveResources([{ id: 7, firstName: 'Ada', lastName: 'Lovelace' }]);
    await new Promise((r) => setImmediate(r));

    for (const inst of instances) {
      expect(await inst.getCompanyName(42)).toBe('Coalesced Corp');
      expect(await inst.getResourceName(7)).toBe('Ada Lovelace');
    }
    expect(listAllCompanies).toHaveBeenCalledTimes(1);
    expect(searchResources).toHaveBeenCalledTimes(1);
  });

  it('keeps in-flight warm-ups strictly isolated across different tenant credential keys', async () => {
    const svcA = makeMockService({
      listAllCompanies: jest.fn().mockImplementation(hang),
      searchResources: jest.fn().mockImplementation(hang),
    });
    const svcB = makeMockService({
      listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'Tenant B Only' }]),
      searchResources: jest.fn().mockResolvedValue([{ id: 9, firstName: 'Grace', lastName: 'Hopper' }]),
    });

    // Tenant A's warm-up hangs past budget; Tenant B must warm independently
    // and never receive or wait on Tenant A's promise.
    const [instA, instB] = await Promise.all([
      MappingService.create(svcA, mockLogger, { tenantKey: 'hmac-a', warmWaitMs: 30 }),
      MappingService.create(svcB, mockLogger, { tenantKey: 'hmac-b', warmWaitMs: 500 }),
    ]);

    expect(await instB.getCompanyName(1)).toBe('Tenant B Only');
    expect(await instB.getResourceName(9)).toBe('Grace Hopper');
    expect(instA.getCacheStats().companies.count).toBe(0);
    expect(svcA.listAllCompanies).toHaveBeenCalledTimes(1);
    expect(svcB.listAllCompanies).toHaveBeenCalledTimes(1);
  });

  it('purges cached data and evicts the tenant entry on 401/403 without poisoning the store', async () => {
    // First warm Tenant A successfully.
    const okSvc = makeMockService({
      listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'Secret Tenant Co' }]),
      searchResources: jest.fn().mockResolvedValue([{ id: 10, firstName: 'Jane', lastName: 'Doe' }]),
    });
    const warmed = new MappingService(okSvc, mockLogger, 1 /* 1ms expiry */, false, 'hmac-revoked', 200);
    await warmed.ensureInitialized();
    expect(await warmed.getCompanyName(1)).toBe('Secret Tenant Co');
    expect(_tenantCacheStoreSize()).toBe(1);

    // Credentials are revoked (HTTP 401) before the next refresh.
    await new Promise((r) => setTimeout(r, 5));
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const revokedSvc = makeMockService({
      listAllCompanies: jest.fn().mockRejectedValue(authErr),
      searchResources: jest.fn().mockRejectedValue(authErr),
      getCompany: jest.fn().mockRejectedValue(authErr),
    });

    const next = new MappingService(revokedSvc, mockLogger, 1, false, 'hmac-revoked', 200);
    // Must NOT serve the stale cached name after 401, and must evict the tenant entry.
    expect(await next.getCompanyName(1)).toBeNull();
    expect(next.getCacheStats().companies.count).toBe(0);
    expect(next.getCacheStats().resources.count).toBe(0);
    expect(_tenantCacheStoreSize()).toBe(0);
  });

  it('evicts on 403 even on initial cold warm-up so rejected credentials leave nothing behind', async () => {
    const forbiddenErr = Object.assign(new Error('Forbidden'), { status: 403 });
    const svc = makeMockService({
      listAllCompanies: jest.fn().mockRejectedValue(forbiddenErr),
      searchResources: jest.fn().mockRejectedValue(forbiddenErr),
    });

    await MappingService.create(svc, mockLogger, { tenantKey: 'hmac-403', warmWaitMs: 200 });
    expect(_tenantCacheStoreSize()).toBe(0);
  });

  it('replaces a dead in-flight refresh after 120s and ignores late settlement from the dead load', async () => {
    let resolveDead!: (v: Array<{ id: number; companyName: string }>) => void;
    const deadWalk = jest.fn().mockImplementation(
      () => new Promise((r) => { resolveDead = r; })
    );
    const liveWalk = jest.fn().mockResolvedValue([{ id: 1, companyName: 'Fresh Winner' }]);

    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);

    try {
      const svc1 = makeMockService({ listAllCompanies: deadWalk });
      await MappingService.create(svc1, mockLogger, { tenantKey: 'hmac-dead', warmWaitMs: 20 });
      expect(deadWalk).toHaveBeenCalledTimes(1);

      // Advance clock past the 120s dead-load threshold.
      fakeNow += 125_000;
      const svc2 = makeMockService({ listAllCompanies: liveWalk });
      const inst2 = await MappingService.create(svc2, mockLogger, { tenantKey: 'hmac-dead', warmWaitMs: 200 });
      expect(liveWalk).toHaveBeenCalledTimes(1);
      expect(await inst2.getCompanyName(1)).toBe('Fresh Winner');

      // Late settlement of the superseded dead walk must NOT overwrite the fresh cache.
      resolveDead([{ id: 1, companyName: 'Stale Zombie' }]);
      await new Promise((r) => setImmediate(r));
      expect(await inst2.getCompanyName(1)).toBe('Fresh Winner');
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('review follow-ups: superseded 401/403 and progress-based replacement', () => {
  const flush = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  it('ignores a late 403 from a superseded company refresh so the replacement cache survives', async () => {
    let rejectDead!: (e: unknown) => void;
    const deadWalk = jest.fn().mockImplementation(() => new Promise((_r, rej) => { rejectDead = rej; }));
    const liveWalk = jest.fn().mockResolvedValue([{ id: 1, companyName: 'Fresh Winner' }]);

    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      const svc1 = makeMockService({ listAllCompanies: deadWalk });
      await MappingService.create(svc1, mockLogger, { tenantKey: 'hmac-superseded-403', warmWaitMs: 20 });
      expect(deadWalk).toHaveBeenCalledTimes(1);

      // The first walk stalls; a later request replaces it and commits.
      fakeNow += 125_000;
      const svc2 = makeMockService({ listAllCompanies: liveWalk });
      const inst2 = await MappingService.create(svc2, mockLogger, { tenantKey: 'hmac-superseded-403', warmWaitMs: 200 });
      expect(liveWalk).toHaveBeenCalledTimes(1);
      expect(await inst2.getCompanyName(1)).toBe('Fresh Winner');
      expect(_tenantCacheStoreSize()).toBe(1);

      // The superseded walk then fails with 403: it must not purge the replacement.
      rejectDead(Object.assign(new Error('Forbidden'), { status: 403 }));
      await flush();
      expect(inst2.getCacheStats().companies.count).toBe(1);
      expect(await inst2.getCompanyName(1)).toBe('Fresh Winner');
      expect(_tenantCacheStoreSize()).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('ignores a late 401 from a superseded resource refresh so the replacement cache survives', async () => {
    let rejectDead!: (e: unknown) => void;
    const deadResources = jest.fn().mockImplementation(() => new Promise((_r, rej) => { rejectDead = rej; }));
    const liveResources = jest.fn().mockResolvedValue([{ id: 7, firstName: 'Ada', lastName: 'Lovelace' }]);

    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      const svc1 = makeMockService({ searchResources: deadResources });
      await MappingService.create(svc1, mockLogger, { tenantKey: 'hmac-superseded-res-401', warmWaitMs: 20 });
      expect(deadResources).toHaveBeenCalledTimes(1);

      fakeNow += 125_000;
      const svc2 = makeMockService({ searchResources: liveResources });
      const inst2 = await MappingService.create(svc2, mockLogger, { tenantKey: 'hmac-superseded-res-401', warmWaitMs: 200 });
      expect(liveResources).toHaveBeenCalledTimes(1);
      expect(await inst2.getResourceName(7)).toBe('Ada Lovelace');
      const companiesBefore = inst2.getCacheStats().companies.count;
      expect(companiesBefore).toBeGreaterThan(0);

      rejectDead(Object.assign(new Error('Unauthorized'), { status: 401 }));
      await flush();
      expect(inst2.getCacheStats().resources.count).toBe(1);
      expect(inst2.getCacheStats().companies.count).toBe(companiesBefore);
      expect(await inst2.getResourceName(7)).toBe('Ada Lovelace');
      expect(_tenantCacheStoreSize()).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still purges and evicts when the active (non-superseded) refresh is denied with 401', async () => {
    let rejectActive!: (e: unknown) => void;
    const okSvc = makeMockService({
      listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'Cached Co' }]),
    });
    const warmed = new MappingService(okSvc, mockLogger, 1 /* 1ms expiry */, false, 'hmac-active-401', 200);
    await warmed.ensureInitialized();
    expect(warmed.getCacheStats().companies.count).toBe(1);

    await new Promise((r) => setTimeout(r, 5));
    const pendingSvc = makeMockService({
      listAllCompanies: jest.fn().mockImplementation(() => new Promise((_r, rej) => { rejectActive = rej; })),
      getCompany: jest.fn().mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 })),
    });
    // 1ms expiry so the cached entry is stale and a refresh actually starts.
    const next = new MappingService(pendingSvc, mockLogger, 1, false, 'hmac-active-401', 20);
    await next.getCompanyName(1);
    expect(pendingSvc.listAllCompanies).toHaveBeenCalledTimes(1);
    rejectActive(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await flush();
    expect(next.getCacheStats().companies.count).toBe(0);
    expect(_tenantCacheStoreSize()).toBe(0);
  });

  it('keeps a company walk older than 120s while it is still advancing through pages', async () => {
    let progress!: () => void;
    let resolveWalk!: (v: Array<{ id: number; companyName: string }>) => void;
    const slowWalk = jest.fn().mockImplementation((_max?: number, onProgress?: () => void) => {
      if (onProgress) progress = onProgress;
      return new Promise((r) => { resolveWalk = r; });
    });

    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      const svc1 = makeMockService({ listAllCompanies: slowWalk });
      await MappingService.create(svc1, mockLogger, { tenantKey: 'hmac-progress', warmWaitMs: 20 });
      expect(slowWalk).toHaveBeenCalledTimes(1);
      expect(typeof progress).toBe('function');

      // Pages keep arriving: 100s in, then again 100s later (200s total age).
      fakeNow += 100_000;
      progress();
      fakeNow += 100_000;
      progress();
      fakeNow += 100_000;

      const svc2 = makeMockService();
      await MappingService.create(svc2, mockLogger, { tenantKey: 'hmac-progress', warmWaitMs: 20 });
      // Still progressing: no replacement walk is started.
      expect(svc2.listAllCompanies).not.toHaveBeenCalled();
      expect(slowWalk).toHaveBeenCalledTimes(1);

      // The progressing walk finishes and commits normally.
      resolveWalk([{ id: 1, companyName: 'Long Walk Co' }]);
      await flush();
      const reader = new MappingService(svc2, mockLogger, undefined, false, 'hmac-progress', 20);
      expect(await reader.getCompanyName(1)).toBe('Long Walk Co');
      expect(svc2.listAllCompanies).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('replaces a company walk that stops reporting page progress for 120s', async () => {
    let progress!: () => void;
    let resolveWalk!: (v: Array<{ id: number; companyName: string }>) => void;
    const slowWalk = jest.fn().mockImplementation((_max?: number, onProgress?: () => void) => {
      if (onProgress) progress = onProgress;
      return new Promise((r) => { resolveWalk = r; });
    });

    const nowSpy = jest.spyOn(Date, 'now');
    let fakeNow = 1_000_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      const svc1 = makeMockService({ listAllCompanies: slowWalk });
      await MappingService.create(svc1, mockLogger, { tenantKey: 'hmac-stall', warmWaitMs: 20 });
      fakeNow += 100_000;
      progress();

      // No further pages for >120s: stalled, so it is replaced.
      fakeNow += 125_000;
      const svc2 = makeMockService({ listAllCompanies: jest.fn().mockResolvedValue([{ id: 1, companyName: 'After Stall' }]) });
      const inst2 = await MappingService.create(svc2, mockLogger, { tenantKey: 'hmac-stall', warmWaitMs: 200 });
      expect(svc2.listAllCompanies).toHaveBeenCalledTimes(1);
      expect(await inst2.getCompanyName(1)).toBe('After Stall');

      resolveWalk([{ id: 1, companyName: 'Late Original' }]);
      await flush();
      expect(await inst2.getCompanyName(1)).toBe('After Stall');
    } finally {
      nowSpy.mockRestore();
    }
  });
});
