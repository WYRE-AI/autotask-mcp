import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { AutotaskHttpClient } from '../src/services/autotask-http';
import { _resetZoneUrlCache } from '../src/utils/config';
import { Logger } from '../src/utils/logger';
import { RECEIPT_META_KEY, REVERT_TICKET_TOOL, undoDigest, type ChangeReceipt } from '../src/utils/receipt';

const logger = new Logger('error');
const args = { ticketId: 123, restore: { status: 1 }, expect: { status: 5 } };

function setup(changeReceipts = true, apiUrl: string | null = 'https://webservices2.autotask.net/atservicesrest/') {
  const service = new AutotaskService({
    name: 'test',
    version: '0',
    autotask: { username: 'receipt-test@example.com', secret: 'test', integrationCode: 'test', ...(apiUrl ? { apiUrl } : {}) },
  }, logger);
  const getTicket = jest.spyOn(service, 'getTicket').mockResolvedValue({ id: 123, status: 5 } as any);
  const update = jest.spyOn(AutotaskHttpClient.prototype, 'update').mockResolvedValue(undefined);
  const handler = new AutotaskToolHandler(service, logger, false, changeReceipts);
  return { handler, service, getTicket, update };
}

afterEach(() => {
  jest.restoreAllMocks();
  _resetZoneUrlCache();
});

test('returns a no-op when every field is already restored, even with the pilot off', async () => {
  const { handler, update, getTicket } = setup(false);
  getTicket.mockResolvedValue({ id: 123, status: 1 } as any);
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({
    message: expect.stringContaining('already restored'), data: { noop: true, ticketId: 123 },
  });
  expect(update).not.toHaveBeenCalled();
  expect(result._meta).toBeUndefined();
});

test('reports conflicting values without writing, including through the lazy dispatcher', async () => {
  const { handler, update, getTicket } = setup();
  getTicket.mockResolvedValue({ id: 123, status: 4 } as any);
  const result = await handler.callTool('autotask_execute_tool', { toolName: REVERT_TICKET_TOOL, arguments: args });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { code: 'conflict', ticketId: 123, fields: [{ field: 'status', expected: 5, current: 4 }] },
  });
  expect(result._meta).toBeUndefined();
  expect(update).not.toHaveBeenCalled();
});

test('uses PATCH only and attaches an inverse receipt', async () => {
  const { handler, update, getTicket } = setup();
  getTicket.mockResolvedValueOnce({ id: 123, status: 5 } as any).mockResolvedValueOnce({ id: 123, status: 1 } as any);
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(update).toHaveBeenCalledWith('Tickets', 123, { status: 1 }, { putFallback: false, refuseDE1: true });
  expect(getTicket).toHaveBeenCalledTimes(2);
  expect(JSON.parse(result.content[0]!.text).data).toEqual({
    noop: false, ticketId: 123, restoredFields: ['status'], verified: true,
  });
  const receipt = result._meta?.[RECEIPT_META_KEY] as ChangeReceipt;
  expect(receipt).toMatchObject({
    tool: REVERT_TICKET_TOOL, changedFields: ['status'], reversible: true,
    undo: { tool: REVERT_TICKET_TOOL, args: { ...args, receiptId: receipt.receiptId, restore: args.expect, expect: args.restore } },
  });
  expect(receipt.undoDigest).toBe(undoDigest(receipt.undo!.args));
});

test.each([
  [{ id: 123, status: 4 }, false, 'concurrent_change'],
  [null, null, 'after_state_unavailable'],
] as const)('reports verification and omits redo when the post-write state is %p', async (after, verified, reason) => {
  const { handler, getTicket } = setup();
  getTicket.mockResolvedValueOnce({ id: 123, status: 5 } as any);
  if (after) {
    getTicket.mockResolvedValueOnce(after as any);
  } else {
    getTicket.mockRejectedValueOnce(new Error('Post-write read failed'));
  }
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(result.isError).toBeFalsy();
  expect(getTicket).toHaveBeenCalledTimes(2);
  expect(JSON.parse(result.content[0]!.text).data).toEqual({
    noop: false, ticketId: 123, restoredFields: ['status'], verified,
  });
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({ reversible: false, reason, undo: null });
});

test('restores without emitting a receipt when the pilot is off', async () => {
  const { handler, update, getTicket } = setup(false);
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(update).toHaveBeenCalledWith('Tickets', 123, { status: 1 }, { putFallback: false, refuseDE1: true });
  expect(getTicket).toHaveBeenCalledTimes(1);
  expect(getTicket).toHaveBeenCalledWith(123, true, { refuseDE1: true });
  expect(getTicket.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(result.content[0]!.text).data).toEqual({
    noop: false, ticketId: 123, restoredFields: ['status'], verified: null,
  });
  expect(result._meta).toBeUndefined();
});

test.each(['assignedResourceID', 'assignedResourceRoleID'])('refuses to restore %s alone', async (field) => {
  const { handler, service, update, getTicket } = setup(false, 'https://webservices18.autotask.net/atservicesrest/');
  const getBaseUrl = jest.spyOn(service, 'getBaseUrl');
  const result = await handler.callTool(REVERT_TICKET_TOOL, {
    ticketId: 123, restore: { [field]: 1 }, expect: { [field]: 5 },
  });
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'invalid_restore' } });
  expect(result.content[0]!.text).toContain('Both assignment fields must be restored together.');
  expect(getBaseUrl).not.toHaveBeenCalled();
  expect(getTicket).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('restores both assignment fields together', async () => {
  const { handler, getTicket, update } = setup();
  const restore = { assignedResourceID: 7, assignedResourceRoleID: 9 };
  const expectFields = { assignedResourceID: 10, assignedResourceRoleID: 8 };
  getTicket.mockResolvedValueOnce({ id: 123, ...expectFields } as any)
    .mockResolvedValueOnce({ id: 123, ...restore } as any);
  const result = await handler.callTool(REVERT_TICKET_TOOL, { ticketId: 123, restore, expect: expectFields });
  expect(result.isError).toBeFalsy();
  expect(update).toHaveBeenCalledWith('Tickets', 123, restore, { putFallback: false, refuseDE1: true });
  expect(JSON.parse(result.content[0]!.text).data).toEqual({
    noop: false, ticketId: 123, restoredFields: ['assignedResourceID', 'assignedResourceRoleID'], verified: true,
  });
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({
    reversible: true, undo: { args: { restore: expectFields, expect: restore } },
  });
});

test('does not retry a PATCH 404 as PUT', async () => {
  const { handler, update } = setup(false);
  update.mockRestore();
  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('Missing', { status: 404 }));
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(result.isError).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('PATCH');
});

test.each([
  [{}, {}],
  [{ status: 1 }, { title: 'new' }],
  [{ status: [] }, { status: 5 }],
  [{ title: 'x'.repeat(1025) }, { title: 'new' }],
  [null, { status: 1 }],
])('refuses invalid_restore before contacting Autotask (%p)', async (restore, expectFields) => {
  const { handler, update, getTicket } = setup();
  const result = await handler.callTool(REVERT_TICKET_TOOL, { ticketId: 123, restore, expect: expectFields });
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'invalid_restore' } });
  expect(getTicket).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test.each([
  [{ status: 1, serviceLevelAgreementID: 10 }, { status: 5, serviceLevelAgreementID: 20 }],
  [{ status: 1, description: 'old' }, { status: 5 }],
  [{ status: 1 }, { status: 5, description: 'new' }],
])('rejects non-allowlisted fields before any ticket read or write (%p, %p)', async (restore, expectFields) => {
  const { handler, service, update, getTicket } = setup();
  const updateTicket = jest.spyOn(service, 'updateTicket').mockResolvedValue(undefined);
  const revertTicketFields = jest.spyOn(service, 'revertTicketFields').mockResolvedValue(undefined);
  const result = await handler.callTool(REVERT_TICKET_TOOL, { ticketId: 123, restore, expect: expectFields });
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'invalid_restore' } });
  expect(getTicket).not.toHaveBeenCalled();
  expect(updateTicket).not.toHaveBeenCalled();
  expect(revertTicketFields).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('refuses undo in DE1 even when receipts are disabled', async () => {
  const { handler, update, getTicket } = setup(false, 'https://webservices18.autotask.net/atservicesrest/');
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'undo_disabled_zone' } });
  expect(getTicket).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test('reports a missing ticket without writing', async () => {
  const { handler, update, getTicket } = setup();
  getTicket.mockResolvedValue(null);
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'not_found' } });
  expect(update).not.toHaveBeenCalled();
});

test('refuses undo when zone auto-detection resolves to DE1', async () => {
  const { handler, update, getTicket } = setup(true, null);
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({
    zoneName: 'DE1', url: 'https://webservices18.autotask.net/atservicesrest/',
  }));
  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'undo_disabled_zone' } });
  expect(fetchMock.mock.calls[0]?.[0]).toEqual(expect.stringContaining('zoneInformation'));
  expect(getTicket).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test.each([
  ['guard GET', ['GET']],
  ['PATCH', ['GET', 'PATCH']],
  ['verification GET', ['GET', 'PATCH', 'GET']],
] as const)('refuses to retry the %s when zone discovery moves to DE1', async (phase, methods) => {
  const { handler, update, getTicket } = setup(true, null);
  update.mockRestore();
  getTicket.mockRestore();

  const originalZone = 'https://webservices2.autotask.net/atservicesrest/';
  const de1 = 'https://webservices18.autotask.net/atservicesrest/';
  const fetchMock = jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(Response.json({ zoneName: 'original', url: originalZone }));
  if (methods.length > 1) {
    fetchMock.mockResolvedValueOnce(Response.json({ item: { id: 123, status: 5 } }));
  }
  if (phase === 'verification GET') {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  }
  fetchMock
    .mockResolvedValueOnce(new Response('Stale zone', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ zoneName: 'DE1', url: de1 }));

  const result = await handler.callTool(REVERT_TICKET_TOOL, args);
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    expect.stringContaining('zoneInformation'),
    ...methods.map(method => originalZone + (method === 'GET' ? 'v1.0/Tickets/123' : 'v1.0/Tickets')),
    expect.stringContaining('zoneInformation'),
  ]);
  expect(fetchMock.mock.calls.slice(1, -1).map(([, init]) => init?.method)).toEqual(methods);
  expect(result._meta).toBeUndefined();
  if (phase === 'verification GET') {
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0]!.text).data).toEqual({
      noop: false, ticketId: 123, restoredFields: ['status'], verified: null,
    });
  } else {
    expect(result).toMatchObject({ isError: true, structuredContent: { code: 'undo_disabled_zone' } });
  }
});
