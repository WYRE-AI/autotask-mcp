/**
 * Hides passwords and keys in tool results.
 *
 * Autotask user-defined fields (UDFs) are free-form, and RMM integrations fill them with things such as a device's
 * local admin password, a BitLocker recovery key or a Windows product key. A read tool must not hand those to every
 * caller, so a UDF whose name says it holds one is returned as "[hidden]": the caller can still see that it is set.
 * So is a numbered field the RMM fills with one ("User-defined field 9"), and any UDF whose value has the shape of a
 * BitLocker recovery key or a Windows product key, whatever its name. Empty values stay empty.
 */

export const HIDDEN = '[hidden]';

/** UDF names that say the value is a password, key or other secret. */
const SECRET_UDF_NAME =
  /pass\s*-?(?:word|wd|phrase|code)|\bpwd\b|secret|credential|\btoken\b|\bpin\b|bitlocker|\bdsrm\b|\b(?:recovery|windows|office|product|licen[cs]e|activation|api|access|private|encryption|wi-?fi|wpa2?|shared)[\s_-]*keys?\b/i;

/** Names that match the pattern above but hold a status, not a secret. */
const NOT_SECRET_UDF_NAME = /^\s*credential guard\s*$/i;

/**
 * Datto RMM copies its numbered UDFs to "User-defined field N". These numbers hold keys and passwords; the Datto MCP
 * server hides the same ones (DATTO_HIDDEN_UDFS).
 */
const SECRET_NUMBERED_UDF = /^\s*user-defined field (?:3|4|7|9|22|28)\s*$/i;

/** A BitLocker recovery key (8 groups of 6 digits) or a Windows or Office product key (5 groups of 5), anywhere in the text. */
const SECRET_UDF_VALUE = /(?<!\d)\d{6}(?:-\d{6}){7}(?!\d)|(?<![A-Z0-9])[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}(?![A-Z0-9])/i;

/** Properties of any Autotask record that hold a secret (example: the webhook entities' `secretKey`). */
const SECRET_PROPERTY = /^(?:secretKey|password)$/i;

export function isSecretUdfName(name: unknown): boolean {
  if (typeof name !== 'string' || NOT_SECRET_UDF_NAME.test(name)) return false;
  return SECRET_NUMBERED_UDF.test(name) || SECRET_UDF_NAME.test(name.replace(/_/g, ' '));
}

export function isSecretUdfValue(value: unknown): boolean {
  return typeof value === 'string' && SECRET_UDF_VALUE.test(value);
}

const hasValue = (v: unknown): boolean => v !== undefined && v !== null && String(v).trim() !== '';

/**
 * `value` with every secret replaced by "[hidden]", at any depth. The input is never changed; parts with nothing to
 * hide are returned as they are, not copied.
 */
export function hideSecretFields<T>(value: T): T {
  return walk(value, false) as T;
}

function walk(value: unknown, inUdfs: boolean): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, i) => {
      const next = walk(item, inUdfs);
      if (next !== item) {
        copy ??= Object.assign([], value) as unknown[];
        copy[i] = next;
      }
    });
    return copy ?? value;
  }
  if (!value || typeof value !== 'object' || value instanceof Date) return value;

  const record = value as Record<string, unknown>;
  if (inUdfs && ((isSecretUdfName(record.name) && hasValue(record.value)) || isSecretUdfValue(record.value))) {
    return { ...record, value: HIDDEN };
  }
  let copy: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(record)) {
    const next = SECRET_PROPERTY.test(key) && typeof child === 'string' && hasValue(child)
      ? HIDDEN
      : walk(child, key === 'userDefinedFields');
    if (next !== child) {
      copy ??= { ...record };
      copy[key] = next;
    }
  }
  return copy ?? value;
}

/**
 * Refuse a write that carries "[hidden]" as a UDF value or a secret property: it was read from a hidden field, and saving it would replace
 * the real password or key.
 */
export function assertNoHiddenValues(args: unknown): void {
  if (Array.isArray(args)) return args.forEach(assertNoHiddenValues);
  if (!args || typeof args !== 'object') return;
  for (const [key, child] of Object.entries(args)) {
    if (SECRET_PROPERTY.test(key) && typeof child === 'string' && child.trim() === HIDDEN) {
      throw new Error(
        `Nothing was sent: ${key} would be saved as "${HIDDEN}", replacing the real value. Leave it out, or give its real new value.`
      );
    }
    if (key === 'userDefinedFields' && Array.isArray(child)) {
      const hidden = child.filter(u => u && typeof u.value === 'string' && u.value.trim() === HIDDEN).map(u => String(u.name));
      if (hidden.length > 0) {
        throw new Error(
          `Nothing was sent: ${hidden.join(', ')} would be saved as "${HIDDEN}", replacing the real value. ` +
          'Leave hidden fields out of userDefinedFields, or give their real new value.'
        );
      }
    }
    assertNoHiddenValues(child);
  }
}
