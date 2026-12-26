import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { assertNoHiddenValues, HIDDEN, hideSecretFields, isSecretUdfName } from '../src/utils/secret-fields';

const logger: any = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

describe('isSecretUdfName', () => {
  it.each([
    '1Password Local Admin', 'Password Local Admin', 'DC DSRM Password', 'BitLocker Key', 'Bios Windows Key', 'Windows Key',
    'Office Key', 'Licence Key', 'License keys', 'API_Key', 'Wi-Fi Key', 'Passphrase', 'PIN', 'Client Secret', 'admin pwd',
  ])('hides %s', name => expect(isSecretUdfName(name)).toBe(true));

  it.each([
    'Serial Number UDF', 'Key Contact', 'Machine Name', 'Shipping address', 'Spinning disk', 'WIndows 11', 'Username',
    'WG: Monitor Feature-Key Expiration', 'Security', 'Compass ID', 'Is Reboot Required', undefined, 7,
  ])('shows %s', name => expect(isSecretUdfName(name)).toBe(false));
});

describe('hideSecretFields', () => {
  const device = () => ({
    id: 1,
    referenceTitle: 'PC-1',
    userDefinedFields: [
      { name: 'Password Local Admin', value: 'example-only' },
      { name: 'BitLocker Key', value: null },
      { name: 'Serial Number UDF', value: 'ABC' },
    ],
  });

  it('hides set secrets, keeps empty ones and everything else, and does not change the input', () => {
    const input = { found: true, item: device() };
    const out = hideSecretFields(input);
    expect(out.item.userDefinedFields).toEqual([
      { name: 'Password Local Admin', value: HIDDEN },
      { name: 'BitLocker Key', value: null },
      { name: 'Serial Number UDF', value: 'ABC' },
    ]);
    expect(input.item).toEqual(device());
  });

  it('works on lists and keeps properties set on the array', () => {
    const list = Object.assign([device(), { id: 2 }], { hasMore: true });
    const out = hideSecretFields(list);
    expect(JSON.stringify(out)).not.toContain('example-only');
    expect(out.hasMore).toBe(true);
    expect(out[1]).toBe(list[1]);
  });

  it('hides secret properties of a record, but not a name and value pair outside userDefinedFields', () => {
    expect(hideSecretFields({ secretKey: 'example-only', secretKeyID: 3 })).toEqual({ secretKey: HIDDEN, secretKeyID: 3 });
    const picklist = { fields: [{ name: 'Password policy', value: '1' }] };
    expect(hideSecretFields(picklist)).toBe(picklist);
  });

  it.each([null, undefined, 5, 'text'])('returns %s as it is', v => expect(hideSecretFields(v)).toBe(v));
});

describe('assertNoHiddenValues', () => {
  it('refuses [hidden] as a field value, at any depth, and allows real values', () => {
    const udf = (value: unknown) => ({ userDefinedFields: [{ name: 'Password Local Admin', value }] });
    expect(() => assertNoHiddenValues(udf(HIDDEN))).toThrow(/Nothing was sent: Password Local Admin/);
    expect(() => assertNoHiddenValues({ updates: [udf(HIDDEN)] })).toThrow(/Nothing was sent/);
    expect(() => assertNoHiddenValues(udf('new value'))).not.toThrow();
    expect(() => assertNoHiddenValues({ body: { id: 1, secretKey: HIDDEN } })).toThrow(/Nothing was sent: secretKey/);
    expect(() => assertNoHiddenValues({ body: { id: 1, password: 'new value' } })).not.toThrow();
    expect(() => assertNoHiddenValues({ description: 'the field shows [hidden]' })).not.toThrow();
  });
});

describe('callTool', () => {
  const run = async (name: string, result: unknown, args: Record<string, any> = {}) => {
    const handler = new AutotaskToolHandler({} as any, logger);
    const called = jest.fn().mockResolvedValue({ result, message: 'ok' });
    (handler as any).getDispatchTable = () => new Map([[name, called]]);
    (handler as any).enhanceItems = async (items: any[]) => items;
    return { out: await handler.callTool(name, args), called };
  };
  const row = { id: 1, userDefinedFields: [{ name: 'Password Local Admin', value: 'example-only' }] };

  it.each([
    ['autotask_get_entity', { found: true, item: row }],
    ['autotask_query_entity', { items: [row] }],
    ['autotask_search_configuration_items', [row]],
    ['autotask_get_ticket_note', row],
  ])('%s returns no password', async (name, result) => {
    const { out } = await run(name, result);
    expect(JSON.stringify(out)).not.toContain('example-only');
  });

  it('sends nothing when an update carries a hidden value', async () => {
    const { out, called } = await run('autotask_update_ticket', null, {
      ticketId: 1, userDefinedFields: [{ name: 'Password Local Admin', value: HIDDEN }],
    });
    expect(called).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).toContain('Nothing was sent');
  });
});
