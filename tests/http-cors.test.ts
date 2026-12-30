// Regression tests for CORS preflight handling on the HTTP transport.
// Claude.ai custom connectors make a browser OPTIONS preflight before POSTing
// to /mcp; without CORS headers the preflight fails and the connector reports
// "Couldn't reach the MCP server."

import { sign, secret } from './worker-signing.js';
import { AutotaskMcpServer } from '../src/mcp/server.js';
import { Logger } from '../src/utils/logger.js';
import type { EnvironmentConfig } from '../src/utils/config.js';
import type { McpServerConfig } from '../src/types/mcp.js';

function buildEnvConfig(port: number): EnvironmentConfig {
  return {
    autotask: {},
    server: { name: 'autotask-mcp-test', version: '0.0.0-test' },
    transport: { type: 'http', port, host: '127.0.0.1' },
    logging: { level: 'error', format: 'simple' },
    auth: { mode: 'env' },
  };
}

function buildMcpConfig(): McpServerConfig {
  return {
    name: 'autotask-mcp-test',
    version: '0.0.0-test',
    autotask: { username: '', secret: '', integrationCode: '' },
  } as McpServerConfig;
}

describe('HTTP transport CORS', () => {
  const origins = 'https://claude.ai, https://example.com';
  let server: AutotaskMcpServer;
  let port: number;
  const env = process.env;

  async function start(allowed?: string) {
    process.env = { ...env, CONDUIT_S2S_SECRET: secret, MCP_HTTP_HOST: '127.0.0.1' };
    if (allowed === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = allowed;
    server = new AutotaskMcpServer(buildMcpConfig(), new Logger('error', 'simple'), buildEnvConfig(0));
    await server.start();
    port = server.boundHttpAddress()!.port;
  }

  afterEach(async () => {
    process.env = env;
    await server.stop();
  });

  it.each([
    [undefined, 'https://claude.ai', null],
    ['  ', 'https://claude.ai', null],
    [origins, 'https://example.com', 'https://example.com'],
    [origins, 'https://evil.example', null],
    [origins, 'https://CLAUDE.ai', null],
    ['*', '*', null],
    ['*', 'https://claude.ai', null],
  ] as const)('checks allowlist %s against Origin %s', async (allowed, origin, expected) => {
    await start(allowed);
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Origin: origin } });
    expect(res.headers.get('access-control-allow-origin')).toBe(expected);
    expect(res.headers.get('vary')).toBe(allowed?.trim() ? 'Origin' : null);
  });

  it('echoes an allowed origin on a 401', async () => {
    await start(origins);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { Origin: 'https://claude.ai' },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://claude.ai');
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('responds 204 with CORS headers to OPTIONS /mcp from claude.ai origin', async () => {
    await start(origins);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, mcp-session-id',
      },
    });

    expect(res.status).toBe(204);

    const allowOrigin = res.headers.get('access-control-allow-origin');
    expect(allowOrigin).toBe('https://claude.ai');
    expect(res.headers.get('vary')).toContain('Origin');

    const allowMethods = (res.headers.get('access-control-allow-methods') || '').toUpperCase();
    expect(allowMethods).toContain('POST');
    expect(allowMethods).toContain('OPTIONS');

    const allowHeaders = (res.headers.get('access-control-allow-headers') || '').toLowerCase();
    expect(allowHeaders).toContain('content-type');
  });

  it('includes CORS headers on POST /mcp responses', async () => {
    await start(origins);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'X-Gateway-S2S': sign(),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Origin: 'https://claude.ai',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'cors-test', version: '0.0.0' },
        },
      }),
    });

    expect(res.status).toBe(200);
    // Regardless of the JSON-RPC payload outcome, the CORS header must be present
    // so the browser surfaces the response to the client.
    const allowOrigin = res.headers.get('access-control-allow-origin');
    expect(allowOrigin).toBe('https://claude.ai');
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('does not break /health', async () => {
    await start(origins);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toContain('Origin');
    const body = (await res.json()) as { status: string; mcpTransport: string };
    expect(body.status).toBe('ok');
    expect(body.mcpTransport).toBe('http');
  });
});
