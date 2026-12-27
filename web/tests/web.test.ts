// Run with: npx vitest run --root web   (the root vitest.config.ts only looks in tests/).
import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { DEMO, createDemoApi, realApi } from '../src/api.ts';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** A server with no sandbox yet: 401 until POST /api/sandbox has been called. */
function server(sandboxStatus = 200) {
  let started = false;
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
    calls.push(`${init.method} ${url}`);
    if (url === '/api/sandbox') {
      started = sandboxStatus === 200;
      return answer(sandboxStatus, started ? { expiresAt: 'x' } : { error: 'Every demo sandbox is in use. Try again in a few minutes.' });
    }
    return started ? answer(200, []) : answer(401, { error: 'Start a sandbox first.' });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

test('a build uses the server unless VITE_API=demo asks for the demo', () => {
  expect(DEMO).toBe(false);
});

test('the demo has no invented nightly runs', async () => {
  vi.useFakeTimers(); // the demo starts a timer
  expect(await createDemoApi().runs()).toEqual([]);
  vi.useRealTimers();
  expect(read('web/src/App.tsx')).toContain('No nightly run has been recorded yet.');
});

test('a 401 starts a sandbox and the call is sent again', async () => {
  const calls = server();
  expect(await realApi.connections()).toEqual([]);
  expect(calls).toEqual(['GET /api/connections', 'POST /api/sandbox', 'GET /api/connections']);
});

test('calls refused together share one new sandbox', async () => {
  const calls = server();
  await Promise.all([realApi.connections(), realApi.incidents(), realApi.gates()]);
  expect(calls.filter((c) => c === 'POST /api/sandbox')).toHaveLength(1);
});

test('a call sent before the sandbox was made, and refused after it, does not start a second one', async () => {
  const calls = server();
  const fresh = fetch;
  let refuseLate = () => {};
  vi.stubGlobal('fetch', (url: string, init: { method: string }) => {
    if (url !== '/api/incidents' || calls.includes(`GET ${url}`)) return fresh(url, init);
    calls.push(`GET ${url}`);
    return new Promise<Response>((done) => { refuseLate = () => done(answer(401, { error: 'Start a sandbox first.' })); });
  });
  const slow = realApi.incidents();
  await realApi.connections();
  refuseLate();
  expect(await slow).toEqual([]);
  expect(calls.filter((c) => c === 'POST /api/sandbox')).toHaveLength(1);
});

test('when no sandbox can be started the server\'s own sentence is shown', async () => {
  server(503);
  await expect(realApi.lab()).rejects.toThrow('Every demo sandbox is in use.');
});

test('the nightly job fails when the score script fails (static check: the workflow cannot run here)', () => {
  const yml = read('.github/workflows/nightly.yml');
  expect(yml.indexOf('set -o pipefail')).toBeGreaterThan(-1);
  expect(yml.indexOf('set -o pipefail')).toBeLessThan(yml.indexOf('| tee score-nightly.log'));
});

test('adding a customer does not remount the form (static check: no DOM test environment here)', () => {
  expect(read('web/src/App.tsx')).not.toContain('key={customers.length}');
});

test('the Incidents page says that a change given up on shows there (static check: no DOM test environment here)', () => {
  expect(read('web/src/App.tsx')).toContain('A change that still fails after five tries is given up on');
});

test('an Activity line about an incident is a link that opens it (static check: no DOM test environment here)', () => {
  expect(read('web/src/App.tsx')).toContain('<a href={`#/incidents/${f.incidentId}`}>{f.text}</a>');
});

test('in the demo too a rate limit stays on until it is switched off, and its lines link to the incident', async () => {
  vi.useFakeTimers();
  const demo = createDemoApi();
  await demo.injectFault('rate_limit');
  await demo.editCustomer('cus_1001', { name: 'Ilse New' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await demo.lab()).activeFaults).toEqual(['rate_limit']);
  await demo.clearFault('rate_limit');
  await vi.advanceTimersByTimeAsync(5_000);
  const { feed, activeFaults, stripe } = await demo.lab();
  vi.useRealTimers();
  expect(activeFaults).toEqual([]);
  expect(stripe.customers[0]!.sync).toBe('in_sync');
  const [incident] = await demo.incidents();
  expect(feed.filter((l) => l.incidentId === incident!.id).map((l) => l.kind)).toEqual(['recovery', 'effect']);
});

test('in the demo too the last change comes first, and Activity names the payment and its customer', async () => {
  vi.useFakeTimers();
  const demo = createDemoApi();
  await demo.editCustomer('cus_1002', { name: 'Joren New' });
  const [id] = (await demo.takePayment({ customerId: 'cus_1001', amount: 5100 })).changed;
  await vi.advanceTimersByTimeAsync(5_000);
  const { feed, changed } = await demo.lab();
  vi.useRealTimers();
  expect(changed).toEqual([id, 'cus_1002']);
  const named = `51.00 EUR (${id}) from Ilse Brandvold (cus_1001)`;
  expect(feed.filter((l) => l.text.includes(named)).map((l) => l.kind)).toEqual(['effect', 'action']);
  expect(feed.filter((l) => l.text.includes('Joren New (cus_1002)')).map((l) => l.kind)).toEqual(['effect', 'action']);
});

test('when no answer of the server\'s comes, a change and a page each say so in plain words', async () => {
  const lost: Record<string, () => Promise<Response>> = {
    'no connection': async () => { throw new TypeError('Failed to fetch'); },
    'a gateway answers in its place': async () => new Response('<h1>Bad gateway</h1>', { status: 502 }),
    'an answer cut off halfway': async () => new Response('{"stripe":', { status: 200 }),
  };
  for (const [how, fetch] of Object.entries(lost)) {
    vi.stubGlobal('fetch', fetch);
    await expect(realApi.reconnect('hubspot'), how).rejects.toThrow(/^No answer came .* may not have been made.* before you try again\.$/);
    await expect(realApi.runs(), how).rejects.toThrow(/^No answer came .* out of date\.$/);
  }
});
