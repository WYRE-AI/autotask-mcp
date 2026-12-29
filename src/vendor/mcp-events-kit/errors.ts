export class EventsError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EventsError";
  }
}

export const UNKNOWN_EVENT = -32023;
export const INVALID_PARAMS = -32602;
export const CREDENTIAL_REJECTED = -32024;
export const RATE_LIMITED = -32025;
export const NOT_SUPPORTED = -32026;
export const METHOD_NOT_FOUND = -32601;
export const INTERNAL_ERROR = -32603;
export const INVALID_REQUEST = -32600;

export const unknownEvent = (name: string) =>
  new EventsError(UNKNOWN_EVENT, "Unknown event", { kind: "event", name });
export const invalidParams = (message: string) => new EventsError(INVALID_PARAMS, message);
export const credentialRejected = () => new EventsError(CREDENTIAL_REJECTED, "Credential rejected");
export const rateLimited = (retryAfterMs: number) =>
  new EventsError(RATE_LIMITED, "Rate limited", { retryAfterMs });
export const notSupported = () => new EventsError(NOT_SUPPORTED, "Not supported");
export const methodNotFound = () => new EventsError(METHOD_NOT_FOUND, "Method not found");
export const internalError = () => new EventsError(INTERNAL_ERROR, "Internal error");
export const invalidRequest = () => new EventsError(INVALID_REQUEST, "Invalid request");
