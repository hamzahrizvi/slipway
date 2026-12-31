// The demo loop's own pace: a world whose visitor left costs next to nothing, and nothing is late for it. The real loop
// over the real server and a real simulated customer; only the clock is moved by hand.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { FAULT_TRUTH, GATE_TITLES } from '../../src/core/types.ts';
import { createBeats } from '../../src/demo/loop.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { withTenant } from '../../src/db/pool.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const FAULTS = Object.keys(FAULT_TRUTH) as FaultId[];
const MINUTE = 60_000;

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear()); // left there, the customers of the tests before make every question slower
afterAll(() => db?.drop());

/** `everyBeat`: the loop as it was before it knew about visitors, to compare with. */
function demo({ everyBeat = false, sandboxTtlMs = 60 * MINUTE } = {}) {
  const clock = createManualClock();
  const at = () => clock.now().getTime();
  /** When each transaction, or statement outside one, was begun. */
  const transactions: number[] = [];
  const sql = new Proxy(db.sql, {
    get: (target, key) => key !== 'begin' ? Reflect.get(target, key) : (...args: [never]) => { transactions.push(at()); return target.begin(...args); },
    apply: (target, self, args) => { transactions.push(at()); return Reflect.apply(target as never, self, args); },
  });
  let w!: World;
  const app = buildServer({
    sql, clock, sessionSecret: 's', webDir: 'no-such-folder', sandboxTtlMs,
    createWorld: async (o) => (w = await createWorld({ ...o, seed: 7, live: false, company: true })), // one seed: two runs can be compared
  });
  const errors: unknown[] = [];
  const beats = createBeats(app.worlds, { visits: everyBeat ? undefined : { clock, of: app.visit }, onError: (e) => errors.push(e) });
  let beat = 0;
  /** Time passes, with the loop's two beats in it. Stops early once `until` holds, and resolves how long that took. */
  const pass = async (ms: number, until?: () => boolean | Promise<boolean>): Promise<number> => {
    const from = at();
    while (at() - from < ms && !(await until?.())) {
      clock.advance(250);
      if (++beat % 20 === 0) await beats.sweep();
      await beats.step();
    }
    expect(errors).toEqual([]);
    return at() - from;
  };
  /** A visitor who has gone live, and whose history has arrived. */
  const enter = async () => {
    const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { cookie }, payload });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
      return res.json();
    };
    for (const g of Object.keys(GATE_TITLES)) await call('POST', `/api/golive/${g}/check`, { signedOffBy: 'Ada Example' });
    await pass(MINUTE / 2);
    const customer = w.stripe.admin.snapshot().customers[0]!.id;
    const pay = async () => {
      await call('POST', '/api/lab/payments', { customerId: customer, amount: 4_900 });
      return w.stripe.admin.snapshot().paymentIntents.at(-1)!.id;
    };
    /** New customers with a payment each: the longest jobs there are, because a payment then has to find its contact first. */
    const payNew = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await call('POST', '/api/lab/customers', { name: `New Customer ${i}`, email: `new${i}@example.test` });
        await call('POST', '/api/lab/payments', { customerId: w.stripe.admin.snapshot().customers.at(-1)!.id, amount: 4_900 });
      }
    };
    return { call, pay, payNew, customer };
  };
  /** Every payment has its deal, linked to a contact, and no job is left. */
  const allArrived = async () => {
    const { deals, associations } = w.hubspot.admin.snapshot();
    const linked = new Set(deals.filter((l) => associations.some((a) => a.dealId === l.id)).map((l) => l.properties.stripe_payment_intent_id));
    if (!w.stripe.admin.snapshot().paymentIntents.every((p) => linked.has(p.id))) return false;
    return !(await db.admin`select 1 from jobs where tenant_id = ${w.tenantId} and state in ('ready', 'running') limit 1`).length;
  };
  const hasDeal = (payment: string) => () => w.hubspot.admin.snapshot().deals.some((d) => d.properties.stripe_payment_intent_id === payment);
  return { app, clock, at, transactions, pass, enter, hasDeal, allArrived, world: () => w };
}

/** The most transactions in any one minute. */
const busiestMinute = (times: number[]) => Math.max(0, ...times.map((from, i) => times.slice(i).filter((t) => t < from + MINUTE).length));

it.each([null, ...FAULTS])('a visitor who left with this fault on costs at most 30 transactions in any minute, once what can arrive has: %s', async (fault) => {
  const d = demo();
  const { call, pay, payNew } = await d.enter();
  if (fault) await call('POST', `/api/lab/faults/${fault}`);
  await payNew(3);
  for (let i = 0; i < 9; i++) await pay();
  await d.pass(MINUTE);
  // The one fault with work left by now that can arrive: every write fails once and then goes through. The next test has it.
  if (fault === 'timeout_after_success') await d.pass(10 * MINUTE, d.allArrived);
  const left = d.transactions.length;
  await d.pass(6 * MINUTE);
  expect(busiestMinute(d.transactions.slice(left))).toBeLessThanOrEqual(30);
}, 120_000);

type Visitor = Awaited<ReturnType<ReturnType<typeof demo>['enter']>>;
const waiting: [string, (v: Visitor, d: ReturnType<typeof demo>) => Promise<void>][] = [
  ['three new customers with a payment each, timeouts on', async ({ call, payNew }) => {
    await call('POST', '/api/lab/faults/timeout_after_success');
    await payNew(3);
  }],
  ['twelve payments, timeouts on', async ({ call, pay }) => {
    await call('POST', '/api/lab/faults/timeout_after_success');
    for (let i = 0; i < 12; i++) await pay();
  }],
  ['six payments that wait a minute for a field put back, duplicate webhooks on', async ({ call, pay }, d) => {
    await call('POST', '/api/lab/faults/schema_drift');
    for (let i = 0; i < 6; i++) await pay();
    await d.pass(3_000);
    await call('DELETE', '/api/lab/faults/schema_drift');
    await call('POST', '/api/lab/faults/duplicate_webhook');
  }],
];
it.each(waiting)('with nobody there, all of several waiting jobs arrive within a minute of when the loop that never rests has them there: %s', async (_, leave) => {
  const took = async (everyBeat: boolean) => {
    const d = demo({ everyBeat });
    await leave(await d.enter(), d);
    const ms = await d.pass(10 * MINUTE, d.allArrived);
    expect(await d.allArrived()).toBe(true);
    if (!everyBeat) {
      await d.pass(MINUTE / 2); // one more look, to see that there is nothing left
      const after = d.transactions.length;
      await d.pass(3 * MINUTE);
      expect(busiestMinute(d.transactions.slice(after))).toBeLessThanOrEqual(30);
    }
    return ms;
  };
  const rested = await took(false);
  expect(rested).toBeGreaterThan(MINUTE); // or nothing was waiting when the visitor counted as gone
  expect(rested - await took(true)).toBeLessThanOrEqual(MINUTE);
}, 120_000);

it('a server without visitors makes no transactions, before the first one and after the last one has expired', async () => {
  const d = demo({ sandboxTtlMs: 5 * MINUTE });
  await d.pass(5 * MINUTE);
  expect(d.transactions).toEqual([]);
  await d.enter();
  await d.pass(5 * MINUTE); // it expires in here, and its customer is deleted
  expect(d.app.worlds()).toEqual([]);
  await d.app.close();
  const gone = d.transactions.length;
  await d.pass(5 * MINUTE);
  expect(d.transactions.length).toBe(gone);
}, 60_000);

it('a job a stopped worker left behind, with nobody there, arrives within a minute of the end of its lease', async () => {
  const d = demo();
  const { call, pay } = await d.enter();
  await call('POST', '/api/lab/faults/worker_crash');
  const payment = await pay();
  await d.pass(MINUTE); // the lease
  expect(d.hasDeal(payment)()).toBe(false);
  expect(await d.pass(2 * MINUTE, d.hasDeal(payment))).toBeLessThanOrEqual(MINUTE);
}, 60_000);

it('with nobody there, a job arrives within a minute of being due, of its hold ending and of its provider being back', async () => {
  const d = demo();
  const { call, pay, customer } = await d.enter();
  const { tenantId } = d.world();
  await d.pass(5 * MINUTE);

  const synced = async () => (await db.admin<{ synced_at: Date }[]>`select synced_at from links where tenant_id = ${tenantId} and stripe_id = ${customer}`)[0]!.synced_at.getTime();
  const later = (ms: number) => new Date(d.at() + ms);
  for (let i = 0; i < 4; i++) {
    const due = later(3 * MINUTE + i * 9_000); // another place between two rounds each time
    await withTenant(db.sql, tenantId, (tx) => enqueue(tx, { tenantId, kind: 'customer', objectKey: customer, runAt: due }, d.clock.now()));
    await d.pass(5 * MINUTE);
    expect(await synced() - due.getTime()).toBeGreaterThanOrEqual(0);
    expect(await synced() - due.getTime()).toBeLessThanOrEqual(MINUTE);
  }

  const until = later(3 * MINUTE);
  await db.admin`update connections set not_before = ${until} where tenant_id = ${tenantId} and provider = 'hubspot'`;
  const held = d.world().stripe.admin.createSucceededPayment({ customer, amount: 100, currency: 'eur' }).id;
  await d.pass(3 * MINUTE);
  expect(d.hasDeal(held)()).toBe(false);
  expect(await d.pass(2 * MINUTE, d.hasDeal(held))).toBeLessThanOrEqual(MINUTE);

  await call('POST', '/api/lab/faults/provider_down');
  const payment = await pay();
  await d.pass(5 * MINUTE);
  d.world().faults.clear('provider_down');
  expect(await d.pass(2 * MINUTE, d.hasDeal(payment))).toBeLessThanOrEqual(MINUTE);

  // The sweep may only call it missed once it is 30 seconds old.
  d.world().faults.inject('dropped_webhook');
  const missed = d.world().stripe.admin.createSucceededPayment({ customer, amount: 100, currency: 'eur' }).id;
  expect(await d.pass(3 * MINUTE, d.hasDeal(missed))).toBeLessThanOrEqual(MINUTE + 30_000);
}, 120_000);

it('a visitor who comes back after ten minutes and takes a payment sees it arrive as fast as with the loop that never rests', async () => {
  const took = async (everyBeat: boolean) => {
    const d = demo({ everyBeat });
    const { pay } = await d.enter();
    await d.pass(everyBeat ? MINUTE : 10 * MINUTE); // for the loop that never rests one minute is as good as ten
    return d.pass(MINUTE, d.hasDeal(await pay()));
  };
  expect(await took(false)).toBe(await took(true));
}, 60_000);

it('what came due while the visitor was away goes out at the first beat after they come back', async () => {
  const d = demo();
  const { call, customer } = await d.enter();
  const { tenantId } = d.world();
  await d.pass(5 * MINUTE + 1_000);
  await withTenant(db.sql, tenantId, (tx) => enqueue(tx, { tenantId, kind: 'customer', objectKey: customer }, d.clock.now()));
  await call('GET', '/api/lab');
  await d.pass(250);
  const [left] = await db.admin`select count(*)::int as n from jobs where tenant_id = ${tenantId} and state = 'ready'`;
  expect(left!.n).toBe(0);
}, 60_000);

it('a page that only looks costs a read when something happened, not one for every look', async () => {
  const d = demo();
  const { call, pay, customer } = await d.enter();
  await d.pass(MINUTE);
  await call('GET', '/api/lab');
  const before = d.transactions.length;
  const first = await call('GET', '/api/lab');
  expect(await call('GET', '/api/lab')).toEqual(first);
  expect(d.transactions.length).toBe(before);
  // Every change shows at the next look: one made here, one made on another page, and what the loop did about it.
  await call('PATCH', `/api/lab/customers/${customer}`, { name: 'Renamed Customer' });
  expect((await call('GET', '/api/lab')).stripe.customers[0]).toMatchObject({ name: 'Renamed Customer', sync: 'pending' });
  await d.pass(1_000);
  expect((await call('GET', '/api/lab')).stripe.customers[0]).toMatchObject({ name: 'Renamed Customer', sync: 'in_sync' });
  await call('POST', '/api/connections/hubspot/reconnect');
  expect((await call('GET', '/api/lab')).feed[0].text).toContain('HubSpot reconnected');
  const payment = await pay();
  expect(await d.pass(MINUTE, d.hasDeal(payment))).toBeLessThanOrEqual(1_000);
  expect((await call('GET', '/api/lab')).stripe.payments.at(-1)).toMatchObject({ id: payment, sync: 'in_sync' });
}, 60_000);

/** When each fault was noticed and over, in ms after it was switched on, with the loop that never rested (`everyBeat`). */
const BEFORE: Record<FaultId, [noticed: number, resolved?: number]> = {
  duplicate_webhook: [250], out_of_order: [250], dropped_webhook: [30_000, 35_000], bad_signature: [30_000, 120_000],
  auth_expired: [5_000, 95_000], rate_limit: [5_000, 95_000], provider_down: [5_000, 95_000],
  timeout_after_success: [5_000, 40_000], schema_drift: [5_000, 125_000], worker_crash: [65_000, 70_000],
};
it.each(FAULTS)('watched on the page, %s is noticed and recovered from when it was before', async (fault) => {
  const d = demo();
  const { call, pay } = await d.enter();
  await d.pass(2 * MINUTE); // away, so that the fault meets a loop at rest
  const from = d.at();
  await call('POST', `/api/lab/faults/${fault}`);
  await call('POST', '/api/lab/customers', { name: 'Dara Whitlock', email: 'dara.whitlock@example.test' });
  const payment = await pay();
  const watch = async (ms: number) => { for (let t = 0; t < ms; t += 2_000) { await d.pass(2_000); await call('GET', '/api/lab'); } };
  await watch(90_000);
  await call('DELETE', `/api/lab/faults/${fault}`);
  await watch(MINUTE);

  const { feed, stripe } = await call('GET', '/api/lab') as { feed: { at: string; text: string }[]; stripe: Record<string, { sync: string }[]> };
  const said = (start: string) => feed.filter((l) => l.text.startsWith(start)).map((l) => Date.parse(l.at) - from);
  const [noticed, resolved] = BEFORE[fault];
  expect(said('Slipway noticed: ')).toEqual([noticed]);
  // A job that waits a minute for a removed field is found by the tick after that minute, five seconds later at most.
  expect(said('Resolved: ')).toEqual(resolved === undefined ? [] : [fault === 'schema_drift' ? resolved + 5_000 : resolved]);
  expect(d.hasDeal(payment)()).toBe(true);
  expect(Object.values(stripe).flat().filter((r) => r.sync !== 'in_sync')).toEqual([]);
}, 60_000);
