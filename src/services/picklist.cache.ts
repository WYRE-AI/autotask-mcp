// Lazy-loaded picklist cache for Autotask field values (queues, statuses, priorities, etc.)

import { Logger } from '../utils/logger.js';
import { vendorStatus } from '../utils/vendor-error.js';
import { AutotaskRateLimitError } from './autotask-http.js';

export interface PicklistValue {
  value: string;
  label: string;
  isDefaultValue?: boolean;
  sortOrder?: number;
  isActive?: boolean;
  isSystem?: boolean;
  parentValue?: string;
}

export interface FieldInfo {
  name: string;
  dataType: string;
  length?: number;
  isRequired: boolean;
  isReadOnly: boolean;
  isQueryable: boolean;
  isReference: boolean;
  referenceEntityType?: string;
  isPickList: boolean;
  picklistValues?: PicklistValue[];
  picklistParentValueField?: string;
}

/** How long loaded field info is reused before it is fetched again. */
const PICKLIST_TTL_MS = 30 * 60 * 1000;

/** After a failed refresh, how long the last good copy is served before retrying. */
const RETRY_BACKOFF_MS = 30 * 1000;

/**
 * An in-flight load older than this is treated as dead and replaced. On
 * Cloudflare Workers, I/O started by a request that has ended can be
 * cancelled, leaving a shared promise that never settles.
 */
const LOAD_DEAD_AFTER_MS = 90 * 1000;

/**
 * How long a caller waits on a load another caller started before starting
 * its own. A field-info load normally takes a second or two; past this the
 * other request may have been cancelled, and waiting out LOAD_DEAD_AFTER_MS
 * could outlast the caller's own client timeout.
 */
const JOIN_WAIT_MS = 10 * 1000;

/** Upper bound on shared entries (credential set x entity type). */
const SHARED_MAX_ENTRIES = 1000;

/** Why the latest field-info load failed: the vendor HTTP status, when there was one. */
export interface FieldsUnavailable {
  status?: number;
  /**
   * On HTTP 429: the earliest time (epoch ms) this cache will ask Autotask
   * again, which is what a caller should be told to wait for. It is the later
   * of Autotask's Retry-After and the RETRY_BACKOFF_MS the cache enforces
   * after any failed load, so a 1 s Retry-After is reported as the 30 s wait
   * the cache will actually impose.
   */
  rateLimitedUntil?: number;
}

/**
 * Field info plus, when the latest load from Autotask failed, why. `fields` is
 * then the last good copy, or [] when there is none.
 */
export interface FieldsLookup {
  fields: FieldInfo[];
  unavailable?: FieldsUnavailable;
}

/** Load options. An aborted `signal` rejects the caller's own load; see getFields. */
export interface LookupOptions {
  signal?: AbortSignal;
}

type FieldInfoFn = (entityType: string, opts?: LookupOptions) => Promise<FieldInfo[]>;

/** Thrown by a signalled getFields when field info could not be loaded and no copy is cached. */
export class FieldsUnavailableError extends Error {
  readonly status: number | undefined;
  constructor(entityType: string, failure: FieldsUnavailable) {
    super(`Field info for ${entityType} is unavailable${failure.status !== undefined ? ` (HTTP ${failure.status})` : ''}`);
    this.name = 'FieldsUnavailableError';
    this.status = failure.status;
  }
}

interface InFlight {
  promise: Promise<FieldsLookup>;
  startedAt: number;
  /** The last good copy, served if this load fails; carried into a replacement load. */
  stale?: FieldInfo[] | undefined;
}

/**
 * When a failed load may be retried: after the normal backoff, or later if
 * Autotask said to wait longer (HTTP 429 Retry-After).
 */
function retryDeadline(failure: FieldsUnavailable): number {
  return Math.max(Date.now() + RETRY_BACKOFF_MS, failure.rateLimitedUntil ?? 0);
}

/** The active values of a picklist field in an already-loaded field list; [] if it is not a picklist. */
function activePicklistValues(fields: FieldInfo[], fieldName: string): PicklistValue[] {
  const field = fields.find(f => f.name.toLowerCase() === fieldName.toLowerCase());
  return field?.isPickList && field.picklistValues
    ? field.picklistValues.filter(v => v.isActive !== false)
    : [];
}

interface CachedFields {
  fields: FieldInfo[];
  loadedAt: number;
  /** Set by a failed refresh: serve `fields` without retrying until then. */
  retryAfter?: number;
  failure?: FieldsUnavailable;
}

/**
 * Cross-request store for field info, keyed by credential fingerprint (see
 * AutotaskService.getPicklistStoreKey) plus entity type.
 *
 * In gateway mode a new tool handler, and so a new PicklistCache, is built for
 * every request. With instance-local data every request refetched the field
 * definitions it needed: get_ticket_details alone pulls Tickets and
 * TicketNotes field info on each call.
 *
 * A hit returns data without calling Autotask, so the key has to prove the
 * caller holds the same credentials that loaded it, not just name the same
 * tenant: it is an HMAC of username, secret, integration code and API URL, and
 * an impersonated resource gets its own key because Autotask narrows its
 * view. Only successful loads are stored, so credentials Autotask rejects
 * never create an entry. Least recently used entries are evicted past
 * SHARED_MAX_ENTRIES, which bounds memory but does not keep any one tenant
 * warm: a busy gateway can push an idle tenant out, back to fetching.
 */
const sharedFields = new Map<string, CachedFields>();
const sharedLoading = new Map<string, InFlight>();
/**
 * Authorization denials (401/403) recorded per shared key, with how many loads
 * for that key have started and not yet settled; see PicklistCache.denialCounts.
 * A record exists only while at least one such load is unsettled.
 */
interface DenialRecord {
  count: number;
  pending: number;
}
const sharedDenialCounts = new Map<string, DenialRecord>();

/** Reset the shared picklist store. Intended for tests only. */
export function _resetSharedPicklistStore(): void {
  sharedFields.clear();
  sharedLoading.clear();
  sharedDenialCounts.clear();
}

/** Number of denial records the shared store currently holds. Intended for tests only. */
export function _sharedDenialRecordCount(): number {
  return sharedDenialCounts.size;
}

export class PicklistCache {
  private cache: Map<string, CachedFields>;
  private loading: Map<string, InFlight>;
  /**
   * Cold failures this instance saw (nothing cached), kept out of the shared
   * store so rejected credentials leave nothing behind, and remembered until
   * retryDeadline() so one request (gateway mode builds an instance per
   * request) doesn't repeat a failing call for every lookup it makes.
   */
  private coldFailures = new Map<string, { failure: FieldsUnavailable; retryAfter: number }>();
  /**
   * Authorization denials (401/403) recorded per key, so a load that started
   * before a denial cannot serve the snapshot it captured earlier. Shared
   * across instances for the same credential set (gateway mode builds one per
   * request).
   */
  private denialCounts: Map<string, DenialRecord>;
  private keyPrefix: string;
  private maxEntries: number;
  private logger: Logger;
  private getFieldInfoFn: FieldInfoFn;

  /**
   * With a `storeKey` the loaded data is shared with every PicklistCache for
   * the same key; without one it is instance-local.
   */
  constructor(
    logger: Logger,
    getFieldInfoFn: FieldInfoFn,
    storeKey?: string
  ) {
    this.logger = logger;
    this.getFieldInfoFn = getFieldInfoFn;
    if (storeKey) {
      this.cache = sharedFields;
      this.loading = sharedLoading;
      this.keyPrefix = `${storeKey}\u0000`;
      this.maxEntries = SHARED_MAX_ENTRIES;
      this.denialCounts = sharedDenialCounts;
    } else {
      this.cache = new Map();
      this.loading = new Map();
      this.keyPrefix = '';
      this.maxEntries = Infinity;
      this.denialCounts = new Map<string, DenialRecord>();
    }
  }

  /**
   * Field info for an entity type (lazy-loaded, cached). See lookupFields.
   *
   * Without a signal this never rejects: a failure gives the last good copy,
   * or []. With one, it rejects when the signal aborts this caller's own load,
   * and with FieldsUnavailableError when the load fails and nothing is cached,
   * so a best-effort caller can tell a failure from an empty field list.
   */
  async getFields(entityType: string, opts?: LookupOptions): Promise<FieldInfo[]> {
    const { fields, unavailable } = await this.lookupFields(entityType, opts);
    if (opts?.signal && unavailable && fields.length === 0) throw new FieldsUnavailableError(entityType, unavailable);
    return fields;
  }

  /**
   * Drop cached field info for `entityType`, or for every entity type. Only
   * this cache's own entries: in the shared store, other credential sets keep theirs.
   */
  clearCache(entityType?: string): void {
    const keys = entityType !== undefined
      ? [this.keyPrefix + entityType]
      : [...this.cache.keys()].filter(k => k.startsWith(this.keyPrefix));
    for (const key of keys) this.cache.delete(key);
    // coldFailures is instance-local, so all of it is ours.
    if (entityType === undefined) this.coldFailures.clear();
    else this.coldFailures.delete(this.keyPrefix + entityType);
  }

  /**
   * Field info for an entity type, and whether the latest load failed.
   *
   * A fresh entry is returned as is. When it has expired, the caller that
   * finds it waits for a single refresh (run within its own request, so a
   * runtime that cancels I/O after a response can't strand it), while
   * concurrent callers get the cached copy at once. A failed load is never
   * cached: the last good copy is kept and served with the failure attached,
   * and refreshes are retried at most every RETRY_BACKOFF_MS, or later when a
   * 429's Retry-After says so. With nothing cached, a failure returns [] with
   * the failure attached, and this instance doesn't retry it within the backoff.
   *
   * With `opts.signal`, a load this caller starts is its own and is not
   * shared: aborting it rejects this call only and caches nothing, and other
   * callers never join it. A caller with a signal still joins a shared load
   * already in flight, which its signal does not cancel.
   */
  async lookupFields(entityType: string, opts?: LookupOptions): Promise<FieldsLookup> {
    const signal = opts?.signal;
    const key = this.keyPrefix + entityType;
    const now = Date.now();
    const cached = this.cache.get(key);
    if (!cached) {
      const cold = this.coldFailures.get(key);
      if (cold && now < cold.retryAfter) return { fields: [], unavailable: cold.failure };
      const result = await this.refresh(key, entityType, undefined, now, signal);
      if (result.unavailable && result.fields.length === 0) {
        // A concurrent cold load (for example a signalled own load, which is
        // not in `loading`) may already have recorded a later deadline, such as
        // a 429 Retry-After. Never shorten it.
        const deadline = retryDeadline(result.unavailable);
        const recorded = this.coldFailures.get(key);
        if (recorded && recorded.retryAfter > deadline) {
          this.coldFailures.set(key, recorded);
        } else {
          this.coldFailures.set(key, { failure: result.unavailable, retryAfter: deadline });
        }
      } else {
        this.coldFailures.delete(key);
      }
      return result;
    }

    // Re-insert so Map order tracks recency for eviction.
    this.cache.delete(key);
    this.cache.set(key, cached);
    if (this.canReuse(cached, now) || this.liveLoad(key, now)) {
      return cached.failure ? { fields: cached.fields, unavailable: cached.failure } : { fields: cached.fields };
    }
    return this.refresh(key, entityType, cached.fields, now, signal);
  }

  private canReuse(entry: CachedFields, now: number): boolean {
    return now - entry.loadedAt < PICKLIST_TTL_MS
      || (entry.retryAfter !== undefined && now < entry.retryAfter);
  }

  /** The in-flight load for `key`, unless there is none or it looks dead. */
  private liveLoad(key: string, now: number): InFlight | undefined {
    const inFlight = this.loading.get(key);
    return inFlight && now - inFlight.startedAt < LOAD_DEAD_AFTER_MS ? inFlight : undefined;
  }

  /**
   * Start a load for `key`, or join the live one. The shared result carries
   * `stale` on failure, so a caller that joins after the entry was evicted
   * still gets the last good copy. Never rejects.
   */
  private refresh(
    key: string,
    entityType: string,
    stale: FieldInfo[] | undefined,
    now: number,
    signal?: AbortSignal
  ): Promise<FieldsLookup> {
    const live = this.liveLoad(key, now);
    if (live) return this.join(live, key, entityType, stale, signal);
    // A load taken for dead may hold the only last good copy (its entry was evicted).
    const fallback = stale ?? this.loading.get(key)?.stale;
    return signal ? this.ownLoad(key, entityType, fallback, signal) : this.startLoad(key, entityType, fallback, now);
  }

  /**
   * A load only this caller awaits, so its signal can cancel the HTTP request
   * (freeing the tenant's concurrency slot) without rejecting anyone else. It
   * is never put in `loading`. A success is stored like a shared load's; a
   * failure is settled by settleFailure. Rejects only on abort.
   */
  private async ownLoad(key: string, entityType: string, stale: FieldInfo[] | undefined, signal: AbortSignal): Promise<FieldsLookup> {
    const denialsAtStart = this.beginLoad(key);
    try {
      const loaded = await this.loadFields(entityType, signal);
      if (!loaded.unavailable) {
        this.store(key, loaded.fields);
        return { fields: loaded.fields };
      }
      return this.settleFailure(key, loaded.unavailable, stale, true, denialsAtStart);
    } finally {
      this.endLoad(key);
    }
  }

  private denialCount(key: string): number {
    return this.denialCounts.get(key)?.count ?? 0;
  }

  /**
   * Register a load for `key` and return the denial count it starts with.
   * The record is kept until every load registered for the key has ended
   * (endLoad), so a load that overlaps a denial still sees it.
   */
  private beginLoad(key: string): number {
    const record = this.denialCounts.get(key) ?? { count: 0, pending: 0 };
    record.pending += 1;
    this.denialCounts.set(key, record);
    return record.count;
  }

  /** A registered load settled (or was aborted): release the record once none is left. */
  private endLoad(key: string): void {
    const record = this.denialCounts.get(key);
    if (!record) return;
    record.pending -= 1;
    if (record.pending <= 0) this.denialCounts.delete(key);
  }

  /**
   * The answer to a failed load, and what it records when `mayWrite`.
   *
   * An authorization denial (401/403) drops the entry and its fallback, so
   * credentials Autotask now refuses stop being served what they loaded
   * before. That includes a fresh entry a concurrent load stored while this
   * one ran: the refusal is the later answer, and the cost is one reload. A
   * load that was replaced as dead (`mayWrite` false) leaves it alone.
   * For any other failure, an entry that is no longer expired was stored by a
   * concurrent load (own loads aren't in `loading`, so one can run beside a
   * shared load) and is left alone. Otherwise the failure backs off and serves the last
   * good copy. If the entry already has a later retry deadline, keep it and
   * report the failure associated with that deadline.
   */
  private settleFailure(
    key: string,
    failure: FieldsUnavailable,
    stale: FieldInfo[] | undefined,
    mayWrite: boolean,
    denialsAtStart?: number
  ): FieldsLookup {
    const entry = this.cache.get(key);
    const denied = failure.status === 401 || failure.status === 403;
    if (entry && Date.now() - entry.loadedAt < PICKLIST_TTL_MS && !(denied && mayWrite)) {
      return { fields: entry.fields, unavailable: failure };
    }
    if (denied) {
      const record = this.denialCounts.get(key) ?? { count: 0, pending: 0 };
      record.count += 1;
      this.denialCounts.set(key, record);
      if (mayWrite) this.cache.delete(key);
      return { fields: [], unavailable: failure };
    }
    if (denialsAtStart !== undefined && this.denialCount(key) !== denialsAtStart) {
      // A denial landed after this load started: the snapshot it captured (and
      // any fallback from before) predates the denial, so don't serve it.
      return { fields: [], unavailable: failure };
    }
    if (entry && mayWrite) {
      const deadline = retryDeadline(failure);
      if (entry.retryAfter !== undefined && entry.retryAfter > deadline) {
        return entry.failure ? { fields: entry.fields, unavailable: entry.failure } : { fields: entry.fields };
      }
      entry.retryAfter = deadline;
      entry.failure = failure;
    }
    return { fields: entry?.fields ?? stale ?? [], unavailable: failure };
  }

  /** Start a load for `key`, replacing any in-flight one. Never rejects. */
  private startLoad(key: string, entityType: string, stale: FieldInfo[] | undefined, now: number): Promise<FieldsLookup> {
    const inFlight: InFlight = { startedAt: now, stale, promise: Promise.resolve({ fields: [] }) };
    const denialsAtStart = this.beginLoad(key);
    inFlight.promise = this.loadFields(entityType)
      .then((loaded): FieldsLookup => {
        // A load replaced as dead may still settle; it must not touch the
        // newer entry, only answer the callers that awaited it.
        const current = this.loading.get(key) === inFlight;
        if (!loaded.unavailable) {
          if (current) this.store(key, loaded.fields);
          return { fields: loaded.fields };
        }
        return this.settleFailure(key, loaded.unavailable, stale, current, denialsAtStart);
      })
      .finally(() => {
        // A newer load may have replaced this one if it was taken for dead.
        if (this.loading.get(key) === inFlight) this.loading.delete(key);
        this.endLoad(key);
      });
    this.loading.set(key, inFlight);
    return inFlight.promise;
  }

  /**
   * Wait on a load another caller started, for at most JOIN_WAIT_MS: it may
   * belong to a request whose I/O was cancelled and never settle. Past that,
   * reuse cached fields that are fresh or still in backoff. Otherwise start
   * a fresh load or join a replacement that's already in flight.
   */
  private async join(
    live: InFlight,
    key: string,
    entityType: string,
    stale: FieldInfo[] | undefined,
    signal?: AbortSignal
  ): Promise<FieldsLookup> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), JOIN_WAIT_MS);
    });
    try {
      const result = await Promise.race([live.promise, expired]);
      if (result) return result;
    } finally {
      clearTimeout(timer);
    }
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && this.canReuse(cached, now)) {
      return cached.failure ? { fields: cached.fields, unavailable: cached.failure } : { fields: cached.fields };
    }
    // The stalled load may hold a last good copy this caller never saw (its entry was evicted).
    const fallback = stale ?? live.stale;
    if (signal) return this.ownLoad(key, entityType, fallback, signal);
    if (this.loading.get(key) === live) return this.startLoad(key, entityType, fallback, now);
    return this.refresh(key, entityType, fallback, now);
  }

  /**
   * Cache a loaded field list. Never empty: loadFields reports that as a failure.
   */
  private store(key: string, fields: FieldInfo[]): void {
    this.cache.delete(key);
    this.cache.set(key, { fields, loadedAt: Date.now() });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * Get picklist values for a specific field on an entity type
   */
  async getPicklistValues(entityType: string, fieldName: string): Promise<PicklistValue[]> {
    return (await this.lookupPicklistValues(entityType, fieldName)).values;
  }

  /** Active picklist values for a field, and whether the latest load failed. */
  async lookupPicklistValues(
    entityType: string,
    fieldName: string
  ): Promise<{ values: PicklistValue[]; unavailable?: FieldsUnavailable }> {
    const { fields, unavailable } = await this.lookupFields(entityType);
    const values = activePicklistValues(fields, fieldName);
    return unavailable ? { values, unavailable } : { values };
  }

  /**
   * Active picklist values for several fields of one entity type, all taken
   * from a single field-info lookup. Separate getPicklistValues calls for the
   * same entity can straddle a refresh (one waits for it, another is served
   * the old copy), so callers that pair values from different fields, such as
   * the note type and publish option of a ticket card, use this instead.
   * Results are in the order of fieldNames.
   */
  async getPicklistValueSets(entityType: string, fieldNames: string[]): Promise<PicklistValue[][]> {
    return (await this.lookupPicklistValueSets(entityType, fieldNames)).sets;
  }

  /**
   * Like getPicklistValueSets, but also reports whether the latest load
   * failed. The sets may then be a stale copy, fine for display labels but
   * not for choosing values to write back.
   */
  async lookupPicklistValueSets(
    entityType: string,
    fieldNames: string[]
  ): Promise<{ sets: PicklistValue[][]; unavailable?: FieldsUnavailable }> {
    const { fields, unavailable } = await this.lookupFields(entityType);
    const sets = fieldNames.map(name => activePicklistValues(fields, name));
    return unavailable ? { sets, unavailable } : { sets };
  }

  /**
   * Get queues (picklist values for the queueID field on Tickets)
   */
  async getQueues(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'queueID');
  }

  /**
   * Get ticket statuses
   */
  async getTicketStatuses(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'status');
  }

  /**
   * Get ticket priorities
   */
  async getTicketPriorities(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'priority');
  }

  /**
   * A failure comes back as `unavailable`, so a shared load never rejects.
   * The one exception is an aborted `signal`, which only an unshared load
   * (ownLoad) passes: that rethrows, and nothing is recorded.
   */
  private async loadFields(entityType: string, signal?: AbortSignal): Promise<FieldsLookup> {
    this.logger.debug(`Loading field info for entity: ${entityType}`);
    try {
      const fields = signal
        ? await this.getFieldInfoFn(entityType, { signal })
        : await this.getFieldInfoFn(entityType);
      this.logger.debug(`Loaded ${fields.length} fields for ${entityType}`);
      if (fields.length === 0) {
        // Every entity has fields, so this is an empty or malformed vendor
        // response. Treated as a failed load: it backs off, is never cached,
        // and does not replace a last good copy.
        this.logger.warn(`Field info for ${entityType} came back empty`);
        return { fields, unavailable: {} };
      }
      return { fields };
    } catch (error) {
      if (signal?.aborted) throw error;
      const status = vendorStatus(error);
      this.logger.error(`Failed to load field info for ${entityType}${status !== undefined ? ` (HTTP ${status})` : ''}:`, error);
      const unavailable: FieldsUnavailable = status !== undefined ? { status } : {};
      if (error instanceof AutotaskRateLimitError) {
        unavailable.rateLimitedUntil = Date.now() + Math.max(error.retryAfterSeconds * 1000, RETRY_BACKOFF_MS);
      }
      return { fields: [], unavailable };
    }
  }
}
