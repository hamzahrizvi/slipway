// Customers whose names and emails are written in any script reach HubSpot as Stripe has them, and so does what follows.
// The database holds every event as it came: made in Windows' own character set, it refused all but Western European ones.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); });
afterAll(() => db?.drop());

it.each([
  ['an emoji', { name: 'Smile 😀', email: 'smile@example.test' }],
  ['an Arabic name', { name: 'ليلى حسن', email: 'layla@example.test' }],
  ['a Chinese name', { name: '王 小明', email: 'wang@example.test' }],
  ['a Polish letter', { name: 'Łukasz Nowak', email: 'lukasz@example.test' }],
  ['a Turkish capital I in the email', { name: 'Irmak Demir', email: 'İrmak@example.test' }],
])('%s: the customer and a payment taken afterwards are in sync', async (_what, customer) => {
  const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 19 });
  const { id } = w.stripe.admin.createCustomer(customer);
  await w.settle();
  w.stripe.admin.createSucceededPayment({ customer: id, amount: 4_900, currency: 'eur' });
  await w.settle();
  const { contacts, deals } = w.hubspot.admin.snapshot();
  expect(contacts.filter((c) => c.properties.stripe_customer_id === id)).toHaveLength(1);
  expect(deals).toHaveLength(1);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect([...(await db.admin`select cause from incidents where tenant_id = ${w.tenantId}`)]).toEqual([]);
});
