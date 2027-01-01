// When an incident closes: once its own cause is over, also while a change still waits for something else. Played with the demo's
// own loop for a visitor who left, which is the slowest rhythm there is.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { FaultId, StripeTrouble, World } from '../../src/core/types.ts';
import { createBeats } from '../../src/demo/loop.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const MINUTE = 60_000;
const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const CAUSE: Record<StripeTrouble, string> = {
  key_refused: 'AUTH_EXPIRED', server_errors: 'PROVIDER_OUTAGE', timeouts: 'PROVIDER_OUTAGE', rate_limit: 'RATE_LIMITED',
};
const EACH = Object.keys(CAUSE) as StripeTrouble[];

async function demo({ live = true } = {}) {
  const clock = createManualClock();
  const w: World = await createWorld({ sql: db.sql, clock, seed: 70, live });
  const errors: unknown[] = [];
  const beats = createBeats(() => [w], { visits: { clock, of: () => ({ seenAt: 0, changedAt: 0 }) }, onError: (e) => errors.push(e) });
  let beat = 0;
  /** Time passes, at most this long, until it is so. Resolves how long it took. */
  const pass = async (ms: number, until?: () => Promise<boolean>): Promise<number> => {
    const from = clock.now().getTime();
    const past = () => clock.now().getTime() - from;
    while (past() < ms && !(await until?.())) {
      clock.advance(250);
      if (++beat % 20 === 0) await beats.sweep();
      await beats.step();
    }
    expect(errors).toEqual([]);
    return past();
  };
  let n = 0;
  const add = () => w.stripe.admin.createCustomer({ email: `person${++n}@example.test`, name: `Person Number${n}` }).id;
  const state = async (cause: string, provider: string | null) => (await db.admin<{ state: string }[]>`
    select state from incidents where cause = ${cause} and provider is not distinct from ${provider} order by detected_at desc limit 1`)[0]?.state;
  const is = (cause: string, provider: string | null, want: string) => async () => (await state(cause, provider)) === want;
  const waiting = async () => (await db.admin<{ key: string }[]>`
    select object_key as key from jobs where state = 'ready' and kind <> 'probe' order by key`).map((j) => j.key);
  const answerAgain = async (how: StripeTrouble) => {
    w.faults.breakStripe(null);
    if (how === 'key_refused') await w.engine.reconnect(w.tenantId, 'stripe', { token: w.stripe.admin.apiKey() });
  };
  return { clock, w, pass, add, state, is, waiting, answerAgain };
}

it.each(EACH)('Stripe, before go-live (%s): the incident closes within two minutes although a change waits for go-live, and that one arrives after it', async (how) => {
  const d = await demo({ live: false });
  const c = d.add();
  await d.pass(MINUTE);
  d.w.faults.breakStripe(how);
  await d.pass(3 * MINUTE, d.is(CAUSE[how], 'stripe', 'open'));
  expect(await d.waiting()).toEqual([c]);
  await d.answerAgain(how);
  expect(await d.pass(3 * MINUTE, d.is(CAUSE[how], 'stripe', 'resolved'))).toBeLessThanOrEqual(2 * MINUTE);
  expect(await d.waiting()).toEqual([c]);
  await db.admin`update tenants set live_at = ${d.clock.now()}`;
  await d.pass(2 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
}, 60_000);

it.each(EACH)("Stripe (%s), while a change waits for HubSpot's login: Stripe's incident closes within two minutes, HubSpot's stays open", async (how) => {
  const d = await demo();
  d.w.faults.inject('auth_expired');
  const c = d.add();
  await d.pass(2 * MINUTE, d.is('AUTH_EXPIRED', 'hubspot', 'open'));
  d.w.faults.breakStripe(how);
  await d.pass(3 * MINUTE, d.is(CAUSE[how], 'stripe', 'open'));
  await d.answerAgain(how);
  expect(await d.pass(3 * MINUTE, d.is(CAUSE[how], 'stripe', 'resolved'))).toBeLessThanOrEqual(2 * MINUTE);
  await d.pass(2 * MINUTE);
  expect(await d.state('AUTH_EXPIRED', 'hubspot')).toBe('open');
  expect(await d.waiting()).toEqual([c]);
  await d.w.cure('auth_expired');
  await d.pass(2 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await db.admin`select cause from incidents where state <> 'resolved'`).toHaveLength(0);
}, 60_000);

it.each([
  ['auth_expired', 'AUTH_EXPIRED'], ['provider_down', 'PROVIDER_OUTAGE'], ['rate_limit', 'RATE_LIMITED'], ['timeout_after_success', 'AMBIGUOUS_TIMEOUT'],
] as [FaultId, string][])("HubSpot (%s), while the first change ever waits for Stripe's key: HubSpot's incident closes within two minutes, Stripe's stays open", async (fault, cause) => {
  const d = await demo();
  d.w.faults.inject(fault);
  const c = d.add();
  const failed = async () => (await db.admin`select 1 from attempts where provider = 'hubspot' and error_class is not null`).length > 0;
  await d.pass(MINUTE, fault === 'timeout_after_success' ? failed : d.is(cause, 'hubspot', 'open'));
  d.w.faults.breakStripe('key_refused');
  await d.pass(3 * MINUTE, d.is('AUTH_EXPIRED', 'stripe', 'open'));
  await d.pass(3 * MINUTE, d.is(cause, 'hubspot', 'open'));
  await d.w.cure(fault);
  expect(await d.pass(3 * MINUTE, d.is(cause, 'hubspot', 'resolved'))).toBeLessThanOrEqual(2 * MINUTE);
  await d.pass(MINUTE);
  expect(await d.state('AUTH_EXPIRED', 'stripe')).toBe('open');
  expect(await d.waiting()).toEqual([c]);
  await d.answerAgain('key_refused');
  await d.pass(3 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(await db.admin`select cause from incidents where state <> 'resolved'`).toHaveLength(0);
}, 60_000);

it('an incident about HubSpot stays open until the last change that was held for it has gone in, not only the first', async () => {
  const d = await demo();
  d.w.faults.inject('rate_limit');
  const ids = [d.add(), d.add(), d.add()].toSorted();
  while (await d.w.step());
  await d.w.engine.tick();
  await d.w.cure('rate_limit');
  d.clock.advance(11_000);
  for (let left = 3; left > 0; left--) {
    expect(await d.waiting()).toHaveLength(left);
    await d.w.engine.tick();
    expect(await d.state('RATE_LIMITED', 'hubspot')).toBe('open');
    await d.w.engine.runOnce('w');
  }
  await d.w.engine.tick();
  expect(await db.admin`select state, affected from incidents`).toMatchObject([{ state: 'resolved', affected: ids }]);
}, 60_000);

it("HubSpot's login renewed while a payment then waits for a removed field: the login's incident closes, the field's stays open", async () => {
  const d = await demo();
  const c = d.add();
  await d.pass(MINUTE);
  d.w.faults.inject('auth_expired');
  d.w.faults.inject('schema_drift');
  const paid = d.w.stripe.admin.createSucceededPayment({ customer: c, amount: 4_900, currency: 'eur', description: 'Order 1' }).id;
  await d.pass(2 * MINUTE, d.is('AUTH_EXPIRED', 'hubspot', 'open'));
  await d.w.cure('auth_expired');
  expect(await d.pass(3 * MINUTE, d.is('AUTH_EXPIRED', 'hubspot', 'resolved'))).toBeLessThanOrEqual(2 * MINUTE);
  expect(await d.state('SCHEMA_DRIFT', 'hubspot')).toBe('open');
  expect(await d.waiting()).toEqual([paid]);
}, 60_000);

it("a signing secret put right while a change waits for Stripe's key: the incident stays open until Stripe has answered for it", async () => {
  const d = await demo();
  d.w.faults.inject('bad_signature');
  d.add();
  await d.w.step(); // the webhook comes in and is turned away
  await d.pass(2 * MINUTE, d.is('SIGNATURE_MISMATCH', 'stripe', 'open'));
  await d.w.cure('bad_signature');
  d.w.faults.breakStripe('key_refused');
  const c = d.add();
  await d.pass(4 * MINUTE);
  expect(await d.waiting()).toEqual([c]);
  expect(await d.state('SIGNATURE_MISMATCH', 'stripe')).toBe('open');
  await d.answerAgain('key_refused');
  expect(await d.pass(3 * MINUTE, d.is('SIGNATURE_MISMATCH', 'stripe', 'resolved'))).toBeLessThanOrEqual(2 * MINUTE);
}, 60_000);

it('a refusal ends the count of sweeps without an answer: after a new key it takes three in a row again to name an outage', async () => {
  const d = await demo();
  const sweep = async () => { await d.w.engine.sweep(d.w.tenantId); await d.w.engine.tick(); d.clock.advance(1_000); };
  d.w.faults.breakStripe('server_errors');
  await sweep();
  await sweep();
  d.w.faults.breakStripe('key_refused');
  await sweep();
  expect(await d.state('AUTH_EXPIRED', 'stripe')).toBe('open');
  await d.answerAgain('key_refused');
  d.w.faults.breakStripe('server_errors');
  await sweep();
  await sweep();
  expect(await d.state('PROVIDER_OUTAGE', 'stripe')).toBeUndefined();
  await sweep();
  expect(await d.state('PROVIDER_OUTAGE', 'stripe')).toBe('open');
}, 60_000);

it.each(['job', 'test call'])('the count ends too when a %s is the one that is refused', async (who) => {
  const d = await demo();
  const fail = async (times: number) => { for (let i = 0; i < times; i++) await d.w.engine.sweep(d.w.tenantId); };
  d.w.faults.breakStripe('server_errors');
  if (who === 'test call') {
    d.add();
    await d.pass(MINUTE, async () => (await db.admin`select 1 from connections where status = 'paused_outage'`).length > 0);
    d.clock.advance(15_000);
  } else await fail(2);
  d.w.faults.breakStripe('key_refused');
  if (who === 'job') d.add();
  await d.w.step();
  expect(await db.admin`select 1 from connections where provider = 'stripe' and status = 'paused_auth'`).toHaveLength(1);
  await d.w.engine.tick();
  await d.answerAgain('key_refused');
  d.w.faults.breakStripe('server_errors');
  await fail(1);
  await d.w.engine.tick();
  expect(await db.admin`select 1 from incidents where cause = 'PROVIDER_OUTAGE' and state <> 'resolved'`).toHaveLength(0);
}, 60_000);

it('a worker that stops during a test call names no record, and one that stops during a payment names that payment', async () => {
  const d = await demo();
  const c = d.add();
  await d.pass(MINUTE);
  d.w.faults.inject('provider_down');
  const held = d.w.stripe.admin.createSucceededPayment({ customer: c, amount: 4_900, currency: 'eur' }).id;
  await d.pass(5 * MINUTE, async () => (await db.admin`select 1 from connections where status = 'paused_outage'`).length > 0);
  d.w.faults.inject('worker_crash'); // only the test call runs
  await d.pass(3 * MINUTE, d.is('WORKER_CRASH', null, 'open'));
  const crash = async () => (await db.admin<{ id: string; affected: string[] }[]>`select id, affected from incidents where cause = 'WORKER_CRASH' order by detected_at desc`)[0]!;
  expect((await crash()).affected).toEqual([]);
  const jobs = await db.admin`select id, state from jobs order by seq`;
  expect(await d.w.engine.replay(d.w.tenantId, (await crash()).id)).toBe(0);
  expect([...await db.admin`select id, state from jobs order by seq`]).toEqual([...jobs]);
  await d.w.cure('provider_down');
  await d.pass(3 * MINUTE);
  expect(await d.state('WORKER_CRASH', null)).toBe('resolved');

  d.w.faults.inject('worker_crash');
  const paid = d.w.stripe.admin.createSucceededPayment({ customer: c, amount: 5_900, currency: 'eur' }).id;
  await d.pass(3 * MINUTE, d.is('WORKER_CRASH', null, 'open'));
  expect((await crash()).affected).toEqual([paid]);
  await d.pass(2 * MINUTE);
  expect(checkWorld(d.w)).toEqual(CLEAN);
  expect(held).not.toBe(paid);
}, 60_000);
