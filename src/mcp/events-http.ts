import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY_BYTES = 1024 * 1024;

export function writeEventsError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
}

export async function readEventsBody(req: IncomingMessage, res: ServerResponse): Promise<
  { body: unknown } | undefined
> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open long enough to send the JSON-RPC error on oversized requests.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      writeEventsError(res, 413, -32600, 'Invalid request');
      return undefined;
    }
    chunks.push(chunk);
  }

  try {
    return { body: JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown };
  } catch {
    writeEventsError(res, 400, -32700, 'Parse error');
    return undefined;
  }
}
