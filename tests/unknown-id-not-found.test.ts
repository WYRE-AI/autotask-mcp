// Autotask answers a by-ID read for a record that does not exist with HTTP 200
// and { item: null }. That must read as "not found", never as an empty record.

import {
  AutotaskHttpClient,
  _resetRateLimitCooldowns,
  _resetTenantSemaphores,
} from '../src/services/autotask-http';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import { _resetZoneUrlCache } from '../src/utils/config';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const API_URL = 'https://webservices2.autotask.net/ATServicesRest/';
const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: { username: 'user@example.com', secret: 'secret', integrationCode: 'integration-code', apiUrl: API_URL },
};

function answerWith(body: unknown): void {
  jest.spyOn(global, 'fetch' as any).mockImplementation(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  }) as unknown as Response);
}

const makeClient = () =>
  new AutotaskHttpClient('user@example.com', 'secret', 'integration-code', API_URL, logger);

beforeEach(() => {
  _resetRateLimitCooldowns();
  _resetTenantSemaphores();
  _resetZoneUrlCache();
});
afterEach(() => jest.restoreAllMocks());

describe('by-ID reads', () => {
  it.each([
    ['get', (c: AutotaskHttpClient) => c.get('Tickets', 1)],
    ['childGet', (c: AutotaskHttpClient) => c.childGet('Tickets', 1, 'Notes', 2)],
  ])('%s: null for { item: null }; unwraps an item or a top-level entity', async (_name, call) => {
    answerWith({ item: null });
    await expect(call(makeClient())).resolves.toBeNull();

    answerWith({ item: { id: 5 } });
    await expect(call(makeClient())).resolves.toEqual({ id: 5 });

    answerWith({ id: 5 });
    await expect(call(makeClient())).resolves.toEqual({ id: 5 });
  });

  it.each([
    ['autotask_get_ticket_details', { ticketID: 999999999 }],
    ['autotask_get_ticket_note', { ticketId: 999999999, noteId: 999999999 }],
  ])('%s says the record was not found', async (tool, args) => {
    answerWith({ item: null });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const text = JSON.stringify(await handler.callTool(tool, args));
    expect(text).toMatch(/No .* found with .*999999999/);
    expect(text).not.toContain('retrieved successfully');
  });
});
