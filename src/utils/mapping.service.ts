/**
 * Mapping Service for Autotask ID-to-Name Resolution
 * Provides cached lookup functionality for company IDs and resource IDs
 */

import { AutotaskService } from '../services/autotask.service.js';
import { Logger } from './logger.js';
import { vendorStatus } from './vendor-error.js';

export interface MappingCache {
  companies: Map<number, string>;
  resources: Map<number, string>;
  lastUpdated: {
    companies: Date | null;
    resources: Date | null;
  };
}

export interface MappingResult {
  id: number;
  name: string;
  found: boolean;
}

interface InFlightRefresh {
  promise: Promise<void>;
  startedAt: number;
  /**
   * Last time this refresh showed progress: when it started, and (for the
   * paginated company walk) after every page response. Replacement keys off
   * this rather than total age, so a long walk that is still advancing
   * through pages keeps its slot and only a stalled walk is replaced.
   */
  lastProgressAt: number;
}

interface TenantEntry {
  cache: MappingCache;
  lastAccess: number;
  companyRefresh: InFlightRefresh | null;
  resourceRefresh: InFlightRefresh | null;
  /** Set on 401/403 so a concurrent refresh on this evicted entry cannot repopulate it. */
  denied: boolean;
}

/**
 * How long a request is allowed to block on cache warm-up before proceeding
 * with fallback (per-ID) lookups. The full pre-warm walks EVERY company in
 * the tenant (thousands of records for large MSPs, taking 30s+), which
 * exceeds the gateway's tool-call timeout — so responses must never wait
 * for it. The warm-up continues in the background and lands in the shared
 * tenant store for subsequent requests.
 */
const WARM_WAIT_BUDGET_MS = 2_500;
const TENANT_CACHE_MAX_ENTRIES = 500;
const TENANT_CACHE_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
/**
 * An in-flight refresh that has made no progress for this long is treated as
 * stalled and replaced so a cancelled or wedged request cannot strand a
 * tenant's refresh slot forever. Total walk age alone never replaces a refresh
 * that is still advancing through pages.
 */
const REFRESH_DEAD_AFTER_MS = 120_000;

/**
 * Cross-request cache store, keyed by tenant credential HMAC
 * (see AutotaskService.getPicklistStoreKey).
 *
 * In gateway mode a new MappingService is constructed per request; without
 * this store every request re-ran the full company pre-warm (30s+ on large
 * tenants), stalling responses past the gateway timeout. Sharing BOTH the
 * cached data AND the in-flight refresh promises per credential set ensures
 * concurrent gateway requests for the same tenant coalesce onto a single
 * background walk instead of piling up duplicate multi-page fetches in heap,
 * while preserving strict isolation between credential sets (incident 2026-06-03).
 *
 * Lookups drop entries idle for more than two hours and keep at most 500
 * credential sets, evicting the least recently accessed first. Existing
 * instances keep their entry references after eviction.
 */
const tenantCacheStore = new Map<string, TenantEntry>();

function makeEmptyEntry(now: number): TenantEntry {
  return {
    cache: {
      companies: new Map<number, string>(),
      resources: new Map<number, string>(),
      lastUpdated: { companies: null, resources: null },
    },
    lastAccess: now,
    companyRefresh: null,
    resourceRefresh: null,
    denied: false,
  };
}

/**
 * Reset the tenant cache store. Intended for tests only.
 */
export function _resetTenantCacheStore(): void {
  tenantCacheStore.clear();
}

/** Return the number of tenant cache entries. Intended for tests only. */
export function _tenantCacheStoreSize(): number {
  return tenantCacheStore.size;
}

function tenantEntryFor(tenantKey: string): TenantEntry {
  const now = Date.now();
  for (const [key, entry] of tenantCacheStore) {
    if (now - entry.lastAccess > TENANT_CACHE_IDLE_TTL_MS) {
      tenantCacheStore.delete(key);
    }
  }

  const entry = tenantCacheStore.get(tenantKey) ?? makeEmptyEntry(now);
  entry.lastAccess = now;
  tenantCacheStore.delete(tenantKey);
  tenantCacheStore.set(tenantKey, entry);

  while (tenantCacheStore.size > TENANT_CACHE_MAX_ENTRIES) {
    const oldest = tenantCacheStore.keys().next();
    if (oldest.done) break;
    tenantCacheStore.delete(oldest.value);
  }
  return entry;
}

function extractHttpStatus(error: unknown): number | undefined {
  const direct = vendorStatus(error);
  if (direct !== undefined) return direct;
  const respStatus = (error as { response?: { status?: unknown } })?.response?.status;
  return typeof respStatus === 'number' ? respStatus : undefined;
}

export class MappingService {
  // Per-instance init promise (coalesces concurrent initializeCache calls
  // on the SAME instance). Cross-instance coalescing for the SAME tenant
  // happens on this.entry.companyRefresh / this.entry.resourceRefresh, scoped
  // strictly by the tenant credential HMAC (never a global singleton).
  private initPromise: Promise<void> | null = null;

  private entry: TenantEntry;
  private cache: MappingCache;
  private normalizedTenantKey: string | null;
  private autotaskService: AutotaskService;
  private logger: Logger;
  private cacheExpiryMs: number;
  // When true, skip the eager pre-warm and rely on per-ID direct-get fallbacks.
  private lazyLoading: boolean;
  // Max time any caller may block on a cache warm-up/refresh before
  // proceeding with whatever data is available. See WARM_WAIT_BUDGET_MS.
  private warmWaitMs: number;

  public constructor(
    autotaskService: AutotaskService,
    logger: Logger,
    cacheExpiryMs: number = 30 * 60 * 1000,
    lazyLoading: boolean = false,
    tenantKey?: string,
    warmWaitMs: number = WARM_WAIT_BUDGET_MS,
  ) { // 30 minutes default
    this.autotaskService = autotaskService;
    this.logger = logger;
    this.cacheExpiryMs = cacheExpiryMs;
    this.lazyLoading = lazyLoading;
    this.warmWaitMs = warmWaitMs;
    // With a tenantKey, cache data and in-flight refresh state are shared
    // across instances of the same tenant via tenantCacheStore. Without one
    // (tests, or credentials not yet known), fall back to an instance-local
    // entry.
    this.normalizedTenantKey = tenantKey ? tenantKey.toLowerCase() : null;
    this.entry = this.normalizedTenantKey
      ? tenantEntryFor(this.normalizedTenantKey)
      : makeEmptyEntry(Date.now());
    this.cache = this.entry.cache;
  }

  /**
   * Construct and initialize a per-tenant MappingService instance.
   *
   * **MUST be called once per AutotaskService (i.e. once per request in
   * gateway mode), NEVER reused across tenants.** Concurrent calls for the
   * same tenant key share one in-flight company/resource refresh; calls for
   * different tenant keys are completely isolated.
   *
   * Replaces the previous static-singleton `getInstance()` which leaked
   * cached company/resource names across tenants (incident 2026-06-03).
   */
  public static async create(
    autotaskService: AutotaskService,
    logger: Logger,
    options: {
      lazyLoading?: boolean;
      tenantKey?: string | undefined;
      warmWaitMs?: number | undefined;
    } = {},
  ): Promise<MappingService> {
    const instance = new MappingService(
      autotaskService,
      logger,
      undefined,
      options.lazyLoading,
      options.tenantKey,
      options.warmWaitMs,
    );
    // Kick off the warm-up but only block for the budget: the full company
    // pre-warm takes 30s+ on large tenants, which is longer than the
    // gateway's tool-call timeout. If it doesn't finish in time, the caller
    // proceeds with per-ID fallback lookups and the single in-flight warm-up
    // completes in the background (landing in the shared tenant store when keyed).
    await instance.waitWithBudget(instance.ensureInitialized(), 'warm-up');
    return instance;
  }

  /**
   * Await `work` for at most `warmWaitMs`, then proceed regardless. Errors
   * are swallowed (logged upstream by the refresh methods) — mapping is a
   * best-effort decoration and must never fail or stall the actual tool call.
   */
  private async waitWithBudget(work: Promise<void>, label: string): Promise<void> {
    const settled = work.then(
      () => true,
      () => true,
    );
    if (this.warmWaitMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      settled.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.warmWaitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      this.logger.info(
        `Mapping cache ${label} exceeded ${this.warmWaitMs}ms budget — continuing in background; this response uses fallback name lookups.`
      );
    }
  }

  /**
   * Per-instance init coalescing. Multiple concurrent callers on the same
   * MappingService share one initializeCache promise; once it resolves the
   * promise is cleared so a future cache-clear can re-init.
   */
  public async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initializeCache().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  /**
   * Initialize cache with company and resource data. When `lazyLoading` is set,
   * skip the eager pre-warm entirely — the cache stays empty and every
   * `getCompanyName()` / `getResourceName()` call falls through to the
   * per-record direct-get path. Cheaper at startup, more expensive per call.
   */
  private async initializeCache(): Promise<void> {
    if (this.lazyLoading) {
      this.logger.info(
        'MappingService: LAZY_LOADING enabled — skipping cache pre-warm. ID-to-name lookups will hit the API per record.'
      );
      return;
    }
    if (this.isCacheValid('companies') && this.isCacheValid('resources')) {
      return;
    }

    this.logger.info('Initializing mapping cache...');
    // The refresh methods stamp lastUpdated themselves on their own success
    // paths. Stamping unconditionally here would mark a FAILED warm-up as
    // valid for the full expiry window — with the shared tenant store that
    // would pin an empty cache on every request for that tenant.
    await Promise.all([
      this.refreshCompanyCache(),
      this.refreshResourceCache()
    ]);
    this.logger.info('Mapping cache initialized successfully', {
      companies: this.cache.companies.size,
      resources: this.cache.resources.size
    });
  }

  /**
   * Check if cache is valid (not expired)
   */
  private isCacheValid(type: 'companies' | 'resources'): boolean {
    const lastUpdated = this.cache.lastUpdated[type];
    if (!lastUpdated) {
      return false;
    }

    const now = new Date();
    const timeDiff = now.getTime() - lastUpdated.getTime();
    return timeDiff < this.cacheExpiryMs;
  }

  /**
   * Purge cached data and evict the shared tenant entry on 401/403 so
   * revoked or rejected credentials never serve previously cached names
   * and leave no poisoned entry in tenantCacheStore.
   */
  private invalidateOnAuthDenial(): void {
    this.entry.denied = true;
    this.cache.companies.clear();
    this.cache.resources.clear();
    this.cache.lastUpdated.companies = null;
    this.cache.lastUpdated.resources = null;
    this.entry.companyRefresh = null;
    this.entry.resourceRefresh = null;
    if (this.normalizedTenantKey && tenantCacheStore.get(this.normalizedTenantKey) === this.entry) {
      tenantCacheStore.delete(this.normalizedTenantKey);
    }
  }

  /**
   * Refresh cache if needed (expired). Each refresh method coalesces concurrent
   * callers across instances for the same tenant via entry.companyRefresh /
   * entry.resourceRefresh.
   */
  private async refreshCacheIfNeeded(): Promise<void> {
    if (this.lazyLoading) return;
    const promises: Promise<void>[] = [];
    if (!this.isCacheValid('companies')) promises.push(this.refreshCompanyCache());
    if (!this.isCacheValid('resources')) promises.push(this.refreshResourceCache());
    if (promises.length > 0) await Promise.all(promises);
  }

  /**
   * Get company name by ID.
   *
   * Cache is the source of truth — populated by full paginated `list()` in
   * `refreshCompanyCache`. A single-record `getCompany(id)` fallback exists
   * for IDs added between refresh windows, but its result is NOT written to
   * the cache: direct-get results have been observed to disagree with the
   * paginated list for merged/renamed companies, and caching the bad value
   * would then be served to every subsequent caller for 30 minutes.
   */
  public async getCompanyName(companyId: number): Promise<string | null> {
    try {
      // Budget-bounded: an expired cache triggers a refresh, but we serve
      // the previous (stale) entries rather than stalling the response for
      // the full re-walk — company names change rarely, timeouts hurt always.
      await this.waitWithBudget(this.refreshCacheIfNeeded(), 'refresh');

      const cachedName = this.cache.companies.get(companyId);
      if (cachedName) {
        return cachedName;
      }

      this.logger.warn(
        `Company ${companyId} missing from paginated cache (size=${this.cache.companies.size}); falling back to direct lookup. Result will NOT be cached.`
      );
      const company = await this.autotaskService.getCompany(companyId);
      if (company?.companyName) {
        return company.companyName;
      }

      return null;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(`Failed to get company name for ID ${companyId}: ${errorMessage}`);
      return null;
    }
  }

  /**
   * Get resource name by ID with fallback lookup
   */
  public async getResourceName(resourceId: number): Promise<string | null> {
    try {
      await this.waitWithBudget(this.refreshCacheIfNeeded(), 'refresh');
      
      // Try cache first
      const cachedName = this.cache.resources.get(resourceId);
      if (cachedName) {
        return cachedName;
      }
      
      // Check if we have any resources in cache - if not, the endpoint likely isn't available
      if (this.cache.resources.size === 0) {
        this.logger.debug(`Resource ${resourceId} not found - Resources endpoint not available in this Autotask instance`);
        return null; // Gracefully return null instead of attempting individual lookup
      }
      
      // Fallback to direct API lookup (if cache just doesn't have this specific resource)
      this.logger.debug(`Resource ${resourceId} not in cache, attempting direct lookup`);
      try {
        const resource = await this.autotaskService.getResource(resourceId);
        if (resource && resource.firstName && resource.lastName) {
          const fullName = `${resource.firstName} ${resource.lastName}`.trim();
          // Add to cache for future use
          this.cache.resources.set(resourceId, fullName);
          return fullName;
        }
      } catch (directError) {
        this.logger.debug(`Direct resource lookup failed for ${resourceId}:`, directError);
      }
      
      this.cache.resources.set(resourceId, 'Unknown Resource');
      return 'Unknown Resource';
    } catch (error) {
      this.logger.error(`Failed to get resource name for ${resourceId}:`, error);
      return null;
    }
  }

  /**
   * Refresh the company cache (single-flight per tenant).
   */
  private async refreshCompanyCache(): Promise<void> {
    if (this.isCacheValid('companies')) return;
    const now = Date.now();
    const existing = this.entry.companyRefresh;
    if (existing && now - existing.lastProgressAt < REFRESH_DEAD_AFTER_MS) {
      return existing.promise;
    }

    const inFlight: InFlightRefresh = { startedAt: now, lastProgressAt: now, promise: Promise.resolve() };
    inFlight.promise = (async () => {
      try {
        this.logger.info('Refreshing company cache...');

        // Bulk-load every company via the dedicated listAllCompanies path.
        // Atomic-swap: build a fresh Map of minimal id -> companyName strings
        // and only assign on full success, so a partial failure can't replace
        // a good cache with a shorter one.
        const fresh = new Map<number, string>();
        const all = await this.autotaskService.listAllCompanies(undefined, () => {
          inFlight.lastProgressAt = Date.now();
        });
        for (const company of all) {
          if (company.id != null && company.companyName) {
            fresh.set(company.id, company.companyName);
          }
        }

        // Only commit if this refresh is still the active one and the entry
        // wasn't invalidated by an auth denial or clearCache() mid-flight.
        if (this.entry.companyRefresh === inFlight && !this.entry.denied) {
          this.cache.companies = fresh;
          this.cache.lastUpdated.companies = new Date();
          this.logger.info(
            `Company cache refreshed with ${this.cache.companies.size} entries`
          );
        }
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 401 || status === 403) {
          // Only the refresh that still owns the slot may invalidate. A refresh
          // superseded by a replacement, or detached by clearCache() or an
          // earlier denial, must not purge a newer result. If its slot was
          // cleared while it was still the active load, the entry's data is
          // already dropped, so skipping keeps the fail-closed behaviour.
          if (this.entry.companyRefresh === inFlight) {
            this.logger.warn(`Company cache refresh denied (HTTP ${status}); invalidating tenant cache.`);
            this.invalidateOnAuthDenial();
          }
          return;
        }
        this.logger.error('Failed to refresh company cache:', error);
        // Don't throw — keep any previously valid cache rather than wiping it.
      } finally {
        if (this.entry.companyRefresh === inFlight) {
          this.entry.companyRefresh = null;
        }
      }
    })();

    this.entry.companyRefresh = inFlight;
    return inFlight.promise;
  }

  /**
   * Refresh resource cache safely (single-flight per tenant; handles endpoint limitations).
   */
  private async refreshResourceCache(): Promise<void> {
    if (this.isCacheValid('resources')) return;
    const now = Date.now();
    const existing = this.entry.resourceRefresh;
    if (existing && now - existing.lastProgressAt < REFRESH_DEAD_AFTER_MS) {
      return existing.promise;
    }

    const inFlight: InFlightRefresh = { startedAt: now, lastProgressAt: now, promise: Promise.resolve() };
    inFlight.promise = (async () => {
      try {
        this.logger.debug('Refreshing resource cache...');
        
        // Note: Some Autotask instances don't support resource listing via REST API
        // This is a known limitation - see Autotask documentation
        const resources = await this.autotaskService.searchResources({ pageSize: 0 });
        
        if (this.entry.resourceRefresh === inFlight && !this.entry.denied) {
          const fresh = new Map<number, string>();
          for (const resource of resources) {
            if (resource.id && resource.firstName && resource.lastName) {
              const fullName = `${resource.firstName} ${resource.lastName}`.trim();
              fresh.set(resource.id, fullName);
            }
          }
          this.cache.resources = fresh;
          this.cache.lastUpdated.resources = new Date();
          this.logger.info(`Resource cache refreshed: ${this.cache.resources.size} resources`);
        }
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 401 || status === 403) {
          // Same ownership guard as the company refresh: a superseded or
          // detached resource refresh must not purge a newer result.
          if (this.entry.resourceRefresh === inFlight) {
            this.logger.warn(`Resource cache refresh denied (HTTP ${status}); invalidating tenant cache.`);
            this.invalidateOnAuthDenial();
          }
          return;
        }

        // Handle the common case where Resources endpoint returns 405 Method Not Allowed
        if (status === 405) {
          this.logger.warn('Resources endpoint not available (405 Method Not Allowed) - this is common in Autotask REST API. Resource name mapping will be disabled.');
          if (this.entry.resourceRefresh === inFlight && !this.entry.denied) {
            this.cache.lastUpdated.resources = new Date(); // Mark as "refreshed" to prevent retry loops
          }
          return;
        }
        
        // Handle other resource endpoint errors gracefully
        this.logger.error('Failed to refresh resource cache, continuing without resource names:', error);
        if (this.entry.resourceRefresh === inFlight && !this.entry.denied) {
          this.cache.lastUpdated.resources = new Date(); // Mark as "refreshed" to prevent retry loops
        }
      } finally {
        if (this.entry.resourceRefresh === inFlight) {
          this.entry.resourceRefresh = null;
        }
      }
    })();

    this.entry.resourceRefresh = inFlight;
    return inFlight.promise;
  }

  /**
   * Clear all caches
   */
  public clearCache(): void {
    this.cache.companies.clear();
    this.cache.resources.clear();
    this.cache.lastUpdated.companies = null;
    this.cache.lastUpdated.resources = null;
    this.entry.companyRefresh = null;
    this.entry.resourceRefresh = null;
    this.logger.info('Mapping cache cleared');
  }

  /**
   * Get cache statistics
   */
  public getCacheStats(): {
    companies: { count: number; lastUpdated: Date | null; isValid: boolean };
    resources: { count: number; lastUpdated: Date | null; isValid: boolean };
  } {
    return {
      companies: {
        count: this.cache.companies.size,
        lastUpdated: this.cache.lastUpdated.companies,
        isValid: this.isCacheValid('companies'),
      },
      resources: {
        count: this.cache.resources.size,
        lastUpdated: this.cache.lastUpdated.resources,
        isValid: this.isCacheValid('resources'),
      },
    };
  }
}
