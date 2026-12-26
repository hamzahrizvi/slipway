// A synced customer changes its email and a second customer signs up with the new one. Whatever goes wrong in
// between, and whichever of the two is synced first, it ends as it does without a fault: they share one contact.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId } from '../../src/core/types.ts';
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

const EMAIL = 'pat.new@example.test';

for (const fault of [null, ...Object.keys(FAULT_TRUTH) as FaultId[]]) {
  for (const seconds of [0, 4]) it(`${fault ?? 'no fault'}: a customer created ${seconds} seconds after the change shares the contact`, async () => {
    const clock = createManualClock();
    const w = await createWorld({ sql: db.sql, clock, seed: 13 });
    const live = liveFor([w], clock);
    const s = w.stripe.admin;
    const pay = (customer: string) => s.createSucceededPayment({ customer, amount: 4_900, currency: 'eur' });
    const first = s.createCustomer({ name: 'Pat First', email: 'pat.old@example.test' });
    pay(first.id);
    await w.settle();

    if (fault) w.faults.inject(fault);
    s.updateCustomer(first.id, { email: EMAIL });
    await live(seconds * 1_000);
    const second = s.createCustomer({ name: 'Pat Second', email: EMAIL });
    pay(second.id);
    pay(first.id);
    await live(20_000);
    if (fault) await w.cure(fault);
    await w.settle();

    const h = w.hubspot.admin.snapshot();
    expect(h.contacts.map((c) => c.properties)).toMatchObject([{ stripe_customer_id: first.id, lastname: 'First', email: EMAIL }]);
    expect(h.deals).toHaveLength(3);
    expect(h.associations.map((a) => a.contactId)).toEqual(Array(3).fill(h.contacts[0]!.id));
    expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
    const incidents = await db.admin`select cause, state from incidents where cause = 'EMAIL_CONFLICT' or state <> 'resolved'`;
    expect([...incidents]).toEqual([]);
  }, 60_000);
}
