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
// Except for OPTIONS preflight, /mcp requires X-Gateway-S2S signed with
// CONDUIT_S2S_SECRET in every AUTH_MODE. For local development only,
// MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
// CORS echoes only exact origins listed in CORS_ALLOWED_ORIGINS.
//
// Autotask credentials are resolved per request according to AUTH_MODE:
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
// In env mode, `tools/list` and `initialize` work without Autotask credentials.
// Gateway mode requires Autotask credentials on every MCP request.
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { AutotaskMcpServer } from './mcp/server.js';
import { isUsableConduitS2sSecret, S2S_HEADER, verifyS2sHeader } from './mcp/s2s-verify.js';
import { Logger } from './utils/logger.js';
import {
  getServerVersion,
  INVALID_AUTH_MODE,
  parseCredentialsFromHeaders,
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
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
  LOG_FORMAT?: string;
  LAZY_LOADING?: string;
  CHANGE_RECEIPTS?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-API-Key, X-API-Secret, X-Integration-Code, X-API-Url, X-Impersonation-Resource-Id, X-Conduit-Change-Receipts',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete('Access-Control-Allow-Origin');
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS?.trim();
  if (allowedOrigins) {
    const vary = headers.get('Vary')?.split(',');
    if (!vary?.some((field) => field.trim().toLowerCase() === 'origin')) {
      headers.append('Vary', 'Origin');
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== '*' && allowedOrigins.split(',').some((entry) => entry.trim() === origin)) {
      headers.set('Access-Control-Allow-Origin', origin);
    }
  }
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

  appServer = new AutotaskMcpServer(config, logger, {
    autotask,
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
      // Env-mode impersonation on Workers uses only the configured resource ID.
      allowEnvImpersonationHeader: false,
    }), {
      legacy: 'stateless',
    });
  }
  return mcpHandler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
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
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? '';
    if (
      (secret.length < MIN_S2S_SECRET_LENGTH || !isUsableConduitS2sSecret(secret)) &&
      (secret !== '' || env.MCP_ALLOW_INSECURE_DEV !== '1')
    ) {
      return json({ error: 'CONDUIT_S2S_SECRET is not configured with a real secret.' }, 503);
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
        },
        401
      );
    }

    const mode = env.AUTH_MODE || 'env';
    if (mode !== 'env' && mode !== 'gateway') {
      return json({ error: INVALID_AUTH_MODE }, 400);
    }

    if (mode === 'gateway') {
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
    return getMcpHandler(env).fetch(request);
  }

  return json({ error: 'Not found', endpoints: ['/mcp', '/health'] }, 404);
}
