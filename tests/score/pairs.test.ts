import { afterAll, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId } from '../../src/core/types.ts';
import { createWorld } from '../../src/lab/world.ts';
import { byCause, passed, playPair, runPairs, untold } from '../../src/score/pairs.ts';
import type { Pair } from '../../src/score/pairs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let dbs: TestDb[];
beforeAll(async () => { dbs = await Promise.all([createTestDb(), createTestDb()]); }, 60_000);
afterAll(async () => { for (const db of dbs ?? []) await db.drop(); });

const pair = (faults: [FaultId, FaultId], more: Partial<Pair> = {}): Pair => ({ seed: 1, faults, cured: faults, missed: [], why: {}, extra: [], wrong: [], ...more });
const untoldDrift = { missed: ['schema_drift' as const], why: { schema_drift: 'nobody got that far' } };

it('a pair passes when both are named, or when there is a reason why one cannot be', () => {
  const two: [FaultId, FaultId] = ['auth_expired', 'schema_drift'];
  expect(passed(pair(two))).toBe(true);
  expect(passed(pair(two, { missed: ['schema_drift'] }))).toBe(false); // the product saw it and did not name it
  expect(passed(pair(two, untoldDrift))).toBe(true);
  expect(passed(pair(two, { extra: [FAULT_TRUTH.provider_down] }))).toBe(false);
  expect(passed(pair(two, { wrong: ['lost: cus_1'] }))).toBe(false);
});

it('counts each cause, and lists what cannot be told with the reason', () => {
  const pairs = [pair(['auth_expired', 'schema_drift'], { seed: 11, ...untoldDrift }), pair(['schema_drift', 'auth_expired'], { seed: 12, ...untoldDrift }), pair(['schema_drift', 'worker_crash'])];
  expect(byCause(pairs)).toMatchObject({
    SCHEMA_DRIFT: { injected: 3, named: 1, 'cannot be told': 2 }, AUTH_EXPIRED: { injected: 2, named: 2, 'cannot be told': 0 }, RATE_LIMITED: { injected: 0 },
  });
  expect(untold(pairs)).toEqual(['schema_drift beside auth_expired: 2 (pair 11, 12): nobody got that far.']);
});

// A diagnosis that sees a fault and does not name it must not get away with a reason.
it('a cause that is not named although there is evidence of it fails the pair', async () => {
  const p = await playPair(dbs[0]!.sql, 1768695292, async (opts) => {
    const w = await createWorld(opts);
    const tick = w.engine.tick;
    w.engine.tick = async () => {
      await tick();
      await dbs[0]!.admin`update incidents set cause = 'EMAIL_CONFLICT' where cause = 'AUTH_EXPIRED'`;
    };
    return w;
  });
  expect(p).toMatchObject({ missed: ['auth_expired'], extra: [{ cause: 'EMAIL_CONFLICT' }] });
  expect(p.why.auth_expired).toBeUndefined();
  expect(passed(p)).toBe(false);
}, 60_000);

it.each([
  [1188257686, ['auth_expired', 'worker_crash'], 'worker_crash', /the jobs were held/],
  [435917446, ['timeout_after_success', 'provider_down'], 'timeout_after_success', /an outage that begins with timeouts looks the same/],
  [55246429, ['bad_signature', 'provider_down'], 'provider_down', /fewer than 3 calls failed/],
] as const)('pair %i: %j cannot both be told, and the reason is given', async (seed, faults, missed, why) => {
  const p = await playPair(dbs[0]!.sql, seed);
  expect(p).toMatchObject({ faults, missed: [missed], extra: [], wrong: [] });
  expect(p.why[missed]).toMatch(why);
}, 60_000);

// The short set that runs on every commit. `node src/score/cli.ts --pairs 200` plays more of them, with another seed.
it('20 random pairs: both causes named unless one cannot be told, and every record right', async () => {
  const pairs = await runPairs({ lanes: dbs.map((d) => d.sql), seed: 2026, pairs: 20 });
  expect(pairs).toHaveLength(20);
  expect(pairs.filter((p) => !passed(p))).toEqual([]);
  expect(pairs.filter((p) => !p.missed.length).length).toBeGreaterThan(10);
}, 180_000);

// Three answers were lost and then the login was refused: that was called an outage.
it('pair 1768695292: lost answers beside a refused login are both named', async () => {
  const p = await playPair(dbs[0]!.sql, 1768695292);
  expect(p).toMatchObject({ faults: ['timeout_after_success', 'auth_expired'], missed: [], extra: [], wrong: [] });
}, 60_000);

// The worker stopped with the test call in its hands: nobody asked HubSpot for a minute, and that silence was called an outage.
it.each([1396821021, 536512914])('pair %i: lost answers beside a stopped worker are both named', async (seed) => {
  const p = await playPair(dbs[0]!.sql, seed);
  expect([...p.faults].sort()).toEqual(['timeout_after_success', 'worker_crash']);
  expect(p).toMatchObject({ missed: [], extra: [], wrong: [] });
}, 60_000);
