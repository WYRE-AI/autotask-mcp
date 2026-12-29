import type { FilterSpec } from "./filters.js";
import { assertEventName } from "./names.js";
import type { PollContext, PollResult } from "./poll.js";

export type EventDefinition<Args = Record<string, unknown>, Data extends Record<string, unknown> = Record<string, unknown>> = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown> & {
    additionalProperties: false;
    properties?: Record<string, unknown>;
  };
  payloadSchema: Record<string, unknown>;
  filters: Record<Extract<keyof Args, string>, FilterSpec>;
  relatedTools: readonly string[];
  replay: boolean;
  retentionMs: number;
  minPollMs?: number;
  poll(ctx: PollContext<Args>): Promise<PollResult<Data>>;
};

function containsHeader(value: unknown, visited = new WeakSet<object>()): boolean {
  if (typeof value !== "object" || value === null || visited.has(value)) return false;
  visited.add(value);
  return Object.prototype.hasOwnProperty.call(value, "x-mcp-header") ||
    Object.values(value).some(child => containsHeader(child, visited));
}

function validateDefinition(def: EventDefinition): void {
  assertEventName(def.name);
  if (def.inputSchema?.additionalProperties !== false || containsHeader(def.inputSchema)) {
    throw new Error("Input schema must disable additional properties and must not contain x-mcp-header");
  }
  const properties = Object.keys(def.inputSchema.properties ?? {});
  if (properties.length !== Object.keys(def.filters).length ||
      properties.some(key => !Object.prototype.hasOwnProperty.call(def.filters, key) || def.filters[key].kind !== "idSet")) {
    throw new Error("Filter keys must match input schema properties");
  }
  if (!Array.isArray(def.relatedTools) || def.relatedTools.length === 0 ||
      Array.from(def.relatedTools).some(tool => typeof tool !== "string" || tool.trim() === "")) {
    throw new Error("At least one related tool is required");
  }
  if (!Number.isFinite(def.retentionMs) || def.retentionMs < 0 ||
      (def.replay && def.retentionMs < 86_400_000)) {
    throw new Error("Replay requires at least one day of retention");
  }
}

export function defineEvent<Args = Record<string, unknown>, Data extends Record<string, unknown> = Record<string, unknown>>(
  def: EventDefinition<Args, Data>,
): EventDefinition<Args, Data> {
  validateDefinition(def);
  return def;
}

export function createEventRegistry(defs: readonly EventDefinition[]) {
  if (defs.length > 50) throw new Error("A registry supports at most 50 events");
  const definitions = new Map<string, EventDefinition>();
  for (const def of defs) {
    validateDefinition(def);
    if (definitions.has(def.name)) throw new Error(`Duplicate event name: ${def.name}`);
    definitions.set(def.name, def);
  }

  return {
    get: (name: string) => definitions.get(name),
    list: () => ({
      resultType: "complete" as const,
      events: Array.from(definitions.values(), def => ({
        name: def.name,
        title: def.title,
        description: def.description,
        delivery: ["poll"] as ["poll"],
        inputSchema: def.inputSchema,
        payloadSchema: def.payloadSchema,
        _meta: {
          "ai.wyre.conduit/events": {
            relatedTools: [...def.relatedTools],
            replay: def.replay,
            retentionMs: def.retentionMs,
            ...(def.minPollMs === undefined ? {} : { minPollMs: def.minPollMs }),
          },
        },
      })),
    }),
  };
}

export type EventRegistry = ReturnType<typeof createEventRegistry>;

export function assertRelatedToolsExist(registry: EventRegistry, toolNames: string[]): void {
  const available = new Set(toolNames);
  const missing = new Set(registry.list().events.flatMap(event =>
    event._meta["ai.wyre.conduit/events"].relatedTools.filter(tool => !available.has(tool)),
  ));
  if (missing.size > 0) throw new Error(`Missing related tools: ${[...missing].join(", ")}`);
}
