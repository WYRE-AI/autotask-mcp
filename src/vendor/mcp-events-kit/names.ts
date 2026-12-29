export const EVENT_NAME_RE = /^[a-z][a-z0-9]*([._-][a-z0-9]+){0,5}$/;

export function assertEventName(name: unknown): asserts name is string {
  if (typeof name !== "string" || name.length > 64 || name.includes("__") || !EVENT_NAME_RE.test(name)) {
    throw new Error("Invalid event name");
  }
}
