import { afterEach, beforeEach, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld, DRIFT_PROPERTY, WEBHOOK_EVENTS } from '../../src/lab/world.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createStripeClient } from '../../src/providers/stripe.ts';
import { claim } from '../../src/queue/jobs.ts';
import { LEASE_MS } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

// One database per test: the queue is claimed across tenants, so worlds must not share one.
let db: TestDb;
beforeEach(async () => { db = await createTestDb(); });
afterEach(async () => { await db.drop(); });

const FAULTS = Object.keys(FAULT_TRUTH) as FaultId[];

async function drain(w: World): Promise<void> {
  for (let i = 0; i < 500 && (await w.step()); i++);
}

async function scenario(fault: FaultId | null) {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 7 });
  const s = w.stripe.admin;
  let n = 0;
  const customer = () => {
    clock.advance(2_000);
    n++;
    return s.createCustomer({ email: `person${n}@example.test`, name: `Person Number${n}`, phone: `555-01${n}` });
  };
  const pay = (id: string) => {
    clock.advance(2_000);
    return s.createSucceededPayment({ customer: id, amount: 1000 + n++, currency: 'usd', description: `Order ${n}` });
  };
  const edit = (id: string) => {
    clock.advance(2_000);
    s.updateCustomer(id, { name: `Renamed Person${n++}` });
  };

  // Before the fault: 5 customers, 5 payments, 2 customer edits, 1 refund.
  const first = [customer(), customer(), customer(), customer(), customer()];
  const payments = first.map((c) => pay(c.id));
  edit(first[0]!.id);
  edit(first[1]!.id);
  clock.advance(2_000);
  s.refund(payments[0]!.id);
  await drain(w);

  if (fault) w.faults.inject(fault);
  const later = [customer(), customer()];
  edit(later[0]!.id); // a newer event for the same record, for out_of_order
  pay(later[0]!.id);
  pay(first[2]!.id);
  edit(first[3]!.id);
  if (fault === 'worker_crash') {
    // Deliver, then a worker takes a job and dies with it.
    for (const d of s.dueDeliveries()) s.reportDelivery(d.deliveryId, (await w.engine.receiveWebhook(w.tenantId, 'stripe', d.request)).status);
    expect(await claim(db.sql, 'crashed-worker', clock.now())).not.toBeNull();
    clock.advance(LEASE_MS + 1_000);
    await w.engine.tick();
  }
  await drain(w);
  if (fault) w.faults.clear(fault);

  // The cures that are the customer's to apply.
  if (fault === 'bad_signature') {
    // The simulator does not show a rotated secret, so the customer registers the endpoint again.
    const endpoint = await createStripeClient({ transport: w.stripe.handle, apiKey: s.apiKey(), clock, onAttempt: () => {} })
      .createWebhookEndpoint('https://slipway.test/webhooks/stripe', WEBHOOK_EVENTS);
    await w.engine.reconnect(w.tenantId, 'stripe', { webhookSecret: endpoint.secret });
  }
  if (fault === 'auth_expired') await w.engine.reconnect(w.tenantId, 'hubspot', { token: w.hubspot.admin.issueToken() });
  if (fault === 'schema_drift') {
    await createHubSpotClient({ transport: w.hubspot.handle, token: w.hubspot.admin.issueToken(), clock, onAttempt: () => {} })
      .createProperty(DRIFT_PROPERTY.objectType, { name: DRIFT_PROPERTY.name, label: 'Deal Name', type: 'string', fieldType: 'text', groupName: 'dealinformation' });
  }
  await w.settle();

  const incidents = await db.admin<{ cause: string; side: string }[]>`select cause, side from incidents where tenant_id = ${w.tenantId}`;
  const notes = await db.admin<{ cause: string; side: string }[]>`
    select detail->>'cause' as cause, detail->>'side' as side from audit_log
    where tenant_id = ${w.tenantId} and action = 'diagnosis.note'`;
  return { check: checkWorld(w), incidents: [...incidents], notes: [...notes] };
}

const CLEAN = { lost: [], duplicated: [], mismatched: [] };

for (const fault of FAULTS) {
  it(`${fault}: nothing lost or duplicated, and the cause is named`, async () => {
    const r = await scenario(fault);
    expect(r.check).toEqual(CLEAN);
    const truth = FAULT_TRUTH[fault];
    expect([...r.incidents, ...r.notes]).toContainEqual({ cause: truth.cause, side: truth.side });
    expect(r.incidents.filter((i) => i.cause !== truth.cause)).toEqual([]);
  }, 120_000);
}

it('no fault: nothing lost and no incident', async () => {
  const r = await scenario(null);
  expect(r.check).toEqual(CLEAN);
  expect(r.incidents).toEqual([]);
}, 120_000);
