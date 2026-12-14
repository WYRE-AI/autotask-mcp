import { createHash, randomUUID } from 'node:crypto';

export const RECEIPT_META_KEY = 'ai.wyre/receipt';
export const MAX_UNDO_STRING_LENGTH = 1024;
export const REVERT_TICKET_TOOL = 'autotask_revert_ticket_update';
export const REVERTIBLE_TICKET_FIELDS: ReadonlySet<string> = new Set([
  'status', 'priority', 'queueID', 'assignedResourceID', 'assignedResourceRoleID',
  'dueDateTime', 'title', 'ticketType', 'ticketCategory', 'issueType', 'subIssueType',
  'contactID',
]);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + Array.from(value, canonicalJson).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
  }
  throw new TypeError('Unsupported canonical JSON value');
}

export function undoDigest(args: unknown): string {
  return 'sha256:' + createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex');
}

export function valuesEqual(a: unknown, b: unknown, field: string): boolean {
  if (/Date(?:Time)?$/.test(field) && typeof a === 'string' && typeof b === 'string' &&
      Date.parse(a) === Date.parse(b)) {
    return true;
  }
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

function readErrorProperty(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
}

export function safeErrorDetail(err: unknown): string {
  let detail: string = typeof err;
  try {
    if (err instanceof Error) {
      const name = readErrorProperty(err, 'name');
      detail = typeof name === 'string' && /^[A-Za-z_$][\w$]*$/.test(name) ? name : 'Error';
    }
  } catch {
    // A proxy can throw during the instanceof check.
  }

  for (const key of ['status', 'statusCode', 'response']) {
    const value = readErrorProperty(err, key);
    const status = key === 'response' ? readErrorProperty(value, 'status') : value;
    if (typeof status === 'number' && Number.isFinite(status)) {
      return `${detail} (HTTP ${status})`;
    }
  }
  return detail;
}

export function isZoneDE1(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'webservices18.autotask.net';
  } catch {
    return false;
  }
}

const secretField = /(?:password|secret|token|api[_-]?key|authorization|credential|client[_-]?secret|private[_-]?key|passphrase|cookie|session)/i;
const secretValues = [
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /(?:sk-|pk_|ghp_|gho_|xox[baprs]-)[\w-]{12,}/,
  /(?<![\w+/-])(?=[\w+/-]*[A-Za-z0-9])[\w+/-]{40,}={0,2}(?![\w+/-])/,
  /\b[A-Fa-f0-9]{32,}\b/,
];

export function isSecretField(field: string): boolean {
  return secretField.test(field);
}

export type RestoreValue = string | number | boolean | null;

export function isRestoreValue(value: unknown): value is RestoreValue {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}

interface ReceiptFields {
  tool: string;
  operation: 'create' | 'update' | 'delete' | 'action';
  entity: { type: string; id: number; parentType?: string; parentId?: number };
  changedFields: string[];
  warnings?: string[];
}

interface UndoFields {
  restore: Record<string, unknown>;
  expect: Record<string, unknown>;
}

interface Undo {
  tool: typeof REVERT_TICKET_TOOL;
  args: UndoFields & { ticketId: number; receiptId: string };
}

export interface ChangeReceipt extends ReceiptFields {
  version: 1;
  receiptId: string;
  vendor: 'autotask';
  at: string;
  warnings: string[];
  reversible: boolean;
  reason: string | null;
  undo: Undo | null;
  undoDigest: string | null;
}

export function buildReceipt(
  fields: ReceiptFields,
  undoOrReason: UndoFields | string
): ChangeReceipt {
  const receiptId = randomUUID();
  let reason: string | null = typeof undoOrReason === 'string' ? undoOrReason : null;
  let undo: Undo | null = null;
  if (typeof undoOrReason !== 'string') {
    const { restore, expect } = undoOrReason;
    const entries = [...Object.entries(restore), ...Object.entries(expect)];
    const args = { ticketId: fields.entity.id, receiptId, restore, expect };
    if (entries.some(([field, value]) => isSecretField(field) ||
      (typeof value === 'string' && secretValues.some(pattern => pattern.test(value))))) {
      reason = 'redacted_field';
    } else if (entries.some(([, value]) => !isRestoreValue(value))) {
      reason = 'field_not_revertible';
    } else if (entries.some(([, value]) => typeof value === 'string' && value.length > MAX_UNDO_STRING_LENGTH) ||
      new TextEncoder().encode(canonicalJson(args)).length > 16384) {
      reason = 'too_large';
    } else {
      undo = { tool: REVERT_TICKET_TOOL, args };
    }
  }
  return {
    ...fields,
    version: 1,
    receiptId,
    vendor: 'autotask',
    at: new Date().toISOString(),
    changedFields: [...fields.changedFields].sort(),
    warnings: fields.warnings ?? [],
    reversible: undo !== null,
    reason,
    undo,
    undoDigest: undo ? undoDigest(undo.args) : null,
  };
}
