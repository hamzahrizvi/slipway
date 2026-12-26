// A worker can stop at any point of an outage probe, the handling of its failure included. The connection must not stay
// paused for want of a probe, and there is never more than one probe planned or running for a provider.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Provider } from '../../src/core/types.ts';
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
const status = async (provider: Provider) => (await db.admin`select status from connections where provider = ${provider}`)[0]!.status;
const probes = (provider: Provider) => db.admin`select state from jobs where kind = 'probe' and object_key = ${provider} and state in ('ready', 'running')`;

for (const provider of ['hubspot', 'stripe'] as const) {
  it(`a worker stopped at each point of a probe during an outage at ${provider}: the connection opens again and everything arrives once`, async () => {
    let stops = 0;
    for (let at = 0; at < 14; at++) {
      let armed = false;
      let asked = 0;
      const clock = createManualClock();
      const w = await createWorld({ sql: db.sql, clock, seed: 40 + at, stopHere: () => armed && asked++ === at });
      const wait = async (ms: number) => { // as liveFor, but a sweep may fail while Stripe is down
        for (let t = 0; t < ms; t += 1_000) {
          for (let i = 0; i < 20 && (await w.step()); i++);
          clock.advance(1_000);
          if (t % 5_000 === 4_000) { await w.engine.sweep(w.tenantId).catch(() => 0); await w.engine.tick(); }
        }
      };
      const real = w.stripe.handle;
      const down = (on: boolean) => {
        if (provider === 'hubspot') return on ? w.faults.inject('provider_down') : w.cure('provider_down');
        w.stripe.handle = on ? async () => ({ status: 503, headers: {}, body: '' }) : real;
      };
      down(true);
      w.stripe.admin.createCustomer({ name: 'Noor Halvorsen', email: 'noor@example.test' });
      await wait(12_000);
      expect(await status(provider), `stop ${at}`).toBe('paused_outage');
      w.faults.inject('worker_crash');
      armed = true;
      await wait(40_000);
      if (w.faults.truth().find((t) => t.faultId === 'worker_crash')!.endedAt !== null) stops++;
      await down(false);
      await wait(100_000);
      expect(await status(provider), `stopped at point ${at}`).toBe('active');
      expect(checkWorld(w), `stopped at point ${at}`).toEqual(CLEAN);
      expect(await db.admin`select 1 from jobs where state <> 'done'`, `stopped at point ${at}`).toHaveLength(0);
      await db.clear();
    }
    expect(stops).toBeGreaterThan(3);
  }, 300_000);
}

it('a customer paused for an outage with no probe waiting or running comes loose by itself', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 50 });
  await db.admin`update connections set status = 'paused_outage' where provider = 'hubspot'`;
  expect(await probes('hubspot')).toHaveLength(0);
  await w.engine.tick();
  expect(await probes('hubspot')).toHaveLength(1);
  await liveFor([w], clock)(20_000);
  expect(await status('hubspot')).toBe('active');
});

it('a probe is never planned beside one that is waiting or running', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 51 });
  await db.admin`update connections set status = 'paused_outage' where provider = 'hubspot'`;
  await w.engine.tick();
  await w.engine.tick();
  expect(await probes('hubspot')).toHaveLength(1);
  await db.admin`update jobs set state = 'running', attempts = 1, locked_by = 'someone', locked_at = ${clock.now()} where kind = 'probe'`;
  await w.engine.tick();
  expect(await probes('hubspot')).toEqual([{ state: 'running' }]);
  // Three failures in a row while a probe runs: the circuit is already open, and the probe that runs is the one.
  await db.admin`update connections set status = 'active' where provider = 'hubspot'`;
  w.faults.inject('provider_down');
  w.stripe.admin.createCustomer({ name: 'Noor Halvorsen', email: 'noor@example.test' });
  await liveFor([w], clock)(8_000);
  expect(await status('hubspot')).toBe('paused_outage');
  expect(await probes('hubspot')).toEqual([{ state: 'running' }]);
}, 60_000);
