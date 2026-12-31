import { afterAll, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { World } from '../../src/core/types.ts';
import { createWorld } from '../../src/lab/world.ts';
import { FAULTS_PER_WORLD, isCorrect, playWorld, runScore } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let dbs: TestDb[];
beforeAll(async () => { dbs = [await createTestDb(), await createTestDb()]; }, 60_000);
afterAll(async () => { for (const db of dbs ?? []) await db.drop(); });

const sabotage = (change: (w: World) => void): typeof createWorld => async (opts) => {
  const w = await createWorld(opts);
  change(w);
  return w;
};
const run = (faults: number, seed: number, cw?: typeof createWorld) =>
  runScore({ lanes: dbs.map((d) => d.sql), seed, faults, startedAt: new Date(0), createWorld: cw });

it('a cause counts as right only with the right side and provider, and no incident of another cause', () => {
  const truth = FAULT_TRUTH.auth_expired;
  expect(isCorrect('auth_expired', [truth], [])).toBe(true);
  expect(isCorrect('auth_expired', [], [])).toBe(false);
  expect(isCorrect('auth_expired', [{ ...truth, side: 'provider' }], [])).toBe(false);
  expect(isCorrect('auth_expired', [{ ...truth, provider: 'stripe' }], [])).toBe(false);
  expect(isCorrect('auth_expired', [truth, FAULT_TRUTH.rate_limit], [])).toBe(false);
  // A note beside the right answer raises nothing, so it is not a wrong answer.
  expect(isCorrect('dropped_webhook', [FAULT_TRUTH.dropped_webhook], [FAULT_TRUTH.duplicate_webhook])).toBe(true);
});

// The short set that runs on every commit. The nightly run is the same with 500 faults and a new seed.
it('thirty random faults: nothing lost, duplicated or mismatched, every cause named', async () => {
  const r = await run(30, 2026);
  expect(r.failures).toEqual([]);
  expect(r).toMatchObject({ status: 'passed', faultsInjected: 30, recordsLost: 0, recordsDuplicated: 0, recordsMismatched: 0, causesCorrect: 30, causesTotal: 30, note: null });
}, 120_000);

it('the same world seed plays the same world, in any database', async () => {
  const [a, b] = await Promise.all(dbs.map((d) => playWorld(d.sql, 1346631033)));
  expect(a).toHaveLength(FAULTS_PER_WORLD);
  expect(b).toEqual(a);
}, 60_000);

it('a product that never sweeps loses records, and the score says so', async () => {
  const r = await run(20, 5, sabotage((w) => { w.engine.sweep = async () => 0; }));
  expect(r.byFault.dropped_webhook!.injected).toBeGreaterThan(0);
  expect(r.status).toBe('failed');
  expect(r.recordsLost).toBeGreaterThan(0);
  expect(r.note).toMatch(/lost/);
  expect(r.byFault.dropped_webhook!.correct).toBe(0);
}, 120_000);

it('a product that leaves a value in HubSpot that Stripe lost fails the score, and it says which fields', async () => {
  const r = await run(10, 2026, sabotage((w) => {
    const real = w.hubspot.handle;
    w.hubspot.handle = (req, o) => real({ ...req, body: req.body?.replace(/"(phone|lastname|city|country)":"",?/g, '').replace(',}', '}') }, o);
  }));
  expect(r.status).toBe('failed');
  expect(r.recordsMismatched).toBeGreaterThan(0);
  const fields = new Set(r.failures.flatMap((e) => e.mismatched).map((m) => m.split('.')[1]));
  expect([...fields].toSorted()).toEqual(['city', 'country', 'lastname', 'phone']);
}, 120_000);

it('a record nobody asked for is counted once, and an error stops the world', async () => {
  const extra = await run(5, 6, sabotage((w) => { w.hubspot.admin.createContact({ stripe_customer_id: 'cus_nobody' }); }));
  expect(extra).toMatchObject({ status: 'failed', recordsDuplicated: 1, faultsInjected: 5 });
  const broken = await run(5, 6, sabotage((w) => { w.engine.tick = async () => { throw new Error('tick broke'); }; }));
  expect(broken).toMatchObject({ status: 'failed', faultsInjected: 1 });
  expect(broken.failures[0]!.error).toBe('tick broke');
}, 120_000);
