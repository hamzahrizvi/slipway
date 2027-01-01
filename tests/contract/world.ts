// Shared by the contract tests: a hand-moved clock, a web server in front of the simulators and a helper that catches
// a ProviderError.
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll } from 'vitest';
import { ProviderError } from '../../src/core/types.ts';
import type { Clock, HttpRequest, Transport } from '../../src/core/types.ts';

export function makeClock(startMs = Date.UTC(2026, 0, 5, 9, 0, 0)): Clock & { advance(ms: number): void } {
  let ms = startMs;
  return {
    now: () => new Date(ms),
    sleep: async (n) => void (ms += n),
    advance: (n) => void (ms += n),
  };
}

/**
 * Listens on a free port that `fetch` takes: it refuses a few up to 10080 as "bad port". Where Windows gives one of those,
 * the next ones it gives are as low, up to nine thousand of them, so then any port above them is tried.
 */
export async function listen(server: Server): Promise<number> {
  for (let ask = 0; ; ask = randomInt(10_081, 65_536)) {
    server.listen(ask, '127.0.0.1');
    try { await once(server, 'listening'); } catch (e) {
      if (['EADDRINUSE', 'EACCES'].includes((e as NodeJS.ErrnoException).code!)) continue; // taken, or kept by Windows
      throw e;
    }
    const { port } = server.address() as AddressInfo;
    if (port > 10_080) return port;
    await new Promise((done) => server.close(done));
  }
}

/**
 * A web server on this PC, up while one test file runs. The function it gives puts a simulator on that server and
 * resolves to the simulator's own base url there, for a client that calls it over the network. When the function throws,
 * the connection breaks without an answer.
 */
export function simServer(): (handle: Transport) => string {
  const handles: Transport[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const [, n, path] = /^\/(\d+)(\/.*)$/.exec(req.url!)!;
    try {
      const answer = await handles[Number(n)]!({
        method: req.method as HttpRequest['method'],
        url: `https://simulator.test${path}`,
        headers: req.headers as Record<string, string>,
        body: body || undefined,
      });
      res.writeHead(answer.status, answer.headers).end(answer.body);
    } catch {
      res.destroy();
    }
  });
  beforeAll(async () => { await listen(server); });
  afterAll(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  return (handle) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/${handles.push(handle) - 1}`;
}

/** The ProviderError a call fails with. Fails the test if the call works or throws anything else. */
export async function providerError(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProviderError) return e;
    throw e;
  }
  throw new Error('expected a ProviderError, but the call succeeded');
}
