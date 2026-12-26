import { Server } from "@modelcontextprotocol/server";

// Autotask Tool Handler
// Handles MCP tool calls for Autotask operations (search, create, update)
import { AutotaskService, RoleChoiceError, ATTACHMENT_PARENTS, decodeAttachmentSize, type AttachmentParentType } from '../services/autotask.service.js';
import { AutotaskRateLimitError } from '../services/autotask-http.js';
import { PicklistCache, type FieldInfo, PicklistValue } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import { formatCompactResponse, detectEntityType, COMPACT_SEARCH_TOOLS } from '../utils/response.formatter.js';
import { assertNoHiddenValues, hideSecretFields } from '../utils/secret-fields.js';
import { MappingService } from '../utils/mapping.service.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { TOOL_DEFINITIONS, TOOL_CATEGORIES, CHECKLIST_LIBRARY_MAX_ITEMS, ADD_ATTACHMENTS_MAX_FILES, ADD_ATTACHMENTS_MAX_TOTAL_BYTES } from './tool.definitions.js';
import {
  buildTicketCard,
  fetchRecentTicketNotes,
  fetchTicketTimeEntries,
  type RecentTicketNotes,
  type TicketCard,
  type TicketTimeEntries,
} from './card.builder.js';
import { vendorStatus } from '../utils/vendor-error.js';
import { buildTicketSearchParams } from './intent-router.js';
import { TicketOps, TicketOpsError, mergeReport, type TicketChangePlan } from './ticket-move.js';
import { genericEntityHandlers, GENERIC_ENTITY_TOOL_NAMES } from './generic-entity.js';

const GENERIC_ENTITY_TOOL_SET = new Set(GENERIC_ENTITY_TOOL_NAMES);

// Default concurrency for company/resource name enrichment. Autotask allows
// only a handful of concurrent API threads per integration, so enrichment is
// fanned out in small batches rather than all at once (see enhanceItems).
const DEFAULT_ENHANCE_CONCURRENCY = 3;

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

/**
 * Throw a caller-actionable error unless `value` is a positive integer ID.
 * Runs before any network call, so a missing or malformed ID never reaches
 * Autotask (where it would come back as an opaque 404 or 500).
 */
function requireId(args: Record<string, any>, field: string, hint: string): number {
  const value = args[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer ID (got ${JSON.stringify(value)}). ${hint}`);
  }
  return value;
}

/**
 * A copy of tool arguments that is safe to log: every string `data` field (base64 file
 * content, at any depth) is replaced by its length.
 */
export function redactArgsForLog(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactArgsForLog);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k === 'data' && typeof v === 'string' ? `[${v.length} characters omitted]` : redactArgsForLog(v);
  }
  return out;
}

/** One validated file of an autotask_add_attachments call. */
export interface AttachmentUpload {
  title: string;
  fullPath: string;
  contentType?: string | undefined;
  data: string;
  sizeBytes: number;
}

// Control characters (including line breaks) in a title, file name or MIME type.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ATTACHMENT_TEXT_MAX = 255;   // title and fullPath
const CONTENT_TYPE_MAX = 100;      // contentType
// eslint-disable-next-line no-control-regex
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+(\s*;[^\u0000-\u001f\u007f]*)?$/;

/**
 * Check every argument of autotask_add_attachments before anything is sent. Throws on the
 * first problem, naming the file by its position and title, never its content.
 */
export function validateAttachmentUploads(
  args: Record<string, any>
): { parentType: AttachmentParentType; parentId: number; publish: 1 | 2; files: AttachmentUpload[]; totalBytes: number } {
  const parentType = args.parentType;
  if (typeof parentType !== 'string' || !Object.prototype.hasOwnProperty.call(ATTACHMENT_PARENTS, parentType)) {
    throw new Error(`parentType must be one of ${Object.keys(ATTACHMENT_PARENTS).join(', ')} (got ${JSON.stringify(parentType)}).`);
  }
  const parentId = requireId(args, 'parentId', 'The ID of the ticket, ticket note or time entry.');
  const publish = args.publish ?? 1;
  if (publish !== 1 && publish !== 2) {
    throw new Error(`publish must be 1 (All Autotask Users) or 2 (Internal Users Only) (got ${JSON.stringify(publish)}).`);
  }
  const raw = args.files;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`files must be a list of 1 to ${ADD_ATTACHMENTS_MAX_FILES} files, each { title, data }.`);
  }
  if (raw.length > ADD_ATTACHMENTS_MAX_FILES) {
    throw new Error(`Too many files: ${raw.length}. At most ${ADD_ATTACHMENTS_MAX_FILES} per call; send the rest in another call.`);
  }
  const files: AttachmentUpload[] = [];
  let totalBytes = 0;
  raw.forEach((f: any, i: number) => {
    const where = `files[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${where} must be an object { title, data }.`);
    const title = typeof f.title === 'string' ? f.title.trim() : '';
    if (!title) throw new Error(`${where}.title is required (the attachment title, usually the file name).`);
    if (CONTROL_CHARS.test(title)) throw new Error(`${where}: title must not contain control characters or line breaks.`);
    const named = `${where} ("${title.slice(0, 80)}")`;
    if (title.length > ATTACHMENT_TEXT_MAX) throw new Error(`${named}: title is over ${ATTACHMENT_TEXT_MAX} characters.`);
    if (/[\\/]/.test(title)) throw new Error(`${named}: title must be a file name without folders (no / or \\).`);
    let fullPath = title;
    if (f.fullPath !== undefined && f.fullPath !== null) {
      if (typeof f.fullPath !== 'string' || !f.fullPath.trim()) throw new Error(`${named}: fullPath must be a non-empty string when given.`);
      fullPath = f.fullPath.trim();
      if (fullPath.length > ATTACHMENT_TEXT_MAX) throw new Error(`${named}: fullPath is over ${ATTACHMENT_TEXT_MAX} characters.`);
      if (CONTROL_CHARS.test(fullPath)) throw new Error(`${named}: fullPath must not contain control characters or line breaks.`);
    }
    let contentType: string | undefined;
    if (f.contentType !== undefined && f.contentType !== null) {
      const ct = typeof f.contentType === 'string' ? f.contentType.trim() : '';
      if (!ct || ct.length > CONTENT_TYPE_MAX || !CONTENT_TYPE_RE.test(ct)) {
        throw new Error(`${named}: contentType must be a MIME type such as "application/pdf" (at most ${CONTENT_TYPE_MAX} characters).`);
      }
      contentType = ct;
    }
    if (typeof f.data !== 'string' || f.data.length === 0) throw new Error(`${named}: data (base64-encoded file content) is required.`);
    const sizeBytes = decodeAttachmentSize(f.data, named);
    totalBytes += sizeBytes;
    files.push({ title, fullPath, contentType, data: f.data, sizeBytes });
  });
  if (totalBytes > ADD_ATTACHMENTS_MAX_TOTAL_BYTES) {
    throw new Error(
      `The files total ${totalBytes} bytes, over the ${ADD_ATTACHMENTS_MAX_TOTAL_BYTES}-byte limit per call ` +
      '(Autotask refuses attachment uploads for five minutes after that many bytes in five minutes). Send fewer files per call.'
    );
  }
  return { parentType: parentType as AttachmentParentType, parentId, publish, files, totalBytes };
}

/** An upload error made safe to return: one line, at most 300 characters, no long base64 runs. */
function attachmentErrorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error))
    .replace(/[A-Za-z0-9+/=]{100,}/g, '[...]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 300 ? text.slice(0, 297) + '...' : text;
}

/** The read tool that lists a parent's attachments, to check an upload with no clear outcome. */
const ATTACHMENT_SEARCH_TOOL: Record<AttachmentParentType, string | undefined> = {
  ticket: 'autotask_search_ticket_attachments',
  ticket_note: 'autotask_search_ticket_note_attachments',
  time_entry: undefined,
};

/** How an attachment parent is named in messages: the ticket number, or the record and its ticket. */
function attachmentParentLabel(parentType: AttachmentParentType, parentId: number, record: Record<string, any>): string {
  if (parentType === 'ticket') {
    return record.ticketNumber ? `ticket ${record.ticketNumber} (ID ${parentId})` : `ticket ${parentId}`;
  }
  const what = ATTACHMENT_PARENTS[parentType].label;
  const ticket = typeof record.ticketID === 'number' ? ` on ticket ${record.ticketID}` : '';
  return `${what} ${parentId}${ticket}`;
}

/**
 * Start and end for autotask_complete_ticket's time entry: Autotask refuses a Service-ticket
 * time entry without both ("TimeEntries for Service tickets require a start and stop time").
 * Both given: checked (end after start). One given: the other is hoursWorked away. Neither:
 * ends now and starts hoursWorked earlier, but only when dateWorked is today (UTC, or the day
 * either side to allow for time zones); for another day the caller must give the times.
 */
export function completeTicketTimes(
  start: unknown,
  end: unknown,
  hours: number,
  dateWorked: string,
  now: Date
): { start: string; end: string } {
  const parse = (v: unknown, field: string): number | undefined => {
    if (v === undefined || v === null) return undefined;
    // A time with no zone would be read in the server's own zone, so a Z or an offset is required.
    if (typeof v !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)
      || Number.isNaN(Date.parse(v))) {
      throw new Error(`${field} must be an ISO 8601 date-time with Z or an offset, e.g. 2026-12-02T05:25:00Z or 2026-12-02T16:25:00+11:00.`);
    }
    return Date.parse(v);
  };
  const ms = Math.round(hours * 3600 * 1000);
  let s = parse(start, 'startDateTime');
  let e = parse(end, 'endDateTime');
  if (s === undefined && e === undefined) {
    const day = Date.parse(`${dateWorked}T00:00:00Z`);
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (Math.abs(day - today) > 24 * 3600 * 1000) {
      throw new Error(
        `dateWorked ${dateWorked} is not today, so give startDateTime and endDateTime ` +
        '(Autotask needs both on a Service-ticket time entry).'
      );
    }
    e = now.getTime();
    s = e - ms;
  } else if (s === undefined) {
    s = e! - ms;
  } else if (e === undefined) {
    e = s + ms;
  }
  if (e! <= s!) throw new Error('endDateTime must be after startDateTime.');
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { start: iso(s!), end: iso(e!) };
}

/**
 * A time entry that Autotask would refuse, or that needs more from the caller, decided by the
 * caller's input (not by a failed API call). autotask_create_time_entry throws it as before;
 * autotask_check_time_entry reports it as a problem.
 */
export class TimeEntryProblem extends Error {}

/** hoursWorked on a ticket time entry: a number above 0 and at most 24, else a TimeEntryProblem. */
function checkTimeEntryHours(hours: unknown): asserts hours is number {
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24) {
    throw new TimeEntryProblem('hoursWorked must be a number above 0 and at most 24.');
  }
}

const CHECKLIST_LIBRARY_ENTITY_TYPES: Record<string, number> = { both: 0, task: 1, ticket: 2 };
// Autotask field lengths (ChecklistLibraries.name / description, ChecklistLibraryChecklistItems.itemName).
const CHECKLIST_LIBRARY_NAME_MAX = 100;
const CHECKLIST_LIBRARY_DESCRIPTION_MAX = 500;
const CHECKLIST_ITEM_NAME_MAX = 600;

/**
 * Autotask answers a checklist-library call the API user's security level may not make with
 * HTTP 500 "The logged in Resource does not have the adequate permissions to query this entity
 * type" (seen live on POST /ChecklistLibraries/query), so a 500 here is usually a permission gap,
 * not a bad request.
 */
const CHECKLIST_LIBRARY_PERMISSION_HINT =
  'This is an Autotask security-level permission, not a problem with the request: the API user\'s security level needs ' +
  'Admin > Features & Settings > Application-wide (Shared) Features, plus Ticket and/or Task checklist permissions, ' +
  'to read or change checklist libraries.';

function isPermissionError(error: unknown): boolean {
  return error instanceof Error && /adequate permission|not have (the )?permission|permission denied|not authori[sz]ed/i.test(error.message);
}

/** The hint for a failed checklist-library call: the permission one when Autotask says so, else `fallback`. */
function checklistLibraryHint(error: unknown, fallback: string): string {
  return isPermissionError(error) ? CHECKLIST_LIBRARY_PERMISSION_HINT : fallback;
}

/** Validated checklist library items, or throws before anything is sent. */
function checklistLibraryItems(raw: unknown): Array<{ itemName: string; isImportant?: boolean }> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CHECKLIST_LIBRARY_MAX_ITEMS) {
    throw new Error(`items must be a list of 1 to ${CHECKLIST_LIBRARY_MAX_ITEMS} items.`);
  }
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object' || typeof item.itemName !== 'string' || item.itemName.trim() === '') {
      throw new Error(`items[${i}].itemName is required and must be a non-empty string.`);
    }
    if (item.itemName.trim().length > CHECKLIST_ITEM_NAME_MAX) {
      throw new Error(`items[${i}].itemName must be at most ${CHECKLIST_ITEM_NAME_MAX} characters (Autotask's limit).`);
    }
    if (item.isImportant !== undefined && typeof item.isImportant !== 'boolean') {
      throw new Error(`items[${i}].isImportant must be true or false.`);
    }
    return item.isImportant === undefined
      ? { itemName: item.itemName.trim() }
      : { itemName: item.itemName.trim(), isImportant: item.isImportant };
  });
}

/**
 * Adds the items in order. On a failure the error says how many were added before it
 * (the earlier ones stay), so the rest can be added with autotask_add_checklist_library_items.
 * A rate-limit error keeps its type, so callTool() still returns its typed envelope.
 */
async function addLibraryItems(
  s: AutotaskService,
  libraryId: number,
  items: Array<{ itemName: string; isImportant?: boolean }>,
  what: string
): Promise<void> {
  for (let i = 0; i < items.length; i++) {
    try {
      await s.addChecklistLibraryItem(libraryId, items[i]);
    } catch (e) {
      const prefix =
        `${what}: ${i} of ${items.length} item(s) added; item ${i + 1} ("${items[i].itemName}") failed, ` +
        `and the remaining ${items.length - i} were not sent. Add them with autotask_add_checklist_library_items ` +
        `(checklistLibraryId ${libraryId}). `;
      if (e instanceof Error) {
        e.message = prefix + e.message + (isPermissionError(e) ? ` — ${CHECKLIST_LIBRARY_PERMISSION_HINT}` : '');
        throw e;
      }
      throw new Error(prefix + String(e), { cause: e });
    }
  }
}

/**
 * Re-throw an Autotask HTTP error with a hint about the rule it most likely
 * broke. Rate-limit errors pass through untouched so callTool() can still
 * return its typed rate_limited envelope.
 */
function withVendorHint(error: unknown, hint: string): never {
  if (error instanceof AutotaskRateLimitError || vendorStatus(error) === undefined) throw error;
  const wrapped = new Error(`${(error as Error).message} — ${hint}`) as Error & { status?: number | undefined };
  wrapped.status = vendorStatus(error);
  throw wrapped;
}

/** Fields copied from autotask_create_product's templateProductId. */
const PRODUCT_TEMPLATE_FIELDS = [
  'productBillingCodeID',
  'chargeBillingCodeID',
  'productCategory',
  'billingType',
  'priceCostMethod',
  'periodType',
  'isSerialized',
] as const;

/** Trimmed, whitespace-collapsed, lower-case: how two product names are compared. */
function productKey(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

function compactProduct(p: Record<string, any>): Record<string, unknown> {
  return {
    id: p.id ?? null,
    name: p.name ?? null,
    manufacturerName: p.manufacturerName ?? null,
    manufacturerProductName: p.manufacturerProductName ?? null,
    isActive: p.isActive ?? null,
  };
}

interface ProductPlan {
  canCreate: boolean;
  problems: string[];
  existing: Record<string, unknown>[];
  body: Record<string, unknown> | null;
}

/**
 * What autotask_create_product would send, shared with autotask_check_product so the check
 * refuses exactly what the create would. Bad arguments, a missing template and an existing
 * product with the same name or model are problems; a failed API call throws.
 */
async function planProduct(s: AutotaskService, a: Record<string, any>): Promise<ProductPlan> {
  const problems: string[] = [];
  const text = (field: string): string => {
    const v = a[field];
    if (typeof v !== 'string' || v.trim() === '') {
      problems.push(`${field} is required and must be a non-empty string.`);
      return '';
    }
    return v.trim().replace(/\s+/g, ' ');
  };
  const name = text('name');
  const manufacturerName = text('manufacturerName');
  const manufacturerProductName = text('manufacturerProductName');
  const positiveId = (field: string): number | undefined => {
    const v = a[field];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      problems.push(`${field} must be a positive integer ID (got ${JSON.stringify(v)}).`);
      return undefined;
    }
    return v;
  };
  const templateProductId = positiveId('templateProductId');
  const productBillingCodeID = positiveId('productBillingCodeID');
  if (a.templateProductId === undefined && a.productBillingCodeID === undefined) {
    problems.push('Give templateProductId (a product to copy billing settings from) or productBillingCodeID.');
  }
  if (a.description !== undefined && typeof a.description !== 'string') problems.push('description must be a string.');
  if (problems.length > 0) return { canCreate: false, problems, existing: [], body: null };

  const found = await s.findProductsLike(name, manufacturerProductName);
  const existing = found
    .filter(p =>
      productKey(p.name) === productKey(name) ||
      (productKey(p.manufacturerName) === productKey(manufacturerName) &&
        productKey(p.manufacturerProductName) === productKey(manufacturerProductName))
    )
    .map(compactProduct);
  for (const p of existing) {
    problems.push(
      `Product ${p.id} "${p.name}" (${p.manufacturerName ?? 'no manufacturer'} ${p.manufacturerProductName ?? ''}`.trimEnd() +
        `${p.isActive === false ? ', inactive' : ''}) already exists. No create is needed: use productID ${p.id}.`
    );
  }

  const body: Record<string, unknown> = { name, manufacturerName, manufacturerProductName, isActive: true, isSerialized: false };
  if (templateProductId !== undefined) {
    const template = await s.getProduct(templateProductId);
    if (!template) {
      problems.push(`templateProductId ${templateProductId} was not found.`);
    } else {
      for (const f of PRODUCT_TEMPLATE_FIELDS) {
        if (template[f] !== undefined && template[f] !== null) body[f] = template[f];
      }
    }
  }
  if (productBillingCodeID !== undefined) body.productBillingCodeID = productBillingCodeID;
  if (typeof a.description === 'string' && a.description.trim() !== '') body.description = a.description.trim();
  if (problems.length === 0 && body.productBillingCodeID === undefined) {
    problems.push(`templateProductId ${templateProductId} has no productBillingCodeID; give productBillingCodeID.`);
  }
  return { canCreate: problems.length === 0, problems, existing, body };
}

interface LocationPlan {
  canCreate: boolean;
  problems: string[];
  existing: Record<string, unknown>[];
  company: { id: number; name?: string } | null;
  body: Record<string, unknown> | null;
}

/** The optional text fields autotask_create_company_location accepts, as Autotask names them. */
const LOCATION_TEXT_FIELDS = ['address1', 'address2', 'city', 'state', 'postalCode', 'phone', 'alternatePhone1', 'fax', 'description'] as const;

const locationKey = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').toLowerCase() : '');

/** Autotask answers a create or update that leaves a primary location without a phone number with HTTP 500. */
const PRIMARY_NEEDS_PHONE = "Autotask needs a phone number on a company's primary location: give phone as well.";

const primaryWithoutPhone = (l: Record<string, unknown>): boolean =>
  l.isPrimary === true && (typeof l.phone !== 'string' || l.phone.trim() === '');

/**
 * What autotask_create_company_location would send, shared with autotask_check_company_location so
 * the check refuses exactly what the create would. Bad arguments, an unknown company and a location
 * with the same name at that company (any case, active or not) are problems; a failed API call throws.
 */
async function planCompanyLocation(s: AutotaskService, a: Record<string, any>): Promise<LocationPlan> {
  const problems: string[] = [];
  const companyID = a.companyID;
  if (typeof companyID !== 'number' || !Number.isInteger(companyID) || companyID < 0) {
    problems.push(`companyID is required and must be a non-negative integer (got ${JSON.stringify(companyID)}).`);
  }
  const name = typeof a.name === 'string' ? a.name.trim().replace(/\s+/g, ' ') : '';
  if (!name) problems.push('name is required and must be a non-empty string.');
  for (const f of LOCATION_TEXT_FIELDS) {
    if (a[f] !== undefined && typeof a[f] !== 'string') problems.push(`${f} must be a string.`);
  }
  if (a.countryID !== undefined && (typeof a.countryID !== 'number' || !Number.isInteger(a.countryID) || a.countryID <= 0)) {
    problems.push(`countryID must be a positive integer (got ${JSON.stringify(a.countryID)}).`);
  }
  if (a.isPrimary !== undefined && typeof a.isPrimary !== 'boolean') problems.push('isPrimary must be true or false.');
  if (problems.length > 0) return { canCreate: false, problems, existing: [], company: null, body: null };

  const company = await s.getCompany(companyID);
  if (!company || typeof (company as Record<string, any>).id !== 'number') {
    return { canCreate: false, problems: [`Company ${companyID} was not found.`], existing: [], company: null, body: null };
  }
  const companyInfo = { id: companyID, name: (company as Record<string, any>).companyName };
  const all = await s.listCompanyLocations(companyID);
  if (all.length > AutotaskService.COMPANY_LOCATION_CHECK_LIMIT) {
    return {
      canCreate: false,
      problems: [
        `Company ${companyID} has more than ${AutotaskService.COMPANY_LOCATION_CHECK_LIMIT} locations, so the duplicate-name check ` +
          'could not read them all. Add this location in Autotask instead.',
      ],
      existing: [],
      company: { id: companyID, name: (company as Record<string, any>).companyName },
      body: null,
    };
  }
  const existing = all
    .filter(l => locationKey(l.name) === locationKey(name))
    .map(l => ({ id: l.id, name: l.name, city: l.city, isActive: l.isActive, isPrimary: l.isPrimary }));
  for (const l of existing) {
    problems.push(
      `Location ${l.id} "${l.name}"${l.isActive === false ? ' (inactive)' : ''} already exists at company ${companyID}. ` +
        'No create is needed; use a different name for a new location.'
    );
  }

  const body: Record<string, unknown> = { name, isActive: true, isPrimary: a.isPrimary === true };
  for (const f of LOCATION_TEXT_FIELDS) {
    if (typeof a[f] === 'string' && a[f].trim() !== '') body[f] = a[f].trim();
  }
  if (primaryWithoutPhone(body)) problems.push(PRIMARY_NEEDS_PHONE);
  // Without a countryID the location takes the company's country, as the Autotask UI does.
  const companyCountry = (company as Record<string, any>).countryID;
  if (a.countryID !== undefined) body.countryID = a.countryID;
  else if (typeof companyCountry === 'number') body.countryID = companyCountry;
  return { canCreate: problems.length === 0, problems, existing, company: companyInfo, body };
}

/**
 * What autotask_update_company_location would change: the location (looked up by ID, which gives its
 * company), each given field's old and new value, and a duplicate-name check when the name changes.
 * Fields given with their current value are left out; nothing left to change is a problem, and so is a
 * result that is the primary location with no phone number.
 * Shared by autotask_check_company_location_update, so the check refuses exactly what the update would.
 */
async function planCompanyLocationUpdate(s: AutotaskService, a: Record<string, any>): Promise<{
  problems: string[]; location: Record<string, unknown> | null; changes: Record<string, unknown>;
  diff: Array<{ field: string; from: unknown; to: unknown }>;
}> {
  const problems: string[] = [];
  const id = a.id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { problems: [`id is required and must be a positive integer location ID (got ${JSON.stringify(id)}).`], location: null, changes: {}, diff: [] };
  }
  const wanted: Record<string, unknown> = {};
  for (const f of LOCATION_TEXT_FIELDS) {
    if (a[f] === undefined) continue;
    if (typeof a[f] !== 'string') { problems.push(`${f} must be a string.`); continue; }
    wanted[f] = a[f].trim();
  }
  if (a.name !== undefined) {
    const name = typeof a.name === 'string' ? a.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) problems.push('name must be a non-empty string.'); else wanted.name = name;
  }
  if (a.countryID !== undefined) {
    if (typeof a.countryID !== 'number' || !Number.isInteger(a.countryID) || a.countryID <= 0) problems.push('countryID must be a positive integer.');
    else wanted.countryID = a.countryID;
  }
  for (const f of ['isPrimary', 'isActive'] as const) {
    if (a[f] === undefined) continue;
    if (typeof a[f] !== 'boolean') problems.push(`${f} must be true or false.`); else wanted[f] = a[f];
  }
  if (problems.length > 0) return { problems, location: null, changes: {}, diff: [] };

  const location = await s.getCompanyLocation(id);
  if (!location) return { problems: [`Location ${id} was not found.`], location: null, changes: {}, diff: [] };
  const same = (x: unknown, y: unknown) => (x ?? '') === (y ?? '');
  const changes: Record<string, unknown> = {};
  const diff: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const [f, v] of Object.entries(wanted)) {
    if (!same(location[f], v)) { changes[f] = v; diff.push({ field: f, from: location[f] ?? null, to: v }); }
  }
  if (diff.length === 0) problems.push(`Nothing to change: location ${id} already has these values.`);
  if (diff.length > 0 && primaryWithoutPhone({ ...location, ...changes })) problems.push(PRIMARY_NEEDS_PHONE);
  if (typeof changes.name === 'string') {
    const companyID = location.companyID as number;
    const all = await s.listCompanyLocations(companyID);
    if (all.length > AutotaskService.COMPANY_LOCATION_CHECK_LIMIT) {
      problems.push(
        `Company ${companyID} has more than ${AutotaskService.COMPANY_LOCATION_CHECK_LIMIT} locations, so the duplicate-name ` +
          'check could not read them all. Rename this location in Autotask instead.'
      );
    }
    const clash = all.find(l => l.id !== id && locationKey(l.name) === locationKey(changes.name));
    if (clash) problems.push(`Location ${clash.id} "${clash.name}" at company ${companyID} already has that name.`);
  }
  return { problems, location, changes, diff };
}

/** noteType / publish for the merge notes, when the caller gave them. */
function noteOptions(a: Record<string, any>): { noteType?: number; publish?: number } {
  const out: { noteType?: number; publish?: number } = {};
  if (typeof a.noteType === 'number') out.noteType = a.noteType;
  if (typeof a.publish === 'number') out.publish = a.publish;
  return out;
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

/**
 * The autotask_create_ticket success message. It is composed from the ticket
 * number (system-generated), the ID and the queue and status picklist labels.
 * The title is tenant free text (email-to-ticket, workflow rules), so it stays
 * in the structured `ticket` field and is never put into this sentence.
 * `defaultQueueUsed` says the server's default queue was applied because the
 * call had no queueID; `defaultWorkTypeUsed` the same for the default work
 * type (billingCodeID).
 */
export function createdTicketMessage(
  created: CreatedTicketSummary,
  opts: {
    defaultQueueUsed?: boolean;
    defaultQueueId?: number | undefined;
    defaultWorkTypeUsed?: boolean;
    defaultBillingCodeId?: number | undefined;
  } = {}
): string {
  const { defaultQueueUsed = false, defaultQueueId, defaultWorkTypeUsed = false, defaultBillingCodeId } = opts;
  const defaultQueueNote = `the default queue${defaultQueueId !== undefined ? ` (queueID ${defaultQueueId})` : ''}`;
  const workType = defaultWorkTypeUsed
    ? `, with the default work type${defaultBillingCodeId !== undefined ? ` (billingCodeID ${defaultBillingCodeId})` : ''}`
    : '';
  if (created.ticketNumber) {
    const where = created.queue
      ? ` in ${created.queue}${defaultQueueUsed ? ' (default queue)' : ''}`
      : defaultQueueUsed ? ` in ${defaultQueueNote}` : '';
    return `Created ticket ${created.ticketNumber} (ID ${created.id})${where}` +
      `${created.status ? `, status ${created.status}` : ''}${workType}`;
  }
  return `Created ticket with ID ${created.id}${defaultQueueUsed ? ` in ${defaultQueueNote}` : ''}${workType}; ` +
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
  private defaultBillingCodeId: number | undefined;
  private defaultPriority: number | undefined;

  constructor(
    autotaskService: AutotaskService,
    logger: Logger,
    lazyLoading = false,
    options: { defaultQueueId?: number | undefined; defaultBillingCodeId?: number | undefined; defaultPriority?: number | undefined } = {}
  ) {
    this.autotaskService = autotaskService;
    this.logger = logger;
    this.lazyLoading = lazyLoading;
    this.defaultQueueId = options.defaultQueueId;
    this.defaultBillingCodeId = options.defaultBillingCodeId;
    this.defaultPriority = options.defaultPriority;
    this.enhanceConcurrency = resolveEnhanceConcurrency(process.env.AUTOTASK_ENHANCE_CONCURRENCY);
    // Keyed by the tenant (hashed API username), so cached field info is
    // shared across this tenant's per-request handlers and never across
    // tenants. No tenant key (stub services in tests) = instance-local cache.
    this.picklistCache = new PicklistCache(
      logger,
      (entityType, opts) => this.autotaskService.getFieldInfo(entityType, opts),
      { tenantKey: this.autotaskService.getTenantKey?.() ?? null }
    );
  }

  private async getMappingService(): Promise<MappingService> {
    if (!this.mappingService) {
      // Per-toolHandler MappingService instance. In gateway mode this
      // toolHandler is created per-request (see McpServer.buildPerRequestHandlers),
      // so each tenant gets a MappingService bound to its own AutotaskService —
      // company/resource caches cannot leak across tenants. The tenantKey
      // lets same-tenant instances share warmed cache DATA across requests
      // (keyed by credential, so isolation still holds) — without it, every
      // request re-walked the tenant's full company list, stalling responses
      // past the gateway timeout on large tenants.
      this.mappingService = await MappingService.create(this.autotaskService, this.logger, {
        lazyLoading: this.lazyLoading,
        tenantKey: this.autotaskService.getTenantKey() ?? undefined,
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
        // PicklistCache turns a vendor failure into [] and caches it forever;
        // drop that so the next call retries instead of never labelling again.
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
      out.queue = `queue ${queueID}`;
    }
    if (statusID !== undefined) {
      out.statusID = statusID;
      out.status = `#${statusID}`;
    }
    if (queueID === undefined && statusID === undefined) return out;
    // One cancellable field-info lookup labels both queue and status. Inactive
    // values are included so an existing ticket still gets its label.
    let fields: FieldInfo[];
    try {
      fields = await this.picklistCache.getFields('Tickets', { signal });
    } catch (error) {
      // Labels stay as the IDs. A deadline abort is reported by
      // describeCreatedTicket; a vendor failure is recorded here with its status.
      if (signal.aborted) return out;
      const status = vendorStatus(error);
      this.logger.warn(`Created ticket ${id}: picklist labels could not be read${status !== undefined ? ` (HTTP ${status})` : ''}`);
      out.error = status !== undefined ? `labels: HTTP ${status}` : 'labels could not be read';
      return out;
    }
    const label = (fieldName: string, value: number): string | undefined =>
      fields
        .find(f => f.name === fieldName)
        ?.picklistValues?.find(v => String(v.value) === String(value))?.label;
    const queueLabel = queueID !== undefined ? label('queueID', queueID) : undefined;
    if (queueLabel) out.queue = queueLabel;
    const statusLabel = statusID !== undefined ? label('status', statusID) : undefined;
    if (statusLabel) out.status = statusLabel;
    return out;
  }

  /**
   * Best-effort lookup of a ticket's contract name. Returns null (never
   * throws) on any failure.
   */
  private async resolveTicketContract(id: number): Promise<Record<string, unknown> | null> {
    try {
      const c = await this.autotaskService.getContract(id);
      if (!c) return null;
      const contract: Record<string, unknown> = { id };
      if (c.contractName) contract.name = c.contractName;
      return contract;
    } catch (error) {
      const status = vendorStatus(error);
      this.logger.warn(
        `Ticket contract ${id} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket with the contract ID only`,
      );
      return null;
    }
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
      throw new TimeEntryProblem(`No ${kind} found matching "${id}"`);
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
  /** The current time; a method so tests can fix it. */
  now(): Date {
    return new Date();
  }

  /** The Complete status ID: the active status labelled "Complete", else 5 (Autotask's system Complete). */
  private async completeStatusId(): Promise<number> {
    try {
      const values = await this.picklistCache.getPicklistValues('Tickets', 'status');
      const match = values.find(v => String(v.label).trim().toLowerCase() === 'complete');
      const id = match ? Number(match.value) : NaN;
      if (Number.isInteger(id) && id > 0) return id;
    } catch (error) {
      this.logger.warn(`Ticket status picklist lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return 5;
  }

  /**
   * Everything autotask_create_time_entry does before it creates the entry, shared with
   * autotask_check_time_entry so the check refuses exactly what the create would: resolves
   * resourceName, the Regular Time category, the role, and a ticket entry's start and end, in
   * place on `a`. Returns a prompt for the caller (who is logging the time; which category) or
   * null. A problem with the input throws TimeEntryProblem; a failed API call throws as it is.
   */
  private async prepareTimeEntry(a: Record<string, any>): Promise<string | null> {
    const s = this.autotaskService;
    // projectID was advertised until #278, so stale callers still send it.
    if (a.projectID !== undefined) {
      throw new TimeEntryProblem(`Autotask time entries cannot be logged against a project. Log the time against a task within project ${a.projectID} (taskID), against a ticket (ticketID), or omit both for Regular Time.`);
    }
    // If no resource specified at all, prompt the user
    if (!a.resourceID && !a.resourceName) {
      return 'Please specify who is logging this time. Provide a resourceName (e.g., "Will Spence") or resourceID.';
    }
    // Resolve resourceName to resourceID via SDK helper
    if (a.resourceName && !a.resourceID) {
      const resource = await s.resolveResourceByName(a.resourceName);
      if (!resource) {
        throw new TimeEntryProblem(`No resource found matching "${a.resourceName}"`);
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
        return `Please specify a category for this Regular Time entry. Available categories: ${categories.join(', ')}`;
      }
      if (a.category && !a.internalBillingCodeID) {
        const billingCode = await s.resolveInternalBillingCodeByName(a.category);
        if (!billingCode) {
          const categories = await s.getInternalBillingCodeNames();
          throw new TimeEntryProblem(`No category found matching "${a.category}". Available categories: ${categories.join(', ')}`);
        }
        a.internalBillingCodeID = billingCode.id;
        delete a.category;
      }
    } else {
      // A ticket/task time entry must carry a roleID, and it must be one
      // of THIS resource's roles. Order: a role named by the caller; the
      // parent's assigned role when the parent is assigned to this same
      // resource; else the resource's own roles (their only one, their
      // default Service Desk role, or an error that lists them by name).
      if (!a.roleID) {
        try {
          a.roleID = a.roleName
            ? await s.resolveRoleForResource(a.resourceID, a.roleName)
            : await this.resolveTimeEntryRoleID(a);
        } catch (e) {
          if (e instanceof RoleChoiceError) throw new TimeEntryProblem(e.message);
          throw e;
        }
      }
      // Autotask refuses a Service-ticket time entry without a start and
      // end ("TimeEntries for Service tickets require a start and stop
      // time"). Fill them the way autotask_complete_ticket does: one
      // given, the other from hoursWorked; neither given, end now when
      // dateWorked is today. Both given are checked (a zone on each, end
      // after start, hoursWorked in range and no more than the time between
      // them) and then sent exactly as given; another day with neither is
      // sent as before (non-Service tickets accept that).
      const hasStart = a.startDateTime !== undefined && a.startDateTime !== null;
      const hasEnd = a.endDateTime !== undefined && a.endDateTime !== null;
      if (a.ticketID && hasStart && hasEnd) {
        checkTimeEntryHours(a.hoursWorked);
        let times;
        try {
          times = completeTicketTimes(a.startDateTime, a.endDateTime, a.hoursWorked, a.dateWorked, this.now());
        } catch (e) {
          throw new TimeEntryProblem(e instanceof Error ? e.message : String(e));
        }
        const spanHours = (Date.parse(times.end) - Date.parse(times.start)) / 3_600_000;
        // A minute of slack for rounding (0.33 h for 20 minutes).
        if (a.hoursWorked > spanHours + 1 / 60) {
          throw new TimeEntryProblem(
            `hoursWorked (${a.hoursWorked}) is more than the ${Math.round(spanHours * 100) / 100} h between startDateTime and endDateTime.`
          );
        }
      } else if (a.ticketID) {
        // "Today" within a day either way, as completeTicketTimes() reads
        // it: dateWorked is the person's local date, the server runs in UTC.
        const now = this.now();
        const day = Date.parse(`${a.dateWorked}T00:00:00Z`);
        const isToday = Math.abs(day - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) <= 24 * 3600 * 1000;
        if (hasStart || hasEnd || isToday) {
          checkTimeEntryHours(a.hoursWorked);
          let times;
          try {
            times = completeTicketTimes(a.startDateTime, a.endDateTime, a.hoursWorked, a.dateWorked, now);
          } catch (e) {
            throw new TimeEntryProblem(e instanceof Error ? e.message : String(e));
          }
          a.startDateTime = times.start;
          a.endDateTime = times.end;
        }
      }
    }
    delete a.roleName;
    return null;
  }

  private async resolveTimeEntryRoleID(a: Record<string, any>): Promise<number> {
    const kind: 'Ticket' | 'Task' = a.taskID ? 'Task' : 'Ticket';
    const parent = await this.loadParent(kind, a.taskID ?? a.ticketID);
    if (parent.assignedResourceRoleID != null && parent.assignedResourceID === a.resourceID) {
      return parent.assignedResourceRoleID;
    }
    return this.autotaskService.resolveRoleForResource(a.resourceID);
  }

  /**
   * Autotask requires status and priority on every new ticket and refuses
   * the whole POST without them ("Missing Required Field: status"), which a
   * caller only finds out after the write was approved. When one is omitted
   * (or null), use Autotask's own default for that field: the active
   * picklist value marked isDefaultValue. For status, fall back to New (1, a
   * system status that always exists) when none is marked or the lookup
   * fails. An explicit value always wins. Returns what was filled in, for
   * the success message. Throws, before anything is sent, only when the
   * priority is missing and Autotask has no default priority to use.
   */
  private async fillTicketDefaults(payload: Record<string, any>): Promise<string[]> {
    const used: string[] = [];
    for (const field of ['status', 'priority'] as const) {
      if (payload[field] !== undefined && payload[field] !== null) continue;
      let values: PicklistValue[] = [];
      try {
        values = await this.picklistCache.getPicklistValues('Tickets', field);
      } catch (error) {
        this.logger.warn(`Ticket ${field} picklist lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // PicklistCache keeps a failed lookup as an empty list; drop it so the
      // next ticket tries again.
      if (!values.length) this.picklistCache.clearCache('Tickets');
      const fallback = values.find(v => v.isDefaultValue)
        ?? (field === 'status' ? values.find(v => String(v.value) === '1') : undefined);
      const id = fallback ? Number(fallback.value) : NaN;
      if (Number.isInteger(id) && id > 0) {
        payload[field] = id;
        used.push(`${field} ${fallback!.label} (${id})`);
      } else if (field === 'status') {
        payload.status = 1;
        used.push('status New (1)');
      } else {
        throw new Error(
          'Autotask requires a priority on every new ticket and has no default priority set, so the ticket ' +
          'was not created. Pass priority (autotask_list_ticket_priorities lists the IDs).'
        );
      }
    }
    return used;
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

  /**
   * Shared by autotask_update_ticket and autotask_move_ticket: companyID,
   * contractID and queueID are planned against the current ticket (a company
   * change also sets the new company's default contract and drops a contact,
   * configuration item or location of the old company).
   */
  private async updateTicketWithPlan(a: Record<string, any>): Promise<{ result: any; message: string; extra?: Record<string, unknown> }> {
    const s = this.autotaskService;
    const { ticketId, ...rest } = a;
    const payload = buildTicketPayload(rest);
    // companyID, contractID and queueID are planned against the current
    // ticket: a company change also sets the new company's default
    // contract and drops a contact, configuration item or location of
    // the old company (Autotask's API does none of this by itself).
    const moving = rest.companyID !== undefined || rest.contractID !== undefined || rest.queueID !== undefined;
    let plan: TicketChangePlan | undefined;
    let ticketNumber: string | undefined;
    if (moving) {
      const ops = new TicketOps(s, this.picklistCache);
      const ticket = await ops.loadTicket(ticketId);
      ticketNumber = ticket.ticketNumber;
      plan = await ops.planTicketChange(ticket, {
        companyID: rest.companyID,
        contractID: rest.contractID,
        queueID: rest.queueID,
        contactID: rest.contactID,
      });
      // The plan decides these: only what actually changes is sent.
      delete payload.companyID;
      delete payload.queueID;
      if (plan.company) delete payload.contactID;
      Object.assign(payload, plan.payload);
    }
    await this.fillAssignedResourceRole(payload, rest.assignedResourceRoleName);
    await s.updateTicket(ticketId, payload);
    if (!plan || plan.lines.length === 0) {
      return { result: ticketId, message: `Successfully updated ticket ${ticketId}` };
    }
    const changes: Record<string, unknown> = {};
    if (plan.company) changes.company = plan.company;
    if (plan.contract) changes.contract = plan.contract;
    if (plan.queue) changes.queue = plan.queue;
    if (plan.contact) changes.contact = plan.contact;
    if (plan.cleared.length) changes.cleared = plan.cleared;
    return {
      result: ticketId,
      message: `Updated ticket ${ticketNumber ?? ticketId} (ID ${ticketId}). ${plan.lines.join(' ')}`,
      extra: { changes },
    };
  }

  /**
   * Dispatch table: maps tool names to handler functions
   */
  private getDispatchTable(): Map<string, (args: any) => Promise<{ result: any; message: string; extra?: Record<string, unknown> }>> {
    const s = this.autotaskService;
    type H = (args: any) => Promise<{ result: any; message: string; extra?: Record<string, unknown> }>;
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
        const hasWords = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '';
        const hasFilters = a.searchTerm || hasWords(a.title) || hasWords(a.text) ||
          a.companyID !== undefined || a.contactID || a.status !== undefined ||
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
      ['autotask_count_tickets', async (a) => {
        // Same filters as autotask_search_tickets (companyID/companyId both
        // read by buildTicketFilters). No zero-filter elicitation: a count
        // fetches no rows, so an unfiltered one is cheap.
        const { page: _page, pageSize: _pageSize, ...filters } = a;
        const n = await s.countTickets(filters);
        // A bare number, not an object: object results go through enhanceItems(),
        // which warms the company/resource name caches — API calls a count
        // does not need.
        return { result: n, message: `${n} tickets match` };
      }],
      ['autotask_get_ticket_details', async (a) => {
        const r = await s.getTicket(a.ticketID, a.fullDetails);
        // WYREAI-527: a ticket only carries configurationItemID, which tells
        // the model nothing on its own. Resolve the linked CI (best-effort —
        // a failed lookup must never fail the ticket fetch).
        // The contact is resolved the same way so the model gets a name, not
        // just contactID.
        if (r) {
          const [ci, contact, contract] = await Promise.all([
            typeof r.configurationItemID === 'number'
              ? this.resolveLinkedConfigurationItem(r.configurationItemID)
              : Promise.resolve(null),
            typeof r.contactID === 'number'
              ? this.resolveTicketContact(r.contactID)
              : Promise.resolve(null),
            typeof r.contractID === 'number'
              ? this.resolveTicketContract(r.contractID)
              : Promise.resolve(null),
          ]);
          if (ci) (r as Record<string, unknown>).configurationItem = ci;
          if (contact) (r as Record<string, unknown>).contact = contact;
          if (contract) (r as Record<string, unknown>).contract = contract;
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
        // AUTOTASK_DEFAULT_BILLING_CODE_ID (env mode): the same rule for the
        // work type. An explicit billingCodeID, including null, always wins.
        const usedDefaultWorkType = payload.billingCodeID === undefined && this.defaultBillingCodeId !== undefined;
        if (usedDefaultWorkType) payload.billingCodeID = this.defaultBillingCodeId;
        // AUTOTASK_DEFAULT_PRIORITY (env mode): only when the caller gave no
        // priority. It comes before the tenant's own default priority, which
        // fillTicketDefaults() still uses when this is unset.
        const usedDefaultPriority = (payload.priority === undefined || payload.priority === null) && this.defaultPriority !== undefined;
        if (usedDefaultPriority) payload.priority = this.defaultPriority;
        await this.fillAssignedResourceRole(payload, a.assignedResourceRoleName);
        const filled = await this.fillTicketDefaults(payload);
        const id = await s.createTicket(payload);
        // The ticket exists from here on: the read-back is best-effort and
        // never turns a created ticket into an error.
        const created = await this.describeCreatedTicket(id);
        // data stays the numeric ID (backward compatible); the read-back,
        // title included, is an extra `ticket` field.
        let message = createdTicketMessage(created, {
          defaultQueueUsed: usedDefaultQueue,
          defaultQueueId: this.defaultQueueId,
          defaultWorkTypeUsed: usedDefaultWorkType,
          defaultBillingCodeId: this.defaultBillingCodeId,
        });
        if (usedDefaultPriority) message += ` Default priority used (priority ${this.defaultPriority}).`;
        if (filled.length) message += ` Autotask defaults used: ${filled.join(', ')}.`;
        return { result: id, message, extra: { ticket: created } };
      }],
      ['autotask_update_ticket', async (a) => {
        // Moving to another company is autotask_move_ticket, a tool of its
        // own so it can be granted separately (e.g. to admins only).
        if (a.companyID !== undefined && a.companyID !== null) {
          throw new Error(
            'autotask_update_ticket does not move a ticket to another company, so nothing was changed. ' +
            'Use autotask_move_ticket (ticketId, companyID, optionally contractID, contactID, queueID).'
          );
        }
        return this.updateTicketWithPlan(a);
      }],
      ['autotask_move_ticket', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const companyID = requireId(a, 'companyID', 'Find the company with autotask_search_companies.');
        const move: Record<string, any> = { ticketId, companyID };
        for (const field of ['contractID', 'contactID', 'queueID'] as const) {
          if (a[field] !== undefined) move[field] = a[field];
        }
        return this.updateTicketWithPlan(move);
      }],
      ['autotask_complete_ticket', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        if (typeof a.hoursWorked !== 'number' || !Number.isFinite(a.hoursWorked) || a.hoursWorked <= 0 || a.hoursWorked > 24) {
          throw new Error('hoursWorked must be a number above 0 and at most 24.');
        }
        if (typeof a.dateWorked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.dateWorked) || Number.isNaN(Date.parse(a.dateWorked))) {
          throw new Error('dateWorked must be a date as YYYY-MM-DD.');
        }
        if (typeof a.summaryNotes !== 'string' || a.summaryNotes.trim() === '') {
          throw new Error('summaryNotes is required: what was done (the customer-visible time entry summary).');
        }
        for (const field of ['internalNotes', 'resolution', 'resourceName', 'roleName'] as const) {
          if (a[field] !== undefined && typeof a[field] !== 'string') throw new Error(`${field} must be a string.`);
        }
        if (a.assignIfUnassigned !== undefined && typeof a.assignIfUnassigned !== 'boolean') {
          throw new Error('assignIfUnassigned must be true or false.');
        }
        if (a.status !== undefined) requireId(a, 'status', 'Use autotask_list_ticket_statuses for status IDs.');
        if (a.roleID !== undefined) requireId(a, 'roleID', 'Use autotask_search_resource_roles for role IDs.');
        const times = completeTicketTimes(a.startDateTime, a.endDateTime, a.hoursWorked, a.dateWorked, this.now());
        if (a.resourceID === undefined && (typeof a.resourceName !== 'string' || a.resourceName.trim() === '')) {
          throw new Error('Give resourceID or resourceName: who did the work.');
        }
        let resourceID: number;
        if (a.resourceID !== undefined) {
          resourceID = requireId(a, 'resourceID', 'Use autotask_search_resources for resource IDs.');
        } else {
          const resource = await s.resolveResourceByName(a.resourceName.trim());
          if (!resource) throw new Error(`No resource found matching "${a.resourceName}"`);
          resourceID = resource.id;
        }
        const ticket = await s.getTicket(ticketId);
        if (!ticket) throw new Error(`No ticket found with ID ${ticketId}.`);
        const status = a.status ?? await this.completeStatusId();
        const roleID: number = a.roleID
          ?? (a.roleName
            ? await s.resolveRoleForResource(resourceID, a.roleName)
            : await this.resolveTimeEntryRoleID({ ticketID: ticketId, resourceID }));

        const entry: Record<string, unknown> = {
          ticketID: ticketId,
          resourceID,
          roleID,
          dateWorked: a.dateWorked,
          startDateTime: times.start,
          endDateTime: times.end,
          hoursWorked: a.hoursWorked,
          summaryNotes: a.summaryNotes.trim(),
        };
        if (a.internalNotes) entry.internalNotes = a.internalNotes;
        const timeEntryId = await s.createTimeEntry(entry as any);

        const update: Record<string, unknown> = { status };
        const assign = ticket.assignedResourceID == null && a.assignIfUnassigned !== false;
        if (assign) {
          update.assignedResourceID = resourceID;
          update.assignedResourceRoleID = roleID;
        }
        if (a.resolution) update.resolution = a.resolution;
        const label = ticket.ticketNumber ?? String(ticketId);
        try {
          await s.updateTicket(ticketId, update as any);
        } catch (e) {
          const prefix =
            `Time entry ${timeEntryId} (${a.hoursWorked} h) was created on ticket ${label}, but the ticket update failed, ` +
            'so its status and assignment are unchanged. Do not run autotask_complete_ticket again (it would log the time twice); ' +
            'set the status with autotask_update_ticket. ';
          if (e instanceof Error) {
            e.message = prefix + e.message;
            throw e;
          }
          throw new Error(prefix + String(e), { cause: e });
        }
        return {
          result: timeEntryId,
          message:
            `Logged ${a.hoursWorked} h on ticket ${label} (time entry ${timeEntryId})` +
            (assign ? `, assigned it to resource ${resourceID} (role ${roleID})` : '') +
            ` and set its status to ${status}${a.resolution ? ' with a resolution' : ''}.`,
        };
      }],
      ['autotask_merge_ticket', async (a) => {
        const ops = new TicketOps(s, this.picklistCache);
        const plan = await ops.planMerge(a.sourceTicketId, a.targetTicketId, noteOptions(a));
        const outcome = await ops.executeMerge(plan);
        const message = mergeReport(outcome, plan);
        // A partial merge is an error result, never a success: the report
        // says what was done, what failed and that a re-run finishes it.
        if (!outcome.ok) throw new TicketOpsError(message);
        return {
          result: { sourceTicketId: plan.source.id, targetTicketId: plan.target.id, done: outcome.done, skipped: outcome.skipped },
          message,
        };
      }],
      ['autotask_preview_ticket_merge', async (a) => {
        const ops = new TicketOps(s, this.picklistCache);
        let plan;
        try {
          plan = await ops.planMerge(a.sourceTicketId, a.targetTicketId, noteOptions(a));
        } catch (e) {
          // A refusal (the same ticket twice, a ticket that does not exist) is
          // a preview result, not a tool error, so an approval guard reading
          // canMerge can refuse the proposal.
          if (!(e instanceof TicketOpsError)) throw e;
          return {
            result: { canMerge: false, blockers: [e.message], warnings: [] },
            message: `autotask_merge_ticket would refuse this merge: ${e.message}`,
          };
        }
        const preview = TicketOps.describePlan(plan);
        const message = preview.canMerge
          ? `Merging ${plan.source.ticketNumber} into ${plan.target.ticketNumber} is possible. Nothing was changed.`
          : `autotask_merge_ticket would refuse this merge: ${preview.blockers.join(' ')}`;
        return { result: preview, message };
      }],
      ['autotask_get_company_default_contract', async (a) => {
        const id = a.companyID;
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
          throw new Error('companyID is required and must be a non-negative integer');
        }
        const company = await s.getCompany(id);
        if (!company) return { result: null, message: '' };
        const ops = new TicketOps(s, this.picklistCache);
        const name = company.companyName || `company ${id}`;
        const [onMove, active] = await Promise.all([ops.contractOnMove(id, name), ops.activeContracts(id)]);
        const result = {
          companyName: name,
          defaultContract: onMove.to.id === null ? null : { id: onMove.to.id, contractName: onMove.to.name },
          contractOnMove: onMove.to.id === null
            ? `no contract: ${name} has no default contract`
            : `${onMove.to.name} (ID ${onMove.to.id}), the default contract of ${name}`,
          activeContracts: active.map(c => ({
            id: c.id, contractName: c.contractName, isDefaultContract: c.isDefaultContract === true,
          })),
        };
        return { result, message: `When a ticket moves to ${name}, its contract becomes: ${result.contractOnMove}` };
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
        const prompt = await this.prepareTimeEntry(a);
        if (prompt) return { result: null, message: prompt };
        const id = await s.createTimeEntry(a); return { result: id, message: `Successfully created time entry with ID: ${id}` };
      }],
      ['autotask_check_time_entry', async (a) => {
        // Read-only: the same preparation as autotask_create_time_entry, on a
        // copy, without creating anything. Problems with the input come back
        // as canCreate false (an approval guard reads it); a failed API call is
        // a tool error, so a guard lets the write through as "could not check".
        const entry: Record<string, any> = { ...a };
        const problems: string[] = [];
        try {
          const prompt = await this.prepareTimeEntry(entry);
          if (prompt) problems.push(prompt);
        } catch (e) {
          if (!(e instanceof TimeEntryProblem)) throw e;
          problems.push(e.message);
        }
        const canCreate = problems.length === 0;
        const result = {
          canCreate,
          problems,
          resourceID: entry.resourceID ?? null,
          roleID: entry.roleID ?? null,
          internalBillingCodeID: entry.internalBillingCodeID ?? null,
          startDateTime: entry.startDateTime ?? null,
          endDateTime: entry.endDateTime ?? null,
        };
        return {
          result,
          message: canCreate
            ? 'autotask_create_time_entry would accept this entry. Nothing was created.'
            : `autotask_create_time_entry would not create this entry: ${problems.join(' ')}`,
        };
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
      ['autotask_update_configuration_item', async (a) => {
        const id = requireId(a, 'id', 'Find it with autotask_search_configuration_items.');
        const wanted: Record<string, unknown> = {};
        if (a.productID !== undefined) wanted.productID = requireId(a, 'productID', 'Find it with autotask_search_products.');
        for (const f of ['serialNumber', 'referenceTitle'] as const) {
          if (a[f] === undefined) continue;
          if (typeof a[f] !== 'string' || a[f].trim() === '') throw new Error(`${f} must be a non-empty string.`);
          wanted[f] = a[f].trim();
        }
        if (Object.keys(wanted).length === 0) {
          throw new Error('Give at least one of productID, serialNumber or referenceTitle. Nothing was changed.');
        }
        const ci = await s.getConfigurationItem(id);
        if (!ci) throw new Error(`Configuration item ${id} was not found. Nothing was changed.`);
        if (wanted.productID !== undefined) {
          const product = await s.getProduct(wanted.productID as number);
          if (!product) throw new Error(`Product ${wanted.productID} was not found. Nothing was changed.`);
          if (product.isActive === false) throw new Error(`Product ${wanted.productID} is inactive. Nothing was changed.`);
        }
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        for (const [f, v] of Object.entries(wanted)) {
          const current = (ci as Record<string, unknown>)[f];
          if (current !== v) changes[f] = { from: current ?? null, to: v };
        }
        if (Object.keys(changes).length === 0) {
          return { result: { id, updated: false, changes }, message: `Configuration item ${id} already has these values. Nothing was changed.` };
        }
        const updates = Object.fromEntries(Object.entries(changes).map(([f, c]) => [f, c.to]));
        try {
          await s.updateConfigurationItem(id, updates);
        } catch (e) {
          withVendorHint(e, `Sent PATCH /ConfigurationItems with ${JSON.stringify({ id, ...updates })}.`);
        }
        return { result: { id, updated: true, changes }, message: `Updated configuration item ${id}: ${Object.keys(changes).join(', ')}.` };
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
      ['autotask_get_contracts_recurring_lines', async (a) => {
        const r = await s.getContractsRecurringLines({ contractIDs: a.contractIDs, companyID: a.companyID, activeOn: a.activeOn, includeLines: a.includeLines });
        const missing = r.notFound.length > 0 ? `; not found: ${r.notFound.join(', ')}` : '';
        return { result: r, message: `${r.contractCount} contracts, ${r.monthlyTotal.toFixed(2)}/month as of ${r.activeOn}${missing}` };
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
        const taskData = { ...a, taskType: a.taskType ?? 1 };
        const id = await s.createTask(taskData); return { result: id, message: `Successfully created task with ID: ${id}` };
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
        const id = await s.createTicketNote(a.ticketId, {
          title: a.title || 'Note',
          description: a.description,
          noteType: a.noteType,
          publish: a.publish
        });
        return { result: id, message: `Created ticket note ${id} on ticket ID ${a.ticketId}` };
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
        await s.updateTicketChecklistItem(a.ticketId, a.itemId, {
          itemName: a.itemName,
          isCompleted: a.isCompleted,
          position: a.position
        });
        return { result: a.itemId, message: `Successfully updated ticket checklist item ${a.itemId}` };
      }],
      ['autotask_delete_ticket_checklist_item', async (a) => {
        await s.deleteTicketChecklistItem(a.ticketId, a.itemId);
        return { result: a.itemId, message: `Successfully deleted ticket checklist item ${a.itemId}` };
      }],
      // Checklist libraries
      ['autotask_search_checklist_libraries', async (a) => {
        let r: Awaited<ReturnType<AutotaskService['searchChecklistLibraries']>>;
        try {
          r = await s.searchChecklistLibraries({ name: a.name, activeOnly: a.activeOnly, pageSize: a.pageSize });
        } catch (e) {
          if (isPermissionError(e)) withVendorHint(e, CHECKLIST_LIBRARY_PERMISSION_HINT);
          throw e;
        }
        return { result: r, message: `Found ${r.length} checklist libraries` };
      }],
      ['autotask_create_checklist_library', async (a) => {
        if (typeof a.name !== 'string' || a.name.trim() === '') {
          throw new Error('name is required and must be a non-empty string.');
        }
        const name = a.name.trim();
        if (name.length > CHECKLIST_LIBRARY_NAME_MAX) throw new Error(`name must be at most ${CHECKLIST_LIBRARY_NAME_MAX} characters (Autotask's limit).`);
        if (a.description !== undefined && typeof a.description !== 'string') {
          throw new Error('description must be a string.');
        }
        if (typeof a.description === 'string' && a.description.length > CHECKLIST_LIBRARY_DESCRIPTION_MAX) {
          throw new Error(`description must be at most ${CHECKLIST_LIBRARY_DESCRIPTION_MAX} characters (Autotask's limit).`);
        }
        const entityType = CHECKLIST_LIBRARY_ENTITY_TYPES[a.appliesTo ?? 'ticket'];
        if (entityType === undefined) throw new Error('appliesTo must be "ticket", "task" or "both".');
        if (a.isActive !== undefined && typeof a.isActive !== 'boolean') throw new Error('isActive must be true or false.');
        const items = checklistLibraryItems(a.items);
        let existing: Awaited<ReturnType<AutotaskService['findChecklistLibrariesByName']>>;
        try {
          existing = await s.findChecklistLibrariesByName(name);
        } catch (e) {
          // This read runs before the create, so its failure (often a permission 500) means nothing was written.
          withVendorHint(e, `Nothing was created: the duplicate-name check failed before the create was sent. ${checklistLibraryHint(e, 'Check the API user\'s access to checklist libraries.')}`);
        }
        const same = existing.find(l => typeof l.name === 'string' && l.name.trim().toLowerCase() === name.toLowerCase());
        if (same) {
          throw new Error(
            `A checklist library named "${same.name}" already exists (ID ${same.id}${same.isActive === false ? ', inactive' : ''}). ` +
            'Nothing was created. Add items to it with autotask_add_checklist_library_items, or pick another name.'
          );
        }
        let libraryId: number;
        const isActive = a.isActive ?? true;
        try {
          libraryId = await s.createChecklistLibrary({ name, description: a.description, entityType, isActive });
        } catch (e) {
          // What was sent, so the next failure says why. No credentials are in the body.
          const sent = JSON.stringify({
            name,
            entityType,
            isActive,
            ...(a.description !== undefined ? { description: `(${a.description.length} chars)` } : {}),
          });
          withVendorHint(
            e,
            `${checklistLibraryHint(e, 'Creating a checklist library needs admin rights for checklist libraries in the API user\'s security level.')} ` +
              `Sent POST /ChecklistLibraries with ${sent}.`
          );
        }
        await addLibraryItems(s, libraryId!, items, `Created checklist library ${libraryId!}`);
        return {
          result: libraryId!,
          message: `Created checklist library ${libraryId!} "${name}" with ${items.length} item(s). Apply it with autotask_apply_ticket_checklist_library.`,
        };
      }],
      ['autotask_add_checklist_library_items', async (a) => {
        const libraryId = requireId(a, 'checklistLibraryId', 'Find it with autotask_search_checklist_libraries.');
        const items = checklistLibraryItems(a.items);
        await addLibraryItems(s, libraryId, items, `Checklist library ${libraryId}`);
        return {
          result: libraryId,
          message: `Added ${items.length} item(s) to checklist library ${libraryId}.`,
        };
      }],
      ['autotask_apply_ticket_checklist_library', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const libraryId = requireId(a, 'checklistLibraryId', 'Find it with autotask_search_checklist_libraries.');
        try {
          const id = await s.applyChecklistLibraryToTicket(ticketId, libraryId);
          return {
            result: id,
            message: `Applied checklist library ${libraryId} to ticket ${ticketId}. Call autotask_search_ticket_checklist_items to see the items.`,
          };
        } catch (e) {
          withVendorHint(e, 'Check that the library is active (autotask_search_checklist_libraries), that the ticket checklist stays within 40 items, and that the API user has ticket checklist permissions.');
        }
      }],
      // Ticket additional contacts
      ['autotask_list_ticket_additional_contacts', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const r = await s.listTicketAdditionalContacts(ticketId);
        return { result: r, message: `Ticket ${ticketId} has ${r.length} additional contacts` };
      }],
      ['autotask_add_ticket_additional_contact', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const contactId = requireId(a, 'contactId', 'Find the contact with autotask_search_contacts.');
        try {
          const id = await s.addTicketAdditionalContact(ticketId, contactId);
          return { result: id, message: `Added contact ${contactId} to ticket ${ticketId} as an additional contact` };
        } catch (e) {
          withVendorHint(e, 'The contact must belong to the ticket\'s company, must not already be on the ticket, and a ticket allows at most 30 additional contacts. Check with autotask_list_ticket_additional_contacts.');
        }
      }],
      ['autotask_remove_ticket_additional_contact', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const contactId = requireId(a, 'contactId', 'Use the contactID from autotask_list_ticket_additional_contacts.');
        const linkId = await s.removeTicketAdditionalContact(ticketId, contactId);
        if (linkId === null) {
          throw new Error(`Contact ${contactId} is not an additional contact on ticket ${ticketId}, so nothing was removed. Call autotask_list_ticket_additional_contacts to see the current list (the primary contact is the ticket's contactID and is changed with autotask_update_ticket).`);
        }
        return { result: contactId, message: `Removed contact ${contactId} from ticket ${ticketId}'s additional contacts` };
      }],
      // Ticket additional configuration items
      ['autotask_list_ticket_additional_configuration_items', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const r = await s.listTicketAdditionalConfigurationItems(ticketId);
        return { result: r, message: `Ticket ${ticketId} has ${r.length} additional configuration items` };
      }],
      ['autotask_add_ticket_additional_configuration_item', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const ciId = requireId(a, 'configurationItemId', 'Find the configuration item with autotask_search_configuration_items.');
        try {
          const id = await s.addTicketAdditionalConfigurationItem(ticketId, ciId);
          return { result: id, message: `Added configuration item ${ciId} to ticket ${ticketId} as an additional configuration item` };
        } catch (e) {
          withVendorHint(e, 'The configuration item must be active, belong to the ticket\'s company, and not already be on the ticket as its primary or an additional item; a ticket allows at most 100. Check with autotask_list_ticket_additional_configuration_items.');
        }
      }],
      ['autotask_remove_ticket_additional_configuration_item', async (a) => {
        const ticketId = requireId(a, 'ticketId', 'Find the ticket with autotask_search_tickets.');
        const ciId = requireId(a, 'configurationItemId', 'Use the configurationItemID from autotask_list_ticket_additional_configuration_items.');
        const linkId = await s.removeTicketAdditionalConfigurationItem(ticketId, ciId);
        if (linkId === null) {
          throw new Error(`Configuration item ${ciId} is not an additional configuration item on ticket ${ticketId}, so nothing was removed. Call autotask_list_ticket_additional_configuration_items to see the current list (the primary one is the ticket's configurationItemID and is changed with autotask_update_ticket).`);
        }
        return { result: ciId, message: `Removed configuration item ${ciId} from ticket ${ticketId}'s additional configuration items` };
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
        const id = await s.createCompanyNote(a.companyId, { title: a.title, description: a.description, actionType: a.actionType });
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
      ['autotask_add_attachments', async (a) => {
        // Every argument is checked before anything is sent. `data` (base64 file content)
        // is never logged or returned: only titles and sizes.
        const { parentType, parentId, publish, files, totalBytes } = validateAttachmentUploads(a);
        const what = ATTACHMENT_PARENTS[parentType].label;
        this.logger.info(
          `autotask_add_attachments invoked: parentType=${parentType} parentId=${parentId} files=${files.length} bytes=${totalBytes}`
        );
        const record = await s.getAttachmentParent(parentType, parentId);
        if (!record) {
          throw new Error(`No ${what} found with ID ${parentId}. Nothing was uploaded.`);
        }
        const parentLabel = attachmentParentLabel(parentType, parentId, record);
        const results: Array<{
          title: string; sizeBytes: number; outcome: 'added' | 'failed'; attachmentId?: number; error?: string; maybeSaved?: boolean;
        }> = [];
        // In order, one POST each; a failure is recorded and the next file still goes.
        for (const f of files) {
          try {
            const attachmentId = await s.createAttachment(parentType, parentId, {
              title: f.title,
              fullPath: f.fullPath,
              data: f.data,
              ...(f.contentType ? { contentType: f.contentType } : {}),
              publish,
            }, 'autotask_add_attachments');
            results.push({ title: f.title, sizeBytes: f.sizeBytes, outcome: 'added', attachmentId });
          } catch (error) {
            // Autotask answered 4xx (429 included) or the local rate-limit gate refused it: not
            // saved. Anything else (5xx, network error, timeout, no attachment ID in the reply)
            // may have been saved, so it must be checked before it is sent again.
            const status = vendorStatus(error);
            const rejected = error instanceof AutotaskRateLimitError || (status !== undefined && status >= 400 && status < 500);
            results.push({
              title: f.title, sizeBytes: f.sizeBytes, outcome: 'failed', error: attachmentErrorText(error),
              ...(rejected ? {} : { maybeSaved: true }),
            });
          }
        }
        const added = results.filter(r => r.outcome === 'added').length;
        const failed = results.length - added;
        const maybeSaved = results.filter(r => r.maybeSaved).length;
        const check = ATTACHMENT_SEARCH_TOOL[parentType];
        let message = failed === 0
          ? `Added ${added} attachment${added === 1 ? '' : 's'} to ${parentLabel}.`
          : `Added ${added} of ${results.length} attachments to ${parentLabel}; ${failed} failed (see files[].error). ` +
            'Do not send the whole call again: the files that were added would be added again.';
        if (maybeSaved > 0) {
          message += ` ${maybeSaved} of the failed files (maybeSaved: true) may have been saved anyway (no clear answer from Autotask): ` +
            `check the ${what}'s attachments${check ? ` with ${check}` : ' in Autotask'} before sending them again.`;
        } else if (failed > 0) {
          message += ' Autotask refused the failed files, so they were not saved.';
        }
        return {
          result: {
            parent: { type: parentType, id: parentId, label: parentLabel },
            publish,
            requested: results.length,
            added,
            failed,
            totalBytes,
            files: results,
          },
          message,
        };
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
      ['autotask_check_product', async (a) => {
        // Read-only. Problems come back as canCreate false (an approval guard reads it);
        // a failed API call is a tool error.
        const plan = await planProduct(s, a);
        return {
          result: { canCreate: plan.canCreate, problems: plan.problems, existing: plan.existing, wouldSend: plan.body },
          message: plan.canCreate
            ? 'autotask_create_product would create this product. Nothing was created.'
            : `autotask_create_product would not create this product: ${plan.problems.join(' ')}`,
        };
      }],
      ['autotask_create_product', async (a) => {
        let plan: ProductPlan;
        try {
          plan = await planProduct(s, a);
        } catch (e) {
          withVendorHint(e, 'Nothing was created: the duplicate check failed before the create was sent.');
        }
        if (plan!.existing.length > 0) {
          return {
            result: { created: false, existing: plan!.existing },
            message: `No create needed: ${plan!.problems.join(' ')}`,
          };
        }
        if (!plan!.canCreate || !plan!.body) {
          throw new Error(`Nothing was created. ${plan!.problems.join(' ')}`);
        }
        let id: number;
        try {
          id = await s.createProduct(plan!.body);
        } catch (e) {
          withVendorHint(
            e,
            `Creating a product needs product rights in the API user's security level. Sent POST /Products with ${JSON.stringify(plan!.body)}.`
          );
        }
        return {
          result: { created: true, product: compactProduct({ ...plan!.body, id: id! }) },
          message: `Created product ${id!} "${plan!.body.name}". Set it on configuration items with autotask_update_configuration_item.`,
        };
      }],

      // Company locations
      ['autotask_check_company_location', async (a) => {
        // Read-only. Problems come back as canCreate false (an approval guard reads it).
        const plan = await planCompanyLocation(s, a);
        return {
          result: { canCreate: plan.canCreate, problems: plan.problems, existing: plan.existing, company: plan.company, wouldSend: plan.body },
          message: plan.canCreate
            ? 'autotask_create_company_location would create this location. Nothing was created.'
            : `autotask_create_company_location would not create this location: ${plan.problems.join(' ')}`,
        };
      }],
      ['autotask_create_company_location', async (a) => {
        let plan: LocationPlan;
        try {
          plan = await planCompanyLocation(s, a);
        } catch (e) {
          withVendorHint(e, 'Nothing was created: the duplicate check failed before the create was sent.');
        }
        if (!plan!.canCreate || !plan!.body || !plan!.company) {
          if (plan!.existing.length > 0) {
            return { result: { created: false, existing: plan!.existing }, message: `No create needed: ${plan!.problems.join(' ')}` };
          }
          throw new Error(`Nothing was created. ${plan!.problems.join(' ')}`);
        }
        let id: number;
        try {
          id = await s.createCompanyLocation(plan!.company.id, plan!.body);
        } catch (e) {
          withVendorHint(
            e,
            `Creating a location needs company edit rights in the API user's security level. Sent POST /Companies/${plan!.company.id}/Locations with ${JSON.stringify(plan!.body)}.`
          );
        }
        const where = plan!.company.name ? `${plan!.company.name} (${plan!.company.id})` : `company ${plan!.company.id}`;
        return {
          result: { created: true, location: { id: id!, companyID: plan!.company.id, ...plan!.body } },
          message: `Created location ${id!} "${plan!.body.name}" at ${where}${plan!.body.isPrimary ? ' as its primary location' : ''}.`,
        };
      }],

      ['autotask_get_company_location', async (a) => {
        const id = a.id;
        if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
          throw new Error(`id is required and must be a positive integer location ID (got ${JSON.stringify(id)}).`);
        }
        const loc = await s.getCompanyLocation(id);
        if (!loc) throw new Error(`Location ${id} was not found.`);
        return { result: loc, message: `Location ${id} "${loc.name}" (company ${loc.companyID})` };
      }],
      ['autotask_check_company_location_update', async (a) => {
        // Read-only. Problems come back as canUpdate false (an approval guard reads it).
        const plan = await planCompanyLocationUpdate(s, a);
        const canUpdate = plan.problems.length === 0 && plan.location !== null;
        const loc = plan.location;
        return {
          result: {
            canUpdate, problems: plan.problems, changes: plan.diff,
            location: loc && { id: loc.id, name: loc.name, companyID: loc.companyID, isPrimary: loc.isPrimary },
          },
          message: canUpdate
            ? 'autotask_update_company_location would make these changes. Nothing was changed.'
            : `autotask_update_company_location would not make this change: ${plan.problems.join(' ')}`,
        };
      }],
      ['autotask_update_company_location', async (a) => {
        let plan: Awaited<ReturnType<typeof planCompanyLocationUpdate>>;
        try {
          plan = await planCompanyLocationUpdate(s, a);
        } catch (e) {
          withVendorHint(e, 'Nothing was changed: reading the location failed.');
        }
        if (plan!.problems.length > 0 || !plan!.location) throw new Error(`Nothing was changed. ${plan!.problems.join(' ')}`);
        const loc = plan!.location;
        try {
          await s.updateCompanyLocation(loc.companyID as number, loc.id as number, plan!.changes);
        } catch (e) {
          withVendorHint(e, `Sent PATCH /Companies/${loc.companyID}/Locations with ${JSON.stringify({ id: loc.id, ...plan!.changes })}.`);
        }
        const what = plan!.diff.map(d => `${d.field} ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}`).join(', ');
        return {
          result: { updated: true, id: loc.id, companyID: loc.companyID, changes: plan!.diff },
          message: `Updated location ${loc.id} "${loc.name}" (company ${loc.companyID}): ${what}.`,
        };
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
      ['autotask_list_queues', async () => {
        const queues = await this.picklistCache.getQueues();
        return { result: queues.map(q => ({ id: q.value, name: q.label, isActive: q.isActive })), message: `Found ${queues.length} queues` };
      }],
      ['autotask_list_ticket_statuses', async () => {
        const statuses = await this.picklistCache.getTicketStatuses();
        return { result: statuses.map(s => ({ id: s.value, name: s.label, isActive: s.isActive })), message: `Found ${statuses.length} ticket statuses` };
      }],
      ['autotask_list_billing_codes', async (a) => {
        const codes = await s.searchBillingCodes({
          name: typeof a.name === 'string' && a.name.trim() !== '' ? a.name.trim() : undefined,
          isActive: a.isActive === undefined ? true : a.isActive,
          useType: typeof a.useType === 'number' ? a.useType : undefined,
        });
        // Best-effort label for useType; a failed lookup never fails the list.
        let useTypeLabels = new Map<string, string>();
        try {
          const values = await this.picklistCache.getPicklistValues('BillingCodes', 'useType');
          useTypeLabels = new Map(values.map(v => [String(v.value), v.label]));
        } catch (error) {
          this.logger.debug('Could not load BillingCodes.useType labels:', error);
        }
        const result = codes.map(c => ({
          id: c.id,
          name: c.name,
          useType: c.useType,
          ...(useTypeLabels.has(String(c.useType)) && { useTypeName: useTypeLabels.get(String(c.useType)) }),
          isActive: c.isActive,
        }));
        return { result, message: `Found ${result.length} billing codes` };
      }],
      ['autotask_list_ticket_priorities', async () => {
        const priorities = await this.picklistCache.getTicketPriorities();
        return { result: priorities.map(p => ({ id: p.value, name: p.label, isActive: p.isActive })), message: `Found ${priorities.length} ticket priorities` };
      }],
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
        const fields = await this.picklistCache.getFields(entityType);
        if (typeof rawFieldName === 'string' && rawFieldName.length > 0) {
          const field = fields.find(f => f.name?.toLowerCase() === rawFieldName.toLowerCase());
          return { result: field || null, message: field ? `Field info for ${rawEntityType}.${rawFieldName}` : `Field '${rawFieldName}' not found on ${rawEntityType}` };
        }
        const summary = fields.map(f => ({ name: f.name, dataType: f.dataType, isRequired: f.isRequired, isPickList: f.isPickList, isQueryable: f.isQueryable, picklistValueCount: f.picklistValues?.length || 0 }));
        if (a.includeEntityInfo === true) {
          const [entityInformation, udfs] = await Promise.all([
            s.getEntityInformation(entityType),
            s.getUserDefinedFields(entityType),
          ]);
          const userDefinedFields = udfs.map((u: any) => ({ name: u.name, dataType: u.dataType, isRequired: u.isRequired || false, isPickList: u.isPickList || false, picklistValueCount: u.picklistValues?.length || 0 }));
          return {
            result: { entityType, entityInformation, fields: summary, userDefinedFields },
            message: `Found ${fields.length} fields and ${userDefinedFields.length} user-defined fields for ${entityType}`,
          };
        }
        return { result: summary, message: `Found ${fields.length} fields for ${rawEntityType}` };
      }],

      // Generic entity reads (any entity; read-only)
      ...genericEntityHandlers(s),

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
          contractId: a.contractId,
          noContract: a.noContract,
          contractType: a.contractType,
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
    this.logger.debug(`Calling tool: ${name}`, redactArgsForLog(args));

    try {
      const handler = this.getDispatchTable().get(name);
      if (!handler) throw new Error(`Unknown tool: ${name}`);

      assertNoHiddenValues(args);
      const outcome = await handler(args);
      const { message } = outcome;
      // Passwords and keys kept in Autotask fields are hidden here, once, for every tool.
      const result = hideSecretFields(outcome.result);
      const extra = hideSecretFields(outcome.extra);

      // Check for empty/not-found results and return explicit error to prevent hallucination
      const notFoundMsg = this.buildNotFoundMessage(name, args, result);
      if (notFoundMsg) {
        this.logger.debug(`Not-found result for ${name}: ${notFoundMsg}`);
        return errorToolResult({ error: notFoundMsg, tool: name });
      }

      // Format and enhance response
      let responseText: string;
      if (GENERIC_ENTITY_TOOL_SET.has(name) || (name === 'autotask_get_field_info' && args.includeEntityInfo === true)) {
        // Raw rows or metadata of any entity: returned as Autotask sent them,
        // without the company/resource name lookups the typed tools add.
        responseText = JSON.stringify({ message, data: result });
      } else if (COMPACT_SEARCH_TOOLS.has(name) && Array.isArray(result)) {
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
      } else if (result && typeof result === 'object' && !Array.isArray(result)) {
        const enhanced = await this.enhanceItems([result]);
        const data = enhanced[0] || result;
        // MCP Apps: attach the normalized card payload the ui:// ticket card
        // renders from. Best-effort — a null card just means no UI surface.
        if (name === 'autotask_get_ticket_details') {
          // WYREAI-527: the model only sees `content`, not structuredContent,
          // so the text must carry the ticket itself (description, linked CI,
          // dates, people, notes), whether or not a card could be built.
          // Notes are fetched once here and shared with the card.
          // Time entries likewise: read once, shared by the text and the card.
          const resolveName = async (resourceId: number) =>
            (await this.getMappingService()).getResourceName(resourceId);
          const [recentNotes, timeEntries]: [RecentTicketNotes, TicketTimeEntries] = typeof data.id === 'number'
            ? await Promise.all([
              fetchRecentTicketNotes(data.id, this.autotaskService, this.logger, resolveName),
              fetchTicketTimeEntries(data.id, this.autotaskService, this.logger, resolveName),
            ])
            : [{ notes: [] }, { entries: [], count: 0, totalHours: 0 }];
          const card = await buildTicketCard(
            data, this.picklistCache, this.autotaskService, this.logger, recentNotes, timeEntries, resolveName);
          if (card) data._card = card;
          this.logger.debug(`Successfully executed tool: ${name}`);
          return {
            content: [{ type: 'text', text: formatTicketDetailsText(data, card, recentNotes, timeEntries) }],
            structuredContent: { message, data },
          };
        }
        this.logger.debug(`Successfully executed tool: ${name}`);
        responseText = JSON.stringify({ message, data });
      } else {
        responseText = JSON.stringify({ message, data: result, ...(extra ?? {}) });
      }

      this.logger.debug(`Successfully executed tool: ${name}`);
      return { content: [{ type: 'text', text: responseText }] };

    } catch (error) {
      this.logger.error(`Tool execution failed for ${name}:`, error);
      // Surface rate-limit errors with a typed envelope so LLM clients can
      // distinguish them from generic failures and stop retrying. Issue #91.
      if (error instanceof AutotaskRateLimitError) {
        return errorToolResult({
          error_type: 'rate_limited',
          error: error.message,
          retry_after_seconds: error.retryAfterSeconds,
          tool: name,
          // Belt-and-suspenders for LLM clients that don't parse error_type.
          instruction: 'Do not retry this call immediately or in a loop. Wait at least retry_after_seconds before trying again, and ask the user whether to narrow the query (e.g. filter by date range, company, or ticket ID).',
        });
      }
      return errorToolResult({
        error: error instanceof Error ? error.message : 'Unknown error',
        tool: name,
      });
    }
  }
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
  timeEntries?: TicketTimeEntries,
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

  if (timeEntries) {
    if (timeEntries.unavailable) {
      const status = timeEntries.unavailable.status;
      lines.push('', `Time entries: unavailable (the Autotask time entries lookup failed${status !== undefined ? ` with HTTP ${status}` : ''}; the ticket may still have time logged)`);
    } else if (timeEntries.count === 0) {
      lines.push('', 'Time entries: none');
    } else {
      const shown = timeEntries.entries.length < timeEntries.count
        ? `, newest ${timeEntries.entries.length} shown`
        : '';
      lines.push('', timeEntries.partial
        ? `Time entries (at least ${timeEntries.count}, at least ${timeEntries.totalHours} h in total; only the first ${timeEntries.count} Autotask returned were read, so newer entries may be missing; use autotask_search_time_entries with page for the rest):`
        : `Time entries (${timeEntries.count}, ${timeEntries.totalHours} h in total${shown}):`);
      for (const e of timeEntries.entries) {
        const who = join([e.dateWorked ? String(e.dateWorked).slice(0, 10) : undefined, e.resource, `${e.hoursWorked} h`]);
        lines.push(`- ${who}: ${e.summary || '(no summary)'}`);
      }
    }
  }

  const hiddenNote = recentNotes.hidden
    ? `; ${recentNotes.hidden} workflow-rule and other system notes left out, autotask_search_ticket_notes lists every note`
    : '';
  if (notes.length > 0) {
    lines.push('', `Recent notes (${notes.length}, newest first${hiddenNote}):`);
    for (const note of notes) {
      const by = join([note.createdAt, note.author]);
      lines.push(`- ${by ? `[${by}] ` : ''}${note.title ? `${note.title}: ` : ''}${note.description}`);
    }
  } else if (recentNotes.unavailable) {
    // A failed fetch is not "no notes": say so, with the vendor status.
    const status = recentNotes.unavailable.status;
    lines.push('', `Recent notes: unavailable (the Autotask notes lookup failed${status !== undefined ? ` with HTTP ${status}` : ''}; the ticket may still have notes)`);
  } else {
    lines.push('', `Recent notes: none${hiddenNote ? ` from people${hiddenNote}` : ''}`);
  }
  if (recentNotes.partial) {
    lines.push('(The ticket has more notes than were read, so newer notes may be missing; use autotask_search_ticket_notes.)');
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