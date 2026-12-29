// Cloudflare Workers entry point for the Autotask MCP Server.
//
// Serves the full MCP server via the v2 SDK's createMcpHandler, whose
// web-standard fetch face runs natively on Workers. Modern (2026-07-28
// envelope) traffic is served natively; legacy 2025-era traffic is served by
// the default stateless fallback — a fresh server per request, the same
// per-request idiom this Worker has always used. It reuses the exact same
// factory as the stdio / Node HTTP entrypoints via
// AutotaskMcpServer.requestFactory(), so there is no second tool
// implementation to maintain.
//
// The Autotask service layer talks to the REST API through AutotaskHttpClient,
// which uses the built-in global `fetch` only (the autotask-node SDK is NOT on
// the runtime path), so it runs cleanly on workerd with `nodejs_compat`.
//
// Credentials are resolved per request, in order:
// 1. Gateway headers (when AUTH_MODE=gateway):
//    - X-API-Key           (Autotask API username)
//    - X-API-Secret        (Autotask API secret)
//    - X-Integration-Code  (Autotask tracking identifier)
//    - X-API-Url           (optional explicit zone URL)
// 2. Worker secrets / vars (env mode):
//    - AUTOTASK_USERNAME
//    - AUTOTASK_SECRET
//    - AUTOTASK_INTEGRATION_CODE
//    - AUTOTASK_API_URL (optional)
//    - AUTOTASK_IMPERSONATION_RESOURCE_ID (optional, env mode only)
//
// `tools/list` and `initialize` work without credentials; only `tools/call`
// requires them.
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { AutotaskMcpServer } from './mcp/server.js';
import { Logger } from './utils/logger.js';
import {
  getServerVersion,
  parseCredentialsFromHeaders,
  parseDefaultQueueId,
  parseImpersonationResourceId,
  parseChangeReceiptsMode,
} from './utils/config.js';
import type { McpServerConfig } from './types/mcp.js';

export interface Env {
  AUTOTASK_USERNAME?: string;
  AUTOTASK_SECRET?: string;
  AUTOTASK_INTEGRATION_CODE?: string;
  AUTOTASK_API_URL?: string;
  AUTOTASK_IMPERSONATION_RESOURCE_ID?: string;
  // A Wrangler var written as a JSON number arrives as a number, not a string.
  AUTOTASK_DEFAULT_QUEUE_ID?: string | number;
  AUTH_MODE?: string;
  LOG_LEVEL?: string;
  LOG_FORMAT?: string;
  LAZY_LOADING?: string;
  CHANGE_RECEIPTS?: string;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, X-API-Key, X-API-Secret, X-Integration-Code, X-API-Url, X-Impersonation-Resource-Id, X-Conduit-Change-Receipts',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Build (once per isolate) the AutotaskMcpServer used as the handler factory.
 *
 * Constructing the class is side-effect-free (it does not open a transport or
 * a socket), so it is safe to memoize for the lifetime of the Worker isolate.
 * Per-request credential isolation happens in `createRequestServer()`.
 */
let appServer: AutotaskMcpServer | undefined;
function getAppServer(env: Env): AutotaskMcpServer {
  if (appServer) return appServer;

  const logger = new Logger(
    (env.LOG_LEVEL as 'error' | 'warn' | 'info' | 'debug') || 'info',
    (env.LOG_FORMAT as 'json' | 'simple') || 'json'
  );

  const autotask: McpServerConfig['autotask'] = {};
  if (env.AUTOTASK_USERNAME) autotask.username = env.AUTOTASK_USERNAME;
  if (env.AUTOTASK_SECRET) autotask.secret = env.AUTOTASK_SECRET;
  if (env.AUTOTASK_INTEGRATION_CODE)
    autotask.integrationCode = env.AUTOTASK_INTEGRATION_CODE;
  if (env.AUTOTASK_API_URL) autotask.apiUrl = env.AUTOTASK_API_URL;
  // Env-mode default impersonation (#364). Gateway mode ignores it: each
  // request's resource ID must come from that request's own headers.
  const impersonationResourceId = parseImpersonationResourceId(
    env.AUTOTASK_IMPERSONATION_RESOURCE_ID,
    logger
  );
  if (impersonationResourceId !== undefined && env.AUTH_MODE !== 'gateway') {
    autotask.impersonationResourceId = impersonationResourceId;
  }

  const config: McpServerConfig = {
    name: 'autotask-mcp',
    version: getServerVersion(),
    autotask,
  };

  // Env mode: a malformed value is logged and ignored (no default queue), like
  // the Node entry point, so the MCP handler is still built and every other
  // tool keeps working. Gateway mode never applies it (a queue ID belongs to
  // one tenant), so it is not parsed there.
  let defaultQueueId: number | undefined;
  if (env.AUTH_MODE === 'gateway') {
    // Check presence and type only, never coerce: a binding can be a number
    // (no trim()) or a JSON object that String() cannot convert (it throws).
    const raw: unknown = env.AUTOTASK_DEFAULT_QUEUE_ID;
    const isSet = typeof raw === 'string' ? raw.trim() !== '' : raw !== undefined && raw !== null;
    if (isSet) {
      logger.warn('AUTOTASK_DEFAULT_QUEUE_ID is ignored in gateway mode (queue IDs are tenant-specific).');
    }
  } else {
    defaultQueueId = parseDefaultQueueId(env.AUTOTASK_DEFAULT_QUEUE_ID, (message) => logger.warn(message));
  }

  appServer = new AutotaskMcpServer(config, logger, {
    autotask: defaultQueueId !== undefined ? { ...autotask, defaultQueueId } : autotask,
    server: { name: 'autotask-mcp', version: getServerVersion() },
    transport: { type: 'http', port: 8080, host: '0.0.0.0' },
    logging: {
      level: (env.LOG_LEVEL as 'error' | 'warn' | 'info' | 'debug') || 'info',
      format: (env.LOG_FORMAT as 'json' | 'simple') || 'json',
    },
    auth: { mode: env.AUTH_MODE === 'gateway' ? 'gateway' : 'env' },
    changeReceipts: parseChangeReceiptsMode(env.CHANGE_RECEIPTS, logger),
    lazyLoading: env.LAZY_LOADING === 'true' || env.LAZY_LOADING === '1',
  });

  return appServer;
}

/**
 * Build (once per isolate) the dual-era MCP handler over the shared factory.
 * Per-request credential isolation happens inside the factory, which reads
 * the gateway headers from each request via ctx.requestInfo.
 */
let mcpHandler: McpHttpHandler | undefined;
function getMcpHandler(env: Env): McpHttpHandler {
  if (!mcpHandler) {
    mcpHandler = createMcpHandler(getAppServer(env).requestFactory({
      // No X-Gateway-S2S check on the Worker route, so a caller-supplied
      // X-Impersonation-Resource-Id is not honored in env mode here.
      allowEnvImpersonationHeader: false,
    }), {
      legacy: 'stateless',
    });
  }
  return mcpHandler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Shallow, unauthenticated liveness probe.
    if (url.pathname === '/health' || url.pathname === '/healthz') {
      return json({
        status: 'ok',
        version: getServerVersion(),
        mcpTransport: 'http',
        authMode: env.AUTH_MODE === 'gateway' ? 'gateway' : 'env',
        timestamp: new Date().toISOString(),
      });
    }

    if (url.pathname === '/mcp') {
      const isGatewayMode = (env.AUTH_MODE ?? 'env') === 'gateway';

      if (isGatewayMode) {
        const parsed = parseCredentialsFromHeaders(
          Object.fromEntries(request.headers) as Record<
            string,
            string | undefined
          >
        );
        if (!parsed.username || !parsed.secret || !parsed.integrationCode) {
          return json(
            {
              error: 'Missing credentials',
              message:
                'Gateway mode requires X-API-Key, X-API-Secret, and X-Integration-Code headers',
              required: ['X-API-Key', 'X-API-Secret', 'X-Integration-Code'],
              optional: ['X-API-Url', 'X-Impersonation-Resource-Id', 'X-Conduit-Change-Receipts'],
            },
            401
          );
        }
      }

      // Dual-era serving; both eras get a fresh factory-built server per
      // request. The factory reads the gateway credential headers from
      // ctx.requestInfo, so per-tenant isolation is unchanged.
      const response = await getMcpHandler(env).fetch(request);
      return withCors(response);
    }

    return json({ error: 'Not found', endpoints: ['/mcp', '/health'] }, 404);
  },
};
