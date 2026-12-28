import { createHash } from 'node:crypto';
import { buildReceipt, canonicalJson, isZoneDE1, safeErrorDetail, undoDigest, valuesEqual } from '../src/utils/receipt';

const fields = {
  tool: 'autotask_update_ticket',
  operation: 'update' as const,
  entity: { type: 'Ticket', id: 123 },
  changedFields: ['title', 'status'],
};

describe('change receipt utilities', () => {
  it.each([
    [new TypeError('private message'), 'TypeError'],
    [Object.assign(new Error(), { name: '$Vendor_Error2', status: 429, statusCode: 500 }), '$Vendor_Error2 (HTTP 429)'],
    [Object.assign(new Error(), { name: 'Bad Name', status: Infinity, statusCode: 503 }), 'Error (HTTP 503)'],
    [Object.assign(new Error(), { status: '429', statusCode: NaN, response: { status: 502 } }), 'Error (HTTP 502)'],
    [Object.assign(new Error(), { response: { status: '502' } }), 'Error'],
    [{ status: 400 }, 'object (HTTP 400)'],
    ['private message', 'string'],
    [null, 'object'],
    [undefined, 'undefined'],
  ])('formats safe error detail for %#', (err, detail) => {
    expect(safeErrorDetail(err)).toBe(detail);
  });

  it('skips throwing getters and continues checking status sources', () => {
    const fail = () => { throw new Error('private getter error'); };
    const err = Object.defineProperties(new Error(), {
      name: { get: fail },
      status: { get: fail },
      response: { value: { status: 429 } },
    });
    const nested = { response: Object.defineProperty({}, 'status', { get: fail }) };
    expect(safeErrorDetail(err)).toBe('Error (HTTP 429)');
    expect(safeErrorDetail(nested)).toBe('object');
  });

  it('canonicalizes the contract vector and hashes UTF-8 bytes', () => {
    const input = { b: 1, a: [true, null, 'x'], c: { z: 'é', y: 2, dropped: undefined } };
    const canonical = '{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":"é"}}';
    expect(canonicalJson(input)).toBe(canonical);
    expect(undoDigest(input)).toBe('sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex'));
  });

  it.each([undefined, NaN, Infinity, 1n, () => true, [undefined]].map(value => [value]))('rejects unsupported values (%p)', value => {
    expect(() => canonicalJson(value)).toThrow();
  });

  it('sets the undo invariants and sorts field names', () => {
    const receipt = buildReceipt(fields, { restore: { title: null }, expect: { title: 'New' } });
    expect(receipt).toMatchObject({
      version: 1, vendor: 'autotask', reversible: true, reason: null, changedFields: ['status', 'title'],
      undo: { tool: 'autotask_revert_ticket_update', args: { ticketId: 123, receiptId: receipt.receiptId } },
    });
    expect(receipt.undoDigest).toBe(undoDigest(receipt.undo!.args));
    expect(buildReceipt(fields, 'no_change')).toMatchObject({
      reversible: false, reason: 'no_change', undo: null, undoDigest: null,
    });
  });

  it('caps each value at 1024 characters and the UTF-8 arguments at 16384 bytes', () => {
    const limit = 'é'.repeat(1024);
    expect(buildReceipt(fields, { restore: { title: limit }, expect: { title: 'x' } }).reversible).toBe(true);
    const large = buildReceipt(fields, { restore: { title: limit + 'é' }, expect: { title: 'x' } });
    expect(large).toMatchObject({ reason: 'too_large', undo: null, undoDigest: null });
    const map = Object.fromEntries(['title', 'status', 'priority', 'dueDateTime'].map(key => [key, limit]));
    const largeArgs = buildReceipt(fields, { restore: map, expect: map });
    expect(largeArgs).toMatchObject({ reversible: false, reason: 'too_large', undo: null, undoDigest: null });
  });

  it.each([
    ['title', 'eyJhbGciOiJIUzI1NiJ9.payload.signature'],
    ['title', 'Contains sk-abcdefghijkl, please rotate'],
    ['title', 'Run aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_aBcD=='],
    ['title', 'abcdef0123456789abcdef0123456789'],
    ['api_key', 'short'],
  ])('redacts a secret in %s', (field, secret) => {
    const receipt = buildReceipt(fields, { restore: { [field]: secret }, expect: { [field]: 'x' } });
    expect(receipt).toMatchObject({ reversible: false, reason: 'redacted_field', undo: null, undoDigest: null });
    expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it('allows emails in undo', () => {
    expect(buildReceipt(fields, { restore: { title: 'user@example.com' }, expect: { title: 'x' } }).reversible).toBe(true);
  });

  it('identifies DE1 by hostname', () => {
    expect(isZoneDE1('https://WEBSERVICES18.autotask.net:443/atservicesrest/')).toBe(true);
    expect(isZoneDE1('https://webservices18.autotask.net.example.com')).toBe(false);
    expect(isZoneDE1('not a URL')).toBe(false);
  });

  it('compares dates by instant and other values by canonical JSON', () => {
    const a = '2026-01-01T00:00:00Z';
    const b = '2025-12-31T19:00:00-05:00';
    expect(valuesEqual(a, b, 'dueDateTime')).toBe(true);
    expect(valuesEqual(a, b, 'startDate')).toBe(true);
    expect(valuesEqual(a, b, 'title')).toBe(false);
    expect(valuesEqual('invalid', 'also invalid', 'dueDateTime')).toBe(false);
    expect(valuesEqual({ b: 1, a: 2 }, { a: 2, b: 1 }, 'field')).toBe(true);
  });
});
