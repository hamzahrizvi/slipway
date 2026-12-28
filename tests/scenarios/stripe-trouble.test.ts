// Trouble at Stripe itself, with the demo's own loop running: a refused key, server errors, timeouts and a rate limit.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { HttpRequest, StripeTrouble, World } from '../../src/core/types.ts';
import { createBeats } from '../../src/demo/loop.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createSyncEngine } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { remembered } from '../helpers/remembered.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const MINUTE = 60_000;
const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const TROUBLE = {
  key_refused: { cause: 'AUTH_EXPIRED', side: 'customer_config' },
  server_errors: { cause: 'PROVIDER_OUTAGE', side: 'provider' },
  timeouts: { cause: 'PROVIDER_OUTAGE', side: 'provider' },
  rate_limit: { cause: 'RATE_LIMITED', side: 'provider' },
} as const;
const EACH = Object.keys(TROUBLE) as StripeTrouble[];

/** These customers with a little history each, under the demo's loop. `here`: their visitors have the page open. */
async function demo({ seeds = [60], here = false, live = true } = {}) {
  const clock = createManualClock();
  const at = () => clock.now().getTime();
  const worlds: World[] = [];
  for (const seed of seeds) worlds.push(await createWorld({ sql: db.sql, clock, seed, live }));
  const w = worlds[0]!;
  const errors: unknown[] = [];
  const beats = createBeats(() => worlds, {
    visits: { clock, of: () => ({ seenAt: here ? at() : 0, changedAt: 0 }) }, onError: (e) => errors.push(e),
  });
  let beat = 0;
  const pass = async (ms: number, until?: () => Promise<boolean>): Promise<number> => {
    const from = at();
    while (at() - from < ms && !(await until?.())) {
      clock.advance(250);
      if (++beat % 20 === 0) await beats.sweep();
      await beats.step();
    }
    expect(errors).toEqual([]);
    return at() - from;
  };
  /** Every call that gets as far as Stripe. A refused one does, the other failures stop in the fault layer. */
  const asked: HttpRequest[] = [];
  const real = w.stripe.handle;
  w.stripe.handle = (req, o) => { asked.push(req); return real(req, o); };

  let n = 0;
  const add = (to = w) => to.stripe.admin.createCustomer({ email: `person${++n}@example.test`, name: `Person Number${n}` }).id;
  const pay = (customer: string) => w.stripe.admin.createSucceededPayment({ customer, amount: 1_000 + ++n, currency: 'eur', description: `Order ${n}` }).id;
  const incidents = async (of = w) => [...await db.admin<{ cause: string; side: string; provider: string | null; state: string; affected: string[] }[]>`
    select cause, side, provider, state, array(select r collate "C" from unnest(affected) r order by 1) as affected
    from incidents where tenant_id = ${of.tenantId} order by detected_at, cause`];
  const jobs = async (state: string) => (await db.admin<{ key: string }[]>`
    select object_key as key from jobs where tenant_id = ${w.tenantId} and state = ${state} and kind <> 'probe' order by key`).map((j) => j.key);
  const answerAgain = async (how: StripeTrouble) => {
    w.faults.breakStripe(null);
    if (how === 'key_refused') await w.engine.reconnect(w.tenantId, 'stripe', { token: w.stripe.admin.apiKey() });
  };
  const status = async () => (await db.admin`select status from connections where tenant_id = ${w.tenantId} and provider = 'stripe'`)[0]!.status;
  /** Every call Slipway made to Stripe, answered or not. */
  const calls = async () => (await db.admin`select count(*)::int as n from attempts where tenant_id = ${w.tenantId} and provider = 'stripe'`)[0]!.n;
  return { clock, w, worlds, pass, asked, add, pay, incidents, jobs, answerAgain, status, calls };
}

for (const how of EACH) {
  it.each([['at rest', true], ['away', false]])(`${how}: with no change waiting, one incident within two minutes that stays open, and then everything arrives once (visitor %s)`, async (_, here) => {
    const d = await demo({ here });
    const [a, b] = [d.add(), d.add()];
    const paid = d.pay(a);
    await d.pass(5 * MINUTE);
    expect(await d.jobs('ready')).toEqual([]);

    d.w.faults.breakStripe(how);
    const open = { ...TROUBLE[how], provider: 'stripe', state: 'open' };
    expect(await d.pass(3 * MINUTE, async () => (await d.incidents()).length > 0)).toBeLessThanOrEqual(2 * MINUTE);
    // Nothing is held and no test call is made, so the advice speaks of neither.
    expect((await db.admin`select fix from incidents`)[0]!.fix).not.toMatch(/\b(jobs?|held|probe|test call)\b/);
    for (let i = 0; i < 20; i++) { // looked at often: closing and opening again would show
      expect(await d.incidents()).toEqual([{ ...open, affected: [] }]);
      await d.pass(15_000);
    }

    const s = d.w.stripe.admin;
    const c = d.add();
    s.updateCustomer(a, { name: 'Renamed Meanwhile' });
    s.refund(paid, 100);
    d.pay(c);
    s.deleteCustomer(b);
    await d.pass(2 * MINUTE);
    d.w.faults.inject('dropped_webhook'); // only the sweep can find these two
    const missed = [d.add(), d.pay(a)];
    await d.pass(3 * MINUTE);
    d.w.faults.clear('dropped_webhook');
    expect(await d.incidents()).toMatchObject([open]);
    expect(checkWorld(d.w).lost).toHaveLength(4);

    await d.answerAgain(how);
    await d.pass(4 * MINUTE);
    expect(checkWorld(d.w)).toEqual(CLEAN);
    expect([await d.jobs('ready'), await d.jobs('running'), await d.jobs('dead')]).toEqual([[], [], []]);
    expect(await d.incidents()).toMatchObject([
      { ...open, state: 'resolved' }, { cause: 'MISSED_WEBHOOK', state: 'resolved', affected: missed.toSorted() },
    ]);
  }, 60_000);

  it(`${how}: the job of a worker that stopped is taken back while it lasts`, async () => {
    const d = await demo();
    const a = d.add();
    await d.pass(5 * MINUTE);
    d.w.faults.inject('worker_crash');
    d.w.faults.breakStripe(how);
    const paid = d.pay(a);
    const running = async () => (await d.jobs('running')).length > 0;
    await d.w.step();
    expect(await d.jobs('running')).toEqual([paid]);
    expect(await d.pass(5 * MINUTE, async () => !(await running()))).toBeLessThanOrEqual(2 * MINUTE); // the lease is one of them
    expect(await d.jobs('ready')).toEqual([paid]);
    await d.pass(2 * MINUTE);
    expect((await d.incidents()).map((i) => [i.cause, i.provider]).sort()).toEqual([[TROUBLE[how].cause, 'stripe'], ['WORKER_CRASH', null]]);
    await d.answerAgain(how);
    await d.pass(3 * MINUTE);
    expect(checkWorld(d.w)).toEqual(CLEAN);
    expect((await d.incidents()).map((i) => i.state)).toEqual(['resolved', 'resolved']);
  }, 60_000);

  it(`${how}: another customer is swept and diagnosed as if nothing were wrong`, async () => {
    const d = await demo({ seeds: [61, 62] });
    const other = d.worlds[1]!;
    await d.pass(3 * MINUTE);
    d.w.faults.breakStripe(how);
    await d.pass(2 * MINUTE);
    other.faults.inject('dropped_webhook');
    const missed = d.add(other);
    await d.pass(2 * MINUTE);
    expect(await d.incidents(other)).toMatchObject([{ cause: 'MISSED_WEBHOOK', affected: [missed] }]);
    expect(checkWorld(other)).toEqual(CLEAN);
    expect(await d.incidents()).toMatchObject([{ cause: TROUBLE[how].cause, provider: 'stripe', state: 'open' }]);
  }, 60_000);
}

it('while the key is refused Stripe is not asked again, until a new key is entered: then the sweep goes on where it was', async () => {
  const d = await demo();
  const a = d.add();
  await d.pass(3 * MINUTE);
  d.w.faults.breakStripe('key_refused');
  await d.pass(2 * MINUTE);
  const calls = d.asked.length;
  d.w.faults.inject('dropped_webhook');
  for (let i = 0; i < 120; i++) d.w.stripe.admin.updateCustomer(a, { name: `Renamed Time${i}` }); // more than one page of Stripe's log
  await d.pass(20 * MINUTE);
  // Another signing secret is no new key.
  await d.w.engine.reconnect(d.w.tenantId, 'stripe', { webhookSecret: 'whsec_other' });
  await d.pass(5 * MINUTE);
  expect(d.asked.length).toBe(calls);
  // Nor does a second wrong one help: one call tells, and it is still the same incident.
  await d.w.engine.reconnect(d.w.tenantId, 'stripe', { token: 'sk_test_mistyped' });
  await d.pass(5 * MINUTE);
  expect(d.asked.length).toBe(calls + 1);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', state: 'open' }]);

  await d.answerAgain('key_refused');
  await d.pass(5 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', state: 'resolved' }, { cause: 'MISSED_WEBHOOK', state: 'resolved', affected: [a] }]);
}, 120_000);

/** Stripe fails like this with a change waiting, until the jobs have paused the connection for an outage. */
async function pausedForOutage(how: StripeTrouble) {
  const d = await demo();
  await d.pass(3 * MINUTE);
  d.w.faults.breakStripe(how);
  const waiting = d.add();
  await d.pass(2 * MINUTE);
  expect(await d.status()).toBe('paused_outage');
  expect(await d.incidents()).toMatchObject([{ cause: 'PROVIDER_OUTAGE', state: 'open' }]);
  return { ...d, waiting };
}

for (const first of ['sweep', 'test call'] as const) {
  it.each(['server_errors', 'timeouts'] as const)(`a key refused while the connection is paused for an outage (%s), told by the ${first}: it waits for a new key and Stripe is not asked again`, async (how) => {
    const d = await pausedForOutage(how);
    d.w.faults.breakStripe('key_refused');
    const calls = d.asked.length;
    if (first === 'sweep') await d.w.engine.sweep(d.w.tenantId);
    else {
      d.clock.advance(15_000);
      await d.w.engine.runOnce('test');
    }
    expect(d.asked.slice(calls).map((r) => new URL(r.url).pathname)).toEqual([first === 'sweep' ? '/v1/events' : '/v1/account']);
    expect(await d.status()).toBe('paused_auth');
    const later = d.add();
    await d.pass(20 * MINUTE);
    expect(d.asked).toHaveLength(calls + 1);
    expect(await d.status()).toBe('paused_auth');
    expect(await d.incidents()).toMatchObject([
      { cause: 'PROVIDER_OUTAGE', state: 'resolved' }, { cause: 'AUTH_EXPIRED', state: 'open', affected: [d.waiting, later].toSorted() },
    ]);

    await d.answerAgain('key_refused');
    await d.pass(3 * MINUTE);
    expect(checkWorld(d.w)).toEqual(CLEAN);
    expect((await d.incidents()).map((i) => [i.cause, i.state])).toEqual([['PROVIDER_OUTAGE', 'resolved'], ['AUTH_EXPIRED', 'resolved']]);
  }, 60_000);
}

/** Before go-live, with a refused key: Stripe then fails like this and the first go-live check is pressed once. */
it.each(['server_errors', 'timeouts', 'rate_limit'] as const)('a go-live check that fails in another way (%s) while the key is refused does not send the sweep back to Stripe', async (how) => {
  const d = await demo({ live: false });
  await d.pass(3 * MINUTE);
  d.w.faults.breakStripe('key_refused');
  await d.pass(3 * MINUTE);
  const refused = [{ cause: 'AUTH_EXPIRED', state: 'open' }];
  expect(await d.incidents()).toMatchObject(refused);
  d.w.faults.breakStripe(how);
  expect((await d.w.golive.check(d.w.tenantId, 'credentials'))[0]!.status).toBe('failed');
  const calls = await d.calls();
  await d.pass(10 * MINUTE);
  expect(await d.calls()).toBe(calls);
  expect(await d.status()).toBe('paused_auth');
  expect(await d.incidents()).toMatchObject(refused);
}, 60_000);

it.each([
  [500, 'server_errors'], [429, 'rate_limit'],
] as const)('a sweep under way that fails with %i just after a job was refused does not go back to Stripe, which then stays down (%s)', async (status, how) => {
  const d = await demo();
  await d.pass(3 * MINUTE);
  d.w.faults.breakStripe('key_refused');
  const real = d.w.stripe.handle;
  let sweep: Promise<unknown> | undefined;
  const { promise: sweepAsks, resolve: asks } = Promise.withResolvers<void>();
  d.w.stripe.handle = async (req, o) => {
    if (req.url.includes('/v1/events')) {
      asks();
      await expect.poll(d.status, { timeout: 10_000 }).toBe('paused_auth'); // the job's refusal is back first
      return { status, headers: {}, body: '{}' };
    }
    const res = await real(req, o);
    d.clock.advance(10);
    sweep = d.w.engine.sweep(d.w.tenantId);
    await sweepAsks;
    return res;
  };
  const waiting = d.add();
  await d.w.step();
  await sweep;
  d.w.stripe.handle = real;
  d.w.faults.breakStripe(how);
  const calls = await d.calls();
  await d.pass(10 * MINUTE);
  expect(await d.calls()).toBe(calls);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', state: 'open', affected: [waiting] }]);

  await d.answerAgain('key_refused');
  await d.pass(3 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', state: 'resolved' }]);
}, 60_000);

it('a check that got through with the refused key sends the sweep back until Stripe answers it, also when Stripe goes down first', async () => {
  const d = await demo({ live: false });
  const real = d.w.stripe.handle;
  d.w.stripe.handle = async (req, o) => (req.url.includes('/v1/events') ? { status: 403, headers: {}, body: '{}' } : real(req, o));
  await d.pass(3 * MINUTE);
  expect(await d.status()).toBe('paused_auth');
  d.w.stripe.handle = real; // the missing permission was granted: the key is the same one
  expect((await d.w.golive.check(d.w.tenantId, 'credentials'))[0]!.status).toBe('passed');
  d.w.faults.breakStripe('server_errors');
  await d.pass(5 * MINUTE);
  const outage = (await d.incidents()).filter((i) => i.cause === 'PROVIDER_OUTAGE');
  expect(outage).toMatchObject([{ state: 'open' }]);
  d.w.faults.breakStripe(null);
  await d.pass(2 * MINUTE);
  expect(await d.status()).toBe('active');
  expect((await d.incidents()).map((i) => [i.cause, i.state])).toEqual([['AUTH_EXPIRED', 'resolved'], ['PROVIDER_OUTAGE', 'resolved']]);
}, 60_000);

it.each([
  ['sweep', '/v1/events'], ['test call', '/v1/account'], ['job', '/v1/customers/'],
])('a new key saved while a %s with the old one is under way works at once', async (who, path) => {
  const d = who === 'test call' ? await pausedForOutage('server_errors') : await demo();
  if (who !== 'test call') await d.pass(3 * MINUTE);
  d.w.faults.breakStripe('key_refused');
  const real = d.w.stripe.handle;
  let refused = '';
  d.w.stripe.handle = async (req, o) => {
    const res = await real(req, o);
    if (!refused) {
      refused = new URL(req.url).pathname;
      expect(res.status).toBe(401);
      await d.answerAgain('key_refused'); // before the refusal is back
    }
    return res;
  };
  if (who === 'job') d.add();
  if (who === 'test call') d.clock.advance(15_000);
  if (who === 'sweep') await d.w.engine.sweep(d.w.tenantId);
  else await d.w.step();
  expect(refused).toContain(path);
  expect(await d.status()).not.toBe('paused_auth');

  d.add();
  await d.pass(5_000);
  expect(await d.status()).toBe('active');
  expect(checkWorld(d.w)).toEqual(CLEAN);
  await d.pass(3 * MINUTE);
  expect((await d.incidents()).filter((i) => i.state !== 'resolved')).toEqual([]);
}, 60_000);

it('a webhook rejected more than a day before the sweep can compare it is named as missed, and its record still arrives', async () => {
  const d = await demo({ here: true });
  await d.pass(3 * MINUTE);
  d.w.faults.breakStripe('key_refused');
  d.w.faults.inject('bad_signature');
  const c = d.add();
  await d.pass(5 * MINUTE);
  expect(await db.admin`select 1 from inbox_events where disposition = 'rejected'`).not.toHaveLength(0);
  d.clock.advance(25 * 60 * MINUTE);
  await d.pass(MINUTE);
  expect(await db.admin`select 1 from inbox_events where disposition = 'rejected'`).toHaveLength(0);
  await d.w.cure('bad_signature');
  await d.answerAgain('key_refused');
  await d.pass(3 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await d.incidents()).toMatchObject([
    { cause: 'AUTH_EXPIRED', state: 'resolved' }, { cause: 'MISSED_WEBHOOK', state: 'resolved', affected: [c] },
  ]);
}, 60_000);

it('a key that lacked a permission before go-live and got it at Stripe does not leave the customer paused once it is live', async () => {
  const d = await demo({ live: false });
  const real = d.w.stripe.handle;
  d.w.stripe.handle = async (req, o) => (req.url.includes('/v1/events') ? { status: 403, headers: {}, body: '{}' } : real(req, o));
  const c = d.add();
  await d.pass(2 * MINUTE);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', provider: 'stripe', state: 'open' }]);
  d.w.stripe.handle = real;
  for (const g of (await d.w.golive.gates(d.w.tenantId)).map((x) => x.id)) await d.w.golive.check(d.w.tenantId, g, 'Ada Example');
  d.w.stripe.admin.updateCustomer(c, { name: 'Renamed Live' });
  await d.pass(2 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await d.incidents()).toMatchObject([{ cause: 'AUTH_EXPIRED', state: 'resolved' }]);
}, 60_000);

it('a HubSpot that answers 200 without a list of its fields stops nobody, and is asked again at the next look', async () => {
  const clock = createManualClock();
  const seeds = [7, 7 + 256]; // one secrets key for both, so that one engine can serve them
  const worlds: World[] = [];
  for (const seed of seeds) worlds.push(await createWorld({ sql: db.sql, clock, seed }));
  const [w, other] = worlds as [World, World];
  const deals: string[] = [];
  for (const x of worlds) {
    const c = x.stripe.admin.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
    deals.push(x.stripe.admin.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: 'Order 1' }).id);
    await x.settle();
  }
  clock.advance(MINUTE);
  const engine = createSyncEngine({
    sql: db.sql, clock, secretsKey: Buffer.alloc(32, 7),
    transportFor: (id, p) => worlds.find((x) => x.tenantId === id)![p].handle,
  }, worlds.map((x) => x.tenantId));
  const real = w.hubspot.handle;
  const strange = ['{}', 'null', '', '{"results":{}}'];
  w.hubspot.handle = async (req, o) => (req.url.includes('/properties/') ? { status: 200, headers: {}, body: strange[0]! } : real(req, o));
  for (const x of worlds) {
    x.faults.inject('schema_drift');
    await x.cure('schema_drift');
  }
  const dealname = async (i: number) => (await remembered(db, worlds[i]!))[deals[i]!]!.hubspot.dealname;
  for (; strange.length; strange.shift()) {
    await engine.tick();
    expect([await dealname(0), await dealname(1)], strange[0]).toEqual(['Order 1', '']);
    clock.advance(30_000);
  }
  w.hubspot.handle = real;
  await engine.tick();
  expect(await dealname(0)).toBe('');
  expect(await db.admin`select 1 from incidents`).toHaveLength(0);
  expect(other.hubspot.admin.snapshot().deals).toHaveLength(1);
}, 60_000);
