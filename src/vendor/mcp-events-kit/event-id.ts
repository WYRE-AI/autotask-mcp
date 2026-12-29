const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export function entityEventId(entity: string, id: string | number, kind: string, revision?: string | number): string {
  const entityId = String(id);
  const eventId = `${entity}:${entityId}:${kind}${revision === undefined ? "" : `:${revision}`}`;
  if (!/^[a-z][a-z0-9_]*$/.test(entity) || !entityId || entityId.includes(":") ||
      !kind || kind.includes(":") || eventId.length > 256 || CONTROL.test(eventId)) {
    throw new Error("Invalid event ID");
  }
  return eventId;
}

export const createdEventId = (entity: string, id: string | number) => entityEventId(entity, id, "created");
export const updatedEventId = (entity: string, id: string | number, lastModified: string | number) =>
  entityEventId(entity, id, "updated", lastModified);
