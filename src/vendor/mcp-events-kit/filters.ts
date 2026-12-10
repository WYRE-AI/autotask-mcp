import { invalidParams } from "./errors.js";
import { isRecord } from "./objects.js";

export type FilterSpec = { kind: "idSet" };
export type ParsedArgs<Key extends string = string> = Partial<Record<Key, Set<string>>>;
export type FilterValues = Record<string, string | number | null | undefined>;

function normalize(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && Array.from(trimmed).length <= 64 ? trimmed : undefined;
}

export function parseArguments(def: { filters: Readonly<Record<string, FilterSpec>> }, args: unknown): ParsedArgs {
  const input = args ?? {};
  if (!isRecord(input)) throw invalidParams("arguments must be an object");
  const parsed: ParsedArgs = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(def.filters, key)) throw invalidParams(`Unknown argument: ${key}`);
    const values = Array.isArray(value) ? value : [value];
    if (values.length < 1 || values.length > 50) throw invalidParams("Expected 1 to 50 filter values");
    const ids = new Set<string>();
    for (const item of values) {
      const id = normalize(item);
      if (id === undefined) throw invalidParams("Invalid filter value");
      ids.add(id);
    }
    parsed[key] = ids;
  }
  return parsed;
}

export function matches(parsed: ParsedArgs, values: FilterValues): boolean {
  return Object.entries(parsed).every(([key, ids]) => {
    const value = Object.prototype.hasOwnProperty.call(values, key) ? normalize(values[key]) : undefined;
    return ids !== undefined && value !== undefined && ids.has(value);
  });
}

export function idSetSchema(description: string) {
  const alternatives = () => [
    { type: "string", minLength: 1, maxLength: 64 },
    { type: "integer" },
  ];
  return {
    description,
    anyOf: [
      ...alternatives(),
      { type: "array", minItems: 1, maxItems: 50, items: { anyOf: alternatives() } },
    ],
  };
}
