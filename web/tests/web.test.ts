// Run with: npx vitest run --root web   (the root vitest.config.ts only looks in tests/).
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/** Loads the code of the page anew, as opening it in a tab does: it remembers which demo it has shown. */
const openPage = async () => {
  vi.resetModules();
  const page = await import('../src/api.ts');
  const ended = vi.fn();
  vi.stubGlobal('addEventListener', () => {}); // no window here to hear of another tab, so a tab finds out when it asks
  page.whenDemoEnds(ended);
  return { ...page, ended };
};
let { DEMO, createDemoApi, realApi, ended } = await openPage();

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

// What the tabs of one browser share.
beforeEach(async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
  ({ DEMO, createDemoApi, realApi, ended } = await openPage());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

test('in the demo too an incident leads to where it is put right, and the card names it', async () => {
  vi.useFakeTimers();
  const demo = createDemoApi();
  const card = async (n: number) => (await demo.connections())[n]!;
  const incident = async () => (await demo.incidents())[0]!;
  await demo.injectFault('bad_signature');
  await demo.editCustomer('cus_1001', { name: 'Ilse New' });
  expect((await incident()).fix).toContain('Reconnect Stripe on the Connections page');
  expect(await card(0)).toMatchObject({ label: 'Connected, with a problem', incidents: [{ id: (await incident()).id, cause: 'SIGNATURE_MISMATCH' }] });
  await demo.reconnect('stripe');
  expect(await card(0)).toMatchObject({ label: 'Connected', note: null, incidents: [] });
  await demo.injectFault('provider_down');
  await demo.editCustomer('cus_1002', { name: 'Joren New' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await incident()).toMatchObject({ state: 'open', demoFault: 'provider_down' });
  expect(await card(1)).toMatchObject({ label: 'Paused: provider not answering' });
  await demo.clearFault('provider_down');
  expect(await incident()).toMatchObject({ state: 'resolved', demoFault: null });
  vi.useRealTimers();
});

test('when no answer of the server\'s comes, a change and a page each say so in plain words', async () => {
  const html = (status: number) => async () => new Response('<h1>Loading</h1>', { status });
  const lost: Record<string, () => Promise<Response>> = {
    'no connection': async () => { throw new TypeError('Failed to fetch'); },
    'a gateway answers in its place': html(502),
    'a gateway answers in JSON': async () => answer(504, { error: 'Gateway timeout.' }),
    'our server is stopping (what Fastify answers then)': async () => answer(503, { error: 'Service Unavailable', message: 'Service Unavailable', statusCode: 503 }),
    'a loading page': html(200),
    'a loading page that refuses': html(401),
    'somebody else\'s JSON': async () => answer(200, { status: 'starting' }),
    'an answer cut off halfway': async () => new Response('{"stripe":', { status: 200 }),
  };
  for (const [how, fetch] of Object.entries(lost)) {
    vi.stubGlobal('fetch', fetch);
    await expect(realApi.reconnect('hubspot'), how).rejects.toThrow(/^No answer came .* may not have been made.* before you try again\.$/);
    await expect(realApi.runs(), how).rejects.toThrow(AWAY);
  }
  // The same when it is the call for a new demo that gets such an answer, and that is no demo that ended.
  for (const [how, fetch] of Object.entries(lost)) {
    vi.stubGlobal('fetch', async (url: string) => (url === '/api/sandbox' ? fetch() : answer(401, { error: 'Start a sandbox first.' })));
    await expect(realApi.runs(), how).rejects.toThrow(AWAY);
  }
  server();
  await realApi.runs();
  expect(ended).not.toHaveBeenCalled();
});

// ---------- the steps of the first page ----------

test('a step is done for every tab and after a reload, and not in the next demo', async () => {
  const page = await openPage();
  server();
  await page.realApi.gates();
  page.stepDone('break-it');
  page.stepDone('break-it');
  page.stepDone('incident');
  expect(page.stepsDone()).toEqual(['break-it', 'incident']);
  expect((await openPage()).stepsDone()).toEqual(['break-it', 'incident']);
  server();
  await page.realApi.gates().catch(() => {});
  expect(page.stepsDone()).toEqual([]);
  page.stepDone('incident');
  expect(page.stepsDone()).toEqual(['incident']);
});

test('where the browser stores nothing, the steps are done as long as the page is open', async () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } });
  const page = await openPage();
  server();
  await page.realApi.gates();
  page.stepDone('break-it');
  expect(page.stepsDone()).toEqual(['break-it']);
  expect((await openPage()).stepsDone()).toEqual([]);
});

// ---------- a demo that has ended ----------

const AWAY = 'The demo cannot be reached just now. It may be being updated. Try again in a few minutes.';

test('a page that finds its demo gone is told once, and what was pressed is not done in the new demo', async () => {
  server();
  await realApi.gates();
  const calls = server(); // restarted: it knows no sandbox
  await Promise.allSettled([realApi.gates(), realApi.checkGate('sign_off', 'Ada Example'), realApi.connections()]);
  expect(ended).toHaveBeenCalledTimes(1);
  expect(calls.filter((c) => c === 'POST /api/sandbox')).toHaveLength(1);
  expect(calls.filter((c) => c === 'POST /api/golive/sign_off/check')).toHaveLength(1); // the one that was refused
  expect(await realApi.gates()).toEqual([]);
  expect(ended).toHaveBeenCalledTimes(1);
  server();
  await realApi.checkGate('sign_off', 'Ada Example').catch(() => {});
  expect(ended).toHaveBeenCalledTimes(2); // the next one that ends is told too
});

test('a first visit and a reload are told nothing', async () => {
  server();
  await Promise.all([realApi.gates(), realApi.connections()]);
  const reloaded = await openPage();
  await reloaded.realApi.gates();
  server();
  const late = await openPage();
  expect(await late.realApi.gates()).toEqual([]);
  for (const page of [{ ended }, reloaded, late]) expect(page.ended).not.toHaveBeenCalled();
});

test('two tabs: the demo ends once, both are told, and the old checklist of the other tab is not signed in the new demo', async () => {
  server();
  await realApi.gates();
  const other = await openPage();
  const third = await openPage();
  await other.realApi.gates();
  await third.realApi.gates();
  const calls = server();
  await Promise.allSettled([realApi.gates(), other.realApi.gates()]);
  expect(calls.filter((c) => c === 'POST /api/sandbox')).toHaveLength(1);
  await third.realApi.checkGate('sign_off', 'Ada Example').catch(() => {});
  expect(calls).not.toContain('POST /api/golive/sign_off/check');
  for (const page of [{ ended }, other, third]) expect(page.ended).toHaveBeenCalledTimes(1);
});

test('a demo that ended while every place is taken: our own sentence, and the page is told when a new one has started', async () => {
  server();
  await realApi.gates();
  server(503);
  await expect(realApi.checkGate('live')).rejects.toThrow(/^Every demo sandbox is in use\. Try again in a few minutes\.$/);
  await expect(realApi.gates()).rejects.toThrow(/^Every demo sandbox is in use\. Try again in a few minutes\.$/);
  expect(ended).not.toHaveBeenCalled();
  server();
  await realApi.gates().catch(() => {});
  expect(ended).toHaveBeenCalledTimes(1);
});

test('after two minutes without an answer a call is given up, the wait for a new demo included', async () => {
  vi.useFakeTimers();
  for (const hangs of ['/api/connections/hubspot/reconnect', '/api/sandbox']) {
    let given = 0;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise((done, fail) => {
      init.signal?.addEventListener('abort', () => { if (url === hangs) given++; fail(new Error('aborted')); });
      if (url !== hangs) setTimeout(() => done(answer(401, { error: 'Start a sandbox first.' })), 60_000);
    }));
    let said = '';
    void realApi.reconnect('hubspot').catch((e: Error) => { said = e.message; });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(said).toBe('');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toMatch(/^No answer came .* may not have been made/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(given).toBe(1);
  }
});
