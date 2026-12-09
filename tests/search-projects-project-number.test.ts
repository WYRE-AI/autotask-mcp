// #296: autotask_search_projects could not find a project by its number
// (PyyyyMMdd.xxxx), unlike tickets, which take a ticket-number prefix.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskService } from '../src/services/autotask.service';
import { formatCompactResponse } from '../src/utils/response.formatter';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = new Logger('error');

const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com',
    secret: 'secret',
    integrationCode: 'integration-code',
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

const PROJECT = { id: 5021, projectNumber: 'P20240201.0003', projectName: 'Cloud Migration Phase 2', status: 1, companyID: 7 };

function mockProjectsQuery(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify({ items: [PROJECT], pageDetails: { nextPageUrl: null } }),
  } as unknown as Response);
}

function projectFilters(fetchMock: jest.SpyInstance): any[] {
  const call = fetchMock.mock.calls.find(c => /\/Projects\/query/.test(String(c[0])));
  expect(call).toBeDefined();
  return JSON.parse((call![1] as RequestInit).body as string).filter;
}

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('autotask_search_projects projectNumber', () => {
  test('is advertised on the tool schema', () => {
    const tool = TOOL_DEFINITIONS.find(t => t.name === 'autotask_search_projects');
    const props = tool!.inputSchema.properties as Record<string, any>;
    expect(props.projectNumber).toMatchObject({ type: 'string' });
    expect(props.searchTerm.description).toMatch(/projectNumber/);
  });

  test('becomes a beginsWith filter on projectNumber', async () => {
    const fetchMock = mockProjectsQuery();
    const service = new AutotaskService(config, logger);

    const projects = await service.searchProjects({ projectNumber: ' P20240201.0003 ' } as any);

    expect(projects).toHaveLength(1);
    expect(projectFilters(fetchMock)).toEqual([
      { op: 'beginsWith', field: 'projectNumber', value: 'P20240201.0003' },
    ]);
  });

  test('combines with the other filters', async () => {
    const fetchMock = mockProjectsQuery();
    const service = new AutotaskService(config, logger);

    await service.searchProjects({ companyID: 7, searchTerm: 'Migration', projectNumber: 'P202402' } as any);

    expect(projectFilters(fetchMock)).toEqual(expect.arrayContaining([
      { op: 'eq', field: 'companyID', value: 7 },
      { op: 'contains', field: 'projectName', value: 'Migration' },
      { op: 'beginsWith', field: 'projectNumber', value: 'P202402' },
    ]));
  });

  test('ignores an empty projectNumber', async () => {
    const fetchMock = mockProjectsQuery();
    const service = new AutotaskService(config, logger);

    await service.searchProjects({ projectNumber: '   ' } as any);

    expect(JSON.stringify(projectFilters(fetchMock))).not.toMatch(/projectNumber/);
  });

  test('compact project results keep projectNumber', () => {
    const compact = formatCompactResponse([PROJECT], 'projects', {});
    expect(compact.items[0]).toMatchObject({ id: 5021, projectNumber: 'P20240201.0003' });
  });
});
