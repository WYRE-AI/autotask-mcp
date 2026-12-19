// Configuration Utility
// Handles loading configuration from environment variables and MCP client arguments
// Supports gateway mode where credentials come via HTTP headers

import {
  ACTING_USER_EMAIL_HEADER,
  IMPERSONATE_ACTING_USER_HEADER,
  parseActingUserEmail,
  parseImpersonateActingUser,
} from '../services/impersonation-resolver.js';
import { McpServerConfig } from '../types/mcp.js';
import { LogLevel } from './logger.js';
import { abortError } from './abort.js';
// `resolveJsonModule` is enabled in tsconfig. We read package.json so the
// runtime can report its actual built version in the MCP initialize handshake
// and the /health endpoint. The Dockerfile patches this file's `version` field
// with the release VERSION build arg before `npm run build`, so the published
// image always carries the real release version even though branch protection
// blocks @semantic-release/git from pushing version bumps back to main.
import packageJson from '../../package.json';

/**
 * Resolve the running server version. Single source of truth for both the
 * `serverInfo.version` MCP handshake value and the `/health` response.
 * Priority: explicit override > package.json (patched at Docker build time
 * with the release version) > 'unknown'.
 */
export function getServerVersion(override?: string): string {
  return override || packageJson.version || 'unknown';
}

export type TransportType = 'stdio' | 'http';
export type ChangeReceiptsMode = 'off' | 'header' | 'on';
export type AuthMode = 'env' | 'gateway';

export interface EnvironmentConfig {
  autotask: {
    username?: string;
    secret?: string;
    integrationCode?: string;
    apiUrl?: string;
    /** Default Autotask resource to impersonate (AUTOTASK_IMPERSONATION_RESOURCE_ID). */
    impersonationResourceId?: number;
    /** Queue for autotask_create_ticket when the caller omits queueID (AUTOTASK_DEFAULT_QUEUE_ID). */
    defaultQueueId?: number;
  };
  server: {
    name: string;
    version: string;
  };
  transport: {
    type: TransportType;
    port: number;
    host: string;
  };
  logging: {
    level: LogLevel;
    format: 'json' | 'simple';
  };
  auth: {
    mode: AuthMode;
  };
  lazyLoading?: boolean;
  changeReceipts?: ChangeReceiptsMode;
}

/**
 * Gateway credentials extracted from HTTP request headers
 * The MCP Gateway injects credentials via these headers:
 * - X-API-Key: Contains the Autotask username
 * - X-API-Secret: Contains the Autotask secret
 * - X-Integration-Code: Contains the Autotask integration code
 */
export interface GatewayCredentials {
  username: string | undefined;
  secret: string | undefined;
  integrationCode: string | undefined;
  apiUrl: string | undefined;
  /**
   * Optional Autotask resource ID to impersonate, from
   * X-Impersonation-Resource-Id. Lets a gateway that has authenticated a real
   * user attribute the action to that person instead of to the shared API
   * account. Undefined when absent or not a positive integer.
   */
  impersonationResourceId: number | undefined;
  /**
   * Acting Conduit user's verified email, from X-Conduit-Acting-User-Email.
   * Only trusted on S2S-verified requests; the server drops it otherwise.
   */
  actingUserEmail?: string | undefined;
  /**
   * Per-connection opt-in to acting-user impersonation, from
   * X-Autotask-Impersonate-Acting-User ("on"/"true"/"1"). Only trusted on
   * S2S-verified requests; the server ignores it otherwise.
   */
  impersonateActingUser?: boolean;
  changeReceiptsHeader?: string;
}

/**
 * Parse an impersonation resource ID, which must be a positive integer.
 * Returns undefined for absent or malformed values so a bad header degrades to
 * "no impersonation" rather than failing the request or forwarding nonsense to
 * Autotask.
 */
export function parseImpersonationResourceId(
  raw: string | undefined,
  logger?: { warn: (msg: string) => void }
): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    logger?.warn(`Ignoring invalid impersonation resource ID: ${JSON.stringify(raw)}`);
    return undefined;
  }
  return parsed;
}

/**
 * Parse AUTOTASK_DEFAULT_QUEUE_ID, the queue autotask_create_ticket uses when
 * the caller gives no queueID. Unset or empty means no default. Anything else
 * must be a positive integer written in digits. A malformed value is logged
 * through `warn` (naming the setting) and ignored, so the server still starts
 * and every other tool keeps working; tickets are then created without a
 * default queue.
 *
 * @param raw - The setting's value, if any (a Worker binding may be a number).
 * @param warn - Where the warning goes (stderr by default: stdout is the MCP
 *   channel in stdio mode).
 */
export function parseDefaultQueueId(
  raw: unknown,
  warn: (message: string) => void = (message) => console.error(`[WARN] ${message}`)
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  // The value itself is never logged: if a secret were pasted into this
  // setting by mistake, the log must not show any of it.
  const invalid = (): undefined => {
    warn(
      'Invalid AUTOTASK_DEFAULT_QUEUE_ID: it must be a positive integer ' +
        '(an Autotask queue ID, see autotask_list_queues). Ignoring it: autotask_create_ticket has no default queue.'
    );
    return undefined;
  };
  // A Worker binding can arrive as a number. It is checked as the number that
  // arrives (a binding written as 1e3 is the number 1000), not via its string form.
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : invalid();
  }
  // Any other non-string type (array, boolean, object) is refused: String([12345])
  // would otherwise pass the digits-only check.
  if (typeof raw !== 'string') return invalid();
  const value = raw.trim();
  if (value === '') return undefined;
  const parsed = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) return invalid();
  return parsed;
}

// Env-var parse warnings go to stderr (console.error), never stdout, which is
// the MCP channel in stdio mode.
const stderrWarn = { warn: (msg: string) => console.error(`[WARN] ${msg}`) };

let warnedInvalidChangeReceipts = false;

export function parseChangeReceiptsMode(
  raw: string | undefined,
  logger: { warn: (msg: string) => void } = stderrWarn
): ChangeReceiptsMode {
  if (raw === 'off' || raw === 'header' || raw === 'on') return raw;
  if (raw !== undefined && !warnedInvalidChangeReceipts) {
    warnedInvalidChangeReceipts = true;
    logger.warn('Invalid CHANGE_RECEIPTS value. Expected off, header, or on. Using off.');
  }
  return 'off';
}

/**
 * Extract credentials from gateway-injected environment variables
 * The gateway proxies headers as environment variables:
 * - X-API-Key header -> X_API_KEY env var
 * - X-API-Secret header -> X_API_SECRET env var
 * - X-Integration-Code header -> X_INTEGRATION_CODE env var
 */
export function getCredentialsFromGateway(): GatewayCredentials {
  return {
    username: process.env.X_API_KEY || process.env.AUTOTASK_USERNAME,
    secret: process.env.X_API_SECRET || process.env.AUTOTASK_SECRET,
    integrationCode: process.env.X_INTEGRATION_CODE || process.env.AUTOTASK_INTEGRATION_CODE,
    apiUrl: process.env.X_API_URL || process.env.AUTOTASK_API_URL,
    impersonationResourceId: parseImpersonationResourceId(
      process.env.X_IMPERSONATION_RESOURCE_ID || process.env.AUTOTASK_IMPERSONATION_RESOURCE_ID,
      stderrWarn
    ),
  };
}

/**
 * Parse credentials from HTTP request headers (for per-request credential handling)
 * Header names follow HTTP convention (lowercase with hyphens)
 */
export function parseCredentialsFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  logger?: { warn: (msg: string) => void }
): GatewayCredentials {
  const getHeader = (name: string): string | undefined => {
    const value = headers[name] || headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };

  const changeReceiptsHeader = getHeader('x-conduit-change-receipts');
  return {
    ...(changeReceiptsHeader !== undefined ? { changeReceiptsHeader } : {}),
    username: getHeader('x-api-key'),
    secret: getHeader('x-api-secret'),
    integrationCode: getHeader('x-integration-code'),
    apiUrl: getHeader('x-api-url'),
    impersonationResourceId: parseImpersonationResourceId(getHeader('x-impersonation-resource-id'), logger),
    actingUserEmail: parseActingUserEmail(getHeader(ACTING_USER_EMAIL_HEADER), logger),
    // Set only when opted in, so callers comparing parsed credentials see no new key by default.
    ...(parseImpersonateActingUser(getHeader(IMPERSONATE_ACTING_USER_HEADER)) ? { impersonateActingUser: true } : {}),
  };
}

/**
 * Load configuration from environment variables
 */
export function loadEnvironmentConfig(): EnvironmentConfig {
  // Support both direct env vars and gateway-injected vars
  // Gateway vars (X_API_KEY, etc.) take precedence when in gateway mode
  const authMode = (process.env.AUTH_MODE as AuthMode) || 'env';

  // getCredentialsFromGateway falls back to AUTOTASK_* env vars internally,
  // so it works for both modes. In env mode, use AUTOTASK_* vars directly.
  const creds = authMode === 'gateway'
    ? getCredentialsFromGateway()
    : {
        username: process.env.AUTOTASK_USERNAME,
        secret: process.env.AUTOTASK_SECRET,
        integrationCode: process.env.AUTOTASK_INTEGRATION_CODE,
        apiUrl: process.env.AUTOTASK_API_URL,
        impersonationResourceId: parseImpersonationResourceId(process.env.AUTOTASK_IMPERSONATION_RESOURCE_ID, stderrWarn),
      };

  // Filter out undefined values to satisfy exactOptionalPropertyTypes
  const autotaskConfig: {
    username?: string;
    secret?: string;
    integrationCode?: string;
    apiUrl?: string;
    impersonationResourceId?: number;
    defaultQueueId?: number;
  } = {};
  if (creds.username) autotaskConfig.username = creds.username;
  if (creds.secret) autotaskConfig.secret = creds.secret;
  if (creds.integrationCode) autotaskConfig.integrationCode = creds.integrationCode;
  if (creds.apiUrl) autotaskConfig.apiUrl = creds.apiUrl;
  if (creds.impersonationResourceId) autotaskConfig.impersonationResourceId = creds.impersonationResourceId;
  // Env mode only: a queue ID belongs to one tenant. A malformed value is
  // logged and ignored (no default queue). Gateway mode ignores the setting, so
  // it is not parsed at all.
  if (authMode === 'gateway') {
    if (process.env.AUTOTASK_DEFAULT_QUEUE_ID?.trim()) {
      stderrWarn.warn('AUTOTASK_DEFAULT_QUEUE_ID is ignored in gateway mode (queue IDs are tenant-specific).');
    }
  } else {
    const defaultQueueId = parseDefaultQueueId(process.env.AUTOTASK_DEFAULT_QUEUE_ID, stderrWarn.warn);
    if (defaultQueueId !== undefined) autotaskConfig.defaultQueueId = defaultQueueId;
  }

  const transportType = (process.env.MCP_TRANSPORT as TransportType) || 'stdio';
  if (transportType !== 'stdio' && transportType !== 'http') {
    throw new Error(`Invalid MCP_TRANSPORT value: "${transportType}". Must be "stdio" or "http".`);
  }

  return {
    autotask: autotaskConfig,
    server: {
      name: process.env.MCP_SERVER_NAME || 'autotask-mcp',
      version: getServerVersion(process.env.MCP_SERVER_VERSION)
    },
    transport: {
      type: transportType,
      port: parseInt(process.env.MCP_HTTP_PORT || '8080', 10),
      host: process.env.MCP_HTTP_HOST || '0.0.0.0'
    },
    logging: {
      level: (process.env.LOG_LEVEL as LogLevel) || 'info',
      format: (process.env.LOG_FORMAT as 'json' | 'simple') || 'simple'
    },
    auth: {
      mode: authMode
    },
    changeReceipts: parseChangeReceiptsMode(process.env.CHANGE_RECEIPTS),
    lazyLoading: process.env.LAZY_LOADING === 'true' || process.env.LAZY_LOADING === '1'
  };
}

/**
 * Merge environment config with MCP client configuration
 */
export function mergeWithMcpConfig(envConfig: EnvironmentConfig, mcpArgs?: Record<string, any>): McpServerConfig {
  // MCP client can override server configuration through arguments
  const serverConfig: McpServerConfig = {
    name: mcpArgs?.name || envConfig.server.name,
    version: mcpArgs?.version || envConfig.server.version,
    autotask: {
      username: mcpArgs?.autotask?.username || envConfig.autotask.username,
      secret: mcpArgs?.autotask?.secret || envConfig.autotask.secret,
      integrationCode: mcpArgs?.autotask?.integrationCode || envConfig.autotask.integrationCode,
      apiUrl: mcpArgs?.autotask?.apiUrl || envConfig.autotask.apiUrl
    }
  };

  // Carry the env-configured impersonation resource through. Dropping it here
  // made AUTOTASK_IMPERSONATION_RESOURCE_ID a silent no-op in env mode (#364):
  // writes ran as the API user with no ImpersonationResourceId header.
  const impersonationResourceId =
    parseImpersonationResourceId(
      mcpArgs?.autotask?.impersonationResourceId !== undefined
        ? String(mcpArgs.autotask.impersonationResourceId)
        : undefined
    ) ?? envConfig.autotask.impersonationResourceId;
  if (impersonationResourceId !== undefined) {
    serverConfig.autotask.impersonationResourceId = impersonationResourceId;
  }

  return serverConfig;
}

/**
 * In-memory cache of resolved zone URLs keyed by username (lowercased).
 * Populated by resolveAutotaskApiUrl on successful zone info lookup.
 * Never persisted to disk — lifetime == process lifetime.
 */
const zoneUrlCache = new Map<string, string>();

/**
 * Reset the zone URL cache. Intended for tests only.
 */
export function _resetZoneUrlCache(): void {
  zoneUrlCache.clear();
}

/**
 * Drop the cached zone URL for a single username. Call this when a real
 * Autotask API request (not the zoneInformation lookup itself) comes back
 * 401 — the cache has no TTL, so a data-center migration that moves a
 * tenant to a new zone after we've already cached the old one would
 * otherwise pin that tenant to the wrong host for the rest of the process
 * lifetime. The next resolveAutotaskApiUrl call re-resolves from scratch.
 */
export function invalidateZoneUrlCache(username: string): void {
  zoneUrlCache.delete(username.toLowerCase());
}

/**
 * Minimal logger shape accepted by resolveAutotaskApiUrl so we don't
 * have a hard dep on the Logger class (keeps this pre-auth bootstrap simple).
 */
export interface ZoneResolverLogger {
  info: (msg: string, ...args: any[]) => void;
  error: (msg: string, ...args: any[]) => void;
}

const ZONE_INFO_URL = 'https://webservices.autotask.net/atservicesrest/v1.0/zoneInformation';
const ZONE_DOCS_URL =
  'https://ww1.autotask.net/help/Content/AdminSetup/2ExtensionsIntegrations/APIs/REST/General_Topics/REST_Zones.htm';

/**
 * Resolve the Autotask API base URL.
 *
 * Precedence:
 *   1. If `explicitApiUrl` is set, return it (manual override always wins).
 *   2. Otherwise, if `username` is set, look up the tenant's zone via the
 *      unauthenticated zoneInformation endpoint, cache it, and return it.
 *   3. Otherwise, throw — caller must set AUTOTASK_API_URL manually.
 *
 * Intentionally uses native `fetch` (not the autotask-node SDK) because
 * this is a pre-auth bootstrap: the SDK needs a URL to construct itself.
 *
 * `opts.signal` (optional) cancels this caller's zone fetch: an aborted signal
 * throws an AbortError before any network call, and an abort mid-lookup throws
 * an AbortError without logging an error or writing the cache. Explicit URLs
 * and cache hits return immediately regardless of the signal. There is
 * deliberately no shared in-flight promise: every uncached caller does its own
 * fetch, so one caller's signal can never cancel another caller's lookup.
 */
export async function resolveAutotaskApiUrl(
  username: string | undefined,
  explicitApiUrl: string | undefined,
  logger: ZoneResolverLogger,
  fetchImpl: typeof fetch = fetch,
  opts?: { signal?: AbortSignal | undefined }
): Promise<string> {
  const signal = opts?.signal;
  if (explicitApiUrl) {
    return explicitApiUrl;
  }

  if (!username) {
    throw new Error(
      'Cannot auto-detect Autotask zone: AUTOTASK_USERNAME is not set. ' +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  const cacheKey = username.toLowerCase();
  const cached = zoneUrlCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  if (signal?.aborted) throw abortError('Autotask zone lookup aborted');

  const lookupUrl = `${ZONE_INFO_URL}?user=${encodeURIComponent(username)}`;
  let response: Response;
  try {
    response = await fetchImpl(lookupUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {})
    });
  } catch (err) {
    if (signal?.aborted) throw abortError('Autotask zone lookup aborted');
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `Failed to contact Autotask zone info endpoint: ${message}. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (network error: ${message}). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`,
      { cause: err }
    );
  }

  if (!response.ok) {
    logger.error(
      `Autotask zone info endpoint returned HTTP ${response.status} for user ${username}. ` +
        `Verify the username (API user email) is correct, or set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (HTTP ${response.status}). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  let body: any;
  try {
    body = await response.json();
  } catch (err) {
    if (signal?.aborted) throw abortError('Autotask zone lookup aborted');
    logger.error(
      `Autotask zone info response was not valid JSON. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (malformed response). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`,
      { cause: err }
    );
  }

  if (signal?.aborted) throw abortError('Autotask zone lookup aborted');

  const url: unknown = body?.url;
  if (typeof url !== 'string' || url.length === 0) {
    logger.error(
      `Autotask zone info response missing "url" field. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (missing url in response). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  const zoneName = typeof body?.zoneName === 'string' ? body.zoneName : 'unknown';
  logger.info(`Auto-detected Autotask zone "${zoneName}" for user ${username}: ${url}`);

  zoneUrlCache.set(cacheKey, url);
  return url;
}

/**
 * Get configuration help text
 */
export function getConfigHelp(): string {
  return `
Autotask MCP Server Configuration:

=== Local Mode (default) ===
Required Environment Variables:
  AUTOTASK_USERNAME         - Autotask API username (email)
  AUTOTASK_SECRET          - Autotask API secret key
  AUTOTASK_INTEGRATION_CODE - Autotask integration code

=== Gateway Mode (hosted deployment) ===
When AUTH_MODE=gateway, credentials are injected by the MCP Gateway:
  X_API_KEY                - Autotask API username (from X-API-Key header)
  X_API_SECRET             - Autotask API secret (from X-API-Secret header)
  X_INTEGRATION_CODE       - Autotask integration code (from X-Integration-Code header)

=== Common Options ===
  AUTOTASK_API_URL         - Autotask API base URL (auto-detected if not provided)
  AUTOTASK_DEFAULT_QUEUE_ID - Env mode only. Queue ID that autotask_create_ticket uses when queueID is omitted (an explicit queueID always wins). Unset or empty means no default queue. A set value must be digits only and a positive safe integer; anything else is logged as a warning and ignored (no default queue).
  AUTH_MODE                - Authentication mode: env (default), gateway
  MCP_SERVER_NAME          - Server name (default: autotask-mcp)
  MCP_SERVER_VERSION       - Override the reported server version. Defaults to the version baked into the image's package.json at build time. Useful for stamping a custom build identifier.
  MCP_TRANSPORT            - Transport type: stdio, http (default: stdio)
  MCP_HTTP_PORT            - HTTP port when using http transport (default: 8080)
  MCP_HTTP_HOST            - HTTP bind address when CONDUIT_S2S_SECRET is set (default: 0.0.0.0). Without a usable secret the listener is 127.0.0.1.
  CONDUIT_S2S_SECRET       - Required to start HTTP. Signs X-Gateway-S2S (HMAC-SHA256 of "t=<unix seconds>"). Empty and known placeholders are rejected.
  MCP_ALLOW_INSECURE_DEV   - Set to exactly 1 to start HTTP without a usable CONDUIT_S2S_SECRET. Local only; forces 127.0.0.1 and does not check X-Gateway-S2S.
  CHANGE_RECEIPTS          - Change receipts: off (default), header, on
  LOG_LEVEL                - Logging level: error, warn, info, debug (default: info)
  LOG_FORMAT               - Log format: simple, json (default: simple)
  AUTOTASK_ENHANCE_CONCURRENCY - Max concurrent Autotask API calls used to resolve company/resource names on search results (default: 3). Kept low to stay under Autotask's concurrent-thread limit.
  AUTOTASK_MAX_INFLIGHT    - Max Autotask REST calls in flight per tenant (default: 3). Further calls queue in the HTTP client instead of tripping the concurrent-thread limit.

Example (Local Mode):
  AUTOTASK_USERNAME=api-user@example.com
  AUTOTASK_SECRET=your-secret-key
  AUTOTASK_INTEGRATION_CODE=your-integration-code

Example (Gateway Mode):
  AUTH_MODE=gateway
  MCP_TRANSPORT=http
  # Credentials injected by gateway via X-API-Key, X-API-Secret, X-Integration-Code headers
`.trim();
}
