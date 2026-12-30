import { createMcpHandler } from '@modelcontextprotocol/server';
import { AutotaskMcpServer } from '../src/mcp/server';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import type { McpToolResult } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { loadEnvironmentConfig, parseChangeReceiptsMode, type ChangeReceiptsMode } from '../src/utils/config';
import { Logger } from '../src/utils/logger';
import { RECEIPT_META_KEY, undoDigest, type ChangeReceipt } from '../src/utils/receipt';
import worker from '../src/worker';
import { configured, sign } from './worker-signing.js';

const logger = new Logger('error');
const updateTool = 'autotask_update_ticket';
const updateArgs = { ticketId: 42, status: 5, title: 'Fixed' };

function mockService() {
  const getTicket = jest.spyOn(AutotaskService.prototype, 'getTicket')
    .mockResolvedValueOnce({ id: 42, status: 1, title: 'Fixed' } as any)
    .mockResolvedValueOnce({ id: 42, status: 5, title: 'Fixed' } as any);
  const getBaseUrl = jest.spyOn(AutotaskService.prototype, 'getBaseUrl')
    .mockResolvedValue('https://webservices2.autotask.net/atservicesrest/');
  const update = jest.spyOn(AutotaskService.prototype, 'updateTicket').mockResolvedValue(undefined);
  return { getTicket, getBaseUrl, update };
}

function request(tool = updateTool, args: Record<string, unknown> = updateArgs, header?: string): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'X-API-Key': 'test@example.com',
      'X-API-Secret': 'test',
      'X-Integration-Code': 'test',
      ...(header !== undefined ? { 'X-Conduit-Change-Receipts': header } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
}

async function readResult(response: Response): Promise<McpToolResult> {
  const body = await response.text();
  const data = body.split('\n').find(line => line.startsWith('data: '));
  const envelope = JSON.parse(data?.slice(6) ?? body);
  expect(envelope.error).toBeUndefined();
  return envelope.result;
}

async function gatewayCall(mode: ChangeReceiptsMode, trusted: boolean, header?: string, lazy = false) {
  const env = loadEnvironmentConfig();
  const server = new AutotaskMcpServer({ ...env.server, autotask: {} }, logger, {
    ...env, auth: { mode: 'gateway' }, lazyLoading: lazy, changeReceipts: mode,
  });
  const handle = createMcpHandler(server.requestFactory({ trustActingUserEmail: trusted }), { legacy: 'stateless' });
  return readResult(await handle.fetch(lazy
    ? request('autotask_execute_tool', { toolName: updateTool, arguments: updateArgs }, header)
    : request(updateTool, updateArgs, header)));
}

afterEach(() => jest.restoreAllMocks());

test('defaults to off and warns once on invalid values', () => {
  const warn = jest.fn();
  expect(parseChangeReceiptsMode(undefined, { warn })).toBe('off');
  expect(parseChangeReceiptsMode('true', { warn })).toBe('off');
  expect(parseChangeReceiptsMode('', { warn })).toBe('off');
  expect(warn).toHaveBeenCalledTimes(1);
});

test.each([
  ['off', true, '1'],
  ['header', false, '1'],
  ['header', true, 'true'],
  ['header', true, undefined],
] as const)('adds no ticket reads in mode %s with trust=%s and header=%s', async (mode, trusted, header) => {
  const { getTicket, update } = mockService();
  const result = await gatewayCall(mode, trusted, header);
  expect(result._meta).toBeUndefined();
  expect(getTicket).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledWith(42, { status: 5, title: 'Fixed' });
});

test('passes receipt metadata through tools/call for a trusted header with unchanged text', async () => {
  const { getTicket } = mockService();
  const result = await gatewayCall('header', true, '1');
  expect(result.content).toEqual([{ type: 'text', text: '{"message":"Successfully updated ticket 42","data":42}' }]);
  expect(getTicket).toHaveBeenCalledTimes(2);
  const receipt = result._meta?.[RECEIPT_META_KEY] as ChangeReceipt;
  expect(receipt).toEqual({
    version: 1, receiptId: expect.stringMatching(/^[0-9a-f-]+$/), vendor: 'autotask', at: expect.any(String),
    tool: updateTool, operation: 'update', entity: { type: 'Ticket', id: 42 },
    changedFields: ['status'], reversible: true, reason: null, warnings: ['status_change_may_notify'],
    undo: { tool: 'autotask_revert_ticket_update', args: { ticketId: 42, receiptId: receipt.receiptId, restore: { status: 1 }, expect: { status: 5 } } },
    undoDigest: undoDigest(receipt.undo!.args),
  });
});

test('passes the underlying receipt through the lazy dispatcher in on mode', async () => {
  mockService();
  const result = await gatewayCall('on', false, undefined, true);
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({ tool: updateTool, reversible: true });
});

test('uses the Worker environment for on mode', async () => {
  mockService();
  const req = request();
  req.headers.set('X-Gateway-S2S', sign());
  const result = await readResult(await worker.fetch(req, {
    ...configured, AUTH_MODE: 'gateway', CHANGE_RECEIPTS: 'on',
  }));
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({ tool: updateTool, reversible: true });
});

test('omits undo when a changed field differs from the submitted value', async () => {
  const { getTicket, update } = mockService();
  getTicket.mockReset()
    .mockResolvedValueOnce({ id: 42, status: 1, title: 'Fixed' })
    .mockResolvedValueOnce({ id: 42, status: 4, title: 'Fixed' });
  const result = await gatewayCall('on', false);
  expect(update).toHaveBeenCalledWith(42, { status: 5, title: 'Fixed' });
  expect(result.isError).toBeFalsy();
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({
    changedFields: ['status'], reversible: false, reason: 'concurrent_change', undo: null, undoDigest: null,
  });
});

test('degrades a successful write and warns with safe details when its before state is unavailable', async () => {
  const { getTicket, update } = mockService();
  const token = 'fake-secret-token';
  const url = 'https://example.test/private';
  const message = `Read failed at ${url} with token ${token}`;
  const error = Object.assign(new Error(message), { name: 'RateLimitError', status: 429 });
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  getTicket.mockReset().mockRejectedValueOnce(error).mockResolvedValueOnce({ id: 42, status: 5 });
  const result = await gatewayCall('on', false);
  expect(warn).toHaveBeenCalledWith('Ticket state unavailable after a best-effort read: RateLimitError (HTTP 429)');
  const warnings = JSON.stringify(warn.mock.calls);
  expect(warnings).not.toContain(message);
  expect(warnings).not.toContain(token);
  expect(warnings).not.toContain(url);
  expect(update).toHaveBeenCalledTimes(1);
  expect(result.isError).toBeFalsy();
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({
    changedFields: ['status', 'title'], reversible: false, reason: 'before_state_unavailable', undo: null,
  });
});

test('includes the resolved assignment pair in undo, even if only the role changed', async () => {
  const { getTicket, update } = mockService();
  jest.spyOn(AutotaskService.prototype, 'resolveRoleForResource').mockResolvedValue(8);
  getTicket.mockReset()
    .mockResolvedValueOnce({ id: 42, assignedResourceID: 7, assignedResourceRoleID: 9 } as any)
    .mockResolvedValueOnce({ id: 42, assignedResourceID: 7, assignedResourceRoleID: 8 } as any);
  const handler = new AutotaskToolHandler(new AutotaskService({ name: 'test', version: '0', autotask: {} }, logger), logger, false, true);
  const result = await handler.callTool(updateTool, { ticketId: 42, assignedResourceID: 7 });
  expect(update).toHaveBeenCalledWith(42, { assignedResourceID: 7, assignedResourceRoleID: 8 });
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({
    changedFields: ['assignedResourceRoleID'],
    undo: { args: { restore: { assignedResourceID: 7, assignedResourceRoleID: 9 }, expect: { assignedResourceID: 7, assignedResourceRoleID: 8 } } },
  });
});

test.each([7, 10])('checks the resource after a role-only update (resource read back as %i)', async (resourceID) => {
  const { getTicket, update } = mockService();
  getTicket.mockReset()
    .mockResolvedValueOnce({ id: 42, assignedResourceID: 7, assignedResourceRoleID: 9 })
    .mockResolvedValueOnce({ id: 42, assignedResourceID: resourceID, assignedResourceRoleID: 8 });
  const handler = new AutotaskToolHandler(new AutotaskService({ name: 'test', version: '0', autotask: {} }, logger), logger, false, true);
  const result = await handler.callTool(updateTool, { ticketId: 42, assignedResourceRoleID: 8 });
  expect(update).toHaveBeenCalledWith(42, { assignedResourceRoleID: 8 });
  expect(result.isError).toBeFalsy();
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject(resourceID === 7 ? {
    reversible: true,
    undo: { args: {
      restore: { assignedResourceID: 7, assignedResourceRoleID: 9 },
      expect: { assignedResourceID: 7, assignedResourceRoleID: 8 },
    } },
  } : {
    reversible: false, reason: 'concurrent_change', undo: null,
  });
});

test('marks successful DE1 updates as non-reversible', async () => {
  const { getBaseUrl } = mockService();
  getBaseUrl.mockResolvedValue('https://webservices18.autotask.net');
  const result = await gatewayCall('on', false);
  expect(result._meta?.[RECEIPT_META_KEY]).toMatchObject({ reason: 'undo_disabled_zone', reversible: false });
});

test('adds receipt-only metadata for checklist items and notes without ticket reads', async () => {
  const { getTicket } = mockService();
  jest.spyOn(AutotaskService.prototype, 'updateTicketChecklistItem').mockResolvedValue(undefined);
  jest.spyOn(AutotaskService.prototype, 'createTicketNote').mockResolvedValue(9);
  const handler = new AutotaskToolHandler(new AutotaskService({ name: 'test', version: '0', autotask: {} }, logger), logger, false, true);
  const checklist = await handler.callTool('autotask_update_ticket_checklist_item', { ticketId: 42, itemId: 8, isCompleted: false });
  expect(checklist._meta?.[RECEIPT_META_KEY]).toMatchObject({
    operation: 'update', entity: { type: 'TicketChecklistItem', id: 8, parentType: 'Ticket', parentId: 42 },
    changedFields: ['isCompleted'], reversible: false, reason: 'no_expect_guard', undo: null,
  });
  const note = await handler.callTool('autotask_create_ticket_note', { ticketId: 42, description: 'test', noteType: 1, publish: 1 });
  expect(note._meta?.[RECEIPT_META_KEY]).toMatchObject({
    operation: 'create', entity: { type: 'TicketNote', id: 9, parentType: 'Ticket', parentId: 42 },
    changedFields: ['description', 'noteType', 'publish', 'title'],
    reversible: false, reason: 'notification_may_have_sent', undo: null,
  });
  expect(getTicket).not.toHaveBeenCalled();
});
