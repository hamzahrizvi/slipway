// Many customers changed at the same moment, none with a phone: one call to HubSpot for each, and hardly any more.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { held, raw, remembered } from '../helpers/remembered.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

/**
 * Brings the new customers to HubSpot, eight at a time and without its limit. Only what comes after is measured, and one at
 * a time this took more than half of the test.
 */
async function bringOver(w: World) {
  w.hubspot.admin.setRateLimit(100_000);
  const due = w.stripe.admin.dueDeliveries();
  const each = async (work: () => Promise<boolean>) => { await Promise.all(Array.from({ length: 8 }, async () => { while (await work()); })); };
  await each(async () => {
    const d = due.shift();
    if (d) w.stripe.admin.reportDelivery(d.deliveryId, (await w.engine.receiveWebhook(w.tenantId, 'stripe', d.request)).status);
    return !!d;
  });
  await each(() => w.engine.runOnce('setup'));
  w.hubspot.admin.setRateLimit(null);
  await w.settle();
}

/** Renames `count` live customers at once, and lives on for a minute at the demo's rhythm. */
async function renameAll(count: number, seed: number) {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed });
  const customers = Array.from({ length: count }, (_, i) => w.stripe.admin.createCustomer({ email: `p${i}@example.test`, name: `Person Number${i}` }));
  await bringOver(w);
  expect(w.hubspot.admin.snapshot().contacts).toHaveLength(count);
  const incidents = async () => (await db.admin`select 1 from incidents`).length;
  const before = await incidents();
  let calls = 0;
  const real = w.hubspot.handle;
  w.hubspot.handle = (req, o) => { calls++; return real(req, o); };
  const renamed = () => w.hubspot.admin.snapshot().contacts.filter((c) => c.properties.lastname?.startsWith('Renamed')).length;

  customers.forEach((c, i) => w.stripe.admin.updateCustomer(c.id, { name: `Person Renamed${i}` }));
  const start = clock.now().getTime();
  let seconds = Infinity;
  while (clock.now().getTime() - start < 60_000) {
    while (await w.step());
    if (renamed() === count) seconds = Math.min(seconds, (clock.now().getTime() - start) / 1000);
    await w.engine.sweep(w.tenantId);
    await w.engine.tick();
    clock.advance(5_000);
  }
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect(await remembered(db, w)).toEqual(held(w));
  expect(Object.values(await raw(db, w)).filter((r) => r && 'removed' in r)).toEqual([]);
  return { calls, seconds, raised: (await incidents()) - before };
}

it('60 customers renamed at once cost at most 66 calls to HubSpot and raise no incident', async () => {
  const { calls, seconds, raised } = await renameAll(60, 81);
  expect(raised).toBe(0);
  expect(calls).toBeLessThanOrEqual(66);
  expect(seconds).toBe(0);
}, 60_000);

it('120 records that wait for the look are all remembered in the same one, with three calls of at most 50 records', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 83 });
  w.hubspot.admin.setRateLimit(100_000);
  const customers = Array.from({ length: 120 }, (_, i) => w.stripe.admin.createCustomer({ email: `p${i}@example.test`, name: `Person Number${i}` }));
  await bringOver(w);
  w.hubspot.admin.setRateLimit(100_000);
  const waiting = async () => Object.values(await raw(db, w)).filter((r) => r && 'removed' in r).length;
  customers.forEach((c, i) => w.stripe.admin.updateCustomer(c.id, { name: `Person Renamed${i}` }));
  while (await w.step());
  expect(await waiting()).toBe(120);
  const reads: number[] = [];
  const real = w.hubspot.handle;
  w.hubspot.handle = (req, o) => {
    if (req.url.endsWith('/batch/read')) reads.push(JSON.parse(req.body!).inputs.length);
    return real(req, o);
  };
  clock.advance(30_000);
  await w.engine.tick();
  expect(reads).toEqual([50, 50, 20]);
  expect(await waiting()).toBe(0);
  expect(await remembered(db, w)).toEqual(held(w));
}, 120_000);

it('300 customers renamed at once are in sync within 35 seconds', async () => {
  expect((await renameAll(300, 82)).seconds).toBeLessThanOrEqual(35);
}, 120_000);
