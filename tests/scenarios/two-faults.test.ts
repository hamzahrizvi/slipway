// Two things go wrong at the same time, and both are named. Each case here was once named wrongly.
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

// Third at the latest: after three lost answers in a row the connection pauses, and the deleted one's job waits.
it.each([1, 2, 3])('HubSpot loses the answers for three new customers and says "not found" for one deleted in Stripe, whose job is number %i of the four: no outage', async (place) => {
  const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 61 });
  await w.engine.tick(); // reads the calls that set the customer up
  w.faults.inject('timeout_after_success');
  for (const n of [1, 2, 3, 4]) {
    const { id } = w.stripe.admin.createCustomer({ email: `person${n}@example.test`, name: `Person Number${n}` });
    if (n === place) w.stripe.admin.deleteCustomer(id);
  }
  while (await w.step());
  const calls = await db.admin`select status, error_class from attempts where not diagnosed and provider = 'hubspot'`;
  expect(calls.filter((a) => a.error_class === 'timeout')).toHaveLength(3);
  expect(calls.filter((a) => a.status === 404)).toHaveLength(1);
  await w.engine.tick();
  expect((await db.admin`select cause from incidents`).map((i) => i.cause)).toEqual(['AMBIGUOUS_TIMEOUT']);

  await w.cure('timeout_after_success');
  await w.settle();
  expect((await db.admin`select cause, state from incidents`).map((i) => [i.cause, i.state])).toEqual([['AMBIGUOUS_TIMEOUT', 'resolved']]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);

// The demo's own steps and rhythm. The test call is a write to HubSpot too, so its first answer is lost as well: the call
// that is made once the lease has ended is one more timeout, and only the next one is answered.
it('three lost answers pause HubSpot, and the worker stops with the test call in its hands: no outage, also while answers go on being lost', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 62 });
  const live = liveFor([w], clock);
  await live(5_000);
  w.faults.inject('timeout_after_success');
  for (const n of [1, 2, 3]) w.stripe.admin.createCustomer({ email: `person${n}@example.test`, name: `Person Number${n}` });
  await live(1_000);
  expect(await db.admin`select 1 from connections where status = 'paused_outage'`).toHaveLength(1);
  w.faults.inject('worker_crash');
  await live(120_000);
  const causes = async () => (await db.admin`select cause from incidents order by cause`).map((i) => i.cause);
  expect(await causes()).toEqual(['AMBIGUOUS_TIMEOUT', 'WORKER_CRASH']);

  await w.cure('timeout_after_success');
  await w.settle();
  expect(await causes()).toEqual(['AMBIGUOUS_TIMEOUT', 'WORKER_CRASH']);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);
