// A worker can stop between any two of the things a job does. Whatever it had done by then stays done, the next worker
// runs the job again, and it ends as if nothing had happened.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const count = async (table: string) => Number((await db.admin.unsafe(`select count(*) as n from ${table}`))[0]!.n);
const running = async () => (await db.admin`select object_key from jobs where state = 'running'`).map((r) => r.object_key);

it('a worker stops right after HubSpot stored a record, before Slipway noted it, and the record is not made twice', async () => {
  const w = await createWorld({
    sql: db.sql, clock: createManualClock(), seed: 21,
    stopHere: () => w.hubspot.admin.snapshot().contacts.length > 0,
  });
  const { id } = w.stripe.admin.createCustomer({ name: 'Marit Okonjo', email: 'marit@example.test' });
  w.faults.inject('worker_crash');
  while (w.faults.truth()[0]!.endedAt === null) expect(await w.step()).toBe(true);

  expect(w.hubspot.admin.snapshot().contacts.map((c) => c.properties.stripe_customer_id)).toEqual([id]);
  expect(await count('links')).toBe(0);
  expect(await db.admin`select 1 from attempts where route like '%upsert' and job_id is not null`).toHaveLength(0);
  expect(await running()).toEqual([id]); // it died with its job in hand

  await w.settle();
  expect(w.hubspot.admin.snapshot().contacts).toHaveLength(1);
  expect(await count('links')).toBe(1);
  expect(checkWorld(w)).toEqual(CLEAN);
  expect((await db.admin`select cause, state from incidents`).map((r) => [r.cause, r.state])).toEqual([['WORKER_CRASH', 'resolved']]);
}, 60_000);

it('a customer and its payment come through a stop at every single point of their jobs', async () => {
  // How much of the job was done at each stop: calls HubSpot and Stripe answered, and what Slipway had noted.
  const seen = new Set<string>();
  for (const kind of ['customer', 'payment']) {
    for (let at = 0, last = false; !last; at++) {
      let asked = 0;
      const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 22, stopHere: () => asked++ === at });
      let calls = 0;
      for (const sim of [w.stripe, w.hubspot]) {
        const real = sim.handle;
        sim.handle = (req, o) => { calls++; return real(req, o); };
      }
      const c = w.stripe.admin.createCustomer({ name: 'Teun Ibekwe', email: 'teun@example.test' });
      if (kind === 'payment') {
        await w.settle();
        w.stripe.admin.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur' });
      }
      calls = 0;
      w.faults.inject('worker_crash');
      while (w.faults.truth()[0]!.endedAt === null) expect(await w.step()).toBe(true);
      expect(await running()).toHaveLength(1);
      seen.add(`${kind} ${calls} calls, ${await count('attempts where job_id is not null')} noted, ${await count('links')} links`);
      last = asked <= at; // the job had fewer points than that: the worker was stopped as it let go of the job
      await w.settle();
      expect(checkWorld(w), `${kind}, stopped at point ${at}`).toEqual(CLEAN);
      expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
      await db.clear();
    }
  }
  expect(seen.size).toBeGreaterThan(15); // twenty when this was written
}, 120_000);

// What a visitor of the demo can do. Where a worker stops there is up to nobody, so a few customers have to come through.
it('Worker crash during an outage, unless a stop is asked for elsewhere: once HubSpot answers again, everything arrives', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const clock = createManualClock();
    const w = await createWorld({ sql: db.sql, clock, seed });
    const wait = liveFor([w], clock);
    const hubspot = async () => (await db.admin`select status from connections where provider = 'hubspot'`)[0]!.status;
    w.faults.inject('provider_down');
    w.stripe.admin.createCustomer({ name: 'Noor Halvorsen', email: 'noor@example.test' });
    await wait(12_000);
    expect(await hubspot()).toBe('paused_outage');
    w.faults.inject('worker_crash'); // from here on only the probe runs
    await wait(30_000);
    await w.cure('provider_down');
    await wait(100_000);
    expect(await hubspot(), `seed ${seed}`).toBe('active');
    expect(w.faults.truth()[1]!.endedAt).not.toBeNull();
    expect(checkWorld(w)).toEqual(CLEAN);
    expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
    expect(await db.admin`select cause from incidents where state <> 'resolved'`).toHaveLength(0);
    await db.clear();
  }
}, 120_000);
