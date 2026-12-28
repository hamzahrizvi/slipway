// A change that was given up on raises an incident, and replaying it gets the record through.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Transport } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { MAX_ATTEMPTS } from '../../src/queue/jobs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

/** A customer whose every write HubSpot refuses, until `mend` is called. */
async function refused(seed: number) {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed });
  const real: Transport = w.hubspot.handle;
  const bad = new Set<string>();
  w.hubspot.handle = async (req, o) => ([...bad].some((id) => req.body?.includes(id))
    ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR"}' } : real(req, o));
  const add = (name: string) => {
    const id = w.stripe.admin.createCustomer({ email: `${name}@example.test`, name: `Refused ${name}` }).id;
    bad.add(id);
    return id;
  };
  const incidents = async () => [...await db.admin<{ id: string; cause: string; side: string; provider: string | null; state: string; summary: string; fix: string; affected: string[]; actions: string[] }[]>`
    select id, cause, side, provider, state, summary, fix, affected, actions from incidents where tenant_id = ${w.tenantId} order by detected_at, affected`];
  return { clock, w, add, incidents, mend: () => bad.clear() };
}

it('one incident names the record and the last error, and a second give-up does not add another', async () => {
  const { w, add, incidents } = await refused(21);
  const id = add('one');
  await w.settle();
  expect(await incidents()).toMatchObject([{
    cause: 'GAVE_UP', side: 'customer_config', provider: 'hubspot', state: 'open', affected: [id],
    summary: `Slipway gave up on ${id} after ${MAX_ATTEMPTS} tries; the last error was that HubSpot rejected the data as not valid (VALIDATION_ERROR).`,
  }]);

  // A change after the give-up gets five tries of its own, and ends the same way.
  w.stripe.admin.updateCustomer(id, { name: 'Refused Again' });
  await w.settle();
  expect(await db.admin`select 1 from jobs where state = 'dead'`).toHaveLength(2);
  expect(await incidents()).toHaveLength(1);

  // Another record is another incident.
  const other = add('two');
  await w.settle();
  expect((await incidents()).map((i) => i.affected)).toEqual([[id], [other]]);
}, 60_000);

it('replaying the incident queues the record again, and it closes once the record goes through', async () => {
  const { clock, w, add, incidents, mend } = await refused(22);
  const id = add('one');
  await w.settle();
  const [first] = await incidents();

  // Replayed before anything is put right: tried again, given up again, still the one incident and open.
  expect(await w.engine.replay(w.tenantId, first!.id)).toBe(1);
  expect((await incidents())[0]!.state).toBe('recovering');
  await w.settle();
  expect(await incidents()).toMatchObject([{ id: first!.id, state: 'open' }]);

  mend();
  expect(await w.engine.replay(w.tenantId, first!.id)).toBe(1);
  await w.engine.tick();
  expect((await incidents())[0]!.state).toBe('recovering'); // queued, not through yet
  // Something else waiting in the queue does not keep it open.
  await db.admin`insert into jobs (tenant_id, kind, object_key, run_at, created_at)
    values (${w.tenantId}, 'customer', 'cus_later', ${new Date(clock.now().getTime() + 3_600_000)}, ${clock.now()})`;
  expect(await w.engine.runOnce('w')).toBe(true);
  await w.engine.tick();
  expect(await incidents()).toMatchObject([{
    state: 'resolved', affected: [id],
    actions: ['Replayed: 1 record queued again.', 'Replayed: 1 record queued again.', 'Resolved: the record went through.'],
  }]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);

it.each([
  ['a status we have no class for, with a code', { status: 423, headers: {}, body: '{"category":"LOCKED"}' }, 'provider', 'HubSpot refused the call (423 LOCKED)'],
  ['a status we have no class for, without one', { status: 402, headers: {}, body: 'Payment Required' }, 'provider', 'HubSpot refused the call (402)'],
  ['a 207 with no record in it', { status: 207, headers: {}, body: '{"results":[],"errors":[{"category":"OBJECT_LOCKED"}]}' }, 'provider', 'HubSpot refused the call (207)'],
  ['an answer that is no JSON', { status: 200, headers: {}, body: '<html>' }, 'provider', 'HubSpot gave an answer that could not be read'],
  ['a call that never went out', null, 'platform', 'Slipway itself failed: the call to HubSpot was never sent'],
] as const)('the incident says what it was: %s', async (_name, answer, side, why) => {
  const { w, add, incidents } = await refused(24);
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    if (!req.url.endsWith('/batch/upsert')) return real(req, o);
    if (!answer) throw new Error('the request cannot be sent');
    return { ...answer };
  };
  const id = add('one');
  await w.settle();
  expect(await incidents()).toMatchObject([{
    cause: 'GAVE_UP', side, provider: side === 'platform' ? null : 'hubspot', affected: [id],
    summary: `Slipway gave up on ${id} after ${MAX_ATTEMPTS} tries; the last error was that ${why}.`,
  }]);
}, 60_000);

it('a job given up on because its worker kept dying raises one too, and no incident says it was run again', async () => {
  const { clock, w, incidents } = await refused(23);
  await db.admin`insert into jobs (tenant_id, kind, object_key, state, run_at, attempts, locked_by, locked_at, created_at)
    values (${w.tenantId}, 'customer', 'cus_stuck', 'running', ${clock.now()}, ${MAX_ATTEMPTS}, 'dead-worker', ${clock.now()}, ${clock.now()})`;
  clock.advance(61_000);
  await w.engine.tick();
  await w.engine.tick();
  const gaveUp = (await incidents()).filter((i) => i.cause === 'GAVE_UP');
  expect(gaveUp).toMatchObject([{
    side: 'platform', provider: null, state: 'open', affected: ['cus_stuck'],
    summary: `Slipway gave up on cus_stuck after ${MAX_ATTEMPTS} tries; the last error was that the worker stopped or hung while working on it.`,
  }]);
  const [crash] = (await incidents()).filter((i) => i.cause === 'WORKER_CRASH');
  expect(crash!.affected).toEqual(['cus_stuck']);
  expect(crash!.fix).not.toMatch(/was run again/);
  expect(crash!.fix).toContain('unless that was its last try');
}, 60_000);
