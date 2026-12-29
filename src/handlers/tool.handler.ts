import { Server } from "@modelcontextprotocol/server";

// Autotask Tool Handler
// Handles MCP tool calls for Autotask operations (search, create, update)
import { AutotaskService } from '../services/autotask.service.js';
import { AutotaskRateLimitError, ZoneDE1RefusedError, type AutotaskRequestOptions } from '../services/autotask-http.js';
import { type FieldsLookup, FieldsUnavailable, PicklistCache, PicklistValue } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import { formatCompactResponse, detectEntityType, COMPACT_SEARCH_TOOLS } from '../utils/response.formatter.js';
import { MappingService } from '../utils/mapping.service.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from './tool.definitions.js';
import { buildTicketCard, fetchRecentTicketNotes, type RecentTicketNotes, type TicketCard } from './card.builder.js';
import { vendorStatus } from '../utils/vendor-error.js';
import { buildTicketSearchParams } from './intent-router.js';
import {
  buildReceipt, isRestoreValue, isSecretField, isZoneDE1, MAX_UNDO_STRING_LENGTH,
  RECEIPT_META_KEY, REVERTIBLE_TICKET_FIELDS, REVERT_TICKET_TOOL, safeErrorDetail, valuesEqual,
  type ChangeReceipt, type RestoreValue,
} from '../utils/receipt.js';

interface DispatchResult {
  result: any;
  message: string;
  /** Extra top-level fields for the JSON response (for example the created ticket). */
  extra?: Record<string, unknown>;
  receipt?: ChangeReceipt | undefined;
}

class RevertTicketError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) {
    super(message);
  }
}

function validRestoreFields(value: unknown): value is Record<string, RestoreValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([field, entry]) =>
      REVERTIBLE_TICKET_FIELDS.has(field) && isRestoreValue(entry) &&
      (typeof entry !== 'string' || entry.length <= MAX_UNDO_STRING_LENGTH)
    );
}

function ticketChangeWarnings(fields: string[]): string[] {
  const warnings: string[] = [];
  if (fields.includes('status')) warnings.push('status_change_may_notify');
  if (fields.includes('assignedResourceID')) warnings.push('assignment_change_may_notify');
  return warnings;
}

// Default concurrency for company/resource name enrichment. Autotask allows
// only a handful of concurrent API threads per integration, so enrichment is
// fanned out in small batches rather than all at once (see enhanceItems).
const DEFAULT_ENHANCE_CONCURRENCY = 3;

const PICKLIST_LOOKUP_TOOLS = new Set([
  'autotask_list_queues',
  'autotask_list_ticket_statuses',
  'autotask_list_ticket_priorities',
  'autotask_get_field_info',
]);

function resolveEnhanceConcurrency(raw: string | undefined): number {
  const parsed = parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_ENHANCE_CONCURRENCY;
}

// WYREAI-372: tool schemas mixed companyID/companyId/CompanyID across the
// fleet; schemas now advertise the single canonical `companyID` only, but
// existing callers on the old casings must keep working. Accept any of the
// three on input and normalize to `companyID` (mirrored back onto the other
// two keys so any handler code still reading the old names also sees the
// value) before the args object reaches a handler. Explicitly preserves
// `0` — WYRE Technology's own Autotask company id is 0, and a value check
// here (rather than a `||`/truthy merge) is exactly the class of bug
// WYREAI-373 is about.
// Upper bound on the optional company picklist-label lookup in
// autotask_get_company, so a stalled field-info request never holds back the
// already-fetched company record.
const COMPANY_LABEL_DEADLINE_MS = 5000;
// The read-back after autotask_create_ticket gets the same budget: the ticket
// already exists, so the response must not wait long enough to invite a retry.
const CREATED_TICKET_READBACK_DEADLINE_MS = 5000;

function normalizeCompanyIdAlias(args: Record<string, any>): Record<string, any> {
  const provided = [args.companyID, args.companyId, args.CompanyID].find(v => v !== undefined);
  if (provided === undefined) return args;
  return { ...args, companyID: provided, companyId: provided, CompanyID: provided };
}

// Fields accepted by autotask_create_ticket / autotask_update_ticket.
// Keep this list in sync with the tool definitions in tool.definitions.ts.
/**
 * Autotask's REST API returns only the plain-text version of a Rich Text
 * note, and creates no attachment record for images pasted into the note body
 * (#316). A note whose `description` is empty or whitespace-only may therefore
 * still carry inline images that only the Autotask UI can show. Flag those
 * notes so an agent doesn't read them as "no data". No extra API calls.
 */
export function flagInlineOnlyNotes<T extends { description?: unknown }>(notes: T[]): T[] {
  return notes.map(note => {
    const text = typeof note?.description === 'string' ? note.description : '';
    return text.trim() === '' ? { ...note, contentMayBeInlineOnly: true } : note;
  });
}

const TICKET_WRITABLE_FIELDS = [
  'companyID',
  'title',
  'description',
  'status',
  'priority',
  'assignedResourceID',
  'assignedResourceRoleID',
  'contactID',
  'queueID',
  'dueDateTime',
  'ticketCategory',
  'ticketType',
  'issueType',
  'subIssueType',
  'source',
  'billingCodeID',
  'serviceLevelAgreementID',
  'estimatedHours',
  'projectID',
  'ticketAdditionalContacts',
  'resolution',
  'userDefinedFields'
] as const;

// Fields accepted by autotask_update_opportunity, in Autotask's own casing.
// Keep this list in sync with the tool definition in tool.definitions.ts.
const OPPORTUNITY_WRITABLE_FIELDS = [
  'title',
  'description',
  'status',
  'stage',
  'probability',
  'projectedCloseDate',
  'ownerResourceID',
  'contactID',
  'opportunityCategoryID',
  'nextStep',
  'winReason',
  'winReasonDetail',
  'lossReason',
  'lossReasonDetail',
  'useQuoteTotals',
  'amount',
  'cost',
  'onetimeRevenue',
  'onetimeCost',
  'monthlyRevenue',
  'monthlyCost',
  'quarterlyRevenue',
  'quarterlyCost',
  'semiannualRevenue',
  'semiannualCost',
  'yearlyRevenue',
  'yearlyCost',
  'totalAmountMonths',
  'userDefinedFields'
] as const;

// Fields accepted by autotask_create_task / autotask_update_task, in
// Autotask's own casing. Keep in sync with tool.definitions.ts. Tool-only
// helpers (assignedResourceRoleName, taskId) never reach the Autotask body.
const TASK_WRITABLE_FIELDS = [
  'projectID',
  'title',
  'description',
  'status',
  'assignedResourceID',
  'assignedResourceRoleID',
  'billingCodeID',
  'phaseID',
  'estimatedHours',
  'taskType',
  'startDateTime',
  'endDateTime'
] as const;

function buildTaskPayload(args: Record<string, any>): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const field of TASK_WRITABLE_FIELDS) {
    if (args[field] !== undefined) {
      payload[field] = args[field];
    }
  }
  return payload;
}

/** A new ticket's due date may lag the clock by this much (the model's clock and ours differ). */
export const DUE_DATE_PAST_GRACE_MS = 5 * 60 * 1000;

/**
 * A new ticket must not be due in the past: Autotask accepts it and the ticket is overdue (SLA
 * missed) from the moment it is created. Seen live: a ticket created at 10 pm with "today
 * 5:00 pm". Unparseable values are left to Autotask, which reports them itself.
 */
export function assertDueDateNotPast(due: unknown, now: number = Date.now()): void {
  if (typeof due !== 'string' || !due.trim()) return;
  const t = Date.parse(due);
  if (Number.isNaN(t) || t >= now - DUE_DATE_PAST_GRACE_MS) return;
  throw new Error(
    `dueDateTime ${due} is in the past (it is now ${new Date(now).toISOString()}), so the new ticket would be overdue ` +
    'from the start. Nothing was created. Use a time after now: outside business hours the next business day, and for ' +
    'work already completed, the current time.'
  );
}

function buildTicketPayload(args: Record<string, any>): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const field of TICKET_WRITABLE_FIELDS) {
    if (args[field] !== undefined) {
      payload[field] = args[field];
    }
  }
  return payload;
}

/** What autotask_create_ticket read back about the ticket it created. */
export interface CreatedTicketSummary {
  id: number;
  ticketNumber?: string;
  title?: string;
  queueID?: number;
  queue?: string;
  statusID?: number;
  status?: string;
  /** Why the read-back failed or was cut short; the ticket was still created. */
  error?: string;
}

/** How the create read-back shows a queue whose picklist label was not read. */
export function queueIdFallback(queueID: number): string {
  return `queue ${queueID}`;
}

/**
 * The autotask_create_ticket success message. It is composed from the ticket
 * number (system-generated), the ID and the queue and status picklist labels.
 * The title is tenant free text (email-to-ticket, workflow rules), so it stays
 * in the structured `ticket` field and is never put into this sentence.
 * `defaultQueueUsed` says the server's default queue was applied because the
 * call had no queueID. A queue read back as a different one (a workflow rule
 * moved the ticket) is named as read, and is not called the default.
 */
export function createdTicketMessage(
  created: CreatedTicketSummary,
  opts: { defaultQueueUsed?: boolean; defaultQueueId?: number | undefined } = {}
): string {
  const { defaultQueueUsed = false, defaultQueueId } = opts;
  const defaultQueueNote = `the default queue${defaultQueueId !== undefined ? ` (queueID ${defaultQueueId})` : ''}`;
  const movedFromDefault = created.queueID !== undefined && defaultQueueId !== undefined &&
    created.queueID !== defaultQueueId;
  if (created.ticketNumber) {
    // A queue still shown by ID (the label lookup failed or timed out) is not a label.
    const queueLabelResolved = !!created.queue &&
      !(created.queueID !== undefined && created.queue === queueIdFallback(created.queueID));
    const where = defaultQueueUsed && !movedFromDefault
      ? (queueLabelResolved ? ` in ${created.queue} (default queue)` : ` in ${defaultQueueNote}`)
      : (created.queue ? ` in ${created.queue}` : '');
    return `Created ticket ${created.ticketNumber} (ID ${created.id})${where}` +
      `${created.status ? `, status ${created.status}` : ''}`;
  }
  const queueNote = movedFromDefault && created.queue ? created.queue : defaultQueueNote;
  return `Created ticket with ID ${created.id}${defaultQueueUsed ? ` in ${queueNote}` : ''}; ` +
    `the ticket number could not be read back${created.error ? ` (${created.error})` : ''}`;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    // Literal 'object' (not string): the v2 SDK's tools/list result type
    // requires the JSON Schema type discriminant as a literal.
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** MCP Apps (SEP-1865) metadata, e.g. `ui/resourceUri` linking a ui:// card. */
  _meta?: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  /**
   * SEP-1865: the full result payload (e.g. `{ message, data }` for
   * ticket-detail results), distinct from the short human-readable summary
   * in `content`. Callers needing the full data must read this field.
   */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** Strict ISO 8601 date-time: YYYY-MM-DDTHH:MM[:SS[.sss]] with optional Z or +/-HH:MM offset, and a real calendar date. */
function isIso8601DateTime(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,7})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (month! < 1 || month! > 12 || hour! > 23 || minute! > 59 || second > 59) return false;
  const leap = (year! % 4 === 0 && year! % 100 !== 0) || year! % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month! - 1]!;
  if (day! < 1 || day! > daysInMonth) return false;
  if (m[7] && m[7] !== 'Z') {
    const [oh, om] = m[7].slice(1).split(':').map(Number);
    if (oh! > 23 || om! > 59) return false;
  }
  return true;
}

export class AutotaskToolHandler {
  protected autotaskService: AutotaskService;
  protected logger: Logger;
  protected picklistCache: PicklistCache;
  protected mcpServer: Server | null = null;
  private mappingService: MappingService | null = null;
  private lazyLoading: boolean;
  private enhanceConcurrency: number;
  private defaultQueueId: number | undefined;

  constructor(
    autotaskService: AutotaskService,
    logger: Logger,
    lazyLoading = false,
    private readonly changeReceipts = false,
    options: { defaultQueueId?: number | undefined } = {}
  ) {
    this.autotaskService = autotaskService;
    this.logger = logger;
    this.lazyLoading = lazyLoading;
    this.defaultQueueId = options.defaultQueueId;
    this.enhanceConcurrency = resolveEnhanceConcurrency(process.env.AUTOTASK_ENHANCE_CONCURRENCY);
    // Shared across same-tenant handlers (see tenantPicklistStore), so gateway
    // mode's per-request handlers stop refetching field info on every call.
    this.picklistCache = new PicklistCache(
      logger,
      (entityType, opts) => this.autotaskService.getFieldInfo(entityType, opts),
      this.autotaskService.getPicklistStoreKey() ?? undefined
    );
  }

  private async getMappingService(): Promise<MappingService> {
    if (!this.mappingService) {
      // Per-toolHandler MappingService instance. In gateway mode this
      // toolHandler is created per-request (see McpServer.buildPerRequestHandlers),
      // so each instance is bound to its request's AutotaskService. The same
      // credential HMAC used by the picklist store lets matching requests
      // share warmed company/resource names and avoid repeating the full
      // company walk, which can exceed the gateway timeout on large tenants.
      this.mappingService = await MappingService.create(this.autotaskService, this.logger, {
        lazyLoading: this.lazyLoading,
        tenantKey: this.autotaskService.getPicklistStoreKey() ?? undefined,
      });
    }
    return this.mappingService;
  }

  /**
   * Enhance items by inlining company/resource names from IDs
   */
  private async enhanceItems(items: any[]): Promise<any[]> {
    try {
      const mappingService = await this.getMappingService();
      // Bound the fan-out: one item may trigger up to a few Autotask API
      // calls (company + resource names), and Autotask 429s past its
      // concurrent-thread limit. mapWithConcurrency keeps us under it so
      // every row's names resolve instead of most of them being dropped.
      const enhanced = await mapWithConcurrency(
        items,
        this.enhanceConcurrency,
        async (item) => {
          const result = { ...item };
          if (item.companyID != null && typeof item.companyID === 'number') {
            try {
              const name = await mappingService.getCompanyName(item.companyID);
              if (name) result.company = name;
            } catch { /* skip */ }
          }
          if (item.assignedResourceID != null && typeof item.assignedResourceID === 'number') {
            try {
              const name = await mappingService.getResourceName(item.assignedResourceID);
              if (name) result.assignedTo = name;
            } catch { /* skip */ }
          }
          if (item.projectLeadResourceID != null && typeof item.projectLeadResourceID === 'number') {
            try {
              const name = await mappingService.getResourceName(item.projectLeadResourceID);
              if (name) result.lead = name;
            } catch { /* skip */ }
          }
          return result;
        }
      );
      return enhanced
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
        .map(r => r.value);
    } catch (error) {
      this.logger.debug('Enhancement failed, returning original items:', error);
      return items;
    }
  }

  /**
   * Best-effort picklist labels for a Companies record. Uses the cached field
   * info directly (not getPicklistValues) so inactive values still label an
   * existing record. Never throws and never waits longer than
   * COMPANY_LABEL_DEADLINE_MS: on failure or timeout the caller gets no labels
   * and still returns the raw record.
   */
  private async resolveCompanyPicklistLabels(company: Record<string, any>): Promise<Record<string, string>> {
    const labels: Record<string, string> = {};
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    try {
      const lookup = this.picklistCache.getFields('Companies', { signal: controller.signal });
      lookup.catch(() => undefined); // the abort rejection after the deadline must not go unhandled
      const fields = await Promise.race([
        lookup,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            // Cancel the HTTP request so it frees its tenant concurrency slot.
            controller.abort();
            resolve(null);
          }, COMPANY_LABEL_DEADLINE_MS);
          timer.unref?.();
        }),
      ]);
      if (fields === null) {
        this.logger.debug(`Company picklist label lookup exceeded ${COMPANY_LABEL_DEADLINE_MS}ms; returning the record without labels`);
        return labels;
      }
      if (!fields || fields.length === 0) {
        // A failure rejects (handled below), so this is Autotask answering
        // with no fields. Don't keep that for the cache TTL; the next call retries.
        this.picklistCache.clearCache('Companies');
        return labels;
      }
      for (const field of fields) {
        if (!field?.isPickList || !field.name) continue;
        const value = company[field.name];
        if (value === undefined || value === null) continue;
        const match = field.picklistValues?.find(v => String(v.value) === String(value));
        if (match?.label) labels[field.name] = match.label;
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      const detail = error instanceof Error ? error.message : String(error);
      // Best-effort enrichment: warn (with HTTP status when known) and still
      // return the raw record; never surface this as an isError result.
      this.logger.warn(
        `Company picklist label lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}: ${detail}`
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    return labels;
  }

  /**
   * Best-effort lookup of a ticket's linked configuration item, reduced to the
   * fields that identify it. Returns null (never throws) on any failure.
   */
  private async resolveLinkedConfigurationItem(id: number): Promise<Record<string, unknown> | null> {
    try {
      const ci = await this.autotaskService.getConfigurationItem(id);
      if (!ci) return null;
      const linked: Record<string, unknown> = { id };
      for (const field of LINKED_CI_FIELDS) {
        if (ci[field] !== undefined && ci[field] !== null && ci[field] !== '') linked[field] = ci[field];
      }
      return linked;
    } catch (error) {
      // Nonfatal: the ticket still returns, with the CI shown by ID only.
      const status = vendorStatus(error);
      this.logger.warn(
        `Linked configuration item ${id} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket with the CI ID only`,
      );
      return null;
    }
  }

  /**
   * Read a just-created ticket back for a human-readable result: number,
   * title, queue and status (labels from the picklist cache, falling back to
   * the IDs). Never throws, and never waits longer than
   * CREATED_TICKET_READBACK_DEADLINE_MS: the ticket already exists, so a slow
   * read-back must not hold the success response long enough for a client to
   * time out and retry the create. On failure it returns the ID and a short
   * reason. On timeout it returns what was read so far: after the ticket GET,
   * that is the number and title with the queue and status shown by ID.
   */
  private async describeCreatedTicket(id: number): Promise<CreatedTicketSummary> {
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    const partial: CreatedTicketSummary = { id };
    try {
      const work = this.readBackCreatedTicket(id, controller.signal, partial);
      const result = await Promise.race([
        work,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            // Cancel the in-flight requests so they free their tenant concurrency slots.
            controller.abort();
            resolve(null);
          }, CREATED_TICKET_READBACK_DEADLINE_MS);
          timer.unref?.();
        }),
      ]);
      if (result === null) {
        // A snapshot: the aborted read-back must not change what is returned.
        const snapshot: CreatedTicketSummary = { ...partial };
        if (snapshot.ticketNumber) {
          this.logger.warn(
            `Created ticket ${id}: picklist labels not read within ${CREATED_TICKET_READBACK_DEADLINE_MS}ms; returning the queue and status by ID`
          );
          snapshot.error = 'labels timed out';
        } else {
          this.logger.warn(
            `Created ticket ${id} could not be read back within ${CREATED_TICKET_READBACK_DEADLINE_MS}ms; returning the ID only`
          );
          snapshot.error = 'timed out';
        }
        return snapshot;
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The read-back itself; never throws. `signal` cancels every request it
   * makes. Fields are written into `out` as they are read, so a deadline can
   * return the partial result.
   */
  private async readBackCreatedTicket(
    id: number,
    signal: AbortSignal,
    out: CreatedTicketSummary
  ): Promise<CreatedTicketSummary> {
    let ticket: Record<string, unknown> | null;
    try {
      ticket = (await this.autotaskService.getTicket(id, false, { signal })) as Record<string, unknown> | null;
    } catch (error) {
      if (signal.aborted) return out; // the deadline already answered
      const status = vendorStatus(error);
      this.logger.warn(`Created ticket ${id} could not be read back${status !== undefined ? ` (HTTP ${status})` : ''}`);
      out.error = status !== undefined ? `HTTP ${status}` : 'read-back failed';
      return out;
    }
    if (!ticket) {
      out.error = 'not found on read-back';
      return out;
    }
    if (typeof ticket.ticketNumber === 'string' && ticket.ticketNumber) out.ticketNumber = ticket.ticketNumber;
    if (typeof ticket.title === 'string' && ticket.title) out.title = ticket.title;
    // IDs first, shown as IDs until the labels are read.
    const queueID = typeof ticket.queueID === 'number' ? ticket.queueID : undefined;
    const statusID = typeof ticket.status === 'number' ? ticket.status : undefined;
    if (queueID !== undefined) {
      out.queueID = queueID;
      out.queue = queueIdFallback(queueID);
    }
    if (statusID !== undefined) {
      out.statusID = statusID;
      out.status = `#${statusID}`;
    }
    if (queueID === undefined && statusID === undefined) return out;
    // One cancellable field-info lookup labels both queue and status. Inactive
    // values are included so an existing ticket still gets its label.
    let lookup: FieldsLookup;
    try {
      lookup = await this.picklistCache.lookupFields('Tickets', { signal });
    } catch (error) {
      // Only an abort rejects; describeCreatedTicket reports the deadline.
      if (signal.aborted) return out;
      const status = vendorStatus(error);
      this.logger.warn(`Created ticket ${id}: picklist labels could not be read${status !== undefined ? ` (HTTP ${status})` : ''}`);
      out.error = status !== undefined ? `labels: HTTP ${status}` : 'labels could not be read';
      return out;
    }
    const { fields, unavailable } = lookup;
    const failedStatus = unavailable?.status;
    if (fields.length === 0) {
      // The lookup failed with nothing saved, or was HTTP 200 with an empty or
      // malformed body. Labels stay as the IDs.
      this.logger.warn(`Created ticket ${id}: picklist labels could not be read${failedStatus !== undefined ? ` (HTTP ${failedStatus})` : ''}`);
      out.error = failedStatus !== undefined ? `labels: HTTP ${failedStatus}` : 'labels could not be read';
      return out;
    }
    if (unavailable) {
      // The saved copy expired and could not be refreshed. Its labels are still
      // used, but the caller is told they may be out of date.
      this.logger.warn(`Created ticket ${id}: picklist labels could not be refreshed${failedStatus !== undefined ? ` (HTTP ${failedStatus})` : ''}; using the saved copy`);
      out.error = `labels may be out of date${failedStatus !== undefined ? `: HTTP ${failedStatus}` : ''}`;
    }
    // The label comes from the vendor unchecked. Only text is used: anything else
    // could fail when the message is built, after the ticket was created.
    const label = (fieldName: string, value: number): string | undefined => {
      const found: unknown = fields
        .find(f => f.name === fieldName)
        ?.picklistValues?.find(v => String(v.value) === String(value))?.label;
      return typeof found === 'string' ? found : undefined;
    };
    const queueLabel = queueID !== undefined ? label('queueID', queueID) : undefined;
    if (queueLabel) out.queue = queueLabel;
    const statusLabel = statusID !== undefined ? label('status', statusID) : undefined;
    if (statusLabel) out.status = statusLabel;
    return out;
  }

  /**
   * Best-effort lookup of a ticket's contact, reduced to name/email/phone.
   * Returns null (never throws) on any failure.
   */
  private async resolveTicketContact(id: number): Promise<Record<string, unknown> | null> {
    try {
      const c = await this.autotaskService.getContact(id);
      if (!c) return null;
      const contact: Record<string, unknown> = { id };
      const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
      if (name) contact.name = name;
      if (c.emailAddress) contact.emailAddress = c.emailAddress;
      if (c.phone) contact.phone = c.phone;
      return contact;
    } catch (error) {
      const status = vendorStatus(error);
      this.logger.warn(
        `Ticket contact ${id} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket with the contact ID only`,
      );
      return null;
    }
  }

  /**
   * A Tickets picklist as { id, name, isActive }, for the list_* tools. A
   * failed load with nothing cached is an error carrying the vendor status; a
   * stale copy after a failed refresh is returned with a note saying so.
   */
  private async listTicketPicklist(fieldName: string, label: string): Promise<{ result: unknown; message: string }> {
    const { values, unavailable } = await this.picklistCache.lookupPicklistValues('Tickets', fieldName);
    const httpStatus = unavailable?.status !== undefined ? ` (HTTP ${unavailable.status})` : '';
    if (unavailable && values.length === 0) {
      throw fieldsUnavailableError(`Could not load ${label} from Autotask${httpStatus}.`, unavailable);
    }
    const staleNote = unavailable ? ` (cached copy: refreshing from Autotask failed${httpStatus})` : '';
    return {
      result: values.map(v => ({ id: v.value, name: v.label, isActive: v.isActive })),
      message: `Found ${values.length} ${label}${staleNote}`,
    };
  }

  /**
   * Set the MCP server reference for elicitation support
   */
  setServer(server: Server): void {
    this.mcpServer = server;
  }

  /**
   * Elicit user input for a selection from picklist values.
   * Falls back to returning null if elicitation is not supported by the client.
   */
  protected async elicitSelection(
    message: string,
    fieldName: string,
    options: PicklistValue[]
  ): Promise<string | null> {
    if (!this.mcpServer) return null;

    try {
      const result = await this.mcpServer.elicitInput({
        message,
        requestedSchema: {
          type: 'object' as const,
          properties: {
            [fieldName]: {
              type: 'string' as const,
              title: fieldName,
              description: `Select a ${fieldName}`,
              enum: options.map(o => o.value),
              enumNames: options.map(o => o.label),
            }
          },
          required: [fieldName],
        }
      });

      if (result.action === 'accept' && result.content) {
        return result.content[fieldName] as string;
      }
      return null;
    } catch (error) {
      // Client likely doesn't support elicitation — not an error
      this.logger.debug(`Elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a date range filter when no filters are provided for ticket search.
   * Returns date filter params or null if elicitation is not available/dismissed.
   * Times out after 5 seconds to avoid blocking in non-interactive environments.
   */
  protected async elicitDateRange(): Promise<Record<string, string> | null> {
    if (!this.mcpServer) return null;

    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('elicitation timeout')), 5000)
      );
      const result = await Promise.race([this.mcpServer.elicitInput({
        message: 'No filters specified. What date range would you like to search?',
        requestedSchema: {
          type: 'object' as const,
          properties: {
            dateRange: {
              type: 'string' as const,
              title: 'Date Range',
              description: 'How far back to search',
              enum: ['today', 'past_week', 'past_month', 'past_quarter', 'all'],
              enumNames: ['Today', 'Past Week', 'Past Month', 'Past Quarter', 'All Time'],
            }
          },
          required: ['dateRange'],
        }
      }), timeoutPromise]);

      if (result.action === 'accept' && result.content) {
        const range = result.content.dateRange as string;
        const now = new Date();
        let createdAfter: string | undefined;

        switch (range) {
          case 'today':
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_week':
            now.setDate(now.getDate() - 7);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_month':
            now.setMonth(now.getMonth() - 1);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_quarter':
            now.setMonth(now.getMonth() - 3);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'all':
          default:
            return null; // No date filter
        }

        if (createdAfter) {
          return { createdAfter };
        }
      }
      return null;
    } catch (error) {
      this.logger.debug(`Date range elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a company name and resolve it to a companyId.
   * Returns the selected companyId or null if elicitation is unavailable/dismissed.
   */
  protected async elicitCompanyId(): Promise<number | null> {
    if (!this.mcpServer) return null;

    try {
      // First, ask for the company name
      const nameResult = await this.mcpServer.elicitInput({
        message: 'No company specified. What company is this quote for?',
        requestedSchema: {
          type: 'object' as const,
          properties: {
            companyName: {
              type: 'string' as const,
              title: 'Company Name',
              description: 'Enter the company name to search for',
            }
          },
          required: ['companyName'],
        }
      });

      if (nameResult.action !== 'accept' || !nameResult.content?.companyName) {
        return null;
      }

      const searchTerm = nameResult.content.companyName as string;
      const companies = await this.autotaskService.searchCompanies({ searchTerm });

      if (companies.length === 0) {
        this.logger.debug(`No companies found matching "${searchTerm}"`);
        return null;
      }

      // WYREAI-373: a truthy check here would treat WYRE Technology's own
      // company id (0) as "no unique match found" and fall through to the
      // multi-result picker even though there's exactly one match.
      if (companies.length === 1 && companies[0].id != null) {
        return companies[0].id;
      }

      // Multiple results — let user pick
      const options: PicklistValue[] = companies
        .filter(c => c.id != null)
        .map(c => ({
          value: String(c.id),
          label: c.companyName || `Company #${c.id}`,
        }));

      const selected = await this.elicitSelection(
        `Found ${companies.length} companies matching "${searchTerm}". Which one?`,
        'companyId',
        options
      );

      return selected ? Number(selected) : null;
    } catch (error) {
      this.logger.debug(`Company elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a service or product selection when creating a quote item without explicit IDs.
   * Searches both services and products by name, presents a combined list.
   * Returns { serviceID, productID } or null.
   */
  protected async elicitItemSelection(
    name: string
  ): Promise<{ serviceID?: number; productID?: number } | null> {
    if (!this.mcpServer) return null;

    try {
      const [services, products] = await Promise.all([
        this.autotaskService.searchServices({ searchTerm: name, isActive: true }),
        this.autotaskService.searchProducts({ searchTerm: name, isActive: true }),
      ]);

      const options: PicklistValue[] = [];

      for (const svc of services) {
        if (svc.id == null) continue;
        const price = svc.unitPrice != null ? ` ($${svc.unitPrice.toFixed(2)})` : '';
        options.push({
          value: `service:${svc.id}`,
          label: `Service: ${svc.name || `#${svc.id}`}${price}`,
        });
      }

      for (const prod of products) {
        if (prod.id == null) continue;
        const price = prod.unitPrice != null ? ` ($${prod.unitPrice.toFixed(2)})` : '';
        options.push({
          value: `product:${prod.id}`,
          label: `Product: ${prod.name || `#${prod.id}`}${price}`,
        });
      }

      if (options.length === 0) return null;

      const selected = await this.elicitSelection(
        `Found ${options.length} services/products matching "${name}". Which one should be used for this quote item?`,
        'itemSelection',
        options
      );

      if (!selected) return null;

      const [type, idStr] = selected.split(':');
      const id = Number(idStr);
      if (type === 'service') return { serviceID: id };
      if (type === 'product') return { productID: id };
      return null;
    } catch (error) {
      this.logger.debug(`Item elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Route a natural-language intent to the best matching tool with pre-filled parameters.
   */
  private async routeIntent(rawIntent: string): Promise<{
    suggestedTool: string;
    suggestedParams: Record<string, any>;
    description: string;
    requiredParams: string[];
  }> {
    // Extract quoted strings from original (preserves case) before lowercasing
    const quotedStrings = rawIntent.match(/["']([^"']+)["']/g)?.map(s => s.slice(1, -1)) || [];
    const intent = rawIntent.toLowerCase();

    // Extract potential IDs from the intent
    const numbers = intent.match(/\b\d+\b/g)?.map(Number) || [];

    // Extract hours pattern (e.g., "2 hours", "1.5 hrs")
    const hoursMatch = intent.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)/i);
    const hours = hoursMatch ? parseFloat(hoursMatch[1]) : undefined;

    // Decision tree based on keyword matching
    // Time tracking (check BEFORE tickets — "log hours on ticket" should route here, not to tickets)
    if (/\b(?:hours?|hrs?)\b/.test(intent) && /\b(?:log|enter|add|record|track|create)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (hours) params.hoursWorked = hours;
      // Look for ticket ID pattern
      const ticketIdMatch = intent.match(/ticket\s*#?\s*(\d+)/i) || intent.match(/on\s+(\d+)/);
      if (ticketIdMatch) params.ticketID = parseInt(ticketIdMatch[1]);
      else if (numbers[0] && !hours) params.ticketID = numbers[0];
      else if (numbers.length > 1) params.ticketID = numbers.find(n => n > 100) || numbers[1]; // larger numbers are likely ticket IDs
      return {
        suggestedTool: 'autotask_create_time_entry',
        suggestedParams: params,
        description: 'Log a time entry',
        requiredParams: [...(!params.ticketID ? ['ticketID'] : []), ...(!params.hoursWorked ? ['hoursWorked'] : [])],
      };
    }

    // Ticket operations
    if (/\b(?:tickets?|issues?|requests?)\b/.test(intent)) {
      if (/\b(?:create|open|new|submit)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0] !== undefined) params.companyID = numbers[0];
        if (quotedStrings[0]) params.title = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_ticket',
          suggestedParams: params,
          description: 'Create a new service ticket',
          // WYREAI-373: params.companyID === undefined, not a truthy check
          // — WYRE Technology's own company id (0) is a valid provided value.
          requiredParams: [...(params.companyID === undefined ? ['companyID'] : []), ...(!params.title ? ['title'] : [])],
        };
      }
      if (/\b(?:update|change|modify|edit|assign|reassign|close)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.ticketId = numbers[0];
        return {
          suggestedTool: 'autotask_update_ticket',
          suggestedParams: params,
          description: 'Update an existing ticket',
          requiredParams: !params.ticketId ? ['ticketId'] : [],
        };
      }
      if (/\b(?:details?|info|view|show|get)\b/.test(intent) && numbers[0]) {
        return {
          suggestedTool: 'autotask_get_ticket_details',
          suggestedParams: { ticketID: numbers[0], fullDetails: true },
          description: 'Get full ticket details by ID',
          requiredParams: [],
        };
      }
      if (/\b(?:notes?|comments?)\b/.test(intent)) {
        if (/\b(?:add|create|post)\b/.test(intent)) {
          const params: Record<string, any> = {};
          if (numbers[0]) params.ticketId = numbers[0];
          return {
            suggestedTool: 'autotask_create_ticket_note',
            suggestedParams: params,
            description: 'Add a note to a ticket',
            requiredParams: [...(!params.ticketId ? ['ticketId'] : []), 'title', 'description'],
          };
        }
        const params: Record<string, any> = {};
        if (numbers[0]) params.ticketId = numbers[0];
        return {
          suggestedTool: 'autotask_search_ticket_notes',
          suggestedParams: params,
          description: 'List notes on a ticket',
          requiredParams: !params.ticketId ? ['ticketId'] : [],
        };
      }
      // Default: search tickets. searchTerm is a ticket-number prefix only —
      // company names resolve to companyID (WYREAI-368).
      const ticketSearch = await buildTicketSearchParams(
        rawIntent,
        (searchTerm) => this.autotaskService.searchCompanies({ searchTerm })
      );
      return {
        suggestedTool: 'autotask_search_tickets',
        suggestedParams: ticketSearch.suggestedParams,
        description: 'Search for tickets',
        requiredParams: ticketSearch.requiredParams,
      };
    }

    // Quote operations (check before company — "quote for client" should match quote, not company)
    if (/\b(?:quotes?|proposals?|estimates?)\b/.test(intent)) {
      if (/\b(?:item|line|add.*to)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.quoteId = numbers[0];
        return {
          suggestedTool: 'autotask_create_quote_item',
          suggestedParams: params,
          description: 'Add a line item to a quote',
          requiredParams: [...(!params.quoteId ? ['quoteId'] : []), 'name', 'quantity', 'unitPrice'],
        };
      }
      if (/\b(?:create|new|build)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (quotedStrings[0]) params.name = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_quote',
          suggestedParams: params,
          description: 'Create a new quote',
          requiredParams: [...(!params.name ? ['name'] : []), 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (numbers[0]) params.quoteId = numbers[0];
      return {
        suggestedTool: numbers[0] ? 'autotask_get_quote' : 'autotask_search_quotes',
        suggestedParams: params,
        description: numbers[0] ? 'Get quote details' : 'Search for quotes',
        requiredParams: [],
      };
    }

    // Company operations
    if (/\b(?:company|companies|organization|client|account)\b/.test(intent)) {
      if (/\b(?:create|new|add)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (quotedStrings[0]) params.companyName = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_company',
          suggestedParams: params,
          description: 'Create a new company',
          requiredParams: !params.companyName ? ['companyName'] : [],
        };
      }
      if (/\b(?:update|edit|modify)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.id = numbers[0];
        return {
          suggestedTool: 'autotask_update_company',
          suggestedParams: params,
          description: 'Update company details',
          requiredParams: !params.id ? ['id'] : [],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_companies',
        suggestedParams: params,
        description: 'Search for companies',
        requiredParams: [],
      };
    }

    // Contact operations
    if (/\b(?:contacts?|person|people)\b/.test(intent)) {
      if (/\b(?:create|new|add)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_contact',
          suggestedParams: {},
          description: 'Create a new contact',
          requiredParams: ['firstName', 'lastName', 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_contacts',
        suggestedParams: params,
        description: 'Search for contacts',
        requiredParams: [],
      };
    }

    // Project operations
    if (/\b(?:projects?)\b/.test(intent)) {
      if (/\b(?:create|new)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_project',
          suggestedParams: {},
          description: 'Create a new project',
          requiredParams: ['projectName', 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_projects',
        suggestedParams: params,
        description: 'Search for projects',
        requiredParams: [],
      };
    }

    // Resource operations
    if (/\b(?:resource|technician|tech|engineer|staff)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_resources',
        suggestedParams: params,
        description: 'Search for resources/technicians',
        requiredParams: [],
      };
    }

    // Expense operations
    if (/\b(?:expense|receipt)\b/.test(intent)) {
      if (/\b(?:create|new|submit)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_expense_report',
          suggestedParams: {},
          description: 'Create an expense report',
          requiredParams: ['name', 'submitterId', 'weekEndingDate'],
        };
      }
      return {
        suggestedTool: 'autotask_search_expense_reports',
        suggestedParams: {},
        description: 'Search expense reports',
        requiredParams: [],
      };
    }

    // Configuration items / assets
    if (/\b(?:config|asset|device|hardware|ci)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_configuration_items',
        suggestedParams: params,
        description: 'Search configuration items/assets',
        requiredParams: [],
      };
    }

    // Product/service catalog
    if (/\b(?:product|service|bundle|catalog)\b/.test(intent)) {
      if (/\b(?:bundle)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_search_service_bundles',
          suggestedParams: {},
          description: 'Search service bundles',
          requiredParams: [],
        };
      }
      if (/\b(?:service)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_search_services',
          suggestedParams: {},
          description: 'Search services',
          requiredParams: [],
        };
      }
      return {
        suggestedTool: 'autotask_search_products',
        suggestedParams: {},
        description: 'Search products',
        requiredParams: [],
      };
    }

    // Charge operations
    if (/\b(?:charges?|material|cost)\b/.test(intent) && /\b(?:ticket|bill)\b/.test(intent)) {
      if (/\b(?:create|add|new)\b/.test(intent)) {
        const params: Record<string, any> = {};
        const ticketMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
        if (ticketMatch) params.ticketID = parseInt(ticketMatch[1]);
        else if (numbers[0]) params.ticketID = numbers[0];
        return {
          suggestedTool: 'autotask_create_ticket_charge',
          suggestedParams: params,
          description: 'Create a ticket charge',
          requiredParams: [...(!params.ticketID ? ['ticketID'] : []), 'name', 'chargeType'],
        };
      }
      if (/\b(?:delete|remove)\b/.test(intent) && numbers[0]) {
        const deleteParams: Record<string, any> = { chargeId: numbers[0] };
        const ticketDeleteMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
        if (ticketDeleteMatch) deleteParams.ticketId = parseInt(ticketDeleteMatch[1]);
        else if (numbers[1]) deleteParams.ticketId = numbers[1];
        return {
          suggestedTool: 'autotask_delete_ticket_charge',
          suggestedParams: deleteParams,
          description: 'Delete a ticket charge',
          requiredParams: [...(!deleteParams.ticketId ? ['ticketId'] : [])],
        };
      }
      const params: Record<string, any> = {};
      const ticketMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
      if (ticketMatch) params.ticketId = parseInt(ticketMatch[1]);
      else if (numbers[0]) params.ticketId = numbers[0];
      return {
        suggestedTool: 'autotask_search_ticket_charges',
        suggestedParams: params,
        description: 'Search ticket charges',
        requiredParams: [],
      };
    }

    // Contract operations
    if (/\b(?:contract|agreement)s?\b/.test(intent) && /expir|renew|laps/.test(intent)) {
      return {
        suggestedTool: 'autotask_list_expiring_contracts',
        suggestedParams: {},
        description: 'List contracts expiring soon (or already expired)',
        requiredParams: [],
      };
    }
    if (/\b(?:contract|agreement)s?\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_search_contracts',
        suggestedParams: {},
        description: 'Search contracts',
        requiredParams: [],
      };
    }

    // Invoice operations
    if (/\b(?:invoice|bill|billing)\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_search_invoices',
        suggestedParams: {},
        description: 'Search invoices',
        requiredParams: [],
      };
    }

    // Field info / picklist
    if (/\b(?:field|picklist|dropdown|options)\b/.test(intent)) {
      const entityMatch = intent.match(/(?:for|on|of)\s+(\w+)/i);
      return {
        suggestedTool: 'autotask_get_field_info',
        suggestedParams: entityMatch ? { entityType: entityMatch[1] } : {},
        description: 'Get field definitions and picklist values',
        requiredParams: entityMatch ? [] : ['entityType'],
      };
    }

    // Queue / status / priority lookups
    if (/\b(?:queue|status|statuses|priorit)\b/.test(intent)) {
      if (/\bqueue\b/.test(intent)) return { suggestedTool: 'autotask_list_queues', suggestedParams: {}, description: 'List ticket queues', requiredParams: [] };
      if (/\bstatus\b/.test(intent)) return { suggestedTool: 'autotask_list_ticket_statuses', suggestedParams: {}, description: 'List ticket statuses', requiredParams: [] };
      return { suggestedTool: 'autotask_list_ticket_priorities', suggestedParams: {}, description: 'List ticket priorities', requiredParams: [] };
    }

    // Connection test
    if (/\b(?:test|connect|connection|ping|health)\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_test_connection',
        suggestedParams: {},
        description: 'Test API connection',
        requiredParams: [],
      };
    }

    // Fallback: suggest list_categories
    return {
      suggestedTool: 'autotask_list_categories',
      suggestedParams: {},
      description: 'Could not determine intent. Use autotask_list_categories to discover available tool categories.',
      requiredParams: [],
    };
  }

  /**
   * List all available tools
   */
  async listTools(): Promise<McpTool[]> {
    if (this.lazyLoading) {
      // In lazy loading mode, only expose the 3 meta-tools
      const metaTools = TOOL_DEFINITIONS.filter(t =>
        t.name === 'autotask_list_categories' ||
        t.name === 'autotask_list_category_tools' ||
        t.name === 'autotask_execute_tool' ||
        t.name === 'autotask_router'
      );
      this.logger.debug(`Lazy loading mode: exposing ${metaTools.length} meta-tools (${TOOL_DEFINITIONS.length} total available)`);
      return metaTools;
    }
    this.logger.debug(`Listed ${TOOL_DEFINITIONS.length} available tools`);
    return TOOL_DEFINITIONS;
  }

  private async loadParent(kind: 'Ticket' | 'Task', id: number): Promise<{ assignedResourceID?: number | null; assignedResourceRoleID?: number | null }> {
    const parent = kind === 'Ticket'
      ? await this.autotaskService.getTicket(id)
      : await this.autotaskService.getTask(id);
    if (parent === null) {
      throw new Error(`No ${kind} found matching "${id}"`);
    }
    return parent as { assignedResourceID?: number | null; assignedResourceRoleID?: number | null };
  }

  /**
   * The roleID for a ticket/task time entry when the caller named none.
   *
   * The parent's assigned role is only right when the parent is assigned to
   * the SAME resource logging the time: a roleID must be one of the entry's
   * resource's own roles, so a ticket assigned to a colleague contributes
   * nothing. Everything else resolves from the resource's active roles.
   */
  private async resolveTimeEntryRoleID(a: Record<string, any>): Promise<number> {
    const kind: 'Ticket' | 'Task' = a.taskID ? 'Task' : 'Ticket';
    const parent = await this.loadParent(kind, a.taskID ?? a.ticketID);
    if (parent.assignedResourceRoleID != null && parent.assignedResourceID === a.resourceID) {
      return parent.assignedResourceRoleID;
    }
    return this.autotaskService.resolveRoleForResource(a.resourceID);
  }

  /**
   * Autotask refuses a ticket that names an assigned resource without that
   * resource's role. Fill the role from the resource's own assignments (or
   * the caller's role name) so a caller need not know role ids.
   */
  private async fillAssignedResourceRole(payload: Record<string, any>, roleName?: string): Promise<void> {
    if (payload.assignedResourceID == null || payload.assignedResourceRoleID != null) {
      return;
    }
    payload.assignedResourceRoleID = await this.autotaskService.resolveRoleForResource(payload.assignedResourceID, roleName);
  }

  private async readTicketState(ticketId: number, opts?: AutotaskRequestOptions): Promise<Record<string, unknown> | null> {
    try {
      return await this.autotaskService.getTicket(ticketId, true, opts);
    } catch (err) {
      if (err instanceof ZoneDE1RefusedError) throw err;
      this.logger.warn(`Ticket state unavailable after a best-effort read: ${safeErrorDetail(err)}`);
      return null;
    }
  }

  private async makeReceipt(
    build: () => ChangeReceipt | Promise<ChangeReceipt>
  ): Promise<ChangeReceipt | undefined> {
    if (!this.changeReceipts) return undefined;
    try {
      return await build();
    } catch (err) {
      this.logger.warn(`Could not build change receipt: ${safeErrorDetail(err)}`);
      return undefined;
    }
  }

  private async ticketUpdateReceipt(
    ticketId: number,
    payload: Record<string, unknown>,
    before: Record<string, unknown> | null
  ): Promise<ChangeReceipt> {
    const after = await this.readTicketState(ticketId);
    const sentFields = Object.keys(payload);
    const changedFields = before && after
      ? sentFields.filter(field => !valuesEqual(before[field], after[field], field))
      : sentFields;
    const fields = {
      tool: 'autotask_update_ticket',
      operation: 'update' as const,
      entity: { type: 'Ticket', id: ticketId },
      changedFields,
      warnings: ticketChangeWarnings(changedFields),
    };

    if (isZoneDE1(await this.autotaskService.getBaseUrl())) return buildReceipt(fields, 'undo_disabled_zone');
    if (!before) return buildReceipt(fields, 'before_state_unavailable');
    if (!after) return buildReceipt(fields, 'after_state_unavailable');
    if (!changedFields.length) return buildReceipt(fields, 'no_change');
    if (changedFields.some(field => !valuesEqual(after[field], payload[field], field))) {
      return buildReceipt(fields, 'concurrent_change');
    }
    if (changedFields.some(isSecretField)) return buildReceipt(fields, 'redacted_field');
    if (changedFields.some(field => !REVERTIBLE_TICKET_FIELDS.has(field))) {
      return buildReceipt(fields, 'field_not_revertible');
    }

    const undoFields = new Set(changedFields);
    if (undoFields.has('assignedResourceID') || undoFields.has('assignedResourceRoleID')) {
      undoFields.add('assignedResourceID');
      undoFields.add('assignedResourceRoleID');
    }
    for (const field of undoFields) {
      const expectedValue = Object.prototype.hasOwnProperty.call(payload, field) ? payload[field] : before[field];
      if (!valuesEqual(after[field], expectedValue, field)) {
        return buildReceipt(fields, 'concurrent_change');
      }
    }
    return buildReceipt(fields, {
      restore: Object.fromEntries([...undoFields].map(field => [field, before[field]])),
      expect: Object.fromEntries([...undoFields].map(field => [field, after[field]])),
    });
  }

  private async revertTicketUpdate(
    ticketId: number,
    restore: unknown,
    expect: unknown
  ): Promise<DispatchResult> {
    if (typeof ticketId !== 'number' || !Number.isFinite(ticketId)) {
      throw new RevertTicketError('A numeric ticketId is required.', { code: 'invalid_restore' });
    }
    if (!validRestoreFields(restore) || !validRestoreFields(expect)) {
      throw new RevertTicketError('Invalid restore or expect fields.', { code: 'invalid_restore' });
    }
    const restoredFields = Object.keys(restore).sort();
    if (!restoredFields.length || restoredFields.length !== Object.keys(expect).length ||
        restoredFields.some(field => !Object.prototype.hasOwnProperty.call(expect, field))) {
      throw new RevertTicketError('Restore and expect must contain the same non-empty set of fields.', {
        code: 'invalid_restore',
      });
    }
    if (restoredFields.includes('assignedResourceID') !== restoredFields.includes('assignedResourceRoleID')) {
      throw new RevertTicketError('Both assignment fields must be restored together.', { code: 'invalid_restore' });
    }
    if (isZoneDE1(await this.autotaskService.getBaseUrl())) {
      throw new ZoneDE1RefusedError();
    }
    const opts = { refuseDE1: true };
    const current: Record<string, unknown> | null = await this.autotaskService.getTicket(ticketId, true, opts);
    if (!current) {
      throw new RevertTicketError(`Ticket ${ticketId} was not found.`, { code: 'not_found' });
    }

    if (restoredFields.every(field => valuesEqual(current[field], restore[field], field))) {
      return { result: { noop: true, ticketId }, message: `Ticket ${ticketId} is already restored.` };
    }
    const conflicts = restoredFields.filter(field => !valuesEqual(current[field], expect[field], field));
    if (conflicts.length) {
      throw new RevertTicketError(
        `Ticket ${ticketId} has conflicting fields: ${conflicts.join(', ')}. No update was made.`,
        {
          code: 'conflict',
          ticketId,
          fields: conflicts.map(field => ({ field, expected: expect[field], current: current[field] ?? null })),
        }
      );
    }

    await this.autotaskService.revertTicketFields(ticketId, restore, opts);
    let verified: boolean | null = null;
    const receipt = await this.makeReceipt(async () => {
      const after = await this.readTicketState(ticketId, opts);
      const fields = {
        tool: REVERT_TICKET_TOOL,
        operation: 'update' as const,
        entity: { type: 'Ticket', id: ticketId },
        changedFields: restoredFields,
        warnings: ticketChangeWarnings(restoredFields.filter(field => !valuesEqual(current[field], restore[field], field))),
      };
      if (!after) return buildReceipt(fields, 'after_state_unavailable');
      verified = restoredFields.every(field => valuesEqual(after[field], restore[field], field));
      if (!verified) return buildReceipt(fields, 'concurrent_change');
      return buildReceipt(fields, {
        restore: Object.fromEntries(restoredFields.map(field => [field, current[field]])),
        expect: restore,
      });
    });
    return {
      result: { noop: false, ticketId, restoredFields, verified },
      message: `Successfully restored ticket ${ticketId}`,
      receipt,
    };
  }

  /**
   * Dispatch table: maps tool names to handler functions
   */
  private getDispatchTable(): Map<string, (args: any) => Promise<DispatchResult>> {
    const s = this.autotaskService;
    type H = (args: any) => Promise<DispatchResult>;
    return new Map<string, H>([
      // Connection
      ['autotask_test_connection', async () => {
        const ok = await s.testConnection();
        if (!ok) {
          throw new Error('Connection to Autotask API failed. Verify AUTOTASK_USERNAME, AUTOTASK_SECRET, and AUTOTASK_INTEGRATION_CODE are configured correctly and that the API user has at least read access to Companies.');
        }
        return { result: { success: true }, message: 'Successfully connected to Autotask API' };
      }],

      // Companies
      ['autotask_get_company', async (a) => {
        // companyID 0 is the root company: explicit checks, never truthy.
        const id = a.companyID;
        if (id === undefined || id === null || typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
          throw new Error('companyID is required and must be a non-negative integer');
        }
        const company = await s.getCompany(id);
        if (company === null || company === undefined) return { result: null, message: '' };
        const result: Record<string, any> = { ...company };
        const picklistLabels = await this.resolveCompanyPicklistLabels(company as Record<string, any>);
        if (Object.keys(picklistLabels).length > 0) result.picklistLabels = picklistLabels;
        return { result, message: `Company ${id} retrieved successfully` };
      }],
      ['autotask_search_companies', async (a) => {
        const r = await s.searchCompanies(a); return { result: r, message: `Found ${r.length} companies` };
      }],
      ['autotask_create_company', async (a) => {
        const id = await s.createCompany(a); return { result: id, message: `Successfully created company with ID: ${id}` };
      }],
      ['autotask_update_company', async (a) => {
        await s.updateCompany(a.id, a); return { result: undefined, message: `Successfully updated company ID: ${a.id}` };
      }],
      ['autotask_get_company_site_configuration', async (a) => {
        const r = await s.getCompanySiteConfigurations(a.companyId);
        return { result: r, message: `Found ${r.length} site configuration record(s) for company ${a.companyId}` };
      }],
      ['autotask_update_company_site_configuration', async (a) => {
        await s.updateCompanySiteConfiguration(a.id, a.updates || {});
        return { result: undefined, message: `Successfully updated company site configuration ID: ${a.id}` };
      }],

      // Contacts
      ['autotask_search_contacts', async (a) => {
        const r = await s.searchContacts(a); return { result: r, message: `Found ${r.length} contacts` };
      }],
      ['autotask_create_contact', async (a) => {
        const id = await s.createContact(a);
        // The name is in the arguments already, so no read-back call.
        const name = [a.firstName, a.lastName].filter((x: unknown) => typeof x === 'string' && x.trim()).join(' ').trim();
        return {
          result: id,
          message: name ? `Created contact ${name} (ID ${id})` : `Successfully created contact with ID: ${id}`,
        };
      }],
      ['autotask_update_contact', async (a) => {
        await s.updateContact(a.id, a); return { result: undefined, message: `Successfully updated contact ID: ${a.id}` };
      }],

      // Tickets
      ['autotask_search_tickets', async (a) => {
        // Elicitation for zero-filter ticket searches. WYREAI-373:
        // a.companyID !== undefined, not truthy — WYRE Technology's own
        // company id is 0, and a bare `|| a.companyID` treats that as "no
        // filter provided," triggering an unwanted date-range elicitation
        // and effectively dropping the company scope on the search.
        const hasFilters = a.searchTerm || a.companyID !== undefined || a.contactID || a.status !== undefined ||
          a.priority !== undefined || a.queueID !== undefined ||
          a.assignedResourceID || a.unassigned || a.createdAfter || a.createdBefore || a.lastActivityAfter;
        if (!hasFilters && this.mcpServer) {
          const dateChoice = await this.elicitDateRange();
          if (dateChoice) a = { ...a, ...dateChoice };
        }
        const { companyID, ...rest } = a;
        const opts = { ...rest, ...(companyID !== undefined && { companyId: companyID }) };
        const r = await s.searchTickets(opts);
        return { result: r, message: `Found ${r.length} tickets` };
      }],
      ['autotask_get_ticket_details', async (a) => {
        const r = await s.getTicket(a.ticketID, a.fullDetails);
        // WYREAI-527: a ticket only carries configurationItemID, which tells
        // the model nothing on its own. Resolve the linked CI (best-effort —
        // a failed lookup must never fail the ticket fetch).
        // The contact is resolved the same way so the model gets a name, not
        // just contactID.
        if (r) {
          const [ci, contact] = await Promise.all([
            typeof r.configurationItemID === 'number'
              ? this.resolveLinkedConfigurationItem(r.configurationItemID)
              : Promise.resolve(null),
            typeof r.contactID === 'number'
              ? this.resolveTicketContact(r.contactID)
              : Promise.resolve(null),
          ]);
          if (ci) (r as Record<string, unknown>).configurationItem = ci;
          if (contact) (r as Record<string, unknown>).contact = contact;
        }
        return { result: r, message: 'Ticket details retrieved successfully' };
      }],
      ['autotask_create_ticket', async (a) => {
        const payload = buildTicketPayload(a);
        assertDueDateNotPast(payload.dueDateTime);
        // AUTOTASK_DEFAULT_QUEUE_ID (env mode): only when the caller gave no
        // queueID at all. An explicit queueID, including null, always wins.
        const usedDefaultQueue = payload.queueID === undefined && this.defaultQueueId !== undefined;
        if (usedDefaultQueue) payload.queueID = this.defaultQueueId;
        await this.fillAssignedResourceRole(payload, a.assignedResourceRoleName);
        const id = await s.createTicket(payload);
        // The ticket exists from here on: the read-back is best-effort and
        // never turns a created ticket into an error.
        const created = await this.describeCreatedTicket(id);
        // data stays the numeric ID (backward compatible); the read-back,
        // title included, is an extra `ticket` field. The message still says
        // when AUTOTASK_DEFAULT_QUEUE_ID chose the queue.
        return {
          result: id,
          message: createdTicketMessage(created, { defaultQueueUsed: usedDefaultQueue, defaultQueueId: this.defaultQueueId }),
          extra: { ticket: created },
        };
      }],
      ['autotask_update_ticket', async (a) => {
        const { ticketId, ...rest } = a;
        const payload = buildTicketPayload(rest);
        await this.fillAssignedResourceRole(payload, rest.assignedResourceRoleName);
        const before = this.changeReceipts ? await this.readTicketState(ticketId) : null;
        await s.updateTicket(ticketId, payload);
        const receipt = await this.makeReceipt(() => this.ticketUpdateReceipt(ticketId, payload, before));
        return { result: ticketId, message: `Successfully updated ticket ${ticketId}`, receipt };
      }],
      [REVERT_TICKET_TOOL, async (a) => {
        try {
          return await this.revertTicketUpdate(a.ticketId, a.restore, a.expect);
        } catch (err) {
          if (err instanceof ZoneDE1RefusedError) {
            throw new RevertTicketError(err.message, { code: err.code });
          }
          throw err;
        }
      }],
      // Ticket Charges
      ['autotask_get_ticket_charge', async (a) => {
        const r = await s.getTicketCharge(a.chargeId);
        if (!r) return { result: null, message: `No ticket charge found with ID ${a.chargeId}` };
        return { result: r, message: 'Ticket charge retrieved successfully' };
      }],
      ['autotask_search_ticket_charges', async (a) => {
        const r = await s.searchTicketCharges(a);
        return { result: r, message: `Found ${r.length} ticket charges` };
      }],
      ['autotask_create_ticket_charge', async (a) => {
        const id = await s.createTicketCharge(a);
        return { result: id, message: `Successfully created ticket charge with ID: ${id}` };
      }],
      ['autotask_update_ticket_charge', async (a) => {
        const { chargeId, ...updates } = a;
        await s.updateTicketCharge(chargeId, updates);
        return { result: chargeId, message: `Successfully updated ticket charge ${chargeId}` };
      }],
      ['autotask_delete_ticket_charge', async (a) => {
        await s.deleteTicketCharge(a.ticketId, a.chargeId);
        return { result: a.chargeId, message: `Successfully deleted ticket charge ${a.chargeId}` };
      }],

      // Ticket History (read-only audit trail)
      ['autotask_get_ticket_history', async (a) => {
        const r = await s.getTicketHistory(a.historyId);
        if (!r) return { result: null, message: `No ticket history entry found with ID ${a.historyId}` };
        return { result: r, message: 'Ticket history entry retrieved successfully' };
      }],
      ['autotask_search_ticket_history', async (a) => {
        const r = await s.searchTicketHistory({ ticketId: a.ticketId, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} ticket history entries for ticket ${a.ticketId}` };
      }],

      // Service Calls
      ['autotask_get_service_call', async (a) => {
        const r = await s.getServiceCall(a.serviceCallId);
        if (!r) return { result: null, message: `No service call found with ID ${a.serviceCallId}` };
        return { result: r, message: 'Service call retrieved successfully' };
      }],
      ['autotask_search_service_calls', async (a) => {
        const r = await s.searchServiceCalls(a);
        return { result: r, message: `Found ${r.length} service calls` };
      }],
      ['autotask_create_service_call', async (a) => {
        const id = await s.createServiceCall(a);
        return { result: id, message: `Successfully created service call with ID: ${id}` };
      }],
      ['autotask_update_service_call', async (a) => {
        const { serviceCallId, ...updates } = a;
        await s.updateServiceCall(serviceCallId, updates);
        return { result: serviceCallId, message: `Successfully updated service call ${serviceCallId}` };
      }],
      ['autotask_delete_service_call', async (a) => {
        await s.deleteServiceCall(a.serviceCallId);
        return { result: a.serviceCallId, message: `Successfully deleted service call ${a.serviceCallId}` };
      }],

      // ServiceCallTickets
      ['autotask_search_service_call_tickets', async (a) => {
        const r = await s.searchServiceCallTickets(a);
        return { result: r, message: `Found ${r.length} service call tickets` };
      }],
      ['autotask_create_service_call_ticket', async (a) => {
        const id = await s.createServiceCallTicket(a);
        return { result: id, message: `Successfully linked ticket to service call, record ID: ${id}` };
      }],
      ['autotask_delete_service_call_ticket', async (a) => {
        await s.deleteServiceCallTicket(a.serviceCallTicketId);
        return { result: a.serviceCallTicketId, message: `Successfully removed ticket from service call` };
      }],

      // ServiceCallTicketResources
      ['autotask_search_service_call_ticket_resources', async (a) => {
        const r = await s.searchServiceCallTicketResources(a);
        return { result: r, message: `Found ${r.length} service call ticket resources` };
      }],
      ['autotask_create_service_call_ticket_resource', async (a) => {
        const id = await s.createServiceCallTicketResource(a);
        return { result: id, message: `Successfully assigned resource to service call ticket, record ID: ${id}` };
      }],
      ['autotask_delete_service_call_ticket_resource', async (a) => {
        await s.deleteServiceCallTicketResource(a.serviceCallTicketResourceId);
        return { result: a.serviceCallTicketResourceId, message: `Successfully removed resource from service call ticket` };
      }],


      // Time entries
      ['autotask_create_time_entry', async (a) => {
        // projectID was advertised until #278, so stale callers still send it.
        if (a.projectID !== undefined) {
          throw new Error(`Autotask time entries cannot be logged against a project. Log the time against a task within project ${a.projectID} (taskID), against a ticket (ticketID), or omit both for Regular Time.`);
        }
        // If no resource specified at all, prompt the user
        if (!a.resourceID && !a.resourceName) {
          return { result: null, message: 'Please specify who is logging this time. Provide a resourceName (e.g., "Will Spence") or resourceID.' };
        }
        // Resolve resourceName to resourceID via SDK helper
        if (a.resourceName && !a.resourceID) {
          const resource = await s.resolveResourceByName(a.resourceName);
          if (!resource) {
            throw new Error(`No resource found matching "${a.resourceName}"`);
          }
          a.resourceID = resource.id;
          delete a.resourceName;
        }
        // For Regular Time entries (no ticket/task), handle category
        const isRegularTime = !a.ticketID && !a.taskID;
        if (isRegularTime) {
          if (!a.category && !a.internalBillingCodeID) {
            // List available categories and prompt user
            const categories = await s.getInternalBillingCodeNames();
            return { result: null, message: `Please specify a category for this Regular Time entry. Available categories: ${categories.join(', ')}` };
          }
          if (a.category && !a.internalBillingCodeID) {
            const billingCode = await s.resolveInternalBillingCodeByName(a.category);
            if (!billingCode) {
              const categories = await s.getInternalBillingCodeNames();
              throw new Error(`No category found matching "${a.category}". Available categories: ${categories.join(', ')}`);
            }
            a.internalBillingCodeID = billingCode.id;
            delete a.category;
          }
        } else {
          // A ticket/task time entry must carry a roleID, and it must be one
          // of THIS resource's roles. Order: a role named by the caller; the
          // parent's assigned role when the parent is assigned to this same
          // resource; else the resource's own roles (their only one, or an
          // error that lists them by name).
          if (!a.roleID) {
            a.roleID = a.roleName
              ? await s.resolveRoleForResource(a.resourceID, a.roleName)
              : await this.resolveTimeEntryRoleID(a);
          }
        }
        delete a.roleName;
        const id = await s.createTimeEntry(a); return { result: id, message: `Successfully created time entry with ID: ${id}` };
      }],

      // Projects
      ['autotask_search_projects', async (a) => {
        const r = await s.searchProjects(a); return { result: r, message: `Found ${r.length} projects` };
      }],
      ['autotask_create_project', async (a) => {
        const projectData = { ...a };
        // Map startDate/endDate (YYYY-MM-DD) to startDateTime/endDateTime (ISO) expected by the API
        if (projectData.startDate && !projectData.startDateTime) {
          projectData.startDateTime = `${projectData.startDate}T00:00:00Z`;
          delete projectData.startDate;
        }
        if (projectData.endDate && !projectData.endDateTime) {
          projectData.endDateTime = `${projectData.endDate}T00:00:00Z`;
          delete projectData.endDate;
        }
        const id = await s.createProject(projectData); return { result: id, message: `Successfully created project with ID: ${id}` };
      }],
      ['autotask_update_project', async (a) => {
        const { projectId, ...rest } = a;
        const updates: Record<string, any> = {};
        for (const key of [
          'projectName',
          'description',
          'status',
          'departmentID',
          'assignedResourceID',
          'assignedResourceRoleID',
          'projectLeadResourceID',
          'startDateTime',
          'endDateTime',
          'estimatedTime',
          'userDefinedFields'
        ]) {
          if (rest[key] !== undefined) updates[key] = rest[key];
        }
        await s.updateProject(projectId, updates);
        return { result: undefined, message: `Successfully updated project ID: ${projectId}` };
      }],

      // Resources
      ['autotask_search_resources', async (a) => {
        const r = await s.searchResources(a); return { result: r, message: `Found ${r.length} resources` };
      }],
      ['autotask_search_resource_roles', async (a) => {
        let resourceId: number | undefined = a.resourceId;
        if (resourceId === undefined && a.resourceName) {
          const resource = await s.resolveResourceByName(a.resourceName);
          if (!resource) {
            throw new Error(`No resource found matching "${a.resourceName}"`);
          }
          resourceId = resource.id;
        }
        if (resourceId === undefined) {
          throw new Error('Provide resourceId or resourceName.');
        }
        const r = await s.searchResourceRoles(resourceId, a.includeInactive === true);
        return {
          result: r,
          message: r.length === 0
            ? `Resource ${resourceId} has no ${a.includeInactive ? '' : 'active '}roles.`
            : `Resource ${resourceId} holds ${r.length} role(s): ${r.map(x => `${x.roleName} (roleID ${x.roleID})`).join(', ')}`
        };
      }],

      // Configuration Items
      ['autotask_search_configuration_items', async (a) => {
        const r = await s.searchConfigurationItems(a); return { result: r, message: `Found ${r.length} configuration items` };
      }],

      // Contracts
      ['autotask_search_contracts', async (a) => {
        const r = await s.searchContracts(a); return { result: r, message: `Found ${r.length} contracts` };
      }],
      ['autotask_get_contract', async (a) => {
        const r = await s.getContract(a.id); return { result: r, message: `Retrieved contract ${a.id}` };
      }],
      ['autotask_search_contract_services', async (a) => {
        const r = await s.searchContractServices({ contractID: a.contractID, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} service lines on contract ${a.contractID}` };
      }],
      ['autotask_search_contract_service_units', async (a) => {
        const r = await s.searchContractServiceUnits({ contractID: a.contractID, activeOn: a.activeOn, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} unit rows on contract ${a.contractID}${a.activeOn ? ` active on ${a.activeOn}` : ' active today'}` };
      }],
      ['autotask_search_contract_service_bundles', async (a) => {
        const r = await s.searchContractServiceBundles({ contractID: a.contractID, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} bundle lines on contract ${a.contractID}` };
      }],
      ['autotask_search_contract_service_bundle_units', async (a) => {
        const r = await s.searchContractServiceBundleUnits({ contractID: a.contractID, activeOn: a.activeOn, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} bundle unit rows on contract ${a.contractID}` };
      }],
      ['autotask_get_contract_recurring_lines', async (a) => {
        const r = await s.getContractRecurringLines({ contractID: a.contractID, activeOn: a.activeOn });
        return { result: r, message: `${r.lines.length} recurring lines on contract ${a.contractID}, $${r.monthlyTotal.toFixed(2)}/month as of ${r.activeOn}` };
      }],
      ['autotask_list_expiring_contracts', async (a) => {
        const r = await s.listExpiringContracts(a);
        return { result: r, message: `Found ${r.length} contracts with end dates within ${a.daysAhead ?? 60} days` };
      }],
      ['autotask_create_contracts_bulk', async (a) => {
        const r = await s.createContracts(a.contracts);
        const ok = r.filter((item) => item.success).length;
        return { result: r, message: `Created ${ok}/${r.length} contracts` };
      }],
      ['autotask_create_contract', async (a) => {
        const id = await s.createContract(a); return { result: id, message: `Successfully created contract with ID: ${id}` };
      }],
      ['autotask_update_contract', async (a) => {
        const { id, ...rest } = a;
        await s.updateContract(id, rest); return { result: undefined, message: `Successfully updated contract ID: ${id}` };
      }],
      ['autotask_create_contract_service', async (a) => {
        const id = await s.createContractService(a); return { result: id, message: `Successfully created contract service with ID: ${id}` };
      }],
      ['autotask_update_contract_service', async (a) => {
        const { id, ...rest } = a;
        await s.updateContractService(id, rest); return { result: undefined, message: `Successfully updated contract service ID: ${id}` };
      }],

      // Raw REST passthrough (escape hatch)
      ['autotask_raw_request', async (a) => {
        const r = await s.rawRequest(a.method, a.path, a.body, a.queryParams);
        return { result: r, message: `Autotask ${a.method} ${a.path} completed` };
      }],

      // Invoices
      ['autotask_search_invoices', async (a) => {
        const r = await s.searchInvoices(a); return { result: r, message: `Found ${r.length} invoices` };
      }],
      ['autotask_get_invoice_details', async (a) => {
        const r = await s.getInvoiceDetails(a.invoiceId);
        const count = r?.lineItems?.length ?? 0;
        return { result: r, message: r ? `Invoice ${a.invoiceId} retrieved with ${count} line items` : `Invoice ${a.invoiceId} not found` };
      }],

      // Tasks
      ['autotask_search_tasks', async (a) => {
        const r = await s.searchTasks(a); return { result: r, message: `Found ${r.length} tasks` };
      }],
      ['autotask_create_task', async (a) => {
        const payload = buildTaskPayload({ ...a, taskType: a.taskType ?? 1 });
        // Autotask refuses a task assigned to a resource without that
        // resource's role, same rule as tickets.
        await this.fillAssignedResourceRole(payload, a.assignedResourceRoleName);
        const id = await s.createTask(payload); return { result: id, message: `Successfully created task with ID: ${id}` };
      }],
      ['autotask_update_task', async (a) => {
        const { taskId, ...rest } = a;
        if (typeof taskId !== 'number' || !Number.isInteger(taskId) || taskId <= 0) {
          throw new Error('taskId is required and must be a positive integer');
        }
        // projectID becomes a URL path segment, so only a positive integer.
        if (rest.projectID != null && (typeof rest.projectID !== 'number' || !Number.isInteger(rest.projectID) || rest.projectID <= 0)) {
          throw new Error('projectID must be a positive integer');
        }
        const payload = buildTaskPayload(rest);
        const roleName = typeof rest.assignedResourceRoleName === 'string' && rest.assignedResourceRoleName.trim() !== ''
          ? rest.assignedResourceRoleName
          : undefined;
        if (Object.keys(payload).filter(k => k !== 'projectID').length === 0 && roleName === undefined) {
          throw new Error('Nothing to update: pass at least one task field (status, assignedResourceID, endDateTime, ...)');
        }
        // Tasks are only writable through their parent project
        // (PATCH /Projects/{projectID}/Tasks). Read the task when the caller
        // didn't name the project, or changes only the role of the current
        // assignee (a role must belong to the assigned resource).
        const roleOnly = payload.assignedResourceID == null &&
          (payload.assignedResourceRoleID != null || roleName !== undefined);
        if (payload.projectID == null || roleOnly) {
          const task = await s.getTask(taskId);
          if (!task) throw new Error(`No Task found matching "${taskId}"`);
          if (payload.projectID == null) {
            if (typeof task.projectID !== 'number') {
              throw new Error(`Task ${taskId} has no projectID; pass projectID explicitly`);
            }
            payload.projectID = task.projectID;
          }
          if (roleOnly) {
            if (typeof task.assignedResourceID !== 'number') {
              throw new Error(`Task ${taskId} has no assigned resource; pass assignedResourceID with the role`);
            }
            // Resolve a role name against the assignee we read, but do not
            // copy that assignee into the PATCH. Autotask PATCH updates only
            // the fields in the body, so omitting assignedResourceID leaves
            // whoever is assigned now, including a concurrent reassignment.
            if (roleName !== undefined && payload.assignedResourceRoleID == null) {
              payload.assignedResourceRoleID = await s.resolveRoleForResource(task.assignedResourceID, roleName);
            }
          }
        }
        await this.fillAssignedResourceRole(payload, roleName);
        await s.updateTask(taskId, payload);
        return { result: taskId, message: `Successfully updated task ${taskId}` };
      }],

      // Phases
      ['autotask_list_phases', async (a) => {
        const r = await s.searchPhases(a.projectID, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} phases` };
      }],
      ['autotask_create_phase', async (a) => {
        const id = await s.createPhase(a); return { result: id, message: `Successfully created phase with ID: ${id}` };
      }],

      // Notes (ticket/project/company)
      ['autotask_get_ticket_note', async (a) => {
        const r = await s.getTicketNote(a.ticketId, a.noteId); return { result: r, message: 'Ticket note retrieved successfully' };
      }],
      ['autotask_search_ticket_notes', async (a) => {
        const r = flagInlineOnlyNotes(await s.searchTicketNotes(a.ticketId, { pageSize: a.pageSize }));
        return { result: r, message: `Found ${r.length} ticket notes` };
      }],
      ['autotask_create_ticket_note', async (a) => {
        if (a.noteType === undefined || a.noteType === null) {
          throw new Error('noteType is required. Picklist values are tenant-specific — call autotask_get_field_info with entityType "TicketNotes" and fieldName "noteType" to discover the correct ID.');
        }
        if (a.publish === undefined || a.publish === null) {
          throw new Error('publish is required and security-sensitive (controls client visibility). Picklist values are tenant-specific — call autotask_get_field_info with entityType "TicketNotes" and fieldName "publish" to discover the correct ID.');
        }
        const payload = { title: a.title || 'Note', description: a.description, noteType: a.noteType, publish: a.publish };
        const id = await s.createTicketNote(a.ticketId, payload);
        const receipt = await this.makeReceipt(() => buildReceipt({
          tool: 'autotask_create_ticket_note',
          operation: 'create',
          entity: { type: 'TicketNote', id, parentType: 'Ticket', parentId: a.ticketId },
          changedFields: Object.keys(payload).filter(field => payload[field as keyof typeof payload] !== undefined),
        }, 'notification_may_have_sent'));
        return { result: id, message: `Created ticket note ${id} on ticket ID ${a.ticketId}`, receipt };
      }],
      // Ticket Checklist Items
      ['autotask_search_ticket_checklist_items', async (a) => {
        const r = await s.searchTicketChecklistItems(a.ticketId);
        return { result: r, message: `Found ${r.length} checklist items` };
      }],
      ['autotask_create_ticket_checklist_item', async (a) => {
        const id = await s.createTicketChecklistItem(a.ticketId, {
          itemName: a.itemName,
          position: a.position,
          isCompleted: a.isCompleted
        });
        return { result: id, message: `Successfully created ticket checklist item with ID: ${id}` };
      }],
      ['autotask_update_ticket_checklist_item', async (a) => {
        const payload = { itemName: a.itemName, isCompleted: a.isCompleted, position: a.position };
        await s.updateTicketChecklistItem(a.ticketId, a.itemId, payload);
        const receipt = await this.makeReceipt(() => buildReceipt({
          tool: 'autotask_update_ticket_checklist_item',
          operation: 'update',
          entity: { type: 'TicketChecklistItem', id: a.itemId, parentType: 'Ticket', parentId: a.ticketId },
          changedFields: Object.keys(payload).filter(field => payload[field as keyof typeof payload] !== undefined),
        }, 'no_expect_guard'));
        return { result: a.itemId, message: `Successfully updated ticket checklist item ${a.itemId}`, receipt };
      }],
      ['autotask_delete_ticket_checklist_item', async (a) => {
        await s.deleteTicketChecklistItem(a.ticketId, a.itemId);
        return { result: a.itemId, message: `Successfully deleted ticket checklist item ${a.itemId}` };
      }],

      ['autotask_get_project_note', async (a) => {
        const r = await s.getProjectNote(a.projectId, a.noteId); return { result: r, message: 'Project note retrieved successfully' };
      }],
      ['autotask_search_project_notes', async (a) => {
        const r = await s.searchProjectNotes(a.projectId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} project notes` };
      }],
      ['autotask_create_project_note', async (a) => {
        const id = await s.createProjectNote(a.projectId, { title: a.title, description: a.description, noteType: a.noteType, publish: a.publish ?? 1, isAnnouncement: a.isAnnouncement ?? false });
        return { result: id, message: `Successfully created project note with ID: ${id}` };
      }],
      ['autotask_get_company_note', async (a) => {
        const r = await s.getCompanyNote(a.companyId, a.noteId); return { result: r, message: 'Company note retrieved successfully' };
      }],
      ['autotask_search_company_notes', async (a) => {
        const r = await s.searchCompanyNotes(a.companyId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} company notes` };
      }],
      ['autotask_create_company_note', async (a) => {
        if (a.actionType === undefined || a.actionType === null) {
          throw new Error('actionType is required. Picklist values are tenant-specific — call autotask_get_field_info with entityType "CompanyNotes" and fieldName "actionType" to discover the correct ID.');
        }
        if (a.assignedResourceID === undefined || a.assignedResourceID === null) {
          throw new Error('assignedResourceID is required — the resource (user) the note is assigned to. Use autotask_search_resources to find the ID.');
        }
        for (const field of ['startDateTime', 'endDateTime'] as const) {
          if (a[field] !== undefined && a[field] !== null && !isIso8601DateTime(a[field])) {
            throw new Error(`${field} must be an ISO 8601 date-time (e.g. 2026-11-30T14:00:00Z)`);
          }
        }
        const id = await s.createCompanyNote(a.companyId, {
          title: a.title,
          description: a.description,
          // Native CompanyNotes fields are forwarded too, so the service can
          // let them win over the title/description aliases.
          ...(a.name !== undefined ? { name: a.name } : {}),
          ...(a.note !== undefined ? { note: a.note } : {}),
          actionType: a.actionType,
          assignedResourceID: a.assignedResourceID,
          ...(a.startDateTime != null ? { startDateTime: a.startDateTime } : {}),
          ...(a.endDateTime != null ? { endDateTime: a.endDateTime } : {}),
        });
        return { result: id, message: `Successfully created company note with ID: ${id}` };
      }],

      // Attachments
      ['autotask_get_ticket_attachment', async (a) => {
        const r = await s.getTicketAttachment(a.ticketId, a.attachmentId, {
          includeData: a.includeData,
          maxInlineBase64Bytes: a.maxInlineBase64Bytes,
        });
        if (!r) return { result: null, message: `No ticket attachment found with ID ${a.attachmentId} on ticket ${a.ticketId}` };
        const message = r.dataOmittedReason
          ? `Ticket attachment retrieved (data omitted: oversized for inline transport)`
          : 'Ticket attachment retrieved successfully';
        return { result: r, message };
      }],
      ['autotask_search_ticket_attachments', async (a) => {
        const r = await s.searchTicketAttachments(a.ticketId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} ticket attachments` };
      }],
      ['autotask_get_ticket_note_attachment', async (a) => {
        const r = await s.getTicketNoteAttachment(a.ticketNoteId, a.attachmentId, {
          includeData: a.includeData,
          maxInlineBase64Bytes: a.maxInlineBase64Bytes,
        });
        if (!r) return { result: null, message: `No ticket note attachment found with ID ${a.attachmentId} on note ${a.ticketNoteId}` };
        const message = r.dataOmittedReason
          ? `Ticket note attachment retrieved (data omitted: oversized for inline transport)`
          : 'Ticket note attachment retrieved successfully';
        return { result: r, message };
      }],
      ['autotask_search_ticket_note_attachments', async (a) => {
        const r = await s.searchTicketNoteAttachments(a.ticketNoteId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} ticket note attachments` };
      }],
      ['autotask_create_ticket_attachment', async (a) => {
        // Never log `data` (base64 file bytes) — can be large / contain PII.
        const decodedBytes = typeof a.data === 'string'
          ? Buffer.from(a.data, 'base64').length
          : 0;
        this.logger.info(
          `autotask_create_ticket_attachment invoked: ticketId=${a.ticketId} title="${a.title}" bytes=${decodedBytes}`
        );
        const id = await s.createTicketAttachment(a.ticketId, {
          title: a.title,
          fullPath: a.fullPath || a.title,
          data: a.data,
          contentType: a.contentType,
          publish: a.publish ?? 1
        });
        return { result: id, message: `Successfully created ticket attachment with ID: ${id}` };
      }],

      // Expense Reports
      ['autotask_get_expense_report', async (a) => {
        const r = await s.getExpenseReport(a.reportId); return { result: r, message: 'Expense report retrieved successfully' };
      }],
      ['autotask_search_expense_reports', async (a) => {
        const r = await s.searchExpenseReports({ submitterId: a.submitterId, status: a.status, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} expense reports` };
      }],
      ['autotask_create_expense_report', async (a) => {
        const id = await s.createExpenseReport({ name: a.name, description: a.description, submitterID: a.submitterId, weekEnding: a.weekEndingDate || a.weekEnding });
        return { result: id, message: `Successfully created expense report with ID: ${id}` };
      }],

      // Expense Items
      ['autotask_create_expense_item', async (a) => {
        const id = await s.createExpenseItem({ expenseReportID: a.expenseReportId, description: a.description, expenseDate: a.expenseDate, expenseCategory: a.expenseCategory, expenseCurrencyExpenseAmount: a.amount, companyID: a.companyId ?? 0, haveReceipt: a.haveReceipt ?? false, isBillableToCompany: a.isBillableToCompany ?? false, isReimbursable: a.isReimbursable ?? true, paymentType: a.paymentType ?? 10 });
        return { result: id, message: `Successfully created expense item with ID: ${id}` };
      }],

      // Quotes
      ['autotask_get_quote', async (a) => {
        const r = await s.getQuote(a.quoteId); return { result: r, message: 'Quote retrieved successfully' };
      }],
      ['autotask_search_quotes', async (a) => {
        const r = await s.searchQuotes({ companyId: a.companyId, contactId: a.contactId, opportunityId: a.opportunityId, searchTerm: a.searchTerm, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} quotes` };
      }],
      ['autotask_create_quote', async (a) => {
        // Elicit company if not provided. WYREAI-373: `a.companyId === undefined`
        // and `companyId !== null` (elicitCompanyId's own "not resolved" sentinel),
        // not truthy checks — WYRE Technology's company id (0) is a real value
        // both here and in whatever the user picks from the elicitation dialog.
        if (a.companyId === undefined && this.mcpServer) {
          try {
            const companyId = await this.elicitCompanyId();
            if (companyId !== null) a = { ...a, companyId: companyId };
          } catch { /* proceed without company */ }
        }

        // Elicit opportunity if not provided but company is known
        if (!a.opportunityId && a.companyId !== undefined && this.mcpServer) {
          try {
            const opps = await s.searchOpportunities({ companyId: a.companyId });
            if (opps.length > 0) {
              const options: PicklistValue[] = opps
                .filter(o => o.id != null)
                .map(o => ({
                  value: String(o.id),
                  label: o.title || `Opportunity #${o.id}`,
                }));
              const selected = await this.elicitSelection(
                `Found ${opps.length} opportunities for this company. Which one should the quote be attached to?`,
                'opportunityId',
                options
              );
              if (selected) a = { ...a, opportunityId: Number(selected) };
            }
          } catch { /* proceed without opportunity */ }
        }

        const id = await s.createQuote({ name: a.name, description: a.description, companyID: a.companyId, contactID: a.contactId, opportunityID: a.opportunityId, effectiveDate: a.effectiveDate, expirationDate: a.expirationDate });
        return { result: id, message: `Successfully created quote with ID: ${id}` };
      }],

      // Opportunities
      ['autotask_get_opportunity', async (a) => {
        const r = await s.getOpportunity(a.opportunityId); return { result: r, message: 'Opportunity retrieved successfully' };
      }],
      ['autotask_search_opportunities', async (a) => {
        const r = await s.searchOpportunities({ companyId: a.companyId, searchTerm: a.searchTerm, status: a.status, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} opportunities` };
      }],
      ['autotask_create_opportunity', async (a) => {
        const id = await s.createOpportunity({ title: a.title, companyID: a.companyId, ownerResourceID: a.ownerResourceId, status: a.status, stage: a.stage, projectedCloseDate: a.projectedCloseDate, startDate: a.startDate, probability: a.probability ?? 50, amount: a.amount ?? 0, cost: a.cost ?? 0, useQuoteTotals: a.useQuoteTotals ?? true, totalAmountMonths: a.totalAmountMonths, contactID: a.contactId, description: a.description, opportunityCategoryID: a.opportunityCategoryID });
        return { result: id, message: `Successfully created opportunity with ID: ${id}` };
      }],
      ['autotask_update_opportunity', async (a) => {
        // create_opportunity advertises ownerResourceId/contactId, so accept
        // those spellings here too rather than silently dropping them.
        const args: Record<string, any> = {
          ...a,
          ownerResourceID: a.ownerResourceID ?? a.ownerResourceId,
          contactID: a.contactID ?? a.contactId,
        };
        const updates: Record<string, any> = {};
        // !== undefined, not truthy: status 0 (Not Ready To Buy), probability 0
        // and a zeroed revenue line are all real values.
        for (const key of OPPORTUNITY_WRITABLE_FIELDS) {
          if (args[key] !== undefined) updates[key] = args[key];
        }
        if (Object.keys(updates).length === 0) {
          throw new Error(
            `autotask_update_opportunity: no updatable fields provided. Accepted fields: ${OPPORTUNITY_WRITABLE_FIELDS.join(', ')}`
          );
        }
        await s.updateOpportunity(a.opportunityId, updates);
        return { result: undefined, message: `Successfully updated opportunity ID: ${a.opportunityId}` };
      }],

      // Products
      ['autotask_get_product', async (a) => {
        const r = await s.getProduct(a.productId); return { result: r, message: 'Product retrieved successfully' };
      }],
      ['autotask_search_products', async (a) => {
        const r = await s.searchProducts({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} products` };
      }],

      // Services
      ['autotask_get_service', async (a) => {
        const r = await s.getService(a.serviceId); return { result: r, message: 'Service retrieved successfully' };
      }],
      ['autotask_search_services', async (a) => {
        const r = await s.searchServices({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} services` };
      }],

      // Service Bundles
      ['autotask_get_service_bundle', async (a) => {
        const r = await s.getServiceBundle(a.serviceBundleId); return { result: r, message: 'Service bundle retrieved successfully' };
      }],
      ['autotask_search_service_bundles', async (a) => {
        const r = await s.searchServiceBundles({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} service bundles` };
      }],

      // Quote Items
      ['autotask_get_quote_item', async (a) => {
        const r = await s.getQuoteItem(a.quoteItemId); return { result: r, message: 'Quote item retrieved successfully' };
      }],
      ['autotask_search_quote_items', async (a) => {
        const r = await s.searchQuoteItems({ quoteId: a.quoteId, searchTerm: a.searchTerm, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} quote items` };
      }],
      ['autotask_create_quote_item', async (a) => {
        // Elicit service/product selection when no ID is provided but name is available
        if (!a.serviceID && !a.productID && !a.serviceBundleID && a.name && this.mcpServer) {
          try {
            const itemChoice = await this.elicitItemSelection(a.name);
            if (itemChoice) a = { ...a, ...itemChoice };
          } catch { /* proceed as cost-type item */ }
        }

        const id = await s.createQuoteItem({ quoteID: a.quoteId, name: a.name, description: a.description, quantity: a.quantity, unitPrice: a.unitPrice, unitCost: a.unitCost, unitDiscount: a.unitDiscount, lineDiscount: a.lineDiscount, percentageDiscount: a.percentageDiscount, isOptional: a.isOptional, serviceID: a.serviceID, productID: a.productID, serviceBundleID: a.serviceBundleID, sortOrderID: a.sortOrderID, quoteItemType: a.quoteItemType, periodType: a.periodType });
        return { result: id, message: `Successfully created quote item with ID: ${id}` };
      }],
      ['autotask_update_quote_item', async (a) => {
        await s.updateQuoteItem(a.quoteItemId, { quantity: a.quantity, unitPrice: a.unitPrice, unitDiscount: a.unitDiscount, lineDiscount: a.lineDiscount, percentageDiscount: a.percentageDiscount, isOptional: a.isOptional, sortOrderID: a.sortOrderID });
        return { result: true, message: `Quote item ${a.quoteItemId} updated successfully` };
      }],
      ['autotask_delete_quote_item', async (a) => {
        await s.deleteQuoteItem(a.quoteId, a.quoteItemId); return { result: true, message: `Quote item ${a.quoteItemId} deleted successfully` };
      }],
      // Picklist tools
      ['autotask_list_queues', async () => this.listTicketPicklist('queueID', 'queues')],
      ['autotask_list_ticket_statuses', async () => this.listTicketPicklist('status', 'ticket statuses')],
      ['autotask_list_ticket_priorities', async () => this.listTicketPicklist('priority', 'ticket priorities')],
      ['autotask_get_field_info', async (a) => {
        // LLMs commonly pass `entity`/`field` instead of `entityType`/`fieldName`
        // (our own picklist error hints phrase it as "entity X and field Y"),
        // so accept those as aliases rather than crashing on undefined.
        const rawEntityType: unknown = a.entityType ?? a.entity;
        const rawFieldName: unknown = a.fieldName ?? a.field;
        if (typeof rawEntityType !== 'string' || rawEntityType.length === 0) {
          throw new Error('entityType is required — e.g. { "entityType": "Tickets" } or { "entityType": "TicketNotes", "fieldName": "noteType" }');
        }
        // Normalize common entity type aliases to correct Autotask REST API names
        const entityAliases: Record<string, string> = {
          'tasks': 'ProjectTasks',
          'task': 'ProjectTasks',
          'projecttask': 'ProjectTasks',
          'ticketnotes': 'TicketNotes',
          'projectnotes': 'ProjectNotes',
          'companynotes': 'CompanyNotes',
        };
        const entityType = entityAliases[rawEntityType.toLowerCase()] || rawEntityType;
        const { fields, unavailable } = await this.picklistCache.lookupFields(entityType);
        const httpStatus = unavailable?.status !== undefined ? ` (HTTP ${unavailable.status})` : '';
        if (unavailable && fields.length === 0) {
          throw fieldsUnavailableError(`Could not load field info for ${rawEntityType} from Autotask${httpStatus}.`, unavailable);
        }
        // A failed refresh serves the last good copy; say so rather than report a clean read.
        const staleNote = unavailable ? ` (cached copy: refreshing from Autotask failed${httpStatus})` : '';
        if (typeof rawFieldName === 'string' && rawFieldName.length > 0) {
          const field = fields.find(f => f.name?.toLowerCase() === rawFieldName.toLowerCase());
          if (!field && unavailable) {
            // A null result is rewritten to a generic not-found message, which
            // would drop the failure; the field may exist in Autotask by now.
            throw fieldsUnavailableError(`Field '${rawFieldName}' is not in the cached field info for ${rawEntityType}, and refreshing it from Autotask failed${httpStatus}.`, unavailable);
          }
          return { result: field || null, message: (field ? `Field info for ${rawEntityType}.${rawFieldName}` : `Field '${rawFieldName}' not found on ${rawEntityType}`) + staleNote };
        }
        const summary = fields.map(f => ({ name: f.name, dataType: f.dataType, isRequired: f.isRequired, isPickList: f.isPickList, isQueryable: f.isQueryable, picklistValueCount: f.picklistValues?.length || 0 }));
        return { result: summary, message: `Found ${fields.length} fields for ${rawEntityType}${staleNote}` };
      }],

      // Billing Items (Approve and Post workflow)
      ['autotask_search_billing_items', async (a) => {
        const r = await s.searchBillingItems({
          companyId: a.companyId,
          ticketId: a.ticketId,
          projectId: a.projectId,
          contractId: a.contractId,
          invoiceId: a.invoiceId,
          isInvoiced: a.isInvoiced,
          dateFrom: a.dateFrom,
          dateTo: a.dateTo,
          postedAfter: a.postedAfter,
          postedBefore: a.postedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} billing items` };
      }],
      ['autotask_get_billing_item', async (a) => {
        const r = await s.getBillingItem(a.billingItemId);
        return { result: r, message: 'Billing item retrieved successfully' };
      }],

      // Billing Item Approval Levels
      ['autotask_search_billing_item_approval_levels', async (a) => {
        const r = await s.searchBillingItemApprovalLevels({
          timeEntryId: a.timeEntryId,
          approvalResourceId: a.approvalResourceId,
          approvalLevel: a.approvalLevel,
          approvedAfter: a.approvedAfter,
          approvedBefore: a.approvedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} billing item approval levels` };
      }],

      // Time Entries
      ['autotask_search_time_entries', async (a) => {
        // projectId was advertised until #277. Silently ignoring it would return
        // every time entry looking like a filtered result, so reject it instead.
        if (a.projectId !== undefined) {
          throw new Error(`Autotask time entries have no project field, so they cannot be filtered by project. Call autotask_search_tasks with projectID ${a.projectId}, then search time entries by the taskId values it returns.`);
        }
        const r = await s.searchTimeEntries({
          resourceId: a.resourceId,
          ticketId: a.ticketId,
          taskId: a.taskId,
          approvalStatus: a.approvalStatus,
          billable: a.billable,
          dateWorkedAfter: a.dateWorkedAfter,
          dateWorkedBefore: a.dateWorkedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} time entries` };
      }],

      // Meta-tools for progressive discovery
      ['autotask_list_categories', async () => {
        const categories = Object.entries(TOOL_CATEGORIES).map(([name, cat]) => ({
          name,
          description: cat.description,
          toolCount: cat.tools.length,
        }));
        return { result: categories, message: `Found ${categories.length} tool categories with ${Object.values(TOOL_CATEGORIES).reduce((sum, c) => sum + c.tools.length, 0)} total tools` };
      }],
      ['autotask_list_category_tools', async (a) => {
        const category = TOOL_CATEGORIES[a.category];
        if (!category) {
          const available = Object.keys(TOOL_CATEGORIES).join(', ');
          throw new Error(`Unknown category "${a.category}". Available: ${available}`);
        }
        const tools = TOOL_DEFINITIONS.filter(t => category.tools.includes(t.name));
        return { result: tools, message: `Found ${tools.length} tools in "${a.category}" category` };
      }],
      ['autotask_execute_tool', async (a) => {
        const toolName = a.toolName;
        const toolArgs = a.arguments || {};
        const handler = this.getDispatchTable().get(toolName);
        if (!handler) throw new Error(`Unknown tool: ${toolName}`);
        // Prevent recursive meta-tool calls
        if (toolName === 'autotask_execute_tool') throw new Error('Cannot recursively execute autotask_execute_tool');
        // Nested calls get the same companyID alias normalization and
        // not-found handling as direct calls.
        const nestedArgs = normalizeCompanyIdAlias(toolArgs);
        const nested = await handler(nestedArgs);
        const notFoundMsg = this.buildNotFoundMessage(toolName, nestedArgs, nested.result);
        if (notFoundMsg) throw new Error(notFoundMsg);
        return nested;
      }],

      // Intent-based router
      ['autotask_router', async (a) => {
        const rawIntent = a.intent || '';
        const suggestion = await this.routeIntent(rawIntent);
        return { result: suggestion, message: `Suggested tool: ${suggestion.suggestedTool}` };
      }],
    ]);
  }

  /**
   * Build a human-readable "not found" error message from the tool name and arguments.
   * Returns null if the result is NOT empty (i.e. no error needed).
   */
  private buildNotFoundMessage(name: string, args: Record<string, any>, result: any): string | null {
    // Single-entity "get" tools: result is null/undefined
    const isGetTool = name.startsWith('autotask_get_');
    if (isGetTool && (result === null || result === undefined)) {
      const entityLabel = name
        .replace('autotask_get_', '')
        .replace(/_/g, ' ');
      // Try to identify the ID arg used
      const idArg = Object.entries(args).find(([k]) =>
        /id$/i.test(k)
      );
      const idInfo = idArg ? ` with ${idArg[0]} ${idArg[1]}` : '';
      return `No ${entityLabel} found${idInfo}. Verify the ID is correct.`;
    }

    // Search tools: result is an empty array
    const isSearchTool = name.startsWith('autotask_search_') || name === 'autotask_search_tickets';
    if (isSearchTool && Array.isArray(result) && result.length === 0) {
      const entityLabel = name
        .replace('autotask_search_', '')
        .replace(/_/g, ' ');
      // Build a summary of the search criteria
      const criteria = Object.entries(args)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ');
      const criteriaInfo = criteria ? `: ${criteria}` : '';
      return `No ${entityLabel} found matching search criteria${criteriaInfo}. The search returned zero results — do not guess or fabricate data.`;
    }

    return null;
  }

  /**
   * Call a tool with the given arguments
   */
  async callTool(name: string, rawArgs: Record<string, any>): Promise<McpToolResult> {
    // WYREAI-372: schemas now advertise the single canonical `companyID`
    // spelling, but callers on the old `companyId`/`CompanyID` casing must
    // keep working during the transition. Normalize once, here, rather than
    // at each of the ~20 individual read sites across this file — every
    // handler below can keep reading whichever key it already used.
    const args = normalizeCompanyIdAlias(rawArgs);
    const dispatchedTool = name === 'autotask_execute_tool' ? args.toolName : name;
    // Argument names only: values can hold customer PII (names, emails, note text) or revert payloads.
    this.logger.debug(`Calling tool: ${name}`, { argNames: Object.keys(args ?? {}) });

    try {
      const handler = this.getDispatchTable().get(name);
      if (!handler) throw new Error(`Unknown tool: ${name}`);

      const { result, message, extra, receipt } = await handler(args);

      // Check for empty/not-found results and return explicit error to prevent hallucination
      const notFoundMsg = this.buildNotFoundMessage(name, args, result);
      if (notFoundMsg) {
        this.logger.debug(`Not-found result for ${name}: ${notFoundMsg}`);
        return errorToolResult({ error: notFoundMsg, tool: name });
      }

      // Format and enhance response
      let responseText: string;
      if (COMPACT_SEARCH_TOOLS.has(name) && Array.isArray(result)) {
        const entityType = detectEntityType(name);
        if (entityType) {
          const compact = formatCompactResponse(result, entityType, {
            page: args.page,
            pageSize: args.pageSize,
          });
          compact.items = await this.enhanceItems(compact.items);
          responseText = JSON.stringify(compact);
        } else {
          const enhanced = await this.enhanceItems(result);
          responseText = JSON.stringify({ message, data: enhanced });
        }
      } else if (Array.isArray(result)) {
        const enhanced = await this.enhanceItems(result);
        responseText = JSON.stringify({ message, data: enhanced });
      } else if (dispatchedTool !== REVERT_TICKET_TOOL && result && typeof result === 'object' && !Array.isArray(result)) {
        const enhanced = await this.enhanceItems([result]);
        const data = enhanced[0] || result;
        // MCP Apps: attach the normalized card payload the ui:// ticket card
        // renders from. Best-effort — a null card just means no UI surface.
        if (name === 'autotask_get_ticket_details') {
          // WYREAI-527: the model only sees `content`, not structuredContent,
          // so the text must carry the ticket itself (description, linked CI,
          // dates, people, notes), whether or not a card could be built.
          // Notes are fetched once here and shared with the card.
          const recentNotes: RecentTicketNotes = typeof data.id === 'number'
            ? await fetchRecentTicketNotes(data.id, this.autotaskService, this.logger)
            : { notes: [] };
          const card = await buildTicketCard(data, this.picklistCache, this.autotaskService, this.logger, recentNotes);
          if (card) data._card = card;
          this.logger.debug(`Successfully executed tool: ${name}`);
          return {
            content: [{ type: 'text', text: formatTicketDetailsText(data, card, recentNotes) }],
            structuredContent: { message, data },
          };
        }
        this.logger.debug(`Successfully executed tool: ${name}`);
        responseText = JSON.stringify({ message, data });
      } else {
        responseText = JSON.stringify({ message, data: result, ...(extra ?? {}) });
      }

      this.logger.debug(`Successfully executed tool: ${name}`);
      return {
        content: [{ type: 'text', text: responseText }],
        ...(this.changeReceipts && receipt ? { _meta: { [RECEIPT_META_KEY]: receipt } } : {}),
      };

    } catch (error) {
      if (error instanceof RevertTicketError) {
        return {
          ...errorToolResult({ error: error.message, tool: dispatchedTool, code: error.details.code }),
          structuredContent: error.details,
        };
      }
      this.logger.error(`Tool execution failed for ${name}:`, error);
      // Surface rate-limit errors with a typed envelope so LLM clients can
      // distinguish them from generic failures and follow tool-specific retry guidance. Issue #91.
      if (error instanceof AutotaskRateLimitError) {
        return errorToolResult({
          error_type: 'rate_limited',
          error: error.message,
          retry_after_seconds: error.retryAfterSeconds,
          tool: name,
          // Belt-and-suspenders for LLM clients that don't parse error_type.
          instruction: PICKLIST_LOOKUP_TOOLS.has(name)
            ? `Wait ${error.retryAfterSeconds} seconds (retry_after_seconds), then retry this call once.`
            : 'Do not retry this call immediately or in a loop. Wait at least retry_after_seconds before trying again, and ask the user whether to narrow the query (e.g. filter by date range, company, or ticket ID).',
        });
      }
      return errorToolResult({
        error: error instanceof Error ? error.message : 'Unknown error',
        tool: name,
      });
    }
  }
}

/**
 * The error for field info that could not be served. A 429 becomes an
 * AutotaskRateLimitError, so callTool returns its rate_limited result with
 * the time left before Autotask said to retry.
 */
function fieldsUnavailableError(message: string, unavailable: FieldsUnavailable): Error {
  if (unavailable.rateLimitedUntil !== undefined) {
    const seconds = Math.max(1, Math.ceil((unavailable.rateLimitedUntil - Date.now()) / 1000));
    return new AutotaskRateLimitError(`${message} Autotask is rate limiting this integration: wait ${seconds}s before trying again.`, seconds);
  }
  return new Error(`${message} Try again shortly.`);
}

/** Configuration item fields surfaced on a ticket's `configurationItem`. */
const LINKED_CI_FIELDS = [
  'referenceTitle',
  'referenceNumber',
  'serialNumber',
  'configurationItemName',
  'configurationItemType',
  'productID',
  'companyID',
  'isActive',
] as const;

function formatContact(data: Record<string, any>): string {
  const c = data.contact as Record<string, any> | undefined;
  if (!c || !c.name) return `ID ${data.contactID}`;
  const extras = [`ID ${data.contactID}`, c.emailAddress, c.phone].filter(Boolean).join(', ');
  return `${c.name} (${extras})`;
}

/**
 * Model-facing text for autotask_get_ticket_details (WYREAI-527).
 *
 * MCP clients hand the model `content`, not `structuredContent`, so this text
 * has to carry the ticket: a readable header (title, status, priority, queue,
 * company, assignee, dates, linked CI, description, resolution, recent notes)
 * followed by the full ticket record as JSON so no fetched field — including
 * UDFs when fullDetails is true — is hidden from the model. The `_card` UI
 * payload is omitted from the JSON; its useful parts are in the header.
 */
export function formatTicketDetailsText(
  data: Record<string, any>,
  card: TicketCard | null,
  recentNotes: RecentTicketNotes = { notes: card?.notes ?? [] },
): string {
  const notes = recentNotes.notes;
  const lines: string[] = [];
  const id = card?.id ?? data.id;
  const ticketNumber = card?.ticketNumber ?? data.ticketNumber;
  const title = card?.title ?? data.title;
  lines.push(`Ticket ${ticketNumber ?? id ?? '(unknown)'}: ${title ?? '(no title)'}`);
  if (id != null) lines.push(`Ticket ID: ${id}`);

  // Without a card the picklist labels are unresolved, so show the raw IDs.
  const join = (parts: Array<string | undefined>) => parts.filter(Boolean).join(' | ');
  const label = (resolved: string | undefined, raw: unknown) =>
    resolved ?? (raw != null ? `#${raw}` : undefined);
  const status = label(card?.status, data.status);
  const priority = label(card?.priority, data.priority);
  const queue = label(card?.queue, data.queueID);
  const statusLine = join([
    status ? `Status: ${status}` : undefined,
    priority ? `Priority: ${priority}` : undefined,
    queue ? `Queue: ${queue}` : undefined,
  ]);
  if (statusLine) lines.push(statusLine);

  const company = typeof data.company === 'string'
    ? `${data.company}${data.companyID != null ? ` (ID ${data.companyID})` : ''}`
    : data.companyID != null ? `ID ${data.companyID}` : undefined;
  const peopleLine = join([
    company ? `Company: ${company}` : undefined,
    data.contactID != null ? `Contact: ${formatContact(data)}` : undefined,
    typeof data.assignedTo === 'string'
      ? `Assigned to: ${data.assignedTo}`
      : data.assignedResourceID != null ? `Assigned resource ID: ${data.assignedResourceID}` : undefined,
  ]);
  if (peopleLine) lines.push(peopleLine);

  const dateLine = join([
    data.createDate ? `Created: ${data.createDate}` : undefined,
    data.dueDateTime ? `Due: ${data.dueDateTime}` : undefined,
    data.lastActivityDate ? `Last activity: ${data.lastActivityDate}` : undefined,
    data.completedDate ? `Completed: ${data.completedDate}` : undefined,
  ]);
  if (dateLine) lines.push(dateLine);

  if (data.configurationItemID != null) {
    const ci = data.configurationItem as Record<string, any> | undefined;
    const name = ci?.referenceTitle ?? ci?.configurationItemName;
    const extras = join([
      `ID ${data.configurationItemID}`,
      ci?.referenceNumber ? `reference ${ci.referenceNumber}` : undefined,
      ci?.serialNumber ? `serial ${ci.serialNumber}` : undefined,
    ]);
    lines.push(`Configuration item: ${name ? `${name} (${extras})` : extras}`);
  } else {
    lines.push('Configuration item: none linked');
  }

  lines.push('', 'Description:', data.description ? String(data.description) : '(no description)');
  if (data.resolution) lines.push('', 'Resolution:', String(data.resolution));

  const udfs = Array.isArray(data.userDefinedFields)
    ? data.userDefinedFields.filter((u: any) => u && u.name && u.value !== undefined && u.value !== null && String(u.value).trim() !== '')
    : [];
  if (udfs.length > 0) {
    lines.push('', `Custom fields (UDFs, ${udfs.length} with values):`);
    for (const u of udfs) lines.push(`- ${u.name}: ${String(u.value)}`);
  } else {
    lines.push('', 'Custom fields (UDFs): none with values');
  }

  if (notes.length > 0) {
    lines.push('', `Recent notes (${notes.length}, newest Autotask returned):`);
    for (const note of notes) {
      lines.push(`- ${note.title ? `${note.title}: ` : ''}${note.description}`);
    }
  } else if (recentNotes.unavailable) {
    // A failed fetch is not "no notes": say so, with the vendor status.
    const status = recentNotes.unavailable.status;
    lines.push('', `Recent notes: unavailable (the Autotask notes lookup failed${status !== undefined ? ` with HTTP ${status}` : ''}; the ticket may still have notes)`);
  } else {
    lines.push('', 'Recent notes: none');
  }

  const { _card: _omit, ...record } = data;
  lines.push('', 'Full ticket record (JSON):', JSON.stringify(record));
  return lines.join('\n');
}

/**
 * Build a tool-result envelope for an error. Three call sites in callTool()
 * had assembled this shape inline; this helper keeps the JSON envelope
 * consistent so future error fields don't drift between paths.
 */
function errorToolResult(payload: Record<string, unknown>): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}
