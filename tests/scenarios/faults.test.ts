import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

// Emptied after every test: the queue is claimed across tenants, so two worlds must not be there together.
let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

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
  await drain(w);
  if (fault) await w.cure(fault);
  await w.settle();

  const incidents = await db.admin<{ id: string; cause: string; side: string; affected: string[]; state: string }[]>`
    select id, cause, side, affected, state from incidents where tenant_id = ${w.tenantId}`;
  const notes = await db.admin<{ cause: string; side: string }[]>`
    select detail->>'cause' as cause, detail->>'side' as side from audit_log
    where tenant_id = ${w.tenantId} and action = 'diagnosis.note'`;
  const check = checkWorld(w);
  const known = new Set([...s.snapshot().customers, ...s.snapshot().paymentIntents].map((r) => r.id));

  // Replaying everything afterwards must leave both sides exactly as they were.
  const count = () => { const h = w.hubspot.admin.snapshot(); return [h.contacts.length, h.deals.length, h.associations.length]; };
  const before = count();
  for (const i of incidents) await w.engine.replay(w.tenantId, i.id);
  await w.settle();
  return { check, incidents: [...incidents], notes: [...notes], known, afterReplay: checkWorld(w), before, after: count() };
}

const CLEAN = { lost: [], duplicated: [], mismatched: [] };

for (const fault of FAULTS) {
  it(`${fault}: nothing lost or duplicated, the cause and its records are named, and a replay changes nothing`, async () => {
    const r = await scenario(fault);
    expect(r.check).toEqual(CLEAN);
    const truth = FAULT_TRUTH[fault];
    expect([...r.incidents, ...r.notes]).toContainEqual(expect.objectContaining({ cause: truth.cause, side: truth.side }));
    expect(r.incidents.filter((i) => i.cause !== truth.cause)).toEqual([]);
    for (const i of r.incidents) {
      expect(i.state).toBe('resolved');
      expect(i.affected.length).toBeGreaterThan(0);
      expect(i.affected.filter((id) => !r.known.has(id))).toEqual([]);
    }
    expect(r.afterReplay).toEqual(CLEAN);
    expect(r.after).toEqual(r.before);
  }, 120_000);
}

it('no fault: nothing lost and no incident', async () => {
  const r = await scenario(null);
  expect(r.check).toEqual(CLEAN);
  expect(r.incidents).toEqual([]);
}, 120_000);
