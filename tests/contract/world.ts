// Shared by the contract tests: a hand-moved clock, a web server in front of the simulators and a helper that catches
// a ProviderError.
import { createServer } from 'node:http';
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
 * A web server on this PC, up while one test file runs. The function it gives puts a simulator on that server and
 * resolves to the simulator's own base url there, for a client that calls it over the network.
 */
export function simServer(): (handle: Transport) => string {
  const handles: Transport[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const [, n, path] = /^\/(\d+)(\/.*)$/.exec(req.url!)!;
    const answer = await handles[Number(n)]!({
      method: req.method as HttpRequest['method'],
      url: `https://simulator.test${path}`,
      headers: req.headers as Record<string, string>,
      body: body || undefined,
    });
    res.writeHead(answer.status, answer.headers).end(answer.body);
  });
  beforeAll(() => new Promise<void>((done) => server.listen(0, '127.0.0.1', done)));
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
