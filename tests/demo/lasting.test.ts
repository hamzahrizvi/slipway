// The lasting customer: its two accounts are the simulators, each behind a web server, and it reaches them with real web
// calls. Every key here is invented. Only the clock is moved by hand. The real server is in lasting-server.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { HttpRequest, Transport } from '../../src/core/types.ts';
import { openLasting, readAccounts } from '../../src/demo/lasting.ts';
import type { Accounts } from '../../src/demo/lasting.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { simServer } from '../contract/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const MINUTE = 60_000;
const stripeServer = simServer();
const hubspotServer = simServer();

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

/** Both accounts, and as many servers one after the other as a test wants. */
function setup() {
  const clock = createManualClock();
  const at = () => clock.now().getTime();
  const stripe = createStripeSim({ clock, seed: 5 });
  const hubspot = createHubSpotSim({ clock, seed: 5 });
  const calls: { to: string; at: number }[] = [];
  /** Changes what a call gets: throw, and the answer is lost. Set by the tests. */
  const wire = { stripe: (req: HttpRequest, next: Transport) => next(req), hubspot: (req: HttpRequest, next: Transport) => next(req) };
  const behind = (name: 'stripe' | 'hubspot', handle: Transport): Transport => async (req) => {
    calls.push({ to: `${name} ${req.method} ${new URL(req.url).pathname}`, at: at() });
    return wire[name](req, handle);
  };
  const accounts: Accounts = {
    stripeKey: stripe.admin.apiKey(), hubspotToken: hubspot.admin.issueToken(), publicUrl: 'https://slipway.example.test',
    stripeApi: stripeServer(behind('stripe', stripe.handle)), hubspotApi: hubspotServer(behind('hubspot', hubspot.handle)),
  };
  const transactions: number[] = [];
  const sql = new Proxy(db.sql, {
    get: (target, key) => key !== 'begin' ? Reflect.get(target, key) : (...args: [never]) => { transactions.push(at()); return target.begin(...args); },
    apply: (target, self, args) => { transactions.push(at()); return Reflect.apply(target as never, self, args); },
  });
  const log: string[] = [];
  let server: Awaited<ReturnType<typeof openLasting>> | null = null;
  const start = async (more: Partial<Accounts> = {}) => { server = await openLasting({ sql, clock, accounts: { ...accounts, ...more }, log: (line) => log.push(line) }); };
  /** Time passes, with Stripe sending what is due and the server's beat in it. */
  const pass = async (ms: number) => {
    for (const until = at() + ms; at() < until;) {
      clock.advance(1_000);
      for (const { deliveryId, request } of stripe.admin.dueDeliveries()) {
        stripe.admin.reportDelivery(deliveryId, server ? (await server.receive(request)).status : 'failed');
      }
      await server?.beat();
    }
  };
  /** The registrations at Stripe, as Stripe itself lists them. */
  const registered = async () => JSON.parse((await stripe.handle({
    method: 'GET', url: 'https://api.stripe.com/v1/webhook_endpoints', headers: { authorization: `Bearer ${stripe.admin.apiKey()}` },
  })).body).data.map((e: { url: string }) => e.url) as string[];
  const pay = () => {
    const { id: customer } = stripe.admin.createCustomer({ name: 'Ada Example', email: 'ada@example.test' });
    return stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur', description: 'Order 1' }).id;
  };
  const deals = () => hubspot.admin.snapshot().deals.map((d) => d.properties.stripe_payment_intent_id);
  const inbox = async () => (await db.admin`select disposition from inbox_events order by received_at`).map((r) => r.disposition);
  return { clock, stripe, hubspot, calls, wire, transactions, log, start, stop: () => { server = null; }, pass, registered, pay, deals, inbox, server: () => server! };
}
const ADDRESS = 'https://slipway.example.test/webhooks/stripe';

describe('the settings', () => {
  const env = { STRIPE_SECRET_KEY: 'sk_test_madeup1', HUBSPOT_TOKEN: 'pat-madeup-1', PUBLIC_URL: 'https://slipway.example.test' };
  const read = (more: Record<string, string | undefined>) => {
    const log: string[] = [];
    return { accounts: readAccounts({ ...env, ...more }, (line) => log.push(line)), log };
  };

  it('are all needed: with none there is nothing to say, with some a line names what is missing', () => {
    expect(read({ STRIPE_SECRET_KEY: undefined, HUBSPOT_TOKEN: undefined, PUBLIC_URL: '' })).toEqual({ accounts: null, log: [] });
    const { accounts, log } = read({ HUBSPOT_TOKEN: undefined, PUBLIC_URL: ' ' });
    expect(accounts).toBeNull();
    expect(log).toEqual([expect.stringContaining('HUBSPOT_TOKEN and PUBLIC_URL')]);
    expect(log[0]).not.toContain('madeup');
  });

  it('may have spaces and line breaks around them', () => {
    expect(read({ STRIPE_SECRET_KEY: ' sk_test_madeup1\r\n', HUBSPOT_TOKEN: '\tpat-madeup-1 \n', PUBLIC_URL: ' https://slipway.example.test/\n' }).accounts)
      .toMatchObject({ stripeKey: 'sk_test_madeup1', hubspotToken: 'pat-madeup-1', publicUrl: 'https://slipway.example.test/' });
  });

  it.each([
    ['sk_live_madeup1', 'live'], ['rk_live_madeup1', 'live'], ['pk_test_madeup1', 'test key'], ['madeup1', 'test key'], ['sk_test_made\nup1', 'line break'],
  ])('a Stripe key that is no test key is refused, whatever else is set, without showing it: %j', (key, why) => {
    for (const more of [{}, { HUBSPOT_TOKEN: undefined, PUBLIC_URL: undefined }]) {
      let said = '';
      try { read({ STRIPE_SECRET_KEY: key, ...more }); } catch (e) { said = (e as Error).message; }
      expect(said).toContain('STRIPE_SECRET_KEY');
      expect(said).toContain(why);
      expect(said).not.toContain('up1');
    }
  });

  it('a token with a line break inside and an address that is none are refused', () => {
    expect(() => read({ HUBSPOT_TOKEN: 'pat-made\nup-1' })).toThrow(/^HUBSPOT_TOKEN (?!.*up-1)/s);
    expect(() => read({ PUBLIC_URL: 'slipway.example.test' })).toThrow(/^PUBLIC_URL .*https:/);
  });
});

it('a payment at Stripe becomes a deal at HubSpot, and a restart changes nothing', async () => {
  const s = setup();
  await s.start();
  await s.pass(5_000);
  const first = s.pay();
  await s.pass(3_000);
  expect(s.deals()).toEqual([first]);
  await s.start();
  await s.pass(5_000);
  const second = s.pay();
  await s.pass(3_000);
  expect(s.deals()).toEqual([first, second]);
  expect(await s.registered()).toEqual([ADDRESS]);
  expect(await s.inbox()).toEqual(Array(4).fill('accepted')); // Stripe's own webhooks, none by way of the sweep
  expect(await db.admin`select expires_at from tenants`).toEqual([{ expires_at: null }]);
});

// One place more than the set-up makes calls, so that the last case is one without any trouble.
it('whichever answer of the set-up is lost, before or after the call was carried out, and restarted or not: one registration, one customer', async () => {
  for (const restart of [false, true]) {
    for (const carriedOut of [true, false]) {
      let n = 0;
      for (let lose = 1; n >= lose - 1; lose++) {
        const s = setup();
        n = 0;
        const spoil = async (req: HttpRequest, next: Transport) => {
          const mine = ++n === lose;
          if (mine && !carriedOut) throw new Error('lost');
          const answer = await next(req);
          if (mine) throw new Error('lost');
          return answer;
        };
        s.wire.stripe = s.wire.hubspot = spoil;
        await s.start();
        await s.pass(1_000);
        if (restart) await s.start();
        s.wire.stripe = s.wire.hubspot = (req, next) => next(req);
        await s.pass(20_000);
        const payment = s.pay();
        await s.pass(3_000);
        const where = `call ${lose}, ${carriedOut ? 'carried out' : 'not carried out'}, ${restart ? 'restarted' : 'not restarted'}`;
        expect(await s.registered(), where).toEqual([ADDRESS]);
        expect(s.deals(), where).toEqual([payment]);
        expect(await s.inbox(), where).toEqual(['accepted', 'accepted']);
        expect(await db.admin`select id from tenants`, where).toHaveLength(1);
        await db.clear();
      }
      expect(n).toBeGreaterThan(5);
    }
  }
}, 120_000);

it('a registration that Stripe carries out late, after the set-up has asked again, is not a second one', async () => {
  const s = setup();
  let late: (() => Promise<unknown>) | null = null;
  s.wire.stripe = async (req, next) => {
    if (late || req.method !== 'POST') return next(req);
    late = () => next(req);
    throw new Error('lost');
  };
  await s.start();
  await s.pass(1_000);
  await s.start();
  await s.pass(20_000);
  await late!();
  expect(await s.registered()).toEqual([ADDRESS]);
  s.pay();
  await s.pass(3_000);
  expect(await s.inbox()).toEqual(['accepted', 'accepted']);
});

it('a server that starts while another is still setting up takes Stripe\'s webhooks too, once it says it is set up', async () => {
  const s = setup();
  let answer = () => {};
  s.wire.stripe = async (req, next) => {
    if (req.method === 'POST') await new Promise<void>((done) => { answer = done; });
    return next(req);
  };
  await s.start();
  const first = s.server();
  const settingUp = first.beat();
  await expect.poll(() => s.calls.at(-1)?.to).toBe('stripe POST /v1/webhook_endpoints');
  await s.start(); // a deploy: the new server beside the old one, on the same database
  await s.pass(1_000);
  answer();
  await settingUp;
  await s.pass(20_000);
  await first.stop();
  expect(s.log.filter((line) => line.includes('set up, Stripe sends its webhooks'))).toHaveLength(2);
  expect(await s.registered()).toEqual([ADDRESS]);
  const payment = s.pay();
  await s.pass(3_000);
  expect(s.deals()).toEqual([payment]);
  expect(await s.inbox()).toEqual(['accepted', 'accepted']);
});

it('a registration that Stripe answers without its secret is replaced by one whose secret we have', async () => {
  const s = setup();
  let first = true;
  s.wire.stripe = async (req, next) => {
    const answer = await next(req);
    if (!first || req.method !== 'POST') return answer;
    first = false;
    const { secret: _, ...rest } = JSON.parse(answer.body);
    return { ...answer, body: JSON.stringify(rest) };
  };
  await s.start();
  await s.pass(30_000);
  expect(await s.registered()).toEqual([ADDRESS]);
  s.pay();
  await s.pass(3_000);
  expect(await s.inbox()).toEqual(['accepted', 'accepted']);
});

it('another address, another Stripe key and a registration deleted at Stripe each end in one registration that works', async () => {
  const s = setup();
  const works = async (address: string) => {
    await s.pass(20_000);
    expect(await s.registered()).toEqual([address]);
    const payment = s.pay();
    await s.pass(3_000);
    expect(s.deals().at(-1)).toBe(payment);
    expect(new Set(await s.inbox())).toEqual(new Set(['accepted']));
  };
  await s.start();
  await works(ADDRESS);
  await s.start({ publicUrl: 'https://moved.example.test' });
  await works('https://moved.example.test/webhooks/stripe');
  await s.start();
  await works(ADDRESS);
  s.stripe.admin.rotateApiKey();
  await s.start({ stripeKey: s.stripe.admin.apiKey() });
  await works(ADDRESS);
  const [{ id }] = JSON.parse((await s.stripe.handle({ method: 'GET', url: 'https://api.stripe.com/v1/webhook_endpoints', headers: { authorization: `Bearer ${s.stripe.admin.apiKey()}` } })).body).data;
  await s.stripe.handle({ method: 'DELETE', url: `https://api.stripe.com/v1/webhook_endpoints/${id}`, headers: { authorization: `Bearer ${s.stripe.admin.apiKey()}` } });
  await s.start({ stripeKey: s.stripe.admin.apiKey() });
  await works(ADDRESS);
});

it('a key that was refused is tried again at the next start, and what waited arrives', async () => {
  const s = setup();
  await s.start();
  await s.pass(5_000);
  s.wire.hubspot = async () => ({ status: 401, headers: {}, body: '{}' });
  const payment = s.pay();
  await s.pass(MINUTE);
  s.wire.hubspot = (req, next) => next(req); // the missing permission was granted
  await s.start();
  await s.pass(5_000);
  expect(s.deals()).toEqual([payment]);
});

it('what changed at Stripe while the server was away arrives when it is back, each once, and nothing we do not follow counts as missed', async () => {
  const s = setup();
  // The real Stripe makes events of many more kinds, and gives them to who does not say which ones it wants.
  s.wire.stripe = async (req, next) => {
    const url = new URL(req.url);
    const answer = await next(req);
    if (url.pathname !== '/v1/events' || url.searchParams.has('types[]')) return answer;
    const list = JSON.parse(answer.body);
    list.data.push({ id: 'evt_other', object: 'event', type: 'customer.subscription.created', created: 1, data: { object: { id: 'sub_1' } } });
    return { ...answer, body: JSON.stringify(list) };
  };
  await s.start();
  await s.pass(MINUTE);
  for (const away of ['stopped', 'asleep']) {
    const before = s.deals().length;
    if (away === 'stopped') s.stop();
    const payment = s.pay();
    const refund = s.stripe.admin.refund(payment, 900);
    if (away === 'stopped') await s.pass(6 * 3_600_000 / 60); // Stripe tries again for a while and gives up
    else {
      for (const d of s.stripe.admin.dueDeliveries()) s.stripe.admin.reportDelivery(d.deliveryId, 'failed');
      s.clock.advance(6 * 3_600_000); // Stripe's next try is due when the server wakes, and so is the sweep
    }
    if (away === 'stopped') await s.start();
    await s.pass(5_000);
    expect(s.deals().slice(before), away).toEqual([payment]);
    expect(s.hubspot.admin.snapshot().deals.at(-1)!.properties.amount).toBe('40.00');
    expect(refund.amount_refunded).toBe(900);
    await s.pass(2 * MINUTE);
  }
  const events = s.stripe.admin.snapshot().events.map((e) => e.id).sort();
  expect((await db.admin`select event_id from inbox_events`).map((r) => r.event_id).sort()).toEqual(events);
  expect(await db.admin`select object_key from jobs where state <> 'done'`).toHaveLength(0);
});

const quiet: [string, (s: ReturnType<typeof setup>) => void][] = [
  ['all is well', () => {}],
  ['HubSpot gives no answer', (s) => { s.wire.hubspot = async () => { throw new Error('lost'); }; }],
  ['Stripe gives no answer', (s) => { s.wire.stripe = async () => { throw new Error('lost'); }; }],
  ['HubSpot refuses the token', (s) => { s.wire.hubspot = async () => ({ status: 401, headers: {}, body: '{}' }); }],
  ['Stripe refuses the key', (s) => { s.wire.stripe = async () => ({ status: 401, headers: {}, body: '{}' }); }],
];
it.each(quiet)('while nothing happens it costs at most 30 transactions and 4 calls to Stripe a minute: %s', async (_, then) => {
  const most = (times: number[]) => Math.max(0, ...times.map((from, i) => times.slice(i).filter((t) => t < from + MINUTE).length));
  for (const waiting of [false, true]) {
    const s = setup();
    await s.start();
    await s.pass(MINUTE);
    s.pay();
    await s.pass(MINUTE);
    then(s);
    if (waiting) s.pay();
    await s.pass(5 * MINUTE);
    s.transactions.length = s.calls.length = 0;
    await s.pass(20 * MINUTE);
    expect(s.transactions.length).toBeGreaterThan(0);
    expect(most(s.transactions), `a change waits: ${waiting}`).toBeLessThanOrEqual(30);
    expect(most(s.calls.filter((c) => c.to.startsWith('stripe')).map((c) => c.at))).toBeLessThanOrEqual(4);
    await db.clear();
  }
}, 60_000);

it('Stripe or HubSpot down from the first start on: at most 4 calls to Stripe a minute, and it is set up once they answer', async () => {
  for (const down of ['stripe', 'hubspot'] as const) {
    const s = setup();
    s.wire[down] = async () => { throw new Error('lost'); };
    await s.start();
    await s.pass(20 * MINUTE);
    const times = s.calls.filter((c) => c.to.startsWith('stripe')).map((c) => c.at);
    expect(Math.max(0, ...times.map((from, i) => times.slice(i).filter((t) => t < from + MINUTE).length))).toBeLessThanOrEqual(4);
    s.wire[down] = (req, next) => next(req);
    await s.pass(6 * MINUTE);
    const payment = s.pay();
    await s.pass(3_000);
    expect(s.deals()).toEqual([payment]);
    expect(await s.registered()).toEqual([ADDRESS]);
    await db.clear();
  }
}, 60_000);

it('a flood of made-up signatures for a day adds less than 100 MB, and the own webhooks still arrive', async () => {
  const s = setup();
  await s.start();
  await s.pass(5_000);
  const size = async () => {
    await db.admin`vacuum full inbox_events`; // what the rows take, without the room that earlier ones left
    return Number((await db.admin`select pg_total_relation_size('inbox_events') as n`)[0]!.n);
  };
  const before = await size();
  const flood = (i: number): HttpRequest => ({
    method: 'POST', url: '/webhooks/stripe', headers: { 'stripe-signature': `t=${Math.floor(s.clock.now().getTime() / 1000)},v1=${'0'.repeat(64)}` },
    body: JSON.stringify({ id: `evt_${String(i).padStart(251, '0')}`, padding: 'x'.repeat(1_000) }),
  });
  const HOURS = 2;
  let sent = 0;
  for (let t = 0; t < HOURS * 3_600; t += 5) {
    s.clock.advance(5_000);
    for (let i = 0; i < 20; i++) expect((await s.server().receive(flood(sent++))).status).toBe(400);
  }
  const grown = await size() - before;
  expect(grown).toBeGreaterThan(0); // some are kept: a wrong signing secret has to be told from a webhook that never came
  expect(grown * 24 / HOURS).toBeLessThan(50 * 2 ** 20); // twice that with the dead rows of diagnosis, which marks each once
  const payment = s.pay();
  await s.pass(3_000);
  expect(s.deals()).toEqual([payment]);
  expect((await s.inbox()).filter((d) => d !== 'rejected')).toEqual(['accepted', 'accepted']);
}, 120_000);

it('stopping waits for what is under way, and nothing begins after it', async () => {
  const s = setup();
  await s.start();
  await s.pass(MINUTE);
  let answer = () => {};
  s.wire.stripe = async (req, next) => { await new Promise<void>((done) => { answer = done; }); return next(req); };
  s.clock.advance(MINUTE);
  const round = s.server().beat();
  await expect.poll(() => s.calls.at(-1)!.to).toBe('stripe GET /v1/events');
  let ended = false;
  const stopped = s.server().stop().then(() => { ended = true; });
  await new Promise((done) => setTimeout(done, 100));
  expect(ended).toBe(false);
  answer();
  await Promise.all([stopped, round]);
  s.transactions.length = 0;
  await s.pass(MINUTE);
  expect(s.transactions).toEqual([]);
});
