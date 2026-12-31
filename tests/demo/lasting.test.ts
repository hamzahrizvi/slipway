// The lasting customer: its two accounts are the simulators, each behind a web server, and it reaches them with real web
// calls. Every key here is invented. Only the clock is moved by hand. The real server is in lasting-server.test.ts.
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequest, Transport } from '../../src/core/types.ts';
import { withTenant } from '../../src/db/pool.ts';
import { LASTING_ID, openLasting, readAccounts } from '../../src/demo/lasting.ts';
import type { Accounts } from '../../src/demo/lasting.ts';
import { connectionStates } from '../../src/golive/connections.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { simServer } from '../contract/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const stripeServer = simServer();
const hubspotServer = simServer();

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
/** Ends every server of the test. */
const ends: (() => Promise<void>)[] = [];
const clear = async () => {
  for (const end of ends.splice(0)) await end();
  await db.clear();
};
afterEach(clear);
// A call is given up after 10 real seconds, and some tests hold an answer until another server has done its part. On a busy PC
// that takes longer, and the answer would then come to nobody.
beforeEach(() => { vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  await spare?.end();
  await db?.drop();
});

/** A server's own connections. One takes a quarter of a second to open and a server needs three: these open side by side. */
function connections(): postgres.Sql {
  const { host, port, database, user, pass } = db.sql.options as unknown as { host: string[]; port: number[]; database: string; user: string; pass: string };
  const pool = postgres({ host: host[0], port: port[0], database, user, pass, max: 3, onnotice: () => {} });
  void Promise.all([1, 2, 3].map(() => pool`select pg_sleep(0.1)`)).catch(() => {}); // cut off before they were all open
  return pool;
}
/** Those of the next server, opened while the one before it is at work. */
let spare: postgres.Sql | null = null;

/** How many servers have the turn to work. The database lets go of it a moment after a server was cut off. */
const turns = async () => (await db.admin`select 1 from pg_locks where locktype = 'advisory' and objid = 733103 and granted
  and database = (select oid from pg_database where datname = current_database())`).length;
/** On a busy PC a call can take longer than the second that poll waits by itself. */
const SOON = { timeout: 9_000 };
/** The database ends the turn of the server that has it, as it does after a silence. */
const endTurn = async () => {
  await db.admin`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = 733103 and granted
    and database = (select oid from pg_database where datname = current_database())`;
  await expect.poll(turns, SOON).toBe(0);
};
/** The most of these times that fall in one minute. */
const most = (times: number[]) => Math.max(0, ...times.map((from, i) => times.slice(i).filter((t) => t < from + MINUTE).length));

/** Both accounts, and as many servers as a test wants, one after the other or side by side. */
function setup() {
  const clock = createManualClock();
  const at = () => clock.now().getTime();
  const stripe = createStripeSim({ clock, seed: 5 });
  const hubspot = createHubSpotSim({ clock, seed: 5 });
  /** `by`: which server made it, counted from 1. */
  const calls: { to: string; at: number; by: number }[] = [];
  /** Changes what a call gets: throw, and the answer is lost. Set by the tests. */
  const wire = { stripe: (req: HttpRequest, next: Transport) => next(req), hubspot: (req: HttpRequest, next: Transport) => next(req) };
  const behind = (name: 'stripe' | 'hubspot', handle: Transport, by: number): Transport => async (req) => {
    calls.push({ to: `${name} ${req.method} ${new URL(req.url).pathname}`, at: at(), by });
    return wire[name](req, handle);
  };
  const accounts: Accounts = {
    stripeKey: stripe.admin.apiKey(), hubspotToken: hubspot.admin.issueToken(), publicUrl: 'https://slipway.example.test',
  };
  const transactions: number[] = [];
  const log: string[] = [];
  type Server = Awaited<ReturnType<typeof openLasting>> & { by: number; cutOff: () => Promise<void> };
  let up: Server[] = [];
  let count = 0;
  /** A server beside the ones that are up. It has connections of its own, as a process has: cut off, it loses them all. */
  const beside = async (more: Partial<Accounts> = {}): Promise<Server> => {
    const by = ++count;
    const pool = spare ?? connections();
    spare = connections();
    const sql = new Proxy(pool, {
      get: (target, key) => key !== 'begin' ? Reflect.get(target, key) : (...args: [never]) => { transactions.push(at()); return target.begin(...args); },
      apply: (target, self, args) => { transactions.push(at()); return Reflect.apply(target as never, self, args); },
    });
    let gone = false;
    const cutOff = async () => {
      if (gone) return;
      gone = true;
      up = up.filter((x) => x.by !== by);
      const working = await turns();
      await pool.end({ timeout: 0 });
      if (working && !up.length) await expect.poll(turns, SOON).toBe(0);
    };
    ends.push(cutOff);
    const opened = await openLasting({
      sql, clock, log: (line) => { if (!gone) log.push(line); },
      accounts: { ...accounts, stripeApi: stripeServer(behind('stripe', stripe.handle, by)), hubspotApi: hubspotServer(behind('hubspot', hubspot.handle, by)), ...more },
    });
    const server = { ...opened, by, cutOff };
    up.push(server);
    return server;
  };
  /** No server runs any more, and none said goodbye. */
  const stop = async () => { for (const server of [...up]) await server.cutOff(); };
  /** A new server in the place of the one before. */
  const start = async (more: Partial<Accounts> = {}) => {
    await stop();
    return beside(more);
  };
  /** Time passes, with Stripe sending what is due to the newest server, and the beat of each server in it. */
  const pass = async (ms: number) => {
    for (const until = at() + ms; at() < until;) {
      clock.advance(1_000);
      for (const { deliveryId, request } of stripe.admin.dueDeliveries()) {
        stripe.admin.reportDelivery(deliveryId, up.length ? (await up.at(-1)!.receive(request)).status : 'failed');
      }
      await Promise.all(up.map((server) => server.beat()));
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
  return { clock, stripe, hubspot, calls, wire, accounts, transactions, log, start, beside, stop, pass, registered, pay, deals, inbox, server: () => up.at(-1)! };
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

// One place more than the set-up makes calls, so that the last case is one without any trouble. The look at the permissions
// only reads and comes before all else, so its calls are left out.
it('whichever answer of the set-up is lost, before or after the call was carried out, and restarted or not: one registration, one customer', async () => {
  for (const restart of [false, true]) {
    for (const carriedOut of [true, false]) {
      let n = 0;
      for (let lose = 1; n >= lose - 1; lose++) {
        const s = setup();
        n = 0;
        const spoil = async (req: HttpRequest, next: Transport) => {
          if (/access-token-info|\/customers|payment_intents|charges|\/events/.test(req.url)) return next(req);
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
        await clear();
      }
      expect(n).toBeGreaterThan(5);
    }
  }
}, 240_000);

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

it('a server that starts while another is still setting up leaves that to it, and takes Stripe\'s webhooks at once', async () => {
  const s = setup();
  let answer = () => {};
  s.wire.stripe = async (req, next) => {
    if (req.method === 'POST') await new Promise<void>((done) => { answer = done; });
    return next(req);
  };
  const first = await s.start();
  const settingUp = first.beat();
  await expect.poll(() => s.calls.at(-1)?.to, SOON).toBe('stripe POST /v1/webhook_endpoints');
  const second = await s.beside(); // a deploy: the new server beside the old one, on the same database
  await second.beat();
  answer();
  await settingUp;
  await s.pass(20_000);
  expect(s.log.filter((line) => line.includes('set up, Stripe sends its webhooks'))).toHaveLength(1);
  const payment = s.pay();
  await s.pass(1_000);
  expect(await s.inbox()).toEqual(['accepted', 'accepted']); // Stripe's webhooks go to the newest server
  await s.pass(30_000);
  expect(s.deals()).toEqual([payment]);
  expect(await s.registered()).toEqual([ADDRESS]);
  expect(s.calls.filter((c) => c.by === second.by)).toEqual([]);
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
    if (away === 'stopped') await s.stop();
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

/** HubSpot answers this to every write of a deal, and quotes the token and what was sent, as providers do. */
function refuseDeals(s: ReturnType<typeof setup>, status: number) {
  s.wire.hubspot = async (req, next) => req.method !== 'GET' && /\/objects\/deals\//.test(req.url) && !req.url.endsWith('/search')
    ? { status, headers: {}, body: JSON.stringify({ status: 'error', category: 'REFUSED', message: `${req.headers.authorization} may not write ${req.body}` }) }
    : next(req);
}
const wellAgain = (s: ReturnType<typeof setup>) => { s.wire.hubspot = (req, next) => next(req); };
const incidentLines = (s: ReturnType<typeof setup>) => s.log.filter((line) => line.includes('incident')).map((line) => line.replace('lasting customer: incident ', ''));

/** The last ones: what was refused is tried again within the hour. */
const quiet: [string, (s: ReturnType<typeof setup>) => void, true?][] = [
  ['all is well', () => {}],
  ['HubSpot gives no answer', (s) => { s.wire.hubspot = async () => { throw new Error('lost'); }; }],
  ['Stripe gives no answer', (s) => { s.wire.stripe = async () => { throw new Error('lost'); }; }],
  ['HubSpot refuses the token', (s) => { s.wire.hubspot = async () => ({ status: 401, headers: {}, body: '{}' }); }, true],
  ['Stripe refuses the key', (s) => { s.wire.stripe = async () => ({ status: 401, headers: {}, body: '{}' }); }, true],
  ['HubSpot refuses to write a deal', (s) => refuseDeals(s, 403), true],
  ['HubSpot has deals locked', (s) => refuseDeals(s, 423), true],
];
it.each(quiet)('while nothing happens it costs at most 30 transactions and 4 calls to Stripe a minute: %s', async (_, then, again) => {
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
    await s.pass(again && waiting ? HOUR : 20 * MINUTE);
    expect(s.transactions.length).toBeGreaterThan(0);
    expect(most(s.transactions), `a change waits: ${waiting}`).toBeLessThanOrEqual(30);
    expect(most(s.calls.filter((c) => c.to.startsWith('stripe')).map((c) => c.at))).toBeLessThanOrEqual(4);
    await clear();
  }
}, 120_000);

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
    await clear();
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
  s.calls.length = 0;
  const round = s.server().beat();
  await expect.poll(() => s.calls.at(-1)?.to, SOON).toBe('stripe GET /v1/events');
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

describe('the log', () => {
  it.each([[403, 'AUTH_EXPIRED'], [423, 'GAVE_UP']])('names an incident once when it opens, once at a restart and once when it ends: HubSpot answers %i to every write of a deal', async (status, cause) => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    refuseDeals(s, status);
    const payment = s.pay();
    await s.pass(2 * MINUTE);
    expect(incidentLines(s)).toEqual([`${cause} at HubSpot opened`]);
    const writes = () => s.calls.filter((c) => c.to === 'hubspot POST /crm/v3/objects/deals/batch/upsert').length;
    const before = writes();
    await s.pass(HOUR);
    expect(writes()).toBe(before + 1); // tried again
    expect(incidentLines(s)).toHaveLength(1);
    await s.start();
    await s.pass(2 * MINUTE);
    expect(incidentLines(s).slice(1)).toEqual([`${cause} at HubSpot is still open`]);
    wellAgain(s);
    await s.start();
    await s.pass(MINUTE);
    expect(s.deals()).toEqual([payment]);
    expect(incidentLines(s).slice(2)).toEqual([`${cause} at HubSpot is still open`, `${cause} at HubSpot ended`]);
    await s.start();
    await s.pass(MINUTE);
    expect(incidentLines(s)).toHaveLength(4);
    const log = s.log.join('\n');
    for (const secret of [s.accounts.stripeKey, s.accounts.hubspotToken, payment]) expect(log).not.toContain(secret);
    expect(log).not.toMatch(/whsec_|cus_|pi_|evt_|ada|example/i);
  }, 60_000);

  it('says so when the trouble is Slipway\'s own', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    const payment = s.pay();
    await s.pass(5_000);
    // A worker that stopped with the job in its hands.
    await db.admin`update jobs set state = 'running', locked_by = 'gone', locked_at = ${new Date(s.clock.now().getTime() - 2 * MINUTE)} where object_key = ${payment}`;
    await s.pass(2 * MINUTE);
    expect(incidentLines(s)).toEqual(['WORKER_CRASH in Slipway itself opened', 'WORKER_CRASH in Slipway itself ended']);
  });
});

describe('a payment from before the first set-up was done', () => {
  const refused = { status: 403, headers: {}, body: '{}' };
  /** A minute and a bit in which no webhook gets through, Stripe's further tries included. */
  const lose = async (s: ReturnType<typeof setup>) => {
    for (let i = 0; i < 70; i++) {
      for (const d of s.stripe.admin.dueDeliveries()) s.stripe.admin.reportDelivery(d.deliveryId, 'failed');
      s.clock.advance(1_000);
      await s.server()?.beat();
    }
  };
  const MISSED = ['MISSED_WEBHOOK at Stripe opened', 'MISSED_WEBHOOK at Stripe ended'];

  it.each([['HubSpot may not be read', 'hubspot', /access-token-info/], ['the webhook may not be registered', 'stripe', /webhook_endpoints/]] as const)(
    'is no missed webhook, and arrives; one that is missed later is told, also when it took another registration: %s', async (_, provider, call) => {
      const s = setup();
      s.wire[provider] = async (req, next) => call.test(req.url) ? refused : next(req);
      await s.start();
      const early = s.pay();
      await s.pass(3 * MINUTE);
      await s.start(); // the first set-up is still not done
      await s.pass(3 * MINUTE);
      s.wire[provider] = (req, next) => next(req);
      const payments = [early];
      while (!s.log.at(-1)!.endsWith('set up, Stripe sends its webhooks')) {
        payments.push(s.pay()); // the last of them so late that the sweep finds it after the set-up
        await s.pass(10_000);
      }
      await s.pass(3 * MINUTE);
      expect(s.deals().sort()).toEqual(payments.sort());
      expect(s.log.join()).not.toContain('MISSED_WEBHOOK');

      payments.push(s.pay());
      await lose(s);
      await s.pass(3 * MINUTE);
      expect(incidentLines(s)).toEqual(MISSED);
      await s.stop();
      await db.admin`update connections set webhook_since = null`; // as in a database from before it was kept
      payments.push(s.pay());
      await lose(s);
      await s.start({ publicUrl: 'https://moved.example.test' });
      await s.pass(3 * MINUTE);
      expect(incidentLines(s)).toEqual([...MISSED, ...MISSED]);
      expect(s.deals().sort()).toEqual(payments.sort());
    });

  it('is none either when the server was cut off between the sweep and the look at what it found', async () => {
    const s = setup();
    s.wire.stripe = async (req, next) => /webhook_endpoints/.test(req.url) ? refused : next(req);
    await s.start();
    s.pay();
    await s.pass(MINUTE);
    await db.admin`update inbox_events set reason = null, diagnosed = false`;
    await s.start();
    await s.pass(MINUTE);
    expect(incidentLines(s)).toEqual([]);
  });
});

describe('what stopped is tried again', () => {
  it.each(['while the server runs on', 'at a restart'])('a payment that was given up on becomes one deal, %s', async (how) => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    refuseDeals(s, 423);
    const payment = s.pay();
    await s.pass(10 * MINUTE);
    expect(incidentLines(s)).toEqual(['GAVE_UP at HubSpot opened']);
    if (how === 'at a restart') {
      wellAgain(s);
      await s.start();
      await s.pass(MINUTE);
    } else {
      // The worst moment to be well again is just after a try.
      const tries = s.calls.length;
      for (let i = 0; !s.calls.slice(tries).some((c) => c.to.endsWith('/deals/batch/upsert')); i++) {
        expect(i).toBeLessThan(60);
        await s.pass(MINUTE);
      }
      wellAgain(s);
      await s.pass(HOUR);
    }
    expect(s.deals()).toEqual([payment]);
    expect(incidentLines(s).at(-1)).toBe('GAVE_UP at HubSpot ended');
    expect(await db.admin`select 1 from incidents where state <> 'resolved'`).toHaveLength(0);
  }, 60_000);

  it('its refund given up on: the incident stays open until the refund is in, and the tries do not pile up', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    const payment = s.pay();
    await s.pass(5_000);
    refuseDeals(s, 423);
    s.stripe.admin.refund(payment, 900);
    await s.pass(MINUTE);
    for (let i = 0; i < 5; i++) { // each start tries again, as each hour does
      await s.start();
      await s.pass(MINUTE);
    }
    expect(new Set(incidentLines(s))).toEqual(new Set(['GAVE_UP at HubSpot opened', 'GAVE_UP at HubSpot is still open']));
    expect(await db.admin`select 1 from incidents`).toHaveLength(1);
    expect((await db.admin`select 1 from jobs where state = 'dead'`).length).toBeLessThan(3);
    wellAgain(s);
    await s.pass(HOUR);
    expect(s.hubspot.admin.snapshot().deals.map((d) => d.properties.amount)).toEqual(['40.00']);
    expect(incidentLines(s).at(-1)).toBe('GAVE_UP at HubSpot ended');
  }, 60_000);

  it('a permission taken away after the set-up and granted again: a payment made meanwhile becomes one deal within an hour, without a restart', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    refuseDeals(s, 403);
    const payment = s.pay();
    await s.pass(10 * MINUTE);
    const tries = s.calls.length;
    for (let i = 0; !s.calls.slice(tries).some((c) => c.to.endsWith('/deals/batch/upsert')); i++) {
      expect(i).toBeLessThan(60);
      await s.pass(MINUTE);
    }
    wellAgain(s);
    await s.pass(HOUR);
    expect(s.deals()).toEqual([payment]);
    expect(incidentLines(s)).toEqual(['AUTH_EXPIRED at HubSpot opened', 'AUTH_EXPIRED at HubSpot ended']);
  }, 60_000);

  it('a Stripe key that was refused for a while: the sweep goes on within an hour, without a restart', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    s.wire.stripe = async () => ({ status: 401, headers: {}, body: '{}' });
    await s.pass(5 * MINUTE);
    s.wire.stripe = (req, next) => next(req);
    await s.pass(HOUR);
    expect(incidentLines(s)).toEqual(['AUTH_EXPIRED at Stripe opened', 'AUTH_EXPIRED at Stripe ended']);
  }, 60_000);
});

describe('a missing permission', () => {
  const refused = { status: 403, headers: {}, body: JSON.stringify({ error: { type: 'invalid_request_error', message: 'sk_test_quoted lacks a permission' } }) };
  const scope = (s: ReturnType<typeof setup>, ...names: string[]) => {
    s.wire.hubspot = async (req, next) => {
      const answer = await next(req);
      if (!req.url.endsWith('/access-token-info')) return answer;
      const info = JSON.parse(answer.body);
      return { ...answer, body: JSON.stringify({ ...info, scopes: info.scopes.filter((x: string) => !names.includes(x)) }) };
    };
  };
  const stripe = (s: ReturnType<typeof setup>, call: RegExp) => { s.wire.stripe = async (req, next) => call.test(`${req.method} ${new URL(req.url).pathname}`) ? refused : next(req); };
  const SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.deals.read', 'crm.objects.deals.write',
    'crm.schemas.contacts.read', 'crm.schemas.contacts.write', 'crm.schemas.deals.read', 'crm.schemas.deals.write'];
  const cases: [string, (s: ReturnType<typeof setup>) => void][] = [
    ['crm.objects.deals.write at HubSpot', (s) => scope(s, 'crm.objects.deals.write')],
    ['customer_read at Stripe', (s) => stripe(s, /customers/)],
    ['payment_intent_read at Stripe', (s) => stripe(s, /payment_intents/)],
    ['charge_read at Stripe', (s) => stripe(s, /charges/)],
    ['event_read at Stripe', (s) => stripe(s, /events/)],
    ['webhook_write at Stripe', (s) => stripe(s, /webhook_endpoints/)],
    ['webhook_write at Stripe', (s) => stripe(s, /POST .*webhook_endpoints/)], // it may read them
    [[...SCOPES.map((name) => `${name} at HubSpot`), ...['customer_read', 'payment_intent_read', 'charge_read', 'event_read', 'webhook_write'].map((name) => `${name} at Stripe`)].join(', '),
      (s) => { scope(s, ...SCOPES); s.wire.stripe = async () => refused; }],
  ];
  it.each(cases)('%s: the log names it, and once it is granted the set-up finishes without a restart', async (names, take) => {
    const s = setup();
    take(s);
    await s.start();
    await s.pass(11 * MINUTE);
    const setUp = s.log.filter((line) => !line.includes('incident'));
    expect(setUp[0]).toMatch(new RegExp(`^lasting customer: not set up yet \\(missing permissions?: ${names.replaceAll('.', '\\.')}\\), trying again in 60 seconds$`));
    for (const line of setUp) for (const name of names.split(', ')) expect(line).toContain(name);
    const later = (times: { at: number }[]) => times.map((c) => c.at).filter((at) => at > s.calls[0]!.at + 5_000);
    expect(most(later(s.calls.filter((c) => c.to.startsWith('stripe'))))).toBeLessThanOrEqual(4);
    expect(most(later(s.transactions.map((at) => ({ at }))))).toBeLessThanOrEqual(30);
    wellAgain(s);
    s.wire.stripe = (req, next) => next(req);
    await s.pass(6 * MINUTE);
    expect(s.log.filter((line) => line.endsWith('set up, Stripe sends its webhooks'))).toHaveLength(1);
    const payment = s.pay();
    await s.pass(3_000);
    expect(s.deals()).toEqual([payment]);
    expect(await s.registered()).toEqual([ADDRESS]);
  });

  it('one of two granted: no later line says that it is missing, and a try costs no more calls', async () => {
    const s = setup();
    stripe(s, /customers|charges/);
    await s.start();
    await s.pass(30_000);
    expect(s.log).toEqual(['lasting customer: not set up yet (missing permissions: customer_read at Stripe, charge_read at Stripe), trying again in 60 seconds']);
    stripe(s, /customers/);
    s.log.length = s.calls.length = 0;
    await s.pass(10 * MINUTE);
    expect(s.log.length).toBeGreaterThan(1);
    for (const line of s.log) expect(line).toContain('(missing permission: customer_read at Stripe; not looked at again: charge_read at Stripe)');
    expect(s.calls.filter((c) => c.to.startsWith('stripe') && !c.to.endsWith('/events'))).toHaveLength(s.log.length);
    wellAgain(s);
    s.wire.stripe = (req, next) => next(req);
    await s.pass(6 * MINUTE);
    expect(s.log.at(-1)).toContain('set up, Stripe sends its webhooks');
  });

  it('at a restart, with a payment waiting for it: the payment is in a minute after the set-up finished', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    scope(s, 'crm.objects.deals.write');
    const told = s.wire.hubspot;
    refuseDeals(s, 403);
    const refuses = s.wire.hubspot;
    s.wire.hubspot = (req, next) => refuses(req, (again) => told(again, next));
    const payment = s.pay();
    await s.start();
    await s.pass(2 * MINUTE);
    expect(s.log.at(-1)).toContain('missing permission: crm.objects.deals.write at HubSpot');
    wellAgain(s);
    await s.pass(6 * MINUTE);
    expect(s.deals()).toEqual([payment]);
  });
});

describe('two servers on one database', () => {
  const by = (s: ReturnType<typeof setup>, server: { by: number }) => s.calls.filter((c) => c.by === server.by);

  it.each(['with a goodbye', 'cut off'])('only the first works, and the second takes over within a minute when it stops, %s', async (how) => {
    const s = setup();
    const first = await s.start();
    await s.pass(MINUTE);
    const second = await s.beside();
    const payments = [s.pay()];
    await s.pass(2 * MINUTE);
    expect(s.deals()).toEqual(payments);
    expect(by(s, second)).toEqual([]);
    expect(s.log.filter((line) => line.includes('another server works for it'))).toHaveLength(1);
    s.transactions.length = 0;
    await s.pass(5 * MINUTE);
    expect(most(s.transactions)).toBeLessThanOrEqual(30); // both together

    payments.push(s.pay());
    for (const { deliveryId, request } of s.stripe.admin.dueDeliveries()) s.stripe.admin.reportDelivery(deliveryId, (await second.receive(request)).status);
    if (how === 'cut off') await first.cutOff();
    else await first.stop();
    const had = by(s, first).length;
    await s.pass(MINUTE);
    expect(by(s, first)).toHaveLength(had);
    expect(s.deals()).toEqual(payments);
    expect(await s.registered()).toEqual([ADDRESS]);
    expect(new Set(await s.inbox())).toEqual(new Set(['accepted']));
  });

  it('a first server that falls silent with its connection open loses its turn in half a minute, and does nothing more when it wakes', async () => {
    const s = setup();
    const first = await s.start();
    await s.pass(MINUTE);
    // It falls asleep with a payment in its hands, waiting for Stripe's answer. The database measures that silence in real time,
    // so from here on the servers' clock keeps up with the real one.
    let real = Date.now();
    let answer: (() => void) | null = null;
    s.wire.stripe = async (req, next) => {
      if (/payment_intents/.test(req.url) && !answer) await new Promise<void>((done) => { answer = done; });
      return next(req);
    };
    const payment = s.pay();
    for (const { deliveryId, request } of s.stripe.admin.dueDeliveries()) s.stripe.admin.reportDelivery(deliveryId, (await first.receive(request)).status);
    await expect.poll(() => answer, SOON).not.toBeNull();
    const had = by(s, first).length;
    // How long the one that has the turn has said nothing, by the database's own clock. Nothing once nobody has it.
    const silence = async () => (await db.admin<{ secs: number }[]>`
      select extract(epoch from clock_timestamp() - a.state_change)::float8 as secs from pg_locks l join pg_stat_activity a using (pid)
      where l.locktype = 'advisory' and l.objid = 733103 and l.granted and a.datname = current_database()`)[0]?.secs;
    const second = await s.beside();
    const from = s.clock.now().getTime();
    while (!by(s, second).length) {
      const silent = await silence();
      expect(silent ?? 0).toBeLessThan(40);
      expect(s.clock.now().getTime() - from).toBeLessThan(MINUTE); // the second looks every 20 seconds
      const now = Date.now();
      s.clock.advance(Math.max(1_000, now - real));
      real = now;
      await second.beat();
      if (silent !== undefined) await new Promise((done) => setTimeout(done, 1_000)); // only the silence has to be waited for
    }
    answer!();
    await s.pass(3 * MINUTE);
    expect(by(s, first)).toHaveLength(had);
    expect(s.deals()).toEqual([payment]);
    expect(await s.registered()).toEqual([ADDRESS]);
  }, 90_000);

  it.each(['a success', 'a refusal'])('the first loses its turn while it registers the webhook, and Stripe answers it after the second made its own: %s changes nothing', async (how) => {
    const s = setup();
    let answer: (() => void) | null = null;
    s.wire.stripe = async (req, next) => {
      if (req.method !== 'POST' || answer) return next(req);
      const made = how === 'a success' ? await next(req) : { status: 400, headers: {}, body: '{}' };
      await new Promise<void>((done) => { answer = done; });
      return made;
    };
    const first = await s.start();
    const settingUp = first.beat();
    await expect.poll(() => answer, SOON).not.toBeNull();
    await endTurn();
    const second = await s.beside();
    await second.beat();
    expect(s.log).toContain('lasting customer: set up, Stripe sends its webhooks');
    const onFile = async () => (await db.admin`select secrets_encrypted, webhook_secret_at from connections order by provider`).map((r) => [r.secrets_encrypted.toString('hex'), r.webhook_secret_at]);
    const was = await onFile();
    answer!();
    await settingUp;
    expect(await onFile()).toEqual(was);

    const payments = [s.pay()];
    for (const { deliveryId, request } of s.stripe.admin.dueDeliveries()) {
      const { status } = await first.receive(request); // both take what Stripe sends
      expect(status).toBe(200);
      s.stripe.admin.reportDelivery(deliveryId, status);
    }
    payments.push(s.pay());
    await s.pass(3 * MINUTE);
    expect(s.deals().sort()).toEqual(payments.sort());
    expect(new Set(await s.inbox())).toEqual(new Set(['accepted']));
    expect(await s.registered()).toEqual([ADDRESS]);
    expect(incidentLines(s)).toEqual([]);
    expect(s.log.filter((line) => line.includes('set up'))).toHaveLength(1); // the first says nothing of a set-up that is no longer its own
  });

  it.each([['ends', 0], ['fails', 500], ['puts back', 429]])('a server that wakes up after its turn neither ends, fails nor puts back the job that the other is running: with an answer after which it %s its own', async (_, status) => {
    const s = setup();
    const first = await s.start();
    await s.pass(5_000);
    // The last call of a payment waits, at each of the two.
    const answers: ((status: number) => void)[] = [];
    let both = () => {};
    const waiting = new Promise<void>((done) => { both = done; });
    s.wire.hubspot = async (req, next) => {
      if (req.method !== 'PUT') return next(req);
      const refusal = await new Promise<number>((done) => { if (answers.push(done) === 2) both(); });
      return refusal ? { status: refusal, headers: {}, body: '{}' } : next(req);
    };
    const payment = s.pay();
    for (const { deliveryId, request } of s.stripe.admin.dueDeliveries()) s.stripe.admin.reportDelivery(deliveryId, (await first.receive(request)).status);
    await expect.poll(() => answers.length, SOON).toBe(1);
    await endTurn();
    const second = await s.beside();
    while (answers.length < 2) { // the first one's lease has to run out
      s.clock.advance(5_000);
      await Promise.race([second.beat(), waiting]);
    }
    const job = async () => (await db.admin`select state, attempts, locked_by, run_at, last_error from jobs where object_key = ${payment}`).map((r) => ({ ...r }));
    const was = await job();
    expect(was).toMatchObject([{ state: 'running', attempts: 2 }]);
    answers[0]!(status);
    await first.beat();
    expect(await job()).toEqual(was);
    answers[1]!(0);
    await second.beat();
    expect(await job()).toMatchObject([{ state: 'done', attempts: 2 }]);
    wellAgain(s);
    await s.pass(3 * MINUTE);
    expect(s.deals()).toEqual([payment]);
    expect(await job()).toMatchObject([{ state: 'done', attempts: 2 }]);
  });

  it('a new server with another Stripe key does not take the old one\'s keys away while that one works', async () => {
    const s = setup();
    await s.start();
    await s.pass(5_000);
    await s.beside({ stripeKey: 'sk_test_another' });
    const payment = s.pay();
    await s.pass(2 * MINUTE);
    expect(s.deals()).toEqual([payment]); // by way of the sweep: the new server cannot check the signature yet
  });
});

it('calls older than 30 days are deleted, some at a time, and what tells how a connection is doing stays', async () => {
  const s = setup();
  await s.start();
  await s.pass(MINUTE);
  const states = () => withTenant(db.sql, LASTING_ID, connectionStates);
  const [, hubspot] = await states(); // its last call was in the set-up
  // The database ends a turn after 30 real seconds of silence, and the rows can take longer. So they go in while no server has
  // the turn: the new one takes it at its first beat, and sets up again before the 40 days begin.
  await s.start();
  const from = new Date(s.clock.now().getTime() + MINUTE);
  // 40 days at rest: a sweep every 30 seconds. Of all those only the ones that matter are here: 1,500 that are over 30 days old
  // by then, and those of the next three hours, which get to be.
  await db.admin`
    insert into attempts (tenant_id, provider, route, status, latency_ms, at, diagnosed)
    select ${LASTING_ID}, 'stripe', 'GET /v1/events', 200, 100, ${from}::timestamptz + interval '10 days' + n * interval '30 seconds', true from generate_series(-1499, 3 * 120) n`;
  // Before that HubSpot refused the token, and then gave no answer: the refusal says that the key is still to blame.
  await db.admin`
    insert into attempts (tenant_id, provider, route, status, error_class, latency_ms, at, diagnosed) values
      (${LASTING_ID}, 'hubspot', 'GET /refused', 401, 'auth', 1, ${new Date(from.getTime() + 1_000)}, true),
      (${LASTING_ID}, 'hubspot', 'GET /failed', 500, 'server', 1, ${new Date(from.getTime() + 2_000)}, true),
      (${LASTING_ID}, 'hubspot', 'GET /newest', null, 'timeout', 1, ${new Date(from.getTime() + 3_000)}, true)`;
  await db.admin`analyze attempts`; // Postgres does it by itself in time
  await s.pass(MINUTE);
  s.clock.advance(40 * DAY);
  const rows = async () => (await db.admin`select count(*)::int as n from attempts`)[0]!.n as number;
  const all = await rows();
  await s.pass(1_000);
  expect(all - await rows()).toBeGreaterThan(900);
  expect(all - await rows()).toBeLessThanOrEqual(1_000);
  await s.pass(2 * MINUTE);
  const kept = await db.admin`select provider, route from attempts where at < ${new Date(s.clock.now().getTime() - 30 * DAY - HOUR)} order by at`;
  expect([...kept]).toEqual([{ provider: 'hubspot', route: 'GET /refused' }, { provider: 'hubspot', route: 'GET /newest' }]);
  expect(await rows()).toBeLessThan(3 * 120 + 200);
  expect(hubspot).toMatchObject({ provider: 'hubspot', label: 'Connected' });
  expect((await states())[1]).toMatchObject({ provider: 'hubspot', route: 'GET /newest', label: 'Provider not answering' });
  const before = await rows();
  await s.pass(2 * HOUR); // adds 240
  expect(await rows()).toBeLessThan(before + 150);
}, 240_000);
