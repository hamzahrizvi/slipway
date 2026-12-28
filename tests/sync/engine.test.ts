import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { withTenant } from '../../src/db/pool.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import { LEASE_MS, PROBE_EVERY_MS, SWEEP_GRACE_MS } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

it('running a handler twice leaves one record', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 3 });
  const c = w.stripe.admin.createCustomer({ email: 'twice@example.test', name: 'Twice Over' });
  const pi = w.stripe.admin.createSucceededPayment({ customer: c.id, amount: 2500, currency: 'usd' });
  await w.settle();
  for (const [kind, objectKey] of [['customer', c.id], ['payment', pi.id]] as const) {
    await withTenant(db.sql, w.tenantId, (tx) => enqueue(tx, { tenantId: w.tenantId, kind, objectKey }, clock.now()));
    expect(await w.engine.runOnce('again')).toBe(true);
  }
  const h = w.hubspot.admin.snapshot();
  expect(h.contacts).toHaveLength(1);
  expect(h.deals).toHaveLength(1);
  expect(h.associations).toHaveLength(1);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);

it('a contact that already exists with the same email is adopted, not duplicated', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 4 });
  const existing = w.hubspot.admin.createContact({ email: 'known@example.test', firstname: 'Old' });
  const c = w.stripe.admin.createCustomer({ email: 'known@example.test', name: 'Known Person' });
  await w.settle();
  const { contacts } = w.hubspot.admin.snapshot();
  expect(contacts).toHaveLength(1);
  expect(contacts[0]!.id).toBe(existing.id);
  expect(contacts[0]!.properties.stripe_customer_id).toBe(c.id);
  expect(contacts[0]!.properties.firstname).toBe('Known');
}, 60_000);

it('credentials are stored encrypted', async () => {
  const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 5 });
  const rows = await db.admin<{ secrets_encrypted: Buffer }[]>`select secrets_encrypted from connections where tenant_id = ${w.tenantId}`;
  expect(rows).toHaveLength(2);
  for (const r of rows) expect(r.secrets_encrypted.toString('latin1')).not.toContain(w.stripe.admin.apiKey());
});

it('the sweep leaves an event alone until its webhook has had time to arrive', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 6 });
  w.faults.inject('dropped_webhook');
  w.stripe.admin.createCustomer({ email: 'late@example.test', name: 'Late Arrival' });
  await w.step();
  clock.advance(SWEEP_GRACE_MS - 1_000);
  expect(await w.engine.sweep(w.tenantId)).toBe(0);
  clock.advance(1_000);
  expect(await w.engine.sweep(w.tenantId)).toBe(1);
}, 60_000);

it('a "created" event that arrives after its own update is out of order even within one second', async () => {
  const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 7 });
  w.faults.inject('out_of_order');
  const c = w.stripe.admin.createCustomer({ email: 'swift@example.test', name: 'Swift Edit' });
  w.stripe.admin.updateCustomer(c.id, { name: 'Swift Edited' });
  await w.step();
  const rows = await db.admin`select event_type from inbox_events where out_of_order`;
  expect(rows.map((r) => r.event_type)).toEqual(['customer.created']);
}, 60_000);

it('timeouts alone are not judged until the next answer, or for a minute', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 8 });
  await w.engine.tick(); // reads the calls that set the tenant up
  const attempt = (errorClass: string | null) => db.admin`
    insert into attempts (tenant_id, provider, route, status, error_class, latency_ms, at)
    values (${w.tenantId}, 'hubspot', 'POST /x', null, ${errorClass}, 1, ${clock.now()})`;
  const causes = async () => {
    await w.engine.tick();
    return (await db.admin`select cause from incidents order by detected_at`).map((r) => r.cause);
  };
  for (let i = 0; i < 3; i++) await attempt('timeout');
  expect(await causes()).toEqual([]);
  await attempt(null);
  expect(await causes()).toEqual(['AMBIGUOUS_TIMEOUT']);
  for (let i = 0; i < 3; i++) await attempt('timeout');
  clock.advance(60_000);
  expect(await causes()).toEqual(['AMBIGUOUS_TIMEOUT', 'PROVIDER_OUTAGE']);
}, 60_000);

it('timeouts are not judged while a stopped worker holds the test call, and an outage is still named after it', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 13 });
  await w.engine.tick(); // reads the calls that set the tenant up
  const lost = () => db.admin`
    insert into attempts (tenant_id, provider, route, status, error_class, latency_ms, at)
    values (${w.tenantId}, 'hubspot', 'POST /x', null, 'timeout', 1, ${clock.now()})`;
  const causes = async () => {
    await w.engine.tick();
    return (await db.admin`select cause from incidents order by cause`).map((r) => r.cause);
  };
  for (let i = 0; i < 3; i++) await lost();
  await db.admin`update connections set status = 'paused_outage' where provider = 'hubspot'`;
  expect(await causes()).toEqual([]); // plans the test call
  clock.advance(PROBE_EVERY_MS);
  w.faults.inject('worker_crash');
  await w.step();
  clock.advance(LEASE_MS);
  expect(await causes()).toEqual([]); // more than a minute, and nobody asked
  clock.advance(1);
  expect(await causes()).toEqual(['WORKER_CRASH']); // taken back, and not run yet
  await lost(); // the test call runs, and HubSpot does not answer it either
  await db.admin`update jobs set state = 'done' where kind = 'probe'`;
  clock.advance(59_000);
  expect(await causes()).toEqual(['WORKER_CRASH']); // the minute starts when somebody asks again
  clock.advance(1_000);
  expect(await causes()).toEqual(['PROVIDER_OUTAGE', 'WORKER_CRASH']);
}, 60_000);

it('an expired login affects every record that waits for it, and says what was done', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 9 });
  w.faults.inject('auth_expired');
  const ids = ['a', 'b', 'c'].map((n) => w.stripe.admin.createCustomer({ email: `${n}@example.test`, name: `Held ${n}` }).id);
  while (await w.step());
  await w.engine.tick();
  const read = async () => (await db.admin`select id, state, affected, actions from incidents`)[0]!;
  expect(await read()).toMatchObject({ state: 'open', affected: [...ids].sort(), actions: [] });
  // Too early: the login is still refused. The jobs wait, and nothing is lost by trying.
  expect(await w.engine.replay(w.tenantId, (await read()).id)).toBe(3);
  expect((await read()).state).toBe('recovering');
  await w.cure('auth_expired');
  await w.settle();
  expect(await read()).toMatchObject({
    state: 'resolved',
    actions: ['Replayed: 3 records queued again.', 'HubSpot was reconnected with new credentials.', 'Resolved: the cause was no longer seen and no job was waiting.'],
  });
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect(await db.admin`select 1 from audit_log where tenant_id = ${w.tenantId} and action = 'incident.replay'`).toHaveLength(1);
}, 60_000);

it('a tenant cannot replay the incident of another', async () => {
  const mine = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 10 });
  const other = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 11 });
  const [i] = await db.admin<{ id: string }[]>`
    insert into incidents (tenant_id, cause, side, detected_at, summary, fix, affected)
    values (${other.tenantId}, 'WORKER_CRASH', 'platform', now(), 's', 'f', '{cus_1}') returning id`;
  expect(await mine.engine.replay(mine.tenantId, i!.id)).toBeNull();
  expect(await db.admin`select 1 from jobs`).toHaveLength(0);
}, 60_000);

it('a worker leaves the jobs, stuck jobs and evidence of a customer it does not serve alone', async () => {
  const clock = createManualClock();
  const gone = await createWorld({ sql: db.sql, clock, seed: 12 }); // from here on nobody steps this one
  const add = (kind: string, objectKey: string, bypassHold = false) =>
    withTenant(db.sql, gone.tenantId, (tx) => enqueue(tx, { tenantId: gone.tenantId, kind, objectKey, bypassHold }, clock.now()));
  await add('customer', 'cus_stuck');
  await db.admin`update jobs set state = 'running', attempts = 1, locked_by = 'gone', locked_at = ${clock.now()}`;
  await add('customer', 'cus_left');
  await add('probe', 'hubspot', true);
  await gone.engine.receiveWebhook(gone.tenantId, 'stripe', { method: 'POST', url: 'https://slipway.test/webhooks/stripe', headers: {}, body: '{}' });
  const left = () => db.admin`
    select object_key, state, attempts, locked_by, run_at, last_error from jobs where tenant_id = ${gone.tenantId} order by object_key`;
  const before = [...(await left())];

  const w = await createWorld({ sql: db.sql, clock, seed: 13 });
  expect(await w.step()).toBe(false); // nothing of its own to do
  w.faults.inject('worker_crash');
  expect(await w.step()).toBe(false); // the worker that crashes takes only its own customer's jobs too
  w.stripe.admin.createCustomer({ email: 'here@example.test', name: 'Still Here' });
  await w.settle();
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect([...(await left())]).toEqual(before);
  expect((await db.admin`select tenant_id, cause from incidents`).map((r) => [r.tenant_id, r.cause])).toEqual([[w.tenantId, 'WORKER_CRASH']]);
  expect(await db.admin`select 1 from inbox_events where tenant_id = ${gone.tenantId} and not diagnosed`).toHaveLength(1);
}, 60_000);
