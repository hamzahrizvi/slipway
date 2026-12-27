// Someone deletes a contact in HubSpot. While its customer is in Stripe the contact is made again when it is needed.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const EMAIL = 'pat@example.test';

let db: TestDb;
let w: World;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
beforeEach(async () => { w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 51 }); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const add = (name: string, email = EMAIL) => w.stripe.admin.createCustomer({ name, email }).id;
const pay = (customer: string) => w.stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur' }).id;
const contacts = () => w.hubspot.admin.snapshot().contacts;
const incidents = async () => (await db.admin`select cause, state from incidents`).map((r) => [r.cause, r.state]);
const unfinished = () => db.admin`select object_key, state, last_error from jobs where state <> 'done'`;

/** The contact is there once, with the first customer's details, and every deal is on it. */
async function madeAgain(id: string, old: string, deals: number) {
  expect(contacts().map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, email: EMAIL, firstname: 'Pat', lastname: 'First' }]);
  expect(contacts()[0]!.id).not.toBe(old);
  expect(w.hubspot.admin.snapshot().associations.map((a) => a.contactId)).toEqual(Array(deals).fill(contacts()[0]!.id));
  expect(checkWorld(w)).toEqual(CLEAN);
  expect([...await unfinished()]).toEqual([]);
  expect(await incidents()).toEqual([]);
}

for (const then of ['a payment', 'a refund of an earlier payment', 'a payment from a second customer that shared the contact'] as const) {
  it(`a contact is deleted in HubSpot, then comes ${then}: it is made again with its customer's details, and every deal is on it`, async () => {
    const first = add('Pat First');
    const earlier = [pay(first), pay(first)];
    await w.settle();
    const second = add('Pat Second');
    earlier.push(pay(second));
    await w.settle();
    const old = contacts()[0]!.id;
    w.hubspot.admin.deleteContact(old);
    if (then === 'a refund of an earlier payment') w.stripe.admin.refund(earlier[0]!, 900);
    else pay(then === 'a payment' ? first : second);
    await w.settle();
    await madeAgain(first, old, then === 'a refund of an earlier payment' ? 3 : 4);
  }, 60_000);
}

it('the same while HubSpot\'s search still shows the deleted contact', async () => {
  const first = add('Pat First');
  const second = add('Pat Second');
  pay(first);
  await w.settle();
  const old = contacts()[0]!;
  w.hubspot.admin.deleteContact(old.id);
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => (req.url.endsWith('/contacts/search')
    ? { status: 200, headers: {}, body: JSON.stringify({ total: 1, results: [old] }) } : real(req, o));
  pay(second);
  await w.settle();
  await madeAgain(first, old.id, 2);
}, 60_000);

it('a deal of a customer deleted in Stripe that shared the contact follows to the new one', async () => {
  const first = add('Pat First');
  const second = add('Pat Second');
  const p = pay(second);
  await w.settle();
  w.stripe.admin.deleteCustomer(second);
  await w.settle();
  const old = contacts()[0]!.id;
  w.hubspot.admin.deleteContact(old);
  w.stripe.admin.refund(p, 900);
  await w.settle();
  await madeAgain(first, old, 1);
}, 60_000);

it('a customer that waits for the email of a contact that is deleted gets it once that contact\'s customer has moved on', async () => {
  const first = add('Pat First');
  const other = add('Robin Other', 'robin@example.test');
  await w.settle();
  w.stripe.admin.updateCustomer(first, { email: 'robin@example.test' });
  w.stripe.admin.updateCustomer(other, { email: EMAIL });
  await w.settle();
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'open']]);
  w.hubspot.admin.deleteContact(contacts().find((c) => c.properties.stripe_customer_id === first)!.id);
  const p = pay(first);
  await w.settle();
  expect(contacts().map((c) => [c.properties.stripe_customer_id, c.properties.email])).toEqual([[other, EMAIL], [first, 'robin@example.test']]);
  expect(w.hubspot.admin.snapshot().associations.map((a) => a.contactId)).toEqual([contacts()[1]!.id]);
  expect(p).toBeTruthy();
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'resolved']]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

for (const when of ['before', 'after']) {
  it(`a customer is deleted in Stripe ${when} its contact is deleted in HubSpot: no incident and no contact, also when its payment is refunded`, async () => {
    const first = add('Pat First');
    const p = pay(first);
    await w.settle();
    if (when === 'before') {
      w.stripe.admin.deleteCustomer(first);
      await w.settle();
    }
    w.hubspot.admin.deleteContact(contacts()[0]!.id);
    if (when === 'after') w.stripe.admin.deleteCustomer(first);
    await w.settle();
    w.stripe.admin.refund(p, 900);
    await w.settle();
    expect(contacts()).toEqual([]);
    expect(w.hubspot.admin.snapshot().deals.map((d) => d.properties.amount)).toEqual(['40.00']);
    expect([...await unfinished()]).toEqual([]);
    expect(await incidents()).toEqual([]);
  }, 60_000);
}

it('the first customer is deleted in Stripe and the shared contact in HubSpot: the second gets a contact of its own', async () => {
  const first = add('Pat First');
  const second = add('Pat Second');
  const p = pay(second);
  await w.settle();
  w.hubspot.admin.deleteContact(contacts()[0]!.id);
  w.stripe.admin.deleteCustomer(first);
  await w.settle();
  expect(contacts().map((c) => c.properties)).toMatchObject([{ stripe_customer_id: second, email: EMAIL, lastname: 'Second' }]);
  expect(w.hubspot.admin.snapshot().associations).toHaveLength(1);
  expect(p).toBeTruthy();
  expect(checkWorld(w)).toEqual(CLEAN);
  expect(await incidents()).toEqual([]);
}, 60_000);

it('a payment given up on by an earlier version because its contact was gone goes through when its incident is replayed', async () => {
  const first = add('Pat First');
  await w.settle();
  const old = contacts()[0]!.id;
  w.hubspot.admin.deleteContact(old);
  // The earlier version never tried to make the contact again: here HubSpot refuses that. Nor did it note the contact first.
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => (/contacts/.test(req.url)
    ? { status: 404, headers: {}, body: '{"category":"OBJECT_NOT_FOUND"}' } : real(req, o));
  pay(first);
  await w.settle();
  expect(await incidents()).toEqual([['GAVE_UP', 'open']]);
  await db.admin`update links set contact_id = null where stripe_type = 'payment_intent'`;
  expect([...await db.admin`select hubspot_id, contact_id from links where stripe_type = 'payment_intent' or hubspot_id = ${old} order by stripe_type`])
    .toEqual([{ hubspot_id: old, contact_id: null }, { hubspot_id: expect.any(String), contact_id: null }]); // as it left them
  w.hubspot.handle = real;

  const [incident] = await db.admin<{ id: string }[]>`select id from incidents`;
  expect(await w.engine.replay(w.tenantId, incident!.id)).toBe(1);
  await w.settle();
  expect(contacts().map((c) => c.properties)).toMatchObject([{ stripe_customer_id: first, email: EMAIL, lastname: 'First' }]);
  expect(w.hubspot.admin.snapshot().associations.map((a) => a.contactId)).toEqual([contacts()[0]!.id]);
  expect(await incidents()).toEqual([['GAVE_UP', 'resolved']]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);
