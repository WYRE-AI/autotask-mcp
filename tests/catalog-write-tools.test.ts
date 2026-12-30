// Create/update/delete tools for the product, service and service bundle catalog.

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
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

type Reply = { status: number; body?: any };
type Call = { route: string; body: any };

/** Replies are consumed in order; an unexpected extra request gets a 599. */
function setup(...replies: Reply[]) {
  const calls: Call[] = [];
  const queue = [...replies];
  jest.spyOn(global, 'fetch' as any).mockImplementation((...args: any[]) => {
    const init = (args[1] || {}) as RequestInit;
    calls.push({
      route: `${init.method} ${new URL(args[0] as string).pathname.replace('/ATServicesRest/v1.0', '')}`,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const reply = queue.shift() ?? { status: 599, body: { errors: ['unexpected request'] } };
    return Promise.resolve({
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: { get: () => null },
      text: async () => (reply.body === undefined ? '' : JSON.stringify(reply.body)),
    } as unknown as Response);
  });
  const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
  const call = async (name: string, args: Record<string, any>) => {
    const result = await handler.callTool(name, args);
    const text = (result.content[0] as any).text as string;
    return { isError: !!result.isError, text, json: JSON.parse(text) };
  };
  return { calls, call };
}

const ok = (body?: any): Reply => ({ status: 200, body });
const item = (fields: Record<string, any>): Reply => ok({ item: fields });

beforeEach(() => _resetZoneUrlCache());
afterEach(() => jest.restoreAllMocks());

const NEW_TOOLS = [
  'autotask_create_product', 'autotask_update_product',
  'autotask_create_service', 'autotask_update_service',
  'autotask_create_service_bundle', 'autotask_update_service_bundle', 'autotask_delete_service_bundle',
  'autotask_search_service_bundle_services', 'autotask_create_service_bundle_service', 'autotask_delete_service_bundle_service',
  'autotask_search_billing_codes',
];
const find = (name: string) => TOOL_DEFINITIONS.find(t => t.name === name)!;

describe('catalog tool definitions', () => {
  test.each(NEW_TOOLS)('%s is defined once and listed in products_and_services', (name) => {
    expect(TOOL_DEFINITIONS.filter(t => t.name === name)).toHaveLength(1);
    expect(TOOL_CATEGORIES.products_and_services.tools).toContain(name);
  });

  test('required create fields match the Autotask entities', () => {
    expect(find('autotask_create_service').inputSchema.required).toEqual(['name', 'unitPrice', 'periodType', 'billingCodeID']);
    expect(find('autotask_create_service_bundle').inputSchema.required).toEqual(['name', 'periodType', 'billingCodeID']);
    expect(find('autotask_create_product').inputSchema.required).toEqual(['name', 'chargeBillingCodeID']);
  });

  test('fields Autotask treats as read-only are not offered', () => {
    expect(find('autotask_update_service').inputSchema.properties).not.toHaveProperty('periodType');
    expect(find('autotask_update_service_bundle').inputSchema.properties).not.toHaveProperty('periodType');
    expect(find('autotask_create_service_bundle').inputSchema.properties).not.toHaveProperty('unitCost');
    expect(find('autotask_update_product').inputSchema.properties).not.toHaveProperty('markupRate');
  });

  test.each(['autotask_delete_service_bundle', 'autotask_delete_service_bundle_service'])('%s is marked destructive', (name) => {
    expect(find(name).annotations?.destructiveHint).toBe(true);
    expect(find(name).description).toMatch(/DESTRUCTIVE/);
  });
});

describe('create', () => {
  test('service: POST /Services with the given fields', async () => {
    const { calls, call } = setup(ok({ itemId: 501 }));
    const args = { name: 'ZZ TEST', unitPrice: 0, periodType: 2, billingCodeID: 9 };
    const r = await call('autotask_create_service', args);
    expect(r.isError).toBe(false);
    expect(r.json.data).toBe(501);
    expect(calls).toEqual([{ route: 'POST /Services', body: args }]);
  });

  test('product: defaults isActive true and isSerialized false, and an explicit value wins', async () => {
    const { calls, call } = setup(ok({ itemId: 1 }), ok({ itemId: 2 }));
    await call('autotask_create_product', { name: 'P', chargeBillingCodeID: 4 });
    await call('autotask_create_product', { name: 'P', chargeBillingCodeID: 4, isActive: false, isSerialized: true });
    expect(calls[0]).toEqual({ route: 'POST /Products', body: { name: 'P', chargeBillingCodeID: 4, isActive: true, isSerialized: false } });
    expect(calls[1]!.body).toMatchObject({ isActive: false, isSerialized: true });
  });

  test('bundle: POST /ServiceBundles', async () => {
    const { calls, call } = setup(ok({ itemId: 7 }));
    await call('autotask_create_service_bundle', { name: 'B', periodType: 2, billingCodeID: 9 });
    expect(calls).toEqual([{ route: 'POST /ServiceBundles', body: { name: 'B', periodType: 2, billingCodeID: 9 } }]);
  });

  test.each([
    ['autotask_create_service', { name: 'S', periodType: 2, billingCodeID: 9 }, /unitPrice/],
    ['autotask_create_product', { name: ' ', chargeBillingCodeID: 4 }, /name/],
    ['autotask_create_service_bundle', { name: 'B', periodType: 2, billingCodeID: 9, unitCost: 5 }, /unitCost/],
  ])('%s refuses missing or unsupported fields before any request', async (tool, args, message) => {
    const { calls, call } = setup();
    const r = await call(tool, args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(calls).toEqual([]);
  });
});

describe('update', () => {
  test.each([
    ['autotask_update_service', 'serviceId', 'Services'],
    ['autotask_update_product', 'productId', 'Products'],
    ['autotask_update_service_bundle', 'serviceBundleId', 'ServiceBundles'],
  ])('%s sends only the changed fields and reports old and new values', async (tool, idArg, entity) => {
    const { calls, call } = setup(
      item({ id: 5, name: 'X', unitPrice: 10, isActive: true }),
      ok({ itemId: 5 }),
      item({ id: 5, name: 'X', unitPrice: 0, isActive: false }),
    );
    const r = await call(tool, { [idArg]: 5, unitPrice: 0, isActive: false });
    expect(r.isError).toBe(false);
    // Later calls are the server's own company/resource name cache reads.
    expect(calls.slice(0, 3).map(c => c.route)).toEqual([`GET /${entity}/5`, `PATCH /${entity}`, `GET /${entity}/5`]);
    expect(calls.slice(3).filter(c => !c.route.endsWith('/query'))).toEqual([]);
    expect(calls[1]!.body).toEqual({ id: 5, unitPrice: 0, isActive: false });
    expect(r.json.data).toMatchObject({
      id: 5,
      verified: true,
      changes: [
        { field: 'unitPrice', before: 10, after: 0 },
        { field: 'isActive', before: true, after: false },
      ],
      notApplied: [],
    });
  });

  test('a field Autotask silently ignored is reported as not applied', async () => {
    const { call } = setup(item({ id: 5, unitCost: 3 }), ok(), item({ id: 5, unitCost: 3 }));
    const r = await call('autotask_update_service', { serviceId: 5, unitCost: 4 });
    expect(r.json.data.changes).toEqual([]);
    expect(r.json.data.notApplied).toEqual([{ field: 'unitCost', requested: 4, actual: 3 }]);
    expect(r.json.message).toMatch(/did not apply.*unitCost/i);
  });

  test('a failed read-back is reported as saved but unverified', async () => {
    const { call } = setup(item({ id: 5, unitPrice: 1 }), ok(), { status: 400, body: { errors: ['nope'] } });
    const r = await call('autotask_update_service', { serviceId: 5, unitPrice: 2 });
    expect(r.isError).toBe(false);
    expect(r.json.data).toMatchObject({ verified: false, requested: { unitPrice: 2 }, before: { unitPrice: 1 } });
    expect(r.json.message).toMatch(/could not be read back/i);
  });

  test('an unknown ID is not found and nothing is written', async () => {
    const { calls, call } = setup(ok({ item: null }));
    const r = await call('autotask_update_product', { productId: 5, unitPrice: 2 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not found/i);
    expect(calls).toHaveLength(1);
  });

  test('a PATCH 404 is never retried as PUT, which would blank unsent fields', async () => {
    const { calls, call } = setup(item({ id: 5, unitPrice: 1 }), { status: 404 });
    const r = await call('autotask_update_service', { serviceId: 5, unitPrice: 2 });
    expect(r.isError).toBe(true);
    expect(calls.map(c => c.route)).toEqual(['GET /Services/5', 'PATCH /Services']);
  });

  test.each([
    [{ serviceId: 5 }, /at least one field/i],
    [{ serviceId: 5, periodType: 3 }, /periodType/],
    [{ unitPrice: 5 }, /serviceId/],
  ])('refuses %j before any request', async (args, message) => {
    const { calls, call } = setup();
    const r = await call('autotask_update_service', args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
    expect(calls).toEqual([]);
  });
});

describe('bundles: delete and membership', () => {
  test('delete: DELETE /ServiceBundles/{id}', async () => {
    const { calls, call } = setup(ok());
    expect((await call('autotask_delete_service_bundle', { serviceBundleId: 7 })).isError).toBe(false);
    expect(calls.map(c => c.route)).toEqual(['DELETE /ServiceBundles/7']);
  });

  test("Autotask's refusal to delete a bundle in use is passed through", async () => {
    const { call } = setup({ status: 500, body: { errors: ['ServiceBundle is associated to a Contract'] } });
    const r = await call('autotask_delete_service_bundle', { serviceBundleId: 7 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/associated to a Contract/);
  });

  test('add and remove use the bundle child route', async () => {
    const { calls, call } = setup(ok({ itemId: 88 }), ok());
    await call('autotask_create_service_bundle_service', { serviceBundleId: 7, serviceId: 5 });
    await call('autotask_delete_service_bundle_service', { serviceBundleId: 7, serviceBundleServiceId: 88 });
    expect(calls).toEqual([
      { route: 'POST /ServiceBundles/7/Services', body: { serviceBundleID: 7, serviceID: 5 } },
      { route: 'DELETE /ServiceBundles/7/Services/88', body: undefined },
    ]);
  });

  test('list: queries ServiceBundleServices by bundle', async () => {
    const { calls, call } = setup(ok({ items: [{ id: 88, serviceBundleID: 7, serviceID: 5 }] }));
    const r = await call('autotask_search_service_bundle_services', { serviceBundleId: 7 });
    expect(r.json.data).toEqual([expect.objectContaining({ id: 88, serviceID: 5 })]);
    expect(calls[0]!.route).toBe('POST /ServiceBundleServices/query');
    expect(calls[0]!.body.filter).toEqual([{ op: 'eq', field: 'serviceBundleID', value: 7 }]);
  });

  test.each([
    ['autotask_delete_service_bundle', {}],
    ['autotask_delete_service_bundle', { serviceBundleId: 0 }],
    ['autotask_delete_service_bundle_service', { serviceBundleId: 7 }],
    ['autotask_create_service_bundle_service', { serviceBundleId: 7, serviceId: 'x' }],
    ['autotask_search_service_bundle_services', {}],
  ])('%s refuses invalid IDs %j before any request', async (tool, args) => {
    const { calls, call } = setup();
    expect((await call(tool, args)).isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('autotask_search_billing_codes', () => {
  test('filters by name and useType, active only by default', async () => {
    const { calls, call } = setup(ok({ items: [{ id: 9, name: 'Recurring', useType: 5 }] }));
    await call('autotask_search_billing_codes', { searchTerm: 'Rec', useType: 5 });
    expect(calls[0]!.route).toBe('POST /BillingCodes/query');
    expect(calls[0]!.body.filter).toEqual([
      { op: 'eq', field: 'isActive', value: true },
      { op: 'contains', field: 'name', value: 'Rec' },
      { op: 'eq', field: 'useType', value: 5 },
    ]);
  });
});

describe('argument types', () => {
  test('numbers and booleans sent as text are converted, so a saved change is not reported as ignored', async () => {
    const { calls, call } = setup(item({ id: 5, unitPrice: 10, isActive: true }), ok(), item({ id: 5, unitPrice: 25, isActive: false }));
    const r = await call('autotask_update_service', { serviceId: '5', unitPrice: '25', isActive: 'false' });
    expect(calls[1]!.body).toEqual({ id: 5, unitPrice: 25, isActive: false });
    expect(r.json.data.notApplied).toEqual([]);
  });

  test.each([['unitPrice', 'abc'], ['unitPrice', ''], ['isActive', 'yes'], ['name', { a: 1 }]])('refuses %s=%j before any request', async (key, value) => {
    const { calls, call } = setup();
    const r = await call('autotask_update_service', { serviceId: 5, [key]: value });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(key);
    expect(calls).toEqual([]);
  });
});

describe('empty and truncated lists', () => {
  test('an empty bundle is a normal answer', async () => {
    const { call } = setup(ok({ items: [] }), item({ id: 7, name: 'B' }));
    const r = await call('autotask_search_service_bundle_services', { serviceBundleId: 7 });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ data: [], message: expect.stringMatching(/is empty/) });
  });

  test('a missing bundle is an error', async () => {
    const { call } = setup(ok({ items: [] }), ok({ item: null }));
    const r = await call('autotask_search_service_bundle_services', { serviceBundleId: 7 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Service bundle 7 not found/);
  });

  test('billing codes say when the limit was reached', async () => {
    const { call } = setup(ok({ items: [{ id: 1 }, { id: 2 }] }));
    expect((await call('autotask_search_billing_codes', { pageSize: 2 })).json.message).toMatch(/may be more/);
  });
});

describe('autotask_router', () => {
  test.each([
    ['create a new product', 'autotask_create_product'],
    ['update service 12 price', 'autotask_update_service'],
    ['create a service bundle', 'autotask_create_service_bundle'],
    ['add service 5 to bundle 7', 'autotask_create_service_bundle_service'],
    ['search billing codes', 'autotask_search_billing_codes'],
    ['find a product', 'autotask_search_products'],
  ])('%s -> %s', async (intent, expected) => {
    const { call } = setup();
    expect((await call('autotask_router', { intent })).json.data.suggestedTool).toBe(expected);
  });

  test('a service call is never routed to a catalog write', async () => {
    const { call } = setup();
    expect((await call('autotask_router', { intent: 'create a service call' })).json.data.suggestedTool).not.toBe('autotask_create_service');
  });
});

describe('catalog annotations and review regressions', () => {
  test.each([
    ['autotask_create_product', false, false, false],
    ['autotask_create_service', false, false, false],
    ['autotask_create_service_bundle', false, false, false],
    ['autotask_create_service_bundle_service', false, false, false],
    ['autotask_update_product', false, true, true],
    ['autotask_update_service', false, true, true],
    ['autotask_update_service_bundle', false, true, true],
    ['autotask_delete_service_bundle', false, true, false],
    ['autotask_delete_service_bundle_service', false, true, false],
    ['autotask_search_service_bundle_services', true, false, true],
    ['autotask_search_billing_codes', true, false, true],
  ])('%s declares its MCP annotations', (name, readOnlyHint, destructiveHint, idempotentHint) => {
    expect(find(name as string).annotations).toMatchObject({ readOnlyHint, destructiveHint, idempotentHint });
  });

  test.each([
    ['find a new service', 'autotask_search_services'],
    ['find product "New Laptop"', 'autotask_search_products'],
    ['list new service bundle', 'autotask_search_service_bundles'],
    ['show service 12 change history', 'autotask_search_services'],
    ['look up new billing codes', 'autotask_search_billing_codes'],
    ['create a product named "Show Me"', 'autotask_create_product'],
    ['update service 12 and show the result', 'autotask_update_service'],
    ["update customer's service 12", 'autotask_update_service'],
  ])('%s -> %s', async (intent, expected) => {
    const { call } = setup();
    expect((await call('autotask_router', { intent })).json.data.suggestedTool).toBe(expected);
  });

  test.each([
    ['Services', 'serviceCatalogCache'],
    ['ServiceBundles', 'bundleCatalogCache'],
  ] as const)('%s updates clear only the matching cache entry after a successful write', async (entity, cacheName) => {
    setup(item({ id: 5, unitPrice: 1 }), { status: 400, body: { errors: ['bad'] } },
      item({ id: 5, unitPrice: 1 }), ok(), { status: 400, body: { errors: ['no read'] } });
    const service = new AutotaskService(config, logger);
    const cache = (service as any)[cacheName] as Map<number, any>;
    cache.set(5, { id: 5 });
    cache.set(6, { id: 6 });
    await expect(service.updateCatalogItem(entity, 5, { unitPrice: 2 })).rejects.toThrow();
    expect(cache.has(5)).toBe(true);
    await expect(service.updateCatalogItem(entity, 5, { unitPrice: 2 })).resolves.toMatchObject({ verified: false });
    expect(cache.has(5)).toBe(false);
    expect(cache.has(6)).toBe(true);
  });

  test.each([
    [(s: AutotaskService) => s.deleteServiceBundle(5), ok()],
    [(s: AutotaskService) => s.createServiceBundleService(5, 8), ok({ itemId: 9 })],
    [(s: AutotaskService) => s.deleteServiceBundleService(5, 8), ok()],
  ])('bundle changes clear the cached bundle', async (action, reply) => {
    setup(reply);
    const service = new AutotaskService(config, logger);
    const cache = (service as any).bundleCatalogCache as Map<number, any>;
    cache.set(5, { id: 5 });
    await action(service);
    expect(cache.has(5)).toBe(false);
  });

  test.each([
    [400, { errors: ['nope'] }],
    [403, { errors: ['forbidden'] }],
  ])('read-back HTTP %s is returned with the saved update', async (status, body) => {
    const { call } = setup(item({ id: 5, unitPrice: 1 }), ok(), { status: status as number, body });
    const r = await call('autotask_update_service', { serviceId: 5, unitPrice: 2 });
    expect(r.isError).toBe(false);
    expect(r.json.data).toMatchObject({
      verified: false,
      readBackError: { status, message: expect.stringContaining((body.errors as string[])[0]!) },
    });
    expect(r.json.message).toContain('HTTP ' + status);
  });

  test('a missing read-back record is explained', async () => {
    const { call } = setup(item({ id: 5, unitPrice: 1 }), ok(), ok({ item: null }));
    const r = await call('autotask_update_service', { serviceId: 5, unitPrice: 2 });
    expect(r.json.data.readBackError).toEqual({ message: 'Services record 5 not found.' });
  });
});
