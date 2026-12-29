import { autotaskEventRegistry, AUTOTASK_EVENT_DEFINITIONS } from '../src/events/index.js';
import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions.js';
import { AutotaskRateLimitError } from '../src/services/autotask-http.js';
import { AutotaskService } from '../src/services/autotask.service.js';
import { Logger } from '../src/utils/logger.js';
import { assertRelatedToolsExist, runPoll } from '../src/vendor/mcp-events-kit/index.js';

const [definition] = AUTOTASK_EVENT_DEFINITIONS;
const since = '2026-07-28T12:00:00.000Z';
const sinceMs = Date.parse(since);

function poll(queryTicketsCreatedSince: jest.Mock, filters = {}) {
  return runPoll({
    def: definition,
    args: filters,
    now: sinceMs + 30_000,
    cursorState: { v: 1, t: sinceMs, f: sinceMs, s: [], i: sinceMs, id: '' },
    maxEvents: 3,
    request: { queryTicketsCreatedSince },
  });
}

it('advertises one replayable polling event with valid related tools', () => {
  const listing = autotaskEventRegistry.list();
  expect(listing.resultType).toBe('complete');
  expect(listing.events).toHaveLength(1);
  expect(listing.events[0]).toMatchObject({
    name: 'ticket.created',
    title: 'Ticket created',
    delivery: ['poll'],
    _meta: {
      'ai.wyre.conduit/events': {
        relatedTools: ['autotask_get_ticket_details', 'autotask_search_tickets'],
        replay: true,
        retentionMs: 86_400_000,
        minPollMs: 30_000,
      },
    },
  });
  expect(() => assertRelatedToolsExist(autotaskEventRegistry, TOOL_DEFINITIONS.map(t => t.name))).not.toThrow();
});

it('converts filters to numeric IDs and maps the reduced ticket payload', async () => {
  const query = jest.fn().mockResolvedValue({
    items: [
      {
        id: 123, ticketNumber: 'T123', title: 'a'.repeat(201), priority: 1,
        companyID: 42, status: 0, queueID: 9, createDate: '2026-07-28T12:00:05',
      },
      { id: 124, priority: 2, companyID: 42, createDate: '2026-07-28T14:00:09+02:00', queueID: null },
      { id: 125, priority: 1, companyID: 42 },
      { id: 126, priority: 1, companyID: 42, createDate: 'invalid' },
      { priority: 1, companyID: 42, createDate: since },
    ],
    complete: true,
  });
  const result = await poll(query, { priority: new Set(['01', '2']), companyId: new Set(['42']) });
  expect(query).toHaveBeenCalledWith({ since, priorityIds: [1, 2], companyIds: [42], limit: 12 });
  expect(result.events).toEqual([
    {
      eventId: 'ticket:123:created', name: 'ticket.created', timestamp: '2026-07-28T12:00:05.000Z',
      data: {
        ticketId: '123', ticketNumber: 'T123', title: 'a'.repeat(199) + '…',
        priority: { id: '1' }, company: { id: '42' }, status: { id: '0' }, queueId: '9',
        createdAt: '2026-07-28T12:00:05.000Z',
      },
    },
    {
      eventId: 'ticket:124:created', name: 'ticket.created', timestamp: '2026-07-28T12:00:09.000Z',
      data: { ticketId: '124', title: '', priority: { id: '2' }, company: { id: '42' }, createdAt: '2026-07-28T12:00:09.000Z' },
    },
  ]);
});

it('rejects non-integer IDs before querying', async () => {
  const query = jest.fn();
  await expect(poll(query, { priority: new Set(['1.5']) })).rejects.toMatchObject({ code: -32602 });
  expect(query).not.toHaveBeenCalled();
});

it.each([401, 403])('maps vendor HTTP %s to a credential rejection', async status => {
  const query = jest.fn().mockRejectedValue(Object.assign(new Error('private'), { status }));
  await expect(poll(query)).rejects.toMatchObject({ code: -32024, message: 'Credential rejected' });
});

it('maps rate limiting with the retry interval in milliseconds', async () => {
  const query = jest.fn().mockRejectedValue(new AutotaskRateLimitError('private', 17));
  await expect(poll(query)).rejects.toMatchObject({ code: -32025, data: { retryAfterMs: 17_000 } });
});

it('queries only projected ticket fields and uses one extra row to detect an incomplete result', async () => {
  const http = {
    query: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]),
    create: jest.fn(),
    update: jest.fn(),
  };
  const service = new AutotaskService({ name: 'test', version: 'test', autotask: {} }, new Logger('error'));
  Object.assign(service, { http });

  await expect(service.queryTicketsCreatedSince({
    since, priorityIds: [1, 2], companyIds: [42], limit: 1,
  })).resolves.toEqual({ items: [{ id: 1 }], complete: false });
  expect(http.query).toHaveBeenCalledTimes(1);
  expect(http.query).toHaveBeenCalledWith('Tickets', [
    { op: 'gte', field: 'createDate', value: since },
    { op: 'in', field: 'priority', value: [1, 2] },
    { op: 'eq', field: 'companyID', value: 42 },
  ], {
    maxRecords: 2,
    includeFields: ['id', 'ticketNumber', 'title', 'priority', 'companyID', 'status', 'queueID', 'createDate'],
  });
  expect(http.create).not.toHaveBeenCalled();
  expect(http.update).not.toHaveBeenCalled();
});
