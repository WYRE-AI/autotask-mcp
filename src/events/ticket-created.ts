import { AutotaskRateLimitError } from '../services/autotask-http.js';
import type { AutotaskService } from '../services/autotask.service.js';
import {
  createdEventId,
  credentialRejected,
  defineEvent,
  idSetSchema,
  invalidParams,
  rateLimited,
  truncateText,
  type Candidate,
  type PollContext,
} from '../vendor/mcp-events-kit/index.js';

function integerIds(ids: Set<string> | undefined): number[] | undefined {
  if (!ids) return undefined;
  const values = Array.from(ids, Number);
  if (values.some(value => !Number.isInteger(value))) {
    throw invalidParams('priority and companyId must be integer IDs');
  }
  // Keep the kit's post-query comparison aligned with the numeric vendor filters.
  ids.clear();
  for (const value of values) ids.add(String(value));
  return values;
}

const stringField = { type: 'string' };
const idObject = { type: 'object', required: ['id'], properties: { id: stringField } };

export const ticketCreated = defineEvent({
  name: 'ticket.created',
  title: 'Ticket created',
  description: 'Fires when a ticket is created in Autotask. Detected by polling Tickets/query on createDate, so expect a delay of about 30 seconds to 2 minutes. The payload is minimal; fetch full details with autotask_get_ticket_details.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      priority: idSetSchema('Autotask ticket priority picklist value ID, or a list of them (any of). Values are tenant-specific; look them up with the field info tool.'),
      companyId: idSetSchema('Autotask company ID, or a list of them (any of).'),
    },
  },
  payloadSchema: {
    type: 'object',
    required: ['ticketId', 'createdAt'],
    properties: {
      ticketId: stringField,
      ticketNumber: stringField,
      title: { type: 'string', maxLength: 200 },
      priority: idObject,
      company: idObject,
      status: idObject,
      queueId: stringField,
      createdAt: { type: 'string', format: 'date-time' },
    },
  },
  filters: { priority: { kind: 'idSet' }, companyId: { kind: 'idSet' } },
  relatedTools: ['autotask_get_ticket_details', 'autotask_search_tickets'],
  replay: true,
  retentionMs: 86_400_000,
  minPollMs: 30_000,
  async poll(ctx: PollContext) {
    const service = ctx.request as AutotaskService;
    const priorityIds = integerIds(ctx.args.priority);
    const companyIds = integerIds(ctx.args.companyId);
    try {
      const { items, complete } = await service.queryTicketsCreatedSince({
        since: new Date(ctx.since).toISOString(),
        ...(priorityIds && { priorityIds }),
        ...(companyIds && { companyIds }),
        limit: ctx.limit,
      });
      const candidates: Candidate[] = [];
      for (const ticket of items) {
        if (typeof ticket.id !== 'number' || !Number.isFinite(ticket.id) || typeof ticket.createDate !== 'string') continue;
        const id = ticket.id;
        const date = ticket.createDate.trim();
        const timestamp = Date.parse(/Z$|[+-]\d{2}:?\d{2}$/i.test(date) ? date : `${date}Z`);
        if (!Number.isFinite(timestamp)) continue;

        candidates.push({
          id: String(id),
          timestamp,
          eventId: createdEventId('ticket', id),
          data: {
            ticketId: String(id),
            createdAt: new Date(timestamp).toISOString(),
            title: truncateText(ticket.title ?? '', 200),
            ...(ticket.ticketNumber != null && { ticketNumber: ticket.ticketNumber }),
            ...(ticket.priority != null && { priority: { id: String(ticket.priority) } }),
            ...(ticket.companyID != null && { company: { id: String(ticket.companyID) } }),
            ...(ticket.status != null && { status: { id: String(ticket.status) } }),
            ...(ticket.queueID != null && { queueId: String(ticket.queueID) }),
          },
          filterValues: { priority: ticket.priority, companyId: ticket.companyID },
        });
      }
      return { items: candidates, complete };
    } catch (error) {
      if (error instanceof AutotaskRateLimitError) {
        throw rateLimited(error.retryAfterSeconds * 1000);
      }
      const status = (error as { status?: unknown } | null | undefined)?.status;
      if (status === 401 || status === 403) throw credentialRejected();
      throw error;
    }
  },
});
