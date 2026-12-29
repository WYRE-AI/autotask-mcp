import { MAX_SEEN_IDS, type CursorState } from "./cursor.js";
import { internalError } from "./errors.js";
import { matches, type FilterValues, type ParsedArgs } from "./filters.js";
import type { EventDefinition } from "./registry.js";
import { toIsoUtc } from "./text.js";

export type PollContext<Args = Record<string, unknown>> = {
  args: ParsedArgs<Extract<keyof Args, string>>;
  since: number;
  limit: number;
  signal?: AbortSignal | undefined;
  request: unknown;
};

export type Candidate<Data extends Record<string, unknown> = Record<string, unknown>> = {
  id: string;
  timestamp: number;
  eventId: string;
  data: Data;
  filterValues: FilterValues;
};

export type PollResult<Data extends Record<string, unknown> = Record<string, unknown>> = {
  items: Candidate<Data>[];
  complete: boolean;
};

export type PollOptions<Args, Data extends Record<string, unknown>> = {
  def: EventDefinition<Args, Data>;
  args: ParsedArgs<Extract<keyof Args, string>>;
  cursorState: CursorState | null;
  now: number;
  maxEvents?: number | undefined;
  maxAgeMs?: number | undefined;
  overlapMs?: number | undefined;
  nextPollMs?: number | undefined;
  signal?: AbortSignal | undefined;
  request?: unknown;
};

export type PollEvent<Data extends Record<string, unknown> = Record<string, unknown>> = {
  eventId: string;
  name: string;
  timestamp: string;
  data: Data;
};

function compareTuples(aTime: number, aId: string, bTime: number, bId: string): number {
  if (aTime !== bTime) return aTime - bTime;
  if (/^[0-9]+$/.test(aId) && /^[0-9]+$/.test(bId)) {
    const a = BigInt(aId), b = BigInt(bId);
    if (a !== b) return a < b ? -1 : 1;
  }
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

const encoder = new TextEncoder();

export async function runPoll<Args, Data extends Record<string, unknown>>({
  def, args, cursorState, now, maxEvents = 50, maxAgeMs, overlapMs = 120_000,
  nextPollMs = 30_000, request, signal,
}: PollOptions<Args, Data>) {
  const events: PollEvent<Data>[] = [];
  const expired = cursorState !== null && now - cursorState.i > Math.min(def.retentionMs, maxAgeMs ?? Infinity);
  if (!cursorState || expired) {
    const state: CursorState = { v: 1, t: now, id: "", f: now, s: [], i: now };
    return { events, state, truncated: expired, hasMore: false, nextPollMs };
  }

  const count = Math.min(100, Math.max(1, Math.trunc(maxEvents)));
  const previous = cursorState;
  const overlapStart = previous.t - overlapMs;
  const { items, complete } = await def.poll({
    args, since: Math.max(previous.f, overlapStart), limit: Math.min(count * 4, 500), signal, request,
  });
  const seen = new Set(previous.s);
  let truncated = false;
  const eligible = items.filter(item => {
    if (item.timestamp < previous.f || seen.has(item.id)) return false;
    if (item.timestamp <= overlapStart &&
        compareTuples(item.timestamp, item.id, previous.t, previous.id) <= 0) return false;
    if (!matches(args, item.filterValues)) return false;
    if (maxAgeMs !== undefined && item.timestamp < now - maxAgeMs) {
      truncated = true;
      return false;
    }
    return true;
  });
  eligible.sort((a, b) => compareTuples(a.timestamp, a.id, b.timestamp, b.id));

  const emitted = eligible.slice(0, count);
  for (const item of emitted) {
    if (encoder.encode(JSON.stringify(item.data)).length > 65_536) throw internalError();
    events.push({ eventId: item.eventId, name: def.name, timestamp: toIsoUtc(item.timestamp), data: item.data });
  }

  const hasMore = eligible.length > count || !complete;
  const last = emitted[emitted.length - 1];
  const advanced = last && compareTuples(last.timestamp, last.id, previous.t, previous.id) > 0;
  let t = advanced ? last.timestamp : previous.t;
  let id = advanced ? last.id : previous.id;
  const seenTimes = new Map<string, number>();
  const oldIds = new Set(previous.s);
  for (const item of items) {
    if (!hasMore && item.timestamp >= previous.f &&
        compareTuples(item.timestamp, item.id, t, id) > 0) {
      t = item.timestamp;
      id = item.id;
    }
    if (oldIds.has(item.id)) seenTimes.set(item.id, item.timestamp);
  }
  const nextSeen = new Map(previous.s.map(seenId => [seenId, seenTimes.get(seenId) ?? previous.t]));
  for (const item of emitted) nextSeen.set(item.id, item.timestamp);
  const s = [...nextSeen]
    .filter(([, timestamp]) => timestamp > t - overlapMs)
    .sort(([, a], [, b]) => a - b)
    .slice(-MAX_SEEN_IDS)
    .map(([seenId]) => seenId);

  const state: CursorState = { v: 1, t, id, f: previous.f, s, i: now };
  return { events, state, truncated, hasMore, nextPollMs };
}
