// Autotask HTTP client — native fetch wrapper around the Autotask REST API.
//
// Replaces the autotask-node SDK in the service layer. The SDK gets several
// URL shapes wrong (PATCH /{Entity}/{id} returning 405, certain GETs 404,
// list() silently dropping filters), so we talk to the API directly.
//
// Zero new runtime deps — Node 18+ built-in `fetch` only.

import { resolveAutotaskApiUrl, invalidateZoneUrlCache } from '../utils/config';
import { Logger } from '../utils/logger';
import { abortError as makeAbortError, isAbortError, withTimeout } from '../utils/abort';
import {
  impersonationOperation,
  isImpersonationRejected,
  markImpersonationRejected,
  resolveResourceLookupByEmail,
} from './impersonation-resolver';

export interface QueryFilter {
  op: string;
  field?: string;
  value?: any;
  items?: QueryFilter[];
}

export interface QueryOptions {
  maxRecords?: number;
  includeFields?: string[];
  page?: number;
}

interface PageDetails {
  nextPageUrl?: string | null;
  count?: number;
}

interface QueryResponse<T> {
  items?: T[];
  pageDetails?: PageDetails;
}

const RAW_REQUEST_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const;

/**
 * Autotask REST entity names the usage log may print verbatim. Anything not
 * on this list (or the verb list below) is collapsed to `:x`, so free text,
 * ids, ticket numbers, emails and names never reach the logs.
 */
const RAW_LOG_ENTITIES = new Set<string>([
  'ActionTypes', 'AllocationCodes', 'Appointments', 'BillingCodes', 'BillingItems',
  'ChangeRequestLinks', 'ChecklistLibraries', 'ClassificationIcons', 'Companies',
  'CompanyAlerts', 'CompanyAttachments', 'CompanyLocations', 'CompanyNotes',
  'CompanySiteConfigurations', 'CompanyTeams', 'CompanyToDos', 'ConfigurationItemCategories',
  'ConfigurationItemNotes', 'ConfigurationItemTypes', 'ConfigurationItems', 'ContactGroups',
  'Contacts', 'ContractBlocks', 'ContractCharges', 'ContractExclusionBillingCodes',
  'ContractMilestones', 'ContractNotes', 'ContractRates', 'ContractServices', 'Contracts',
  'Countries', 'Currencies', 'Departments', 'ExpenseItems', 'ExpenseReports', 'Holidays',
  'HolidaySets', 'InternalLocations', 'InventoryItems', 'InventoryLocations', 'InvoiceTemplates',
  'Invoices', 'Modules', 'Notes', 'NotificationHistory', 'Opportunities', 'OrganizationalLevel1s',
  'OrganizationalLevel2s', 'OrganizationalLevelAssociations', 'PaymentTerms', 'Phases',
  'PriceListProducts', 'PriceListServices', 'Products', 'ProjectCharges', 'ProjectNotes',
  'Projects', 'PurchaseOrderItems', 'PurchaseOrders', 'QuoteItems', 'QuoteLocations', 'Quotes',
  'ResourceRoles', 'ResourceServiceDeskRoles', 'Resources', 'Roles', 'SalesOrders',
  'ServiceBundles', 'ServiceCallTaskResources', 'ServiceCallTasks', 'ServiceCallTicketResources',
  'ServiceCallTickets', 'ServiceCalls', 'ServiceLevelAgreementResults', 'Services', 'Skills',
  'Subscriptions', 'SurveyResults', 'TaskNotes', 'TaskSecondaryResources', 'Tasks', 'Taxes',
  'TicketAdditionalConfigurationItems', 'TicketAdditionalContacts', 'TicketAttachments',
  'TicketCategories', 'TicketChangeRequestApprovals', 'TicketChecklistItems', 'TicketCharges',
  'TicketHistory', 'TicketNotes', 'TicketRmaCredits', 'TicketSecondaryResources', 'Tickets',
  'TimeEntries', 'TimeOffRequests', 'UserDefinedFieldDefinitions', 'Version', 'WorkTypeModifiers',
  'ZoneInformation',
]);

/** Fixed verb/metadata segments that follow an entity in the REST API. */
const RAW_LOG_VERBS = new Set<string>([
  'query', 'count', 'entityInformation', 'fields', 'userDefinedFields', 'picklist',
]);

/**
 * Reduce a raw-request path to an allowlisted endpoint shape for usage
 * logging, e.g. `/Tickets/123/Notes?x=1` -> `/Tickets/:x/Notes`. Only known
 * entity names and fixed verbs are printed; every other segment becomes
 * `:x`. Control characters and ';' are stripped first, and %-encoded paths
 * are decoded (or collapsed entirely if decoding fails).
 */
export function rawRequestPathShape(path: string): string {
  let p = String(path).split('?')[0].split('#')[0];
  // eslint-disable-next-line no-control-regex
  p = p.replace(/[\u0000-\u001f\u007f;]/g, '');
  if (p.includes('%')) {
    try {
      p = decodeURIComponent(p);
    } catch {
      return '/:x';
    }
    // eslint-disable-next-line no-control-regex
    p = p.replace(/[\u0000-\u001f\u007f;]/g, '');
  }
  const segs = p.split('/').filter((seg) => seg.length > 0);
  if (segs.length === 0) return '/';
  const out = segs.slice(0, 8).map((seg, i) => {
    if (RAW_LOG_ENTITIES.has(seg)) return seg;
    if (i > 0 && RAW_LOG_VERBS.has(seg)) return seg;
    return ':x';
  });
  return '/' + out.join('/');
}

/**
 * Maximum value Autotask accepts for the per-page `MaxRecords` body param on
 * `/query` endpoints. Anything outside [1, AUTOTASK_MAX_PAGE_SIZE] returns
 * HTTP 500 with the body "maxCountOfRecordsToReturn must be between 1 and 500".
 * This is the per-page page-size limit, NOT a cap on total rows the caller
 * can retrieve — multi-page walks via `pageDetails.nextPageUrl` aggregate
 * across pages until the caller's `opts.maxRecords` total cap is reached.
 */
export const AUTOTASK_MAX_PAGE_SIZE = 500;

/**
 * Raised when a write that must be attributed to the acting user cannot be,
 * either because the acting user's Autotask identity could not be verified
 * (code 'caller_identity_unverified') or because Autotask refused the
 * impersonated ticket edit (code 'ticket_edit_denied').
 *
 * The identity checks behind it verify who the write is attributed to, not
 * whether that person may edit the ticket; ticket-edit rights are decided by
 * Autotask when the write is sent. status is the vendor HTTP status when
 * Autotask answered with one (for example 403, or the structured
 * "adequate permissions" 500); it is unset when the identity could not be
 * verified before any vendor answer. ticketId is the ticket being edited,
 * when known.
 */
export class CallerEditPermissionError extends Error {
  constructor(
    public readonly code: 'caller_identity_unverified' | 'ticket_edit_denied',
    message: string,
    public readonly status?: number,
    public readonly ticketId?: number,
  ) {
    super(message);
    this.name = 'CallerEditPermissionError';
  }
}

/**
 * Raised when a write that requires the acting user's identity could not
 * look that identity up, because the Resources lookup itself failed (for
 * example HTTP 429 or 500, or a network error). This is a vendor or
 * transport failure, not an unverified identity: status carries the vendor
 * HTTP status when the lookup got an answer, so callers can surface it and
 * honour a rate-limit response. The write was never sent.
 */
export class CallerIdentityLookupError extends Error {
  readonly status?: number;

  constructor(status?: number) {
    super(
      "Looking up the acting user's Autotask resource failed" + (status !== undefined ? " (HTTP " + status + ")" : "") + ". The write was not sent.",
    );
    this.name = 'CallerIdentityLookupError';
    if (status !== undefined) this.status = status;
  }
}

/**
 * Thrown when Autotask returns 429 (per-integration API threshold exceeded).
 * Carries `retryAfterSeconds` parsed from the `Retry-After` header (RFC 7231
 * — either an integer seconds value or an HTTP-date) so callers can back off
 * accurately. Tool handlers convert this into a structured `error_type:
 * "rate_limited"` tool result so LLM-driven workflows stop hammering the
 * same path. Issue #69 (faspina) — \"status report for all open projects
 * with notes\" fan-out tripped the threshold; the model couldn't tell what
 * happened from the generic HTTP error.
 *
 * Autotask thresholds (per integration code, per hour):
 *   - ~10k req/hr soft (warning email, sporadic 429s)
 *   - ~20k req/hr hard (sustained 429s until the window rolls)
 */
export class AutotaskRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'AutotaskRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Per-request ceiling for a single Autotask REST call. Distant zones (e.g.
 * an Azure US region talking to the Sydney zone) add meaningful RTT, and
 * heavyweight requests (500-row query pages, entityInformation) can
 * legitimately run long — cutting them off early just wastes the work.
 * Callers above us (gateway, MCP client) enforce their own end-to-end
 * budgets, so this is a backstop against a truly hung connection, not the
 * primary timeout.
 */
const REQUEST_TIMEOUT_MS = 60_000;

// Default backoff when Autotask doesn't send a parseable Retry-After header.
// One minute is conservative: their thresholds reset on a rolling hour window,
// so waiting longer than a minute is rarely useful, and waiting less risks
// re-tripping while still over.
const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Whole seconds to wait, never less than 1: `Retry-After: 0` or an HTTP-date
 * in the past gives 1, so `retryAfterSeconds`, the "Try again in N s."
 * message and the cooldown deadline all carry the same N.
 */
export function parseRetryAfter(headerValue: string | null): number {
  if (!headerValue) return DEFAULT_RETRY_AFTER_SECONDS;
  // RFC 7231: either an integer count of seconds, or an HTTP-date.
  const asInt = Number.parseInt(headerValue, 10);
  if (Number.isFinite(asInt) && asInt >= 0) return Math.max(1, asInt);
  const asDate = Date.parse(headerValue);
  if (Number.isFinite(asDate)) {
    return Math.max(1, Math.ceil((asDate - Date.now()) / 1000));
  }
  return DEFAULT_RETRY_AFTER_SECONDS;
}

/**
 * Per-tenant 429 cooldown gate, keyed by lowercased API username.
 *
 * Observed in production: LLM clients ignore the "Do NOT retry" text in the
 * rate-limit error and re-fire the same call within seconds, sending every
 * retry upstream into a tenant already over Autotask's hourly threshold —
 * which can extend the cooldown. Once a tenant gets a 429, we remember the
 * Retry-After deadline and fail every request for that tenant fast and
 * LOCALLY (no upstream call) until it passes. Retry-spamming then costs the
 * tenant nothing.
 *
 * Module-level and keyed by tenant credential (same isolation reasoning as
 * the zone cache): in gateway mode client instances are per-request, so an
 * instance-level gate would never trip across calls.
 */
const rateLimitCooldowns = new Map<string, Cooldown>();

interface Cooldown {
  /** When the local gate opens again (Retry-After capped at MAX_COOLDOWN_MS). */
  gateUntil: number;
  /** When Autotask said to try again (uncapped Retry-After), reported to callers. */
  retryAt: number;
}

/** Cap a bad/hostile Retry-After header so it can't lock a tenant out for long. */
const MAX_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Reset the cooldown gate. Intended for tests only.
 */
export function _resetRateLimitCooldowns(): void {
  rateLimitCooldowns.clear();
}

/**
 * Default cap on requests in flight to Autotask for one tenant.
 * Autotask allows about 3 concurrent threads per integration; a burst above
 * that returns HTTP 429 ("thread threshold") even when the hourly quota is
 * fine. Override with AUTOTASK_MAX_INFLIGHT.
 */
export const DEFAULT_MAX_INFLIGHT = 3;

/** Idempotent thread-limit retries after the first rejected attempt. */
export const THREAD_LIMIT_MAX_RETRIES = 3;

/** First-retry ceiling. Later retries double it, up to THREAD_LIMIT_MAX_DELAY_MS. */
export const THREAD_LIMIT_BASE_DELAY_MS = 200;

const THREAD_LIMIT_MAX_DELAY_MS = 1_600;

/**
 * Per-tenant in-flight gate, keyed like the cooldown map (lowercased API
 * username). Gateway mode builds a new client per request, so an
 * instance-level cap would never see a parallel burst.
 *
 * The release function closes over its semaphore. Resetting the map orphans
 * the old object instead of letting a late release decrement a newer one.
 */
interface TenantSemaphore {
  inFlight: number;
  waiters: Array<() => void>;
}

const tenantSemaphores = new Map<string, TenantSemaphore>();

export function resolveMaxInflight(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_INFLIGHT;
}

function currentMaxInflight(): number {
  const raw = typeof process !== 'undefined' ? process.env.AUTOTASK_MAX_INFLIGHT : undefined;
  return resolveMaxInflight(raw);
}

function semaphoreFor(key: string): TenantSemaphore {
  let sem = tenantSemaphores.get(key);
  if (!sem) {
    sem = { inFlight: 0, waiters: [] };
    tenantSemaphores.set(key, sem);
  }
  return sem;
}

function abortError(method: string, path: string): Error {
  return makeAbortError(`Autotask ${method} ${path} aborted`);
}

// Re-exported so existing importers keep working.
export { isAbortError };

async function acquireTenantSlot(key: string, signal?: AbortSignal, onAbort?: () => Error): Promise<() => void> {
  // Already cancelled (e.g. aborted while suspended on impersonation lookup):
  // never take or queue a slot.
  if (signal?.aborted) throw onAbort ? onAbort() : new Error('aborted');
  const sem = semaphoreFor(key);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const next = sem.waiters.shift();
    if (next) {
      next();
      return;
    }
    sem.inFlight = Math.max(0, sem.inFlight - 1);
  };

  if (sem.inFlight < currentMaxInflight()) {
    sem.inFlight += 1;
    return release;
  }

  await new Promise<void>((resolve, reject) => {
    if (!signal) {
      sem.waiters.push(resolve);
      return;
    }
    const abort = (): void => {
      // Already resumed means the slot was handed to us; the caller releases.
      const idx = sem.waiters.indexOf(resume);
      if (idx === -1) return;
      sem.waiters.splice(idx, 1);
      reject(onAbort ? onAbort() : new Error('aborted'));
    };
    const resume = (): void => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    sem.waiters.push(resume);
    signal.addEventListener('abort', abort, { once: true });
  });
  return release;
}

/** Drop queued state. Intended for tests only. */
export function _resetTenantSemaphores(): void {
  tenantSemaphores.clear();
}

type SleepFn = (ms: number) => Promise<void>;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

let sleepImpl: SleepFn = defaultSleep;

/** Test-only override for the thread-limit backoff wait. */
export function _setAutotaskSleepForTests(fn: SleepFn | null): void {
  sleepImpl = fn ?? defaultSleep;
}

/**
 * Equal jitter: the wait grows exponentially, and half of each ceiling is
 * random so a burst of retries does not land on the same millisecond.
 * `retryIndex` 0 is the first retry.
 */
export function threadLimitDelayMs(retryIndex: number): number {
  const ceiling = Math.min(
    THREAD_LIMIT_MAX_DELAY_MS,
    THREAD_LIMIT_BASE_DELAY_MS * 2 ** retryIndex,
  );
  const jitter = Math.random() * (ceiling / 2);
  return Math.round(ceiling / 2 + jitter);
}

function errorDetail(text: string): string {
  let detail = text.slice(0, 1000);
  try {
    const parsed = JSON.parse(text);
    if (parsed?.errors && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      detail = parsed.errors.join('; ');
    }
  } catch {
    /* fall through with raw text */
  }
  return detail;
}

/**
 * Thread-limit 429s say "thread threshold" (or split it, as in "threshold of
 * N concurrent threads"). Hourly 429s say "API threshold" and do not mention
 * threads — that word is the discriminator. Matching "threshold" alone would
 * arm the 60s cooldown on a concurrency rejection.
 */
export function isThreadLimitMessage(detail: string): boolean {
  return /thread/i.test(detail) && /threshold/i.test(detail);
}

/**
 * POST /{Entity}/query and POST .../query/next are reads. Child collections
 * use the same suffix. Pagination passes an absolute nextPageUrl.
 */
export function isAutotaskQueryRead(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  let pathname: string;
  if (path.startsWith('http://') || path.startsWith('https://')) {
    try {
      pathname = new URL(path).pathname;
    } catch {
      return false;
    }
  } else {
    pathname = path.split('?')[0] ?? path;
  }
  return /\/query(?:\/next)?$/i.test(pathname);
}

/**
 * Create/update POST/PATCH/PUT are not idempotent. GET and DELETE are.
 * A query POST is a read even though the verb is POST.
 *
 * A thread-limit 429 is rejected before Autotask processes the request, so
 * the body was not applied and a retry would not double-create or
 * double-update. That is the only 429 for which a write retry is safe.
 * Writes are still not retried here — only idempotent calls are — so a
 * mis-read hourly 429 cannot duplicate a mutation. Callers re-issue writes.
 */
interface Impersonation {
  resourceId: number;
  /** 'explicit' = configured/header ID (strict); 'email' = acting-user lookup (best-effort). */
  source: 'explicit' | 'email';
}

/**
 * Autotask doesn't document a distinct error for "impersonation not allowed",
 * so classify conservatively:
 * - 'retry': 4xx (except 429) that is a 403 or mentions impersonation. The
 *   request was rejected, so re-sending it as the API user can't double-write.
 * - 'suppress': a 500 whose structured `{"errors":[...]}` body mentions
 *   impersonation. Autotask doesn't guarantee a 500 wasn't applied, so it is
 *   never retried; the caller only stops impersonating for that operation.
 * - false: anything else, including 502/503/504 and unstructured 500s.
 */
export function classifyImpersonationRejection(status: number, body: string): 'retry' | 'suppress' | false {
  if (status === 429 || status < 400) return false;
  if (status < 500) return status === 403 || /imperson/i.test(body.slice(0, 4000)) ? 'retry' : false;
  if (status !== 500) return false;
  try {
    const parsed = JSON.parse(body) as { errors?: unknown };
    if (!Array.isArray(parsed.errors)) return false;
    const errors = parsed.errors.filter((e): e is string => typeof e === 'string');
    // Autotask answers an impersonated write the resource may not make with a
    // structured 500 "The logged in Resource does not have the adequate
    // permissions to create this entity type." That is a permission check, so
    // nothing was written and re-sending as the API user is safe.
    if (errors.some((e) => /does not have the adequate permissions/i.test(e))) return 'retry';
    return errors.some((e) => /imperson/i.test(e)) ? 'suppress' : false;
  } catch {
    return false;
  }
}

export function isIdempotentAutotaskRequest(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || verb === 'DELETE') return true;
  return isAutotaskQueryRead(verb, path);
}

function threadLimitError(detail: string, retriesUsed: number): AutotaskRateLimitError {
  const retryNote =
    retriesUsed > 0
      ? `Retried ${retriesUsed} time(s) with backoff.`
      : 'Create/update calls are not retried automatically.';
  return new AutotaskRateLimitError(
    `Autotask concurrent thread threshold exceeded (HTTP 429). This call was rejected before Autotask processed it, so it was NOT applied. ${retryNote} ` +
      `Try again in 1 s. Do not fan out parallel calls; in-flight requests are already capped per tenant. Detail: ${detail}`,
    1,
  );
}

function assertNotCoolingDown(cooldownKey: string): void {
  const cooldown = rateLimitCooldowns.get(cooldownKey);
  if (cooldown === undefined) return;
  const now = Date.now();
  if (cooldown.gateUntil > now) {
    // The gate uses the capped deadline; the caller is told Autotask's own
    // (possibly longer) Retry-After.
    const remainingSeconds = Math.max(1, Math.ceil((Math.max(cooldown.retryAt, cooldown.gateUntil) - now) / 1000));
    throw new AutotaskRateLimitError(
      `Autotask API threshold exceeded (HTTP 429) — this tenant is in a ${remainingSeconds}s cooldown and this call was NOT sent upstream. ` +
        `Do NOT retry until the cooldown passes; retries cannot succeed and querying again immediately only delays recovery. ` +
        `Try again in ${remainingSeconds} s. Or ask the user to narrow the workload (smaller date ranges, specific IDs).`,
      remainingSeconds,
    );
  }
  rateLimitCooldowns.delete(cooldownKey);
}

function assertSafeRelativePath(path: string): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('Autotask rawRequest: path must be a non-empty string');
  }
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    /:\/\//.test(path) ||
    path.includes('..')
  ) {
    throw new Error('Autotask rawRequest: path must be a relative path beginning with "/" (no scheme, host, or traversal)');
  }
}

/**
 * Minimal HTTP client for the Autotask REST API.
 *
 * All public methods:
 * - use the zone-resolved base URL (cached per-username via resolveAutotaskApiUrl)
 * - send the standard ApiIntegrationcode/UserName/Secret auth headers
 * - apply a 60-second timeout via AbortSignal.timeout (REQUEST_TIMEOUT_MS)
 * - throw an Error on non-2xx with the API error array when available
 */
export class AutotaskHttpClient {
  private resolvedBaseUrl: string | null = null;

  constructor(
    private readonly username: string,
    private readonly secret: string,
    private readonly integrationCode: string,
    private readonly apiUrl: string | undefined,
    private readonly logger: Logger,
    private readonly impersonationResourceId?: number,
    /**
     * Verified email of the acting Conduit user (gateway mode, S2S-trusted).
     * When set and no explicit impersonationResourceId is configured, writes
     * impersonate the active Autotask resource with that exact email, if
     * exactly one exists. Reads never impersonate on this path.
     */
    private readonly actingUserEmail?: string
  ) {}

  /**
   * Which resource (if any) this request should impersonate.
   *
   * An explicit ID applies to every call (existing contract). An email-derived
   * ID applies only to writes: impersonation also narrows what queries can see
   * to the impersonated person's rights, and the goal here is attribution of
   * notes, time entries and other writes, not changing what reads return.
   */
  private async impersonationFor(method: string, path: string): Promise<Impersonation | undefined> {
    return (await this.impersonationLookup(method, path)).impersonation;
  }

  /**
   * impersonationFor, plus whether the acting-user lookup itself failed (and
   * the vendor HTTP status of that failure). Ordinary writes ignore the
   * failure and act as the API user; writes that require the caller's
   * identity report it instead.
   */
  private async impersonationLookup(
    method: string,
    path: string,
  ): Promise<{ impersonation?: Impersonation; lookupFailed?: boolean; lookupStatus?: number }> {
    if (this.impersonationResourceId !== undefined) {
      return { impersonation: { resourceId: this.impersonationResourceId, source: 'explicit' } };
    }
    if (!this.actingUserEmail) return {};
    const verb = method.toUpperCase();
    if (verb === 'GET' || verb === 'HEAD' || isAutotaskQueryRead(verb, path)) return {};
    if (isImpersonationRejected(this.username, this.actingUserEmail, impersonationOperation(verb, path))) {
      return {};
    }
    const lookup = await resolveResourceLookupByEmail(this, this.username, this.actingUserEmail, this.logger);
    if (lookup.outcome === 'error') {
      return { lookupFailed: true, ...(lookup.status !== undefined && { lookupStatus: lookup.status }) };
    }
    return lookup.resourceId === undefined
      ? {}
      : { impersonation: { resourceId: lookup.resourceId, source: 'email' } };
  }

  /**
   * Decide, without sending anything, who a write is attributed to:
   * 'explicit' when an explicit impersonation resource ID is configured (it
   * takes precedence over the acting-user email), 'acting-user' when the
   * acting-user email resolved to exactly one active resource, or 'api-user'
   * when no acting-user email is set.
   *
   * This verifies the acting user's identity, not ticket-edit permission.
   * Throws CallerEditPermissionError ('caller_identity_unverified') when an
   * acting-user email is set but did not resolve to one active resource, or
   * a previous impersonation rejection applies to this operation.
   */
  private callerIdentityForWrite(
    method: string,
    path: string,
    impersonation: Impersonation | undefined,
    ticketId?: number,
  ): { mode: 'explicit' | 'acting-user' | 'api-user'; resourceId?: number } {
    if (impersonation?.source === 'explicit') {
      return { mode: 'explicit', resourceId: impersonation.resourceId };
    }
    if (!this.actingUserEmail) return { mode: 'api-user' };
    if (!impersonation || isImpersonationRejected(this.username, this.actingUserEmail, impersonationOperation(method, path))) {
      throw new CallerEditPermissionError('caller_identity_unverified', 'The acting Autotask resource could not be verified for this write.', undefined, ticketId);
    }
    return { mode: 'acting-user', resourceId: impersonation.resourceId };
  }

  /**
   * Preflight who a write to method path would be attributed to, without
   * sending the write. See callerIdentityForWrite for the modes, the
   * explicit-ID precedence and API-user mode. This verifies identity, not
   * ticket-edit permission.
   *
   * Throws CallerEditPermissionError ('caller_identity_unverified') when the
   * acting-user email does not resolve to exactly one active resource, and
   * CallerIdentityLookupError (carrying the vendor HTTP status, when there
   * was one) when the Resources lookup itself fails.
   */
  async assertCallerIdentityForWrite(
    method: string,
    path: string,
  ): Promise<{ mode: 'explicit' | 'acting-user' | 'api-user'; resourceId?: number }> {
    const lookup = await this.impersonationLookup(method, path);
    if (lookup.lookupFailed && this.actingUserEmail && this.impersonationResourceId === undefined) {
      throw new CallerIdentityLookupError(lookup.lookupStatus);
    }
    return this.callerIdentityForWrite(method, path, lookup.impersonation);
  }

  private async baseUrl(signal?: AbortSignal): Promise<string> {
    if (this.resolvedBaseUrl) return this.resolvedBaseUrl;
    const url = await resolveAutotaskApiUrl(this.username, this.apiUrl, this.logger, fetch, { signal });
    // Normalize: strip trailing slashes and append /v1.0 root.
    this.resolvedBaseUrl = `${url.replace(/\/+$/, '')}/v1.0`;
    return this.resolvedBaseUrl;
  }

  private headers(impersonation?: Impersonation): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ApiIntegrationcode: this.integrationCode,
      UserName: this.username,
      Secret: this.secret,
    };
    // Impersonation is driven by this request header, NOT by the entity's
    // impersonatorCreatorResourceID field - that field is read-only and is
    // where Autotask *records* the impersonation, so setting it in a request
    // body is silently ignored. The impersonated resource must itself have
    // permission for the action, so an impersonated call is the intersection
    // of the API user's rights and the impersonated user's.
    if (impersonation !== undefined) {
      headers.ImpersonationResourceId = String(impersonation.resourceId);
    }
    return headers;
  }

  /**
   * Shared low-level request wrapper. `path` is either a leading-slash path
   * (resolved against the zone base URL) or an absolute URL (used by
   * pageDetails.nextPageUrl pagination).
   *
   * In-flight calls are capped per tenant (`AUTOTASK_MAX_INFLIGHT`, default
   * 3). The slot is held across a thread-limit retry so the retry itself
   * does not add another in-flight call. Zone and thread-limit retries go
   * through `send()` and do not acquire a second slot — re-entering
   * `request()` here would deadlock when every slot is already taken.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: any,
    isZoneRetry = false,
    signal?: AbortSignal,
    requireCallerIdentity = false,
  ): Promise<T> {
    const cooldownKey = this.username.toLowerCase();
    if (signal?.aborted) throw abortError(method, path);
    // Fail before taking a slot when this tenant is already in an hourly
    // cooldown, so a retry storm does not queue behind the in-flight cap.
    assertNotCoolingDown(cooldownKey);
    // Resolved before taking a slot: an email lookup is itself a request and
    // must not wait behind the slot this call would be holding.
    let impersonation: Impersonation | undefined;
    const ticketId = requireCallerIdentity && /^\/Tickets(?:\/|$)/i.test(path) ? body?.id : undefined;
    if (requireCallerIdentity) {
      const lookup = await this.impersonationLookup(method, path);
      if (lookup.lookupFailed && this.actingUserEmail && this.impersonationResourceId === undefined) {
        throw new CallerIdentityLookupError(lookup.lookupStatus);
      }
      impersonation = lookup.impersonation;
      this.callerIdentityForWrite(method, path, impersonation, ticketId);
    } else {
      impersonation = await this.impersonationFor(method, path);
    }
    const release = await acquireTenantSlot(cooldownKey, signal, () => abortError(method, path));
    try {
      // A sibling call may have armed the cooldown while we waited.
      assertNotCoolingDown(cooldownKey);
      // A sibling write may have rejected email-derived impersonation while
      // this call waited for a slot. Explicit IDs remain strict.
      if (requireCallerIdentity) {
        this.callerIdentityForWrite(method, path, impersonation, ticketId);
      } else if (
        impersonation?.source === 'email' && this.actingUserEmail &&
        isImpersonationRejected(this.username, this.actingUserEmail, impersonationOperation(method, path))
      ) {
        impersonation = undefined;
      }
      return await this.send<T>(method, path, body, { isZoneRetry, threadRetries: 0, impersonation, signal, requireCallerIdentity, ticketId });
    } finally {
      release();
    }
  }

  private async send<T>(
    method: string,
    path: string,
    body: any,
    opts: {
      isZoneRetry: boolean;
      threadRetries: number;
      impersonation?: Impersonation | undefined;
      signal?: AbortSignal | undefined;
      requireCallerIdentity?: boolean;
      ticketId?: number | undefined;
    },
  ): Promise<T> {
    const cooldownKey = this.username.toLowerCase();
    const url = path.startsWith('http') ? path : `${await this.baseUrl(opts.signal)}${path.startsWith('/') ? '' : '/'}${path}`;
    // An abort during zone resolution must not start the request.
    if (opts.signal?.aborted) throw abortError(method, path);

    this.logger.debug(`Autotask HTTP ${method} ${url}`);

    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers: this.headers(opts.impersonation),
        signal: opts.signal
          ? withTimeout(opts.signal, REQUEST_TIMEOUT_MS)
          : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      response = await fetch(url, init);
    } catch (err) {
      if (opts.signal?.aborted) throw abortError(method, path);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Autotask ${method} ${url} network error: ${msg}`, { cause: err });
    }

    if (response.status === 204) {
      return undefined as unknown as T;
    }

    const text = await response.text().catch(() => '');
    // An abort while reading the body leaves text '' — don't let that pass as
    // an empty success (it would cache empty field info).
    if (opts.signal?.aborted) throw abortError(method, path);

    if (!response.ok) {
      if (opts.requireCallerIdentity && opts.impersonation?.source === 'email') {
        const verdict = classifyImpersonationRejection(response.status, text);
        // A 4xx (or the structured "adequate permissions" 500) is a refusal:
        // nothing was written. A structured 500 that only mentions
        // impersonation may still have been applied, so it is reported as an
        // ordinary 500 (write state unknown), never as "not updated".
        if (verdict === 'retry') {
          throw new CallerEditPermissionError(
            'ticket_edit_denied', errorDetail(text), response.status, opts.ticketId,
          );
        }
        if (verdict === 'suppress') {
          const err = new Error(
            `Autotask ${method} ${path} failed: HTTP ${response.status}: ${errorDetail(text)} ` +
              '(the answer mentions impersonation; Autotask does not guarantee a 500 was not applied)'
          );
          (err as Error & { status?: number }).status = response.status;
          throw err;
        }
      }
      // A 401 against a relative (zone-resolved) path — as opposed to an
      // absolute pageDetails.nextPageUrl, which is already baked to a host
      // we can't safely rewrite — most often means our cached zone URL is
      // stale (e.g. a data-center migration moved this tenant to a new
      // zone after we cached the old one). Drop the cache and retry once
      // against a freshly-resolved zone before giving up.
      if (response.status === 401 && !opts.isZoneRetry && !path.startsWith('http')) {
        this.logger.debug(
          `Autotask ${method} ${path} returned 401 — invalidating cached zone for ${this.username} and retrying once`
        );
        this.resolvedBaseUrl = null;
        invalidateZoneUrlCache(this.username);
        return this.send<T>(method, path, body, { ...opts, isZoneRetry: true });
      }
      const detail = errorDetail(text);
      if (response.status === 429) {
        // Two different Autotask 429s share this status code.
        //
        // Thread / concurrency limit ("thread threshold"): Autotask rejected
        // the call before processing it, so the body was not applied. A retry
        // cannot double-apply a write — that is the only 429 for which a
        // write retry is safe. We still only retry idempotent calls (GET,
        // DELETE, and POST /{Entity}/query, which is a read). Create/update
        // POST/PATCH/PUT are not retried; the caller re-issues the mutation.
        // This branch must not arm the 60s hourly cooldown. Doing so turns a
        // millisecond concurrency rejection into a tenant-wide outage.
        //
        // Hourly request limit: keep the cooldown. Retrying into a tenant
        // that is over its hourly budget can extend the window.
        const threadLimited =
          isThreadLimitMessage(detail) || isThreadLimitMessage(text.slice(0, 2000));
        if (threadLimited) {
          if (
            isIdempotentAutotaskRequest(method, path) &&
            opts.threadRetries < THREAD_LIMIT_MAX_RETRIES
          ) {
            const delay = threadLimitDelayMs(opts.threadRetries);
            this.logger.debug(
              `Autotask ${method} ${path} hit the concurrent thread threshold — ` +
                `retry ${opts.threadRetries + 1}/${THREAD_LIMIT_MAX_RETRIES} in ${delay}ms (no tenant cooldown)`
            );
            if (opts.signal?.aborted) throw abortError(method, path);
            await sleepImpl(delay);
            if (opts.signal?.aborted) throw abortError(method, path);
            return this.send<T>(method, path, body, {
              ...opts,
              threadRetries: opts.threadRetries + 1,
              signal: opts.signal,
            });
          }
          throw threadLimitError(detail, opts.threadRetries);
        }

        const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
        // Arm the per-tenant cooldown gate so any further calls (including
        // LLM retry-spam and mapping-cache lookups) fail fast locally until
        // the window passes instead of piling onto the throttled tenant.
        const armedAt = Date.now();
        rateLimitCooldowns.set(cooldownKey, {
          gateUntil: armedAt + Math.min(retryAfter * 1000, MAX_COOLDOWN_MS),
          retryAt: armedAt + retryAfter * 1000,
        });
        // Single-line message that LLMs will read verbatim — instruct against
        // retry, surface the wait, point at the underlying issue. The structured
        // `retryAfterSeconds` field lets handlers do programmatic things too.
        throw new AutotaskRateLimitError(
          `Autotask API threshold exceeded (HTTP 429). Do NOT retry this call automatically — ` +
          `the next ${retryAfter}s will likely hit 429 again, and repeated retries can extend the ` +
          `cooldown. Ask the user to scope the query (e.g. narrow date range, filter by company/ticket ID) ` +
          `or wait before trying again. Try again in ${retryAfter} s. Detail: ${detail}`,
          retryAfter,
        );
      }
      // Impersonation is intent, not best-effort: if the header was sent and
      // Autotask rejected the request, silently retrying without it would
      // make the call succeed as the shared API user with nobody noticing
      // attribution had quietly stopped happening - worse than an error,
      // since it defeats the whole point of impersonation (an accurate PSA
      // audit trail) while looking like success. So this never retries or
      // swallows anything; it only appends an actionable hint pointing at
      // the most common cause, alongside Autotask's own unmodified error -
      // Autotask doesn't document a distinct status/body for "impersonation
      // not permitted" specifically, so this can't reliably tell that case
      // apart from any other failure on the same request.
      // Exception: impersonation derived from the acting user's email is
      // best-effort by design. Conduit sends that email for every user, and
      // many tenants never enable impersonation in their security levels, so
      // a rejection there must not keep failing writes.
      //   - 'retry': a 4xx rejection. The request was not applied, so it is
      //     re-sent once as the API user (today's behaviour).
      //   - 'suppress': a structured 500 that mentions impersonation. Autotask
      //     doesn't guarantee a 500 wasn't applied, so this call is NOT
      //     retried (no duplicate-write risk); it fails with a hint, and the
      //     operation is suppressed so the user's next attempt runs as the
      //     API user.
      // Either way only this tenant+user+operation is suppressed.
      if (opts.impersonation?.source === 'email' && this.actingUserEmail) {
        const verdict = classifyImpersonationRejection(response.status, text);
        if (verdict) {
          markImpersonationRejected(this.username, this.actingUserEmail, impersonationOperation(method, path));
          if (verdict === 'retry') {
            this.logger.debug(
              `Autotask ${method} ${path} rejected acting-user impersonation (HTTP ${response.status}); retrying as the API user`
            );
            return this.send<T>(method, path, body, { ...opts, impersonation: undefined });
          }
          this.logger.debug(
            `Autotask ${method} ${path} rejected acting-user impersonation (HTTP ${response.status}); not retrying a 500, suppressed for next attempt`
          );
          const err = new Error(
            `Autotask ${method} ${path} failed: HTTP ${response.status}: ${errorDetail(text)} ` +
              `(Autotask refused to record this as the acting user. Impersonation is now switched off for this action, ` +
              `so trying again will record it as the API user. Check first that it wasn't saved.)`
          );
          (err as Error & { status?: number }).status = response.status;
          throw err;
        }
      }
      const impersonationHint =
        opts.impersonation !== undefined
          ? ` (impersonating resource ${opts.impersonation.resourceId} - if this is a permissions error, verify that resource's Autotask security level has "Allow impersonation of resources with this security level" enabled, and that its security level permits this specific action)`
          : '';
      const httpError = new Error(
        `Autotask ${method} ${path} failed: HTTP ${response.status}: ${detail}${impersonationHint}`
      );
      // Attach the numeric status so callers can branch on it reliably instead
      // of substring-matching the message (the message embeds the response body,
      // which can coincidentally contain a status-like number).
      (httpError as Error & { status?: number }).status = response.status;
      throw httpError;
    }

    if (!text) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined as unknown as T;
    }
  }

  /**
   * Generic passthrough for any Autotask REST endpoint. The escape hatch is
   * tool-callable, so auth headers must only ever go to the zone-resolved
   * host — validation, method allowlist, and a final host assertion enforce
   * that independently.
   */
  async rawRequest<T = any>(
    method: string,
    path: string,
    body?: any,
    queryParams?: Record<string, string | number | boolean>
  ): Promise<T> {
    const upperMethod = method.toUpperCase();
    if (!(RAW_REQUEST_METHODS as readonly string[]).includes(upperMethod)) {
      throw new Error(`Autotask rawRequest: method must be one of ${RAW_REQUEST_METHODS.join(', ')}`);
    }
    assertSafeRelativePath(path);
    // Usage signal only: method + endpoint shape. IDs, query strings and
    // bodies are dropped so no customer data reaches the logs.
    this.logger.info(`Autotask raw request ${upperMethod} ${rawRequestPathShape(path)}`);

    let finalPath = path;
    if (queryParams && Object.keys(queryParams).length > 0) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(queryParams)) {
        if (v !== undefined && v !== null) params.append(k, String(v));
      }
      const qs = params.toString();
      if (qs) {
        finalPath = `${finalPath}${finalPath.includes('?') ? '&' : '?'}${qs}`;
      }
    }

    const base = await this.baseUrl();
    const absoluteUrl = `${base}${finalPath}`;
    if (new URL(absoluteUrl).host !== new URL(base).host) {
      throw new Error('Autotask rawRequest: refusing to send to non-zone host');
    }

    // Pass the relative path. An absolute URL makes request() skip the
    // stale-zone 401 retry (`!path.startsWith('http')`), so a cached zone
    // that started returning 401 would stick for the rest of the process.
    // The host check above already ran against the resolved zone.
    return this.request<T>(upperMethod, finalPath, body);
  }

  /**
   * GET /{Entity}/{id} — returns the entity, or null on 404.
   */
  /** Like get(), but reports a swallowed HTTP 404 as `status: 404`. */
  async getWithStatus<T>(entity: string, id: number): Promise<{ ticket: T | null; status?: number }> {
    try {
      const res = await this.request<{ item?: T } & T>('GET', `/${entity}/${id}`);
      return { ticket: ((res as any)?.item ?? (res as any)) || null };
    } catch (err) {
      // Numeric status only: a message that merely mentions "HTTP 404" (e.g.
      // in vendor detail) must keep its real status.
      if ((err as { status?: number })?.status === 404) return { ticket: null, status: 404 };
      throw err;
    }
  }

  async get<T>(entity: string, id: number): Promise<T | null> {
    try {
      const res = await this.request<{ item?: T } & T>('GET', `/${entity}/${id}`);
      // Autotask returns { item: {...} } but some legacy routes return the entity at top level.
      return ((res as any)?.item ?? (res as any)) || null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 404')) return null;
      throw err;
    }
  }

  /**
   * POST /{Entity}/query — handles pagination transparently via nextPageUrl.
   *
   * `opts.maxRecords` is the TOTAL CAP — the caller's "stop after this many
   * rows" budget across the whole pagination walk. The PER-PAGE size sent in
   * the request body (`MaxRecords`) is a separate concept: Autotask rejects
   * any value outside [1, AUTOTASK_MAX_PAGE_SIZE] with
   * HTTP 500 "maxCountOfRecordsToReturn must be between 1 and 500". The
   * per-page size is therefore clamped to `min(maxRecords, AUTOTASK_MAX_PAGE_SIZE)`
   * regardless of how large the caller's total cap is, and the walk keeps
   * following `pageDetails.nextPageUrl` until exhausted or `items.length`
   * reaches the total cap.
   *
   * Pass an empty filter array to request "all rows" — the caller is expected
   * to supply the Autotask-required `{op:'gte', field:'id', value:0}` sentinel
   * if they actually want to fetch everything.
   */
  async query<T>(
    entity: string,
    filter: QueryFilter[],
    opts: QueryOptions = {}
  ): Promise<T[]> {
    const totalCap = opts.maxRecords ?? AUTOTASK_MAX_PAGE_SIZE;
    const pageSize = Math.min(totalCap, AUTOTASK_MAX_PAGE_SIZE);
    const body: Record<string, any> = {
      filter,
      MaxRecords: pageSize,
    };
    if (opts.includeFields && opts.includeFields.length > 0) {
      body.IncludeFields = opts.includeFields;
    }

    const items: T[] = [];
    let resp = await this.request<QueryResponse<T>>('POST', `/${entity}/query`, body);
    if (resp?.items) items.push(...resp.items);

    while (
      resp?.pageDetails?.nextPageUrl &&
      items.length < totalCap
    ) {
      // Autotask's thread-safe pagination returns nextPageUrl as
      // `/{entity}/query/next?paging=...` and requires the SAME POST + filter
      // body as the initial query; a GET returns HTTP 405 ("does not support
      // http method 'GET'"), which silently truncates large result sets (e.g.
      // the company name cache never loads past the first page).
      resp = await this.request<QueryResponse<T>>('POST', resp.pageDetails.nextPageUrl, body);
      if (resp?.items) items.push(...resp.items);
    }

    return items.slice(0, totalCap);
  }

  /**
   * POST /{Entity} — returns the created itemId.
   */
  async create(entity: string, body: any): Promise<number> {
    const res = await this.request<{ itemId?: number; item?: { id?: number }; id?: number }>(
      'POST',
      `/${entity}`,
      body
    );
    const id = res?.itemId ?? res?.item?.id ?? res?.id;
    if (typeof id !== 'number') {
      throw new Error(`Autotask create ${entity}: response did not include an itemId`);
    }
    return id;
  }

  /**
   * PATCH /{Entity} with body `{id, ...fields}`. This is the Autotask update
   * pattern — there is NO PATCH /{Entity}/{id} route (the SDK's default
   * generates one and gets 405 Method Not Allowed for every update).
   *
   * Zone DE1 (Zone 18) is an exception: its IIS instance does not register the
   * collection-level PATCH route at all and returns an HTML 404 (issue #133).
   * When that happens we fall back to `PUT /{Entity}/{id}`, which Autotask
   * supports universally across zones. The fallback is gated strictly on a 404
   * status so genuine validation errors (400/422) still surface to the caller.
   *
   * PUT sets every writable field missing from the body to null, so the
   * fallback turns a partial update into one that clears the rest of the
   * record. Callers that only ever send partial updates pass
   * `{ putFallback: false }` to get the PATCH 404 instead.
   *
   * `id` is always the one passed in: an `id` inside `body` is overridden
   * rather than allowed to redirect the update to another record.
   */
  async update(
    entity: string,
    id: number,
    body: Record<string, any>,
    { putFallback = true, requireCallerIdentity = false }: { putFallback?: boolean; requireCallerIdentity?: boolean } = {}
  ): Promise<void> {
    try {
      await this.request<void>('PATCH', `/${entity}`, { ...body, id }, false, undefined, requireCallerIdentity);
    } catch (err) {
      if (putFallback && !(err instanceof CallerEditPermissionError) && (err as { status?: number })?.status === 404) {
        this.logger.debug(
          `Autotask PATCH /${entity} returned 404 (likely Zone DE1) — retrying as PUT /${entity}/${id}`
        );
        await this.request<void>('PUT', `/${entity}/${id}`, { ...body, id }, false, undefined, requireCallerIdentity);
        return;
      }
      throw err;
    }
  }

  /**
   * DELETE /{Entity}/{id}
   */
  async delete(entity: string, id: number): Promise<void> {
    await this.request<void>('DELETE', `/${entity}/${id}`);
  }

  /**
   * GET /{Entity}/entityInformation/fields — returns the raw { fields: [...] } shape.
   */
  async fieldInfo(entity: string, opts?: { signal?: AbortSignal }): Promise<{ fields: any[] }> {
    const res = await this.request<{ fields?: any[]; items?: any[] }>(
      'GET',
      `/${entity}/entityInformation/fields`,
      undefined,
      false,
      opts?.signal
    );
    return { fields: res?.fields || res?.items || [] };
  }

  /**
   * Picklist values for a specific field. Autotask typically embeds picklist
   * values inline inside the field info response, so we derive them from
   * fieldInfo() rather than hitting a separate endpoint (which does not exist
   * uniformly across entities).
   */
  async picklistValues(entity: string, fieldName: string): Promise<any[]> {
    const { fields } = await this.fieldInfo(entity);
    const match = fields.find((f: any) => f?.name === fieldName);
    return match?.picklistValues || [];
  }

  /**
   * GET /{ParentEntity}/{parentId}/{ChildEntity}/{childId}
   */
  async childGet<T>(
    parentEntity: string,
    parentId: number,
    childEntity: string,
    childId: number
  ): Promise<T | null> {
    try {
      const res = await this.request<{ item?: T } & T>(
        'GET',
        `/${parentEntity}/${parentId}/${childEntity}/${childId}`
      );
      return ((res as any)?.item ?? (res as any)) || null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 404')) return null;
      throw err;
    }
  }

  /**
   * POST /{ParentEntity}/{parentId}/{ChildEntity}/query — child collection query.
   * Falls back to GET (no /query suffix) if POST returns 404, since some child
   * entities (Notes, Attachments) don't support the /query endpoint.
   */
  async childQuery<T>(
    parentEntity: string,
    parentId: number,
    childEntity: string,
    filter: QueryFilter[],
    opts: QueryOptions = {}
  ): Promise<T[]> {
    // Per-page size sent to Autotask must respect AUTOTASK_MAX_PAGE_SIZE.
    // childQuery does not walk nextPageUrl, so the request gets at most a
    // single page; clamping is the only thing that matters here.
    const pageSize = Math.min(opts.maxRecords ?? AUTOTASK_MAX_PAGE_SIZE, AUTOTASK_MAX_PAGE_SIZE);
    const body: Record<string, any> = {
      filter,
      MaxRecords: pageSize,
    };
    if (opts.includeFields && opts.includeFields.length > 0) {
      body.IncludeFields = opts.includeFields;
    }
    try {
      const res = await this.request<QueryResponse<T>>(
        'POST',
        `/${parentEntity}/${parentId}/${childEntity}/query`,
        body
      );
      return res?.items || [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 404')) {
        // Fallback: GET /{Parent}/{id}/{Child} returns { items: [...] }
        const res = await this.request<QueryResponse<T>>(
          'GET',
          `/${parentEntity}/${parentId}/${childEntity}`
        );
        return res?.items || [];
      }
      throw err;
    }
  }

  /**
   * POST /{ParentEntity}/{parentId}/{ChildEntity} — create a child entity under a parent.
   */
  async childCreate(
    parentEntity: string,
    parentId: number,
    childEntity: string,
    body: any
  ): Promise<number> {
    const res = await this.request<{ itemId?: number; item?: { id?: number }; id?: number }>(
      'POST',
      `/${parentEntity}/${parentId}/${childEntity}`,
      body
    );
    const id = res?.itemId ?? res?.item?.id ?? res?.id;
    if (typeof id !== 'number') {
      throw new Error(
        `Autotask child create ${parentEntity}/${parentId}/${childEntity}: response did not include an itemId`
      );
    }
    return id;
  }

  /**
   * PATCH /{ParentEntity}/{parentId}/{ChildEntity} with `{id, ...fields}` — child update.
   */
  async childUpdate(
    parentEntity: string,
    parentId: number,
    childEntity: string,
    id: number,
    body: Record<string, any>
  ): Promise<void> {
    await this.request<void>(
      'PATCH',
      `/${parentEntity}/${parentId}/${childEntity}`,
      { id, ...body }
    );
  }

  /**
   * DELETE /{ParentEntity}/{parentId}/{ChildEntity}/{childId}
   */
  async childDelete(
    parentEntity: string,
    parentId: number,
    childEntity: string,
    childId: number
  ): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/${parentEntity}/${parentId}/${childEntity}/${childId}`
    );
  }
}
