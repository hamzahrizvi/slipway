// The history import: every customer and payment from before the connection reaches HubSpot, whatever stops it on the way.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { TransportError } from '../../src/core/types.ts';
import type { GateId, World } from '../../src/core/types.ts';
import { migrate } from '../../src/db/migrate.ts';
import { withTenant } from '../../src/db/pool.ts';
import type { Sql, Tx } from '../../src/db/pool.ts';
import { seeded } from '../../src/faults/layer.ts';
import { createHistoryImport } from '../../src/history/import.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld, stopAnywhere } from '../../src/lab/world.ts';
import type { EngineDeps } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const DAY = 86_400_000;
const GATES: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];

/** A customer that went through its whole checklist, with records from the 60 days before it connected. */
async function connected(seed: number, customers: number, payments: number, live = true): Promise<{ w: World; clock: ManualClock }> {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed, live: false, stopHere: stopAnywhere(seed) });
  const { stripe: { admin: s }, hubspot: { admin: h } } = w;
  clock.advance(-60 * DAY);
  const ids: string[] = [];
  for (let i = 0; i < customers; i++) {
    clock.advance(20_000);
    // Every 9th has the email of an earlier one, at times in other letters, and every 20th has none.
    const of = i % 9 === 8 ? i - 1 - (i % 5) : i;
    const email = i % 20 === 19 ? null : `person${of}@example.test`;
    if (i % 7 === 0) h.createContact({ email: `person${i}@example.test`, firstname: 'Typed by hand' });
    ids.push(s.createCustomer({ name: `Person Number${i}`, email: i % 2 ? email : email && email.toUpperCase(), phone: `555-${i}` }).id);
  }
  for (let i = 0; i < payments; i++) {
    clock.advance(20_000);
    const p = s.createSucceededPayment({ customer: i % 25 === 24 ? null : ids[(i * 7) % customers]!, amount: 1_000 + i, currency: 'eur', description: `Order ${i}` });
    if (i % 6 === 0) s.refund(p.id, i % 12 ? undefined : 300);
  }
  s.deleteCustomer(ids[7]!); // it has a payment
  clock.advance(60 * DAY - (customers + payments) * 20_000);
  for (const d of s.dueDeliveries()) s.reportDelivery(d.deliveryId, 200); // that was before Stripe knew our address
  if (live) for (const g of GATES) expect((await w.golive.check(w.tenantId, g, 'A Tester')).find((x) => x.id === g)!.status).toBe('passed');
  return { w, clock };
}

const depsOf = (w: World, clock: ManualClock, seed: number): EngineDeps => ({
  sql: db.sql, clock, secretsKey: Buffer.alloc(32, seed & 0xff),
  transportFor: (_, provider) => w.faults.outbound(provider, (req, o) => w[provider].handle(req, o)),
});
interface Progress { state: string; customers_done: number; payments_done: number }
const progress = async (tenant: string) => (await withTenant(db.sql, tenant, (tx) => tx<Progress[]>`select state, customers_done, payments_done from imports`))[0];
const waiting = async () => (await db.admin`select object_key from jobs where state = 'ready'`).map((r) => r.object_key as string);
const incidents = async () => (await db.admin`select cause, state from incidents order by detected_at, cause`).map((r) => [r.cause, r.state]);
/** What HubSpot holds, without its own ids and times. */
function held(w: World) {
  const { contacts, deals, associations } = w.hubspot.admin.snapshot();
  const contact = new Map(contacts.map((c) => [c.id, c.properties]));
  return {
    contacts: contacts.map((c) => JSON.stringify(Object.entries(c.properties).sort())).sort(),
    deals: deals.map((d) => JSON.stringify([Object.entries(d.properties).sort(),
      associations.filter((a) => a.dealId === d.id).map((a) => contact.get(a.contactId)!.stripe_customer_id)])).sort(),
  };
}

/** A worker's day: webhooks and jobs first, the import when they have nothing to do, a sweep and a tick every five seconds. */
async function work(w: World, clock: ManualClock, step: () => Promise<boolean>): Promise<void> {
  for (let second = 1; second < 100_000; second++) {
    while ((await w.step()) || (await step()));
    clock.advance(1_000);
    if (second % 5) continue;
    await w.engine.sweep(w.tenantId);
    await w.engine.tick();
    if ((await progress(w.tenantId))!.state === 'finished') return;
  }
  throw new Error('the import did not finish');
}

// The full size takes minutes, so it has a command of its own: npm run test:import.
const FULL = process.env.MODE === 'full';
const [CUSTOMERS, PAYMENTS] = FULL ? [2_000, 1_500] : [200, 150];
it(`${CUSTOMERS} customers and ${PAYMENTS} payments are brought in once, in small pages and without an incident`, async () => {
  const { w, clock } = await connected(61, CUSTOMERS, PAYMENTS);
  const linked = new Set((await db.admin`select stripe_id from links`).map((r) => r.stripe_id));
  expect(linked.size).toBeGreaterThanOrEqual(20); // the test run's
  const old = new Set(w.stripe.admin.snapshot().customers.map((c) => c.id));

  const history = createHistoryImport(depsOf(w, clock, 61));
  expect(await history.start(w.tenantId)).toBe(true);
  expect(await progress(w.tenantId)).toEqual({ state: 'running', customers_done: 0, payments_done: 0 });

  let most = 0;
  const took: number[] = []; // ms for each record, in order
  let from = performance.now();
  let done = 0;
  let taken: string | null = null;
  let early = 0; // payments taken while the import was still at the customers: it finds them in Stripe's list later on
  await work(w, clock, async () => {
    const queued = await history.step(w.tenantId);
    if (!queued) return false;
    const page = await waiting();
    most = Math.max(most, page.length);
    const now = (await progress(w.tenantId))!;
    expect(now.state === 'running' || !page.length).toBe(true);
    const n = now.customers_done + now.payments_done;
    const each = (performance.now() - from) / (n - done);
    for (; done < n; done++) took.push(each);
    // A payment taken while a page waits. The step before this one ran with it in Stripe, so it has to be in HubSpot by now.
    if (taken) expect(w.hubspot.admin.snapshot().deals.some((d) => d.properties.stripe_payment_intent_id === taken)).toBe(true);
    taken = null;
    if (page.length && n % (FULL ? 400 : 40) < 3) {
      const [customer] = [...old].slice(n % 50 + 100);
      taken = w.stripe.admin.createSucceededPayment({ customer: customer!, amount: 4_900, currency: 'eur' }).id;
      if (now.payments_done === 0) early++;
    }
    from = performance.now();
    return true;
  });
  await w.settle();

  expect(checkWorld(w)).toEqual(CLEAN);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(100);
  expect(await incidents()).toEqual([]);
  expect(await db.admin`select 1 from attempts where error_class = 'rate_limit'`).toHaveLength(0);
  expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
  expect(early).toBeGreaterThan(2);
  expect(await progress(w.tenantId)).toEqual({ state: 'finished', customers_done: CUSTOMERS - 1, payments_done: PAYMENTS + early }); // one was deleted in Stripe

  if (!FULL) return; // the speed says nothing on so few
  const middle = (ms: number[]) => ms.toSorted((a, b) => a - b)[ms.length >> 1]!;
  const mean = (ms: number[]) => ms.reduce((a, b) => a + b, 0) / ms.length;
  const [first, last] = [took.slice(0, 350), took.slice(-350)];
  console.log(`ms a record, first and last tenth: middle ${middle(first).toFixed(1)} and ${middle(last).toFixed(1)}, mean ${mean(first).toFixed(1)} and ${mean(last).toFixed(1)}`);
  expect(middle(last)).toBeLessThanOrEqual(2 * middle(first)); // the middle one: a pause of a busy PC is not ours
}, 900_000);

/** The import's own process dying: at the point `at` says, before a call to Stripe or a transaction, and in all it does after that. */
const doomed = (deps: EngineDeps, at: () => boolean): EngineDeps => {
  let dead = false;
  const point = () => { if ((dead ||= at())) throw new Error('the import stopped'); };
  return {
    ...deps,
    sql: { begin: (fn: (tx: Tx) => Promise<unknown>) => { point(); return db.sql.begin(fn); } } as unknown as Sql,
    transportFor: (t, p) => async (req, o) => { point(); return deps.transportFor(t, p)(req, o); },
  };
};

it('stopped at 20 random moments and started again, it goes on from its last saved page and ends the same', async () => {
  const play = async (stops: number) => {
    const { w, clock } = await connected(62, 60, 80);
    const deps = depsOf(w, clock, 62);
    const rand = seeded(62);
    const kinds: Record<string, number> = {};
    let history = createHistoryImport(deps);
    await history.start(w.tenantId);
    const listed: string[] = []; // where each list call of the import began
    const handle = w.stripe.handle;
    w.stripe.handle = async (req, o) => {
      const url = new URL(req.url);
      if (/\/(customers|payment_intents)$/.test(url.pathname) && !url.searchParams.has('email')) listed.push(url.searchParams.get('starting_after') ?? '');
      return handle(req, o);
    };
    const place = async () => (await db.admin`select phase, page, customers_done, payments_done from imports`)[0]!;
    let drawn = ''; // lots are drawn once for each place it comes to, or most stops fall on one page that waits
    const phases = new Set<string>();
    let left = stops;
    await work(w, clock, async () => {
      const here = await place();
      const fresh = drawn !== (drawn = JSON.stringify(here));
      if (left && fresh && rand() < 0.5) {
        left--;
        phases.add(here.phase);
        const kind = ['asked to stop', 'the import dies', 'the worker dies'][Math.floor(rand() * 3)]!;
        kinds[kind] = (kinds[kind] ?? 0) + 1;
        if (kind === 'asked to stop') {
          await history.stop(w.tenantId);
          const at = await place();
          for (let i = 0; i < 20; i++) { // what waits in the queue still goes in, and nothing is added
            while (await w.step());
            expect(await history.step(w.tenantId)).toBe(false);
            clock.advance(1_000);
          }
          expect(await waiting()).toEqual([]);
          expect(await place()).toEqual(at);
          expect((await progress(w.tenantId))!.state).toBe('stopped');
        } else if (kind === 'the import dies') {
          let points = Math.floor(rand() * 5);
          const dying = createHistoryImport(doomed(deps, () => points-- === 0));
          for (let i = 0; i < 100; i++) {
            const before = await place();
            const died = await dying.step(w.tenantId).then(() => false, (e: Error) => e.message === 'the import stopped' || Promise.reject(e));
            if (died) { expect(await place()).toEqual(before); break; }
            while (await w.step());
            clock.advance(1_000);
          }
        } else w.faults.inject('worker_crash');
        history = createHistoryImport(deps); // a new process, which knows nothing but the database
        await history.start(w.tenantId);
      }
      return history.step(w.tenantId);
    });
    await w.settle();
    expect(left).toBe(0);
    if (stops) expect([...phases]).toEqual(['customers', 'payments']);
    expect(checkWorld(w)).toEqual(CLEAN);
    expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
    expect((await incidents()).filter(([cause]) => cause !== 'WORKER_CRASH')).toEqual([]);
    expect(listed.filter((at) => at === '').length).toBeLessThan(8); // it never went back to the top
    const end = { ...held(w), progress: await progress(w.tenantId) };
    await db.clear();
    return { end, kinds };
  };
  const plain = await play(0);
  expect(plain.end.progress).toEqual({ state: 'finished', customers_done: 59, payments_done: 80 });
  const stopped = await play(20);
  expect(Object.keys(stopped.kinds)).toHaveLength(3);
  expect(stopped.end).toEqual(plain.end);
}, 600_000);

it('a payment that comes in while the import reads its next page goes first', async () => {
  const { w, clock } = await connected(63, 30, 10);
  const history = createHistoryImport(depsOf(w, clock, 63));
  await history.start(w.tenantId);
  const handle = w.stripe.handle;
  w.stripe.handle = async (req, o) => {
    const res = await handle(req, o);
    w.stripe.handle = handle;
    w.stripe.admin.createSucceededPayment({ customer: null, amount: 900, currency: 'eur' });
    for (const d of w.stripe.admin.dueDeliveries()) w.stripe.admin.reportDelivery(d.deliveryId, (await w.engine.receiveWebhook(w.tenantId, 'stripe', d.request)).status);
    return res;
  };
  clock.advance(10_000);
  expect(await history.step(w.tenantId)).toBe(false);
  expect((await waiting()).map((id) => id.slice(0, 3))).toEqual(['pi_']);
  while (await w.step());
  expect(await history.step(w.tenantId)).toBe(true);
  expect((await waiting()).every((id) => id.startsWith('cus_'))).toBe(true);
}, 60_000);

it("of two customers with one email the newest one's details stand, also when the worker stops on that one", async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 70 });
  clock.advance(-DAY);
  w.stripe.admin.createCustomer({ name: 'Old Name', email: 'pat@example.test' });
  const { id } = w.stripe.admin.createCustomer({ name: 'New Name', email: 'Pat@example.test' });
  clock.advance(DAY);
  for (const d of w.stripe.admin.dueDeliveries()) w.stripe.admin.reportDelivery(d.deliveryId, 200);
  const history = createHistoryImport(depsOf(w, clock, 70));
  await history.start(w.tenantId);
  w.faults.inject('worker_crash');
  await work(w, clock, () => history.step(w.tenantId));
  expect(w.hubspot.admin.snapshot().contacts.map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, firstname: 'New' }]);
  expect(await progress(w.tenantId)).toMatchObject({ customers_done: 2 });
}, 60_000);

it('a payment that a broken test run left without its contact is finished', async () => {
  const { w, clock } = await connected(69, 12, 10, false);
  const check = async (g: GateId) => (await w.golive.check(w.tenantId, g, 'A Tester')).find((x) => x.id === g)!.status;
  for (const g of GATES.slice(0, 5)) expect(await check(g)).toBe('passed');
  const handle = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => (req.method === 'PUT' ? { status: 500, headers: {}, body: '{}' } : handle(req, o));
  expect(await check('test_run')).toBe('failed');
  w.hubspot.handle = handle;
  // By the next dry run newer payments have taken its place on the list that the test run follows.
  for (let i = 0; i < 12; i++) w.stripe.admin.createSucceededPayment({ customer: null, amount: 900, currency: 'eur' });
  for (const g of GATES.slice(4, 7)) expect(await check(g)).toBe('passed');
  clock.advance(1_000);
  expect(await check('live')).toBe('passed');
  await w.settle();
  expect(checkWorld(w).mismatched).toHaveLength(1);

  const history = createHistoryImport(depsOf(w, clock, 69));
  await history.start(w.tenantId);
  await work(w, clock, () => history.step(w.tenantId));
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('a customer deleted in Stripe while it marks the place does not stop the import', async () => {
  const { w, clock } = await connected(64, 60, 10);
  const history = createHistoryImport(depsOf(w, clock, 64));
  await history.start(w.tenantId);
  let gone = 0;
  await work(w, clock, async () => {
    const did = await history.step(w.tenantId);
    const [at] = await db.admin<{ phase: string; page: string[] }[]>`select phase, page from imports`;
    // Once the last of a page, and once the whole page, so that it has to begin at the top.
    if (did && at!.phase === 'customers' && at!.page.length > 1 && gone < 2) {
      while (await w.step());
      for (const id of gone++ ? at!.page : at!.page.slice(-1)) w.stripe.admin.deleteCustomer(id);
    }
    return did;
  });
  await w.settle();
  expect(gone).toBe(2);
  expect(checkWorld(w)).toEqual(CLEAN);
  const alive = w.stripe.admin.snapshot().customers.filter((c) => !c.deleted).length;
  expect((await progress(w.tenantId))!.customers_done).toBeGreaterThanOrEqual(alive);
  expect((await progress(w.tenantId))!.customers_done).toBeLessThanOrEqual(alive + 1);
  expect(await incidents()).toEqual([]);
}, 60_000);

it('Stripe that does not let it list the records raises an incident that stays open, and it goes on by itself afterwards', async () => {
  const { w, clock } = await connected(65, 40, 10);
  const history = createHistoryImport(depsOf(w, clock, 65));
  await history.start(w.tenantId);
  const handle = w.stripe.handle;
  const answers = [
    () => { throw new TransportError('connection'); },
    () => ({ status: 401, headers: {}, body: '{"error":{}}' }),
  ];
  for (const [i, answer] of answers.entries()) {
    let calls = 0;
    w.stripe.handle = async () => { calls++; return answer(); };
    clock.advance(10_000);
    expect(await history.step(w.tenantId)).toBe(false);
    for (let second = 0; second < 60; second++) {
      while ((await w.step()) || (await history.step(w.tenantId)));
      clock.advance(1_000);
      if (second % 5 === 4) await w.engine.tick();
    }
    expect(calls).toBeLessThan(10); // it does not hammer
    expect(await incidents()).toEqual([[['PROVIDER_OUTAGE', 'open']], [['PROVIDER_OUTAGE', 'resolved'], ['AUTH_EXPIRED', 'open']]][i]);
    w.stripe.handle = handle;
    if (i) await w.engine.reconnect(w.tenantId, 'stripe', { token: w.stripe.admin.apiKey() });
    clock.advance(20_000);
    while (await w.step());
    await w.engine.tick();
    // Only a call that got through closes the incident of a refused key: the import's next page is one.
    if (i) expect((await incidents())[1]).toEqual(['AUTH_EXPIRED', 'open']);
    expect(await history.step(w.tenantId)).toBe(true);
    while (await w.step());
    await w.engine.tick();
    expect((await incidents())[i]![1]).toBe('resolved');
  }
  await work(w, clock, () => history.step(w.tenantId));
  await w.settle();
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('a new key saved while the import lists with the old one works at once', async () => {
  const { w, clock } = await connected(71, 12, 3);
  const history = createHistoryImport(depsOf(w, clock, 71));
  await history.start(w.tenantId);
  await w.engine.reconnect(w.tenantId, 'stripe', { token: 'sk_test_old' });
  clock.advance(10_000);
  const handle = w.stripe.handle;
  w.stripe.handle = async (req, o) => {
    w.stripe.handle = handle;
    await w.engine.reconnect(w.tenantId, 'stripe', { token: w.stripe.admin.apiKey() });
    return handle(req, o);
  };
  expect(await history.step(w.tenantId)).toBe(false);
  expect((await db.admin`select status from connections where provider = 'stripe'`)[0]!.status).toBe('active');
  await work(w, clock, () => history.step(w.tenantId));
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('nothing starts before go-live, and only the customer itself reads how far its import is', async () => {
  const early = await connected(66, 12, 3, false);
  const waits = createHistoryImport(depsOf(early.w, early.clock, 66));
  expect(await waits.start(early.w.tenantId)).toBe(false);
  expect(await waits.step(early.w.tenantId)).toBe(false);
  expect(await progress(early.w.tenantId)).toBeUndefined();

  const { w, clock } = await connected(67, 12, 3);
  const history = createHistoryImport(depsOf(w, clock, 67));
  await history.start(w.tenantId);
  expect(await progress(w.tenantId)).toMatchObject({ state: 'running' });
  await history.stop(w.tenantId);
  expect(await progress(w.tenantId)).toMatchObject({ state: 'stopped' });
  expect(await history.start(w.tenantId)).toBe(true);
  await work(w, clock, () => history.step(w.tenantId));
  expect(await progress(w.tenantId)).toEqual({ state: 'finished', customers_done: 11, payments_done: 3 });
  expect(await history.start(w.tenantId)).toBe(false); // done is done
  expect(await progress(early.w.tenantId)).toBeUndefined();
}, 60_000);

it('a database from before the import gets its table at the next start and keeps its rows', async () => {
  const { w, clock } = await connected(68, 12, 3);
  await db.admin`drop table imports`;
  await db.admin`drop index links_by_email_holder`;
  await db.admin`delete from schema_migrations where name = '012_history_import.sql'`;
  const links = () => db.admin`select * from links order by id`;
  const before = [...(await links())];
  expect(await migrate(db.admin)).toEqual(['012_history_import.sql']);
  expect([...(await links())]).toEqual(before);
  const history = createHistoryImport(depsOf(w, clock, 68));
  await history.start(w.tenantId);
  await work(w, clock, () => history.step(w.tenantId));
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);
