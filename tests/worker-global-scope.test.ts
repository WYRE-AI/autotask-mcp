import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Env } from '../src/worker.js';
import { configured, sign } from './worker-signing.js';

const GLOBAL_SCOPE_ERROR = 'Disallowed operation called within global scope';

function withGlobalScopeRestrictions<T>(load: () => T): T {
  let result: { value: T } | undefined;
  jest.isolateModules(() => {
    let loading = true;

    // Preserve overloaded signatures and forward the original receiver.
    function guard<T extends (...args: never[]) => unknown>(operation: T): T {
      return new Proxy(operation, {
        apply(target, receiver, args) {
          if (loading) throw new Error(GLOBAL_SCOPE_ERROR);
          return Reflect.apply(target, receiver, args);
        },
      });
    }

    function mockCrypto(moduleName: 'node:crypto' | 'crypto') {
      const actual = jest.requireActual<typeof import('node:crypto')>(moduleName);
      return {
        ...actual,
        randomBytes: guard(actual.randomBytes),
        randomUUID: guard(actual.randomUUID),
        getRandomValues: guard(actual.getRandomValues),
      };
    }

    const restore: Array<() => void> = [];
    function replace(target: object, key: string, value: unknown): void {
      const original = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, { configurable: true, writable: true, value });
      restore.push(() => {
        if (original) Object.defineProperty(target, key, original);
        else Reflect.deleteProperty(target, key);
      });
    }

    try {
      jest.doMock('node:crypto', () => mockCrypto('node:crypto'));
      jest.doMock('crypto', () => mockCrypto('crypto'));

      if (!globalThis.crypto) {
        const { webcrypto } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
        replace(globalThis, 'crypto', webcrypto);
      }
      const crypto = globalThis.crypto;
      replace(crypto, 'getRandomValues', guard(crypto.getRandomValues.bind(crypto)));
      replace(crypto, 'randomUUID', guard(crypto.randomUUID.bind(crypto)));
      replace(globalThis, 'setTimeout', guard(globalThis.setTimeout));
      replace(globalThis, 'setInterval', guard(globalThis.setInterval));

      result = { value: load() };
    } finally {
      loading = false;
      for (const undo of restore.reverse()) undo();
      jest.dontMock('node:crypto');
      jest.dontMock('crypto');
    }
  });
  if (!result) throw new Error('Isolated module load did not run');
  return result.value;
}

describe('Cloudflare Worker global scope', () => {
  it('imports with global-scope restrictions and handles requests after loading', async () => {
    const { worker, AutotaskService, Logger } = withGlobalScopeRestrictions<{
      worker: typeof import('../src/worker.js').default;
      AutotaskService: typeof import('../src/services/autotask.service.js').AutotaskService;
      Logger: typeof import('../src/utils/logger.js').Logger;
    }>(() => ({
      worker: require('../src/worker').default,
      AutotaskService: require('../src/services/autotask.service').AutotaskService,
      Logger: require('../src/utils/logger').Logger,
    }));
    const creds = { username: 'test-user', secret: 'test-secret', integrationCode: 'test-code' };

    const health = await worker.fetch(new Request('http://worker.local/health'), {});
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });

    function mcp(body: unknown, env: Env = {}, headers: Record<string, string> = {}) {
      return worker.fetch(new Request('http://worker.local/mcp', {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'X-Gateway-S2S': sign(),
          ...headers,
        },
        body: JSON.stringify(body),
      }), { ...configured, ...env });
    }

    // Start in gateway mode so the memoized MCP factory is built for gateway
    // requests, and send the gateway credential headers from the first request.
    const gatewayEnv: Env = { AUTH_MODE: 'gateway' };
    const gatewayHeaders = {
      'X-API-Key': creds.username,
      'X-API-Secret': creds.secret,
      'X-Integration-Code': creds.integrationCode,
    };
    const initialize = await mcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'jest', version: '0' },
      },
    }, gatewayEnv, gatewayHeaders);
    expect(initialize.status).toBe(200);

    const tools = await mcp(
      { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
      gatewayEnv,
      gatewayHeaders
    );
    expect(tools.status).toBe(200);

    // Gateway mode refuses /mcp without credential headers.
    const noCreds = await mcp(
      { jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} },
      gatewayEnv
    );
    expect(noCreds.status).toBe(401);

    const service = new AutotaskService(
      { name: 'autotask-mcp', version: '0', autotask: creds },
      new Logger('error')
    );
    const key = service.getPicklistStoreKey();
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(service.getPicklistStoreKey()).toBe(key);
  });

  it('rejects random generation during an isolated module load', () => {
    expect(() => withGlobalScopeRestrictions(() => {
      require('node:crypto').randomBytes(1);
    })).toThrow(GLOBAL_SCOPE_ERROR);
  });

  it('declares no module-level randomBytes initializer in AutotaskService', () => {
    const source = readFileSync(join(__dirname, '../src/services/autotask.service.ts'), 'utf8');
    expect(source).not.toMatch(/^(const|let|var)\s+\w+\s*=\s*randomBytes\(/m);
  });
});
