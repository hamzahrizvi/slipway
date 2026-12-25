import { afterEach, beforeEach, expect, it } from 'vitest';
import { withTenant } from '../../src/db/pool.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import { SWEEP_GRACE_MS } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeEach(async () => { db = await createTestDb(); });
afterEach(async () => { await db.drop(); });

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
