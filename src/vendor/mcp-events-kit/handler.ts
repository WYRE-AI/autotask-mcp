import { decodeCursor, deriveCursorKey, encodeCursor } from "./cursor.js";
import { EventsError, internalError, invalidParams, invalidRequest, unknownEvent } from "./errors.js";
import { parseArguments } from "./filters.js";
import { isRecord } from "./objects.js";
import { runPoll } from "./poll.js";
import type { EventRegistry } from "./registry.js";

export const EVENTS_METHODS = ["events/list", "events/poll"] as const;
export const SCOPE_HEADER = "x-conduit-event-scope";
export const SCOPE_RE = /^[0-9a-f]{32}$/;
const MAX_BODY_BYTES = 1024 * 1024;

export type HeadersLike = Headers | Record<string, string | string[] | undefined>;
export type EventsHandlerOptions = {
  registry: EventRegistry;
  s2sSubkey: string;
  nextPollMs?: number;
  overlapMs?: number;
  now?: () => number;
  logger?: { info?(message: string): void; warn?(message: string): void; error?(message: string): void };
};

export function isEventsRequestHeader(header: string | undefined | null): boolean {
  return header === EVENTS_METHODS[0] || header === EVENTS_METHODS[1];
}

function headerValue(headers: HeadersLike, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const values = Object.entries(headers)
    .filter(([key, value]) => key.toLowerCase() === name && value !== undefined)
    .flatMap(([, value]) => value ?? []);
  return values.length === 0 ? undefined : values.join(", ");
}

function errorResponse(error: EventsError, id: string | number | null, status = 200) {
  const { code, message, data } = error;
  return { status, body: { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } } };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function createEventsHandler({
  registry, s2sSubkey, nextPollMs, overlapMs, now = Date.now, logger,
}: EventsHandlerOptions) {
  let keyPromise: ReturnType<typeof deriveCursorKey> | undefined;

  async function handleJsonRpc(
    body: unknown, headers: HeadersLike, request?: unknown, signal?: AbortSignal,
  ): Promise<{ status: number; body: object } | null> {
    if (!isRecord(body) || typeof body.method !== "string" || !isEventsRequestHeader(body.method)) return null;
    const { method } = body;
    const id = typeof body.id === "string" || (typeof body.id === "number" && Number.isFinite(body.id)) ? body.id : null;
    const methodHeader = headerValue(headers, "mcp-method");
    if (body.jsonrpc !== "2.0" || id === null || (methodHeader !== undefined && methodHeader !== method)) {
      return errorResponse(invalidRequest(), id, 400);
    }

    try {
      const params = body.params === undefined ? {} : body.params;
      if (!isRecord(params)) throw invalidParams("params must be an object");
      if (Object.prototype.hasOwnProperty.call(params, "_meta") && !isRecord(params._meta)) throw invalidParams("_meta must be an object");
      if (method === "events/list") {
        return { status: 200, body: { jsonrpc: "2.0", id, result: registry.list() } };
      }

      const scope = headerValue(headers, SCOPE_HEADER);
      if (scope === undefined || scope.length !== 32 || !SCOPE_RE.test(scope)) {
        throw invalidParams("missing or invalid X-Conduit-Event-Scope");
      }
      const name = typeof params.name === "string" ? params.name : "";
      const nameHeader = headerValue(headers, "mcp-name");
      if (nameHeader !== undefined && nameHeader !== params.name) return errorResponse(invalidRequest(), id, 400);
      const def = registry.get(name);
      if (!def) throw unknownEvent(name);
      const args = parseArguments(def, params.arguments);
      const { cursor, maxEvents, maxAgeMs } = params;
      if (cursor != null && typeof cursor !== "string") throw invalidParams("invalid cursor");
      if (maxEvents !== undefined && (!isPositiveInt(maxEvents) || maxEvents > 100)) {
        throw invalidParams("maxEvents must be an integer from 1 to 100");
      }
      if (maxAgeMs !== undefined && !isPositiveInt(maxAgeMs)) throw invalidParams("maxAgeMs must be a positive integer");

      const key = cursor != null || def.replay ? await (keyPromise ??= deriveCursorKey(s2sSubkey)) : undefined;
      const cursorState = cursor != null && key ? await decodeCursor(key, scope, name, cursor) : null;
      const { events, state, truncated, hasMore, nextPollMs: delay } = await runPoll({
        def, args, cursorState, now: now(), maxEvents, maxAgeMs, overlapMs, nextPollMs, request, signal,
      });
      const nextCursor = def.replay && key ? await encodeCursor(key, scope, name, state) : null;
      logger?.info?.(`events/poll name=${name} events=${events.length} scope=${scope.slice(0, 6)}`);
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, result: { resultType: "complete", events, cursor: nextCursor, truncated, hasMore, nextPollMs: delay } },
      };
    } catch (error) {
      if (error instanceof EventsError) return errorResponse(error, id);
      // Use constructor identity for built-ins and avoid connector-controlled error names.
      const name = error instanceof Error ? Object.getPrototypeOf(error)?.constructor : undefined;
      const safeName = [Error, TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, AggregateError]
        .find(constructor => constructor === name)?.name ?? "Error";
      logger?.error?.(safeName);
      return errorResponse(internalError(), id);
    }
  }

  async function eventsHttpHandler(req: Request, request?: unknown): Promise<Response | null> {
    if (req.method !== "POST") return null;
    const methodHeader = req.headers.get("mcp-method");
    if (methodHeader !== null && !isEventsRequestHeader(methodHeader)) return null;
    const reader = req.clone().body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    let response: { status: number; body: object } | null = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          // The original request still owns the other branch of the cloned stream.
          void reader.cancel().catch(() => {});
          response = errorResponse(invalidRequest(), null, 413);
          break;
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    if (!response) {
      let body: unknown;
      try {
        body = JSON.parse(text + decoder.decode());
      } catch {
        return null;
      }
      response = await handleJsonRpc(body, req.headers, request, req.signal);
    }
    return response && new Response(JSON.stringify(response.body), {
      status: response.status, headers: { "content-type": "application/json" },
    });
  }

  return { handleJsonRpc, eventsHttpHandler };
}
