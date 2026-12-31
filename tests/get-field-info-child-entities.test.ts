// Regression tests for #441: field info for Tasks and other child entities
// must request the entity's own documented metadata endpoint.

import {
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

const VALID_ENTITIES = [
  'Tasks', 'TicketNotes', 'ProjectNotes', 'TaskNotes', 'CompanyNotes',
  'ContractNotes', 'ContractCharges', 'ContractServices', 'ContractBlocks',
  'Phases', 'QuoteItems', 'Tickets', 'Companies', 'TimeEntries', 'FutureEntity',
  'TagAliases', 'ContactWebhook', 'ContactWebhookField',
];

let sequence = 0;
let requested: string[];

function makeHandler(): AutotaskToolHandler {
  sequence += 1;
  const config: McpServerConfig = {
    name: 'test-server',
    version: '0.0.0',
    autotask: {
      username: 'user' + sequence + '@example.com',
      secret: 'secret',
      integrationCode: 'integration-code',
      apiUrl: API_URL,
    },
  };
  return new AutotaskToolHandler(new AutotaskService(config, logger), logger);
}

beforeEach(() => {
  _resetRateLimitCooldowns();
  _resetTenantSemaphores();
  _resetZoneUrlCache();
  requested = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
    const path = new URL(String(input)).pathname;
    // The tool handler also warms its company and resource name mappings.
    if (path !== '/ATServicesRest/v1.0/Companies/query' && path !== '/ATServicesRest/v1.0/Resources/query') {
      requested.push(path);
    }
    const entity = VALID_ENTITIES.find(e => path === '/ATServicesRest/v1.0/' + e + '/entityInformation/fields');
    const isMappingQuery = path === '/ATServicesRest/v1.0/Companies/query' || path === '/ATServicesRest/v1.0/Resources/query';
    const ok = Boolean(entity) || isMappingQuery;
    const body = entity
      ? { fields: [{ name: 'status', dataType: 'integer', isPickList: true, picklistValues: [{ value: '1', label: 'New' }] }] }
      : isMappingQuery ? { items: [] } : { errors: ['Not found'] };
    return {
      ok,
      status: ok ? 200 : 404,
      statusText: ok ? 'OK' : 'Not Found',
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  });
});

afterEach(() => jest.restoreAllMocks());

describe('autotask_get_field_info entity routes', () => {
  it.each([
    ['Tasks', 'Tasks'],
    ['tasks', 'Tasks'],
    ['Task', 'Tasks'],
    ['ProjectTasks', 'Tasks'],
    ['projecttasks', 'Tasks'],
    ['ProjectTask', 'Tasks'],
    ['TicketNotes', 'TicketNotes'],
    ['ticketnotes', 'TicketNotes'],
    ['ProjectNotes', 'ProjectNotes'],
    ['project_notes', 'ProjectNotes'],
    ['TaskNotes', 'TaskNotes'],
    ['TASKNOTES', 'TaskNotes'],
    ['taskNote', 'TaskNotes'],
    ['CompanyNotes', 'CompanyNotes'],
    ['ContractNotes', 'ContractNotes'],
    ['contractnotes', 'ContractNotes'],
    ['ContractCharge', 'ContractCharges'],
    ['contract_services', 'ContractServices'],
    ['ContractBlocks', 'ContractBlocks'],
    ['Phases', 'Phases'],
    ['ProjectPhases', 'Phases'],
    ['quote items', 'QuoteItems'],
    ['Company', 'Companies'],
    ['time_entry', 'TimeEntries'],
    [' Tickets ', 'Tickets'],
    ['TagAlias', 'TagAliases'],
    ['TagAliases', 'TagAliases'],
    ['ContactWebhook', 'ContactWebhook'],
    ['contact_webhooks', 'ContactWebhook'],
    ['ContactWebhookFields', 'ContactWebhookField'],
    ['FutureEntity', 'FutureEntity'],
  ])('resolves %s to %s', async (input, expected) => {
    const handler = makeHandler();
    const res = await handler.callTool('autotask_get_field_info', { entityType: input });
    expect(requested).toEqual(['/ATServicesRest/v1.0/' + expected + '/entityInformation/fields']);
    expect(res.isError).toBeFalsy();
    expect(JSON.stringify(res)).toContain('status');
  });

  it('shares cached field info between Tasks and the legacy ProjectTasks alias', async () => {
    const handler = makeHandler();
    const first = await handler.callTool('autotask_get_field_info', { entity: 'Tasks', field: 'status' });
    const second = await handler.callTool('autotask_get_field_info', { entityType: 'ProjectTasks', fieldName: 'status' });
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(JSON.stringify(second)).toContain('New');
    expect(requested).toEqual(['/ATServicesRest/v1.0/Tasks/entityInformation/fields']);
  });
});
