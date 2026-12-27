// The transport over Node's own fetch, against web servers on this PC. Nothing here leaves it.
import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransportError } from '../../src/core/types.ts';
import type { Attempt } from '../../src/core/types.ts';
import { fetchTransport } from '../../src/providers/fetch.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createStripeClient } from '../../src/providers/stripe.ts';
import { providerError } from '../contract/world.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** An address on this PC where nothing listens. */
async function nobody(): Promise<string> {
  const url = await serve(() => {});
  await new Promise((done) => servers.pop()!.close(done));
  return url;
}

const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e as Error);

describe('the transport over fetch', () => {
  it('sends the request as it is and gives back status, body and lower-case header names', async () => {
    let seen: unknown;
    const url = await serve(async (req, res) => {
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      seen = { method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body };
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-HubSpot-RateLimit-Max': '100', 'Retry-After': '3' }).end('{"név":"Åse"}');
    });
    const res = await fetchTransport({
      method: 'PATCH', url: `${url}/v1/x?types[]=a%20b`, headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: '{"a":"ø"}',
    });
    expect(seen).toEqual({ method: 'PATCH', url: '/v1/x?types[]=a%20b', auth: 'Bearer k', type: 'application/json', body: '{"a":"ø"}' });
    expect(res).toMatchObject({ status: 201, body: '{"név":"Åse"}', headers: { 'x-hubspot-ratelimit-max': '100', 'retry-after': '3' } });
    expect(Object.keys(res.headers)).toEqual(Object.keys(res.headers).map((h) => h.toLowerCase()));
  });

  it('gives back an error status and a redirect as answers, and does not follow the redirect', async () => {
    const asked: string[] = [];
    const url = await serve((req, res) => {
      asked.push(req.url!);
      res.writeHead(req.url === '/moved' ? 302 : 503, { location: '/elsewhere' }).end();
    });
    expect(await fetchTransport({ method: 'POST', url: `${url}/moved`, headers: {}, body: 'a=1' })).toMatchObject({ status: 302 });
    expect(await fetchTransport({ method: 'GET', url: `${url}/down`, headers: {} })).toMatchObject({ status: 503, body: '' });
    expect(asked).toEqual(['/moved', '/down']);
  });

  it.each<[string, RequestListener]>([
    ['nothing comes', () => {}],
    ['the answer starts and never ends', (_, res) => void res.writeHead(200).write('{"id":')],
  ])('is a timeout when %s within the limit', async (_, listener) => {
    const url = await serve(listener);
    const e = await failure(fetchTransport({ method: 'GET', url, headers: {} }, { timeoutMs: 200 }));
    expect(e).toBeInstanceOf(TransportError);
    expect(e).toMatchObject({ kind: 'timeout' });
  });

  it.each<[string, RequestListener]>([
    ['broken before the answer', (req) => void req.socket.destroy()],
    ['broken in the middle of the answer', (_, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('{"id":', () => res.destroy());
    }],
  ])('is a connection error when the connection is %s', async (_, listener) => {
    const url = await serve(listener);
    const e = await failure(fetchTransport({ method: 'GET', url, headers: {} }, { timeoutMs: 5000 }));
    expect(e).toBeInstanceOf(TransportError);
    expect(e).toMatchObject({ kind: 'connection' });
  });

  it('is a connection error when the connection is refused', async () => {
    const e = await failure(fetchTransport({ method: 'GET', url: await nobody(), headers: {} }));
    expect(e).toBeInstanceOf(TransportError);
    expect(e).toMatchObject({ kind: 'connection' });
  });
});

describe('the clients over it', () => {
  const KEY = 'sk_test_slipwaySecretKey';
  const TOKEN = 'pat-na1-slipway-secret-token';
  const clock = { now: () => new Date(), sleep: async () => {} };
  function clients(baseUrl: string, apiKey = KEY, token = TOKEN) {
    const attempts: Attempt[] = [];
    const common = { transport: fetchTransport, clock, baseUrl, onAttempt: (a: Attempt) => void attempts.push(a) };
    return { attempts, stripe: createStripeClient({ ...common, apiKey }), hubspot: createHubSpotClient({ ...common, token }) };
  }

  it('waits at least one second when told to retry after 0 seconds', async () => {
    let after = '0';
    const url = await serve((_, res) => void res.writeHead(429, { 'Retry-After': after }).end('{}'));
    const { stripe, hubspot } = clients(url);
    expect(await providerError(stripe.getAccount())).toMatchObject({ errorClass: 'rate_limit', retryAfterMs: 1000 });
    expect(await providerError(hubspot.listProperties('contacts'))).toMatchObject({ errorClass: 'rate_limit', retryAfterMs: 1000 });
    after = '2';
    expect((await providerError(stripe.getAccount())).retryAfterMs).toBe(2000);
  });

  it('keeps the key and the token out of every error, attempt and log line', async () => {
    const written: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a) => void written.push(inspect(a))));
    // What a log of the error would show: message, stack, cause and every other property, to any depth.
    const shown = (e: unknown) => written.push(inspect(e, { depth: null, showHidden: true }));
    // Each answers with the credential it was sent, in another way.
    const echoes: RequestListener[] = [
      (req, res) => void res.writeHead(401).end(JSON.stringify({ message: `bad ${req.headers.authorization}`, error: { message: req.headers.authorization } })),
      (req, res) => void res.writeHead(200).end(`${req.headers.authorization!.slice(7)} is not JSON`),
      (req, res) => void res.writeHead(502).end(`<html>${req.headers.authorization}</html>`),
      (req) => void req.socket.end(`${req.headers.authorization}\r\n\r\n`), // not HTTP at all
      (req) => void req.socket.destroy(),
    ];
    const attempts: Attempt[] = [];
    try {
      for (const url of [...await Promise.all(echoes.map(serve)), await nobody()]) {
        const c = clients(url);
        shown(await providerError(c.stripe.getAccount()));
        shown(await providerError(c.hubspot.listProperties('contacts')));
        attempts.push(...c.attempts);
      }
      // A key pasted with a line break in it: Node's own error quotes the whole header.
      const c = clients(await nobody(), `${KEY}\nx`, `${TOKEN}\nx`);
      const e = await providerError(c.stripe.getAccount());
      expect(e).toMatchObject({ status: null, errorClass: 'unknown' }); // never sent, so not the connection's fault
      shown(e);
      shown(await providerError(c.hubspot.listProperties('contacts')));
      attempts.push(...c.attempts);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(attempts).toHaveLength(14);
    const all = written.join('\n') + JSON.stringify(attempts);
    expect(all).toContain('[redacted]');
    // Its start too: an error message may quote only the start of an answer.
    for (const secret of [KEY, TOKEN]) expect(all).not.toContain(secret.slice(0, 10));
  });
});
