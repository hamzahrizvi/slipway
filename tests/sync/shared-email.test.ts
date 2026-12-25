// HubSpot allows one contact per email. Stripe allows any number of customers with it.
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
beforeEach(async () => {
  w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 31 });
}, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const add = (name: string, email = EMAIL) => w.stripe.admin.createCustomer({ name, email });
const pay = (customer: string) => w.stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur' });
const contacts = () => w.hubspot.admin.snapshot().contacts;
const contactOf = (payment: string) => {
  const h = w.hubspot.admin.snapshot();
  const deal = h.deals.find((d) => d.properties.stripe_payment_intent_id === payment)!;
  return h.associations.filter((a) => a.dealId === deal.id).map((a) => a.contactId);
};
const incidents = async () => (await db.admin`select cause, state from incidents order by detected_at`).map((r) => [r.cause, r.state]);
const deadJobs = async () => (await db.admin`select 1 from jobs where state = 'dead'`).length;

it('two customers with one email share a contact: the first one\'s details stand and both payments are on it', async () => {
  const first = add('Pat First');
  const p1 = pay(first.id);
  await w.settle();
  const second = add('Pat Second', 'PAT@example.test');
  const p2 = pay(second.id);
  await w.settle();
  w.stripe.admin.updateCustomer(second.id, { name: 'Pat Renamed' });
  await w.settle();
  expect(contacts()).toHaveLength(1);
  expect(contacts()[0]!.properties).toMatchObject({ stripe_customer_id: first.id, lastname: 'First' });
  expect(contactOf(p1.id)).toEqual([contacts()[0]!.id]);
  expect(contactOf(p2.id)).toEqual([contacts()[0]!.id]);
  expect(checkWorld(w)).toEqual(CLEAN);
  expect(await incidents()).toEqual([]);
  expect(await deadJobs()).toBe(0);
}, 60_000);

it('the search not having caught up yet makes no difference', async () => {
  const real = w.hubspot.handle;
  w.hubspot.handle = (req, o) => real(req.url.endsWith('/contacts/search') && req.body?.includes(EMAIL) ? { ...req, body: req.body.replace(EMAIL, 'not-indexed-yet') } : req, o);
  const old = w.hubspot.admin.createContact({ email: EMAIL });
  const first = add('Pat First');
  await w.settle();
  add('Pat Second');
  await w.settle();
  expect(contacts().map((c) => [c.id, c.properties.stripe_customer_id])).toEqual([[old.id, first.id]]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('when the first one changes email, the second gets its own contact and its deals follow', async () => {
  const first = add('Pat First');
  const second = add('Pat Second');
  const p1 = pay(first.id);
  const p2 = pay(second.id);
  await w.settle();
  w.stripe.admin.updateCustomer(first.id, { email: 'pat.new@example.test' });
  await w.settle();
  const id = (cus: string) => contacts().find((c) => c.properties.stripe_customer_id === cus)?.id;
  expect(contacts()).toHaveLength(2);
  expect(contactOf(p1.id)).toEqual([id(first.id)]);
  expect(contactOf(p2.id)).toEqual([id(second.id)]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('when the first one is deleted, the second takes the contact over', async () => {
  const first = add('Pat First');
  const second = add('Pat Second');
  await w.settle();
  w.stripe.admin.deleteCustomer(first.id);
  await w.settle();
  expect(contacts()).toHaveLength(1);
  expect(contacts()[0]!.properties).toMatchObject({ stripe_customer_id: second.id, lastname: 'Second', stripe_customer_deleted: 'false' });
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('a new customer with the email of a deleted one takes the old contact over', async () => {
  const first = add('Pat First');
  await w.settle();
  w.stripe.admin.deleteCustomer(first.id);
  await w.settle();
  const again = add('Pat Again');
  await w.settle();
  expect(contacts()).toHaveLength(1);
  expect(contacts()[0]!.properties).toMatchObject({ stripe_customer_id: again.id, stripe_customer_deleted: 'false' });
}, 60_000);

it('an email changed to one that another contact has is an incident, stays open, and ends when the email is free', async () => {
  const first = add('Pat First');
  const other = add('Robin Other', 'robin@example.test');
  await w.settle();
  w.stripe.admin.updateCustomer(other.id, { email: EMAIL, name: 'Robin Renamed' });
  await w.settle();
  expect(contacts().find((c) => c.properties.stripe_customer_id === other.id)!.properties).toMatchObject({ email: 'robin@example.test', lastname: 'Renamed' });
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'open']]);
  expect(await deadJobs()).toBe(0);
  w.stripe.admin.updateCustomer(first.id, { email: 'pat.new@example.test' });
  await w.settle();
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'resolved']]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('merging the two contacts in HubSpot and replaying, as the incident advises, settles it', async () => {
  const first = add('Pat First');
  const other = add('Robin Other', 'robin@example.test');
  const p = pay(other.id);
  await w.settle();
  w.stripe.admin.updateCustomer(other.id, { email: EMAIL });
  await w.settle();
  const id = (cus: string) => contacts().find((c) => c.properties.stripe_customer_id === cus)!.id;
  w.hubspot.admin.mergeContacts(id(first.id), id(other.id));
  const [incident] = await db.admin<{ id: string; affected: string[] }[]>`select id, affected from incidents`;
  expect(incident!.affected).toEqual([other.id]);
  expect(await w.engine.replay(w.tenantId, incident!.id)).toBe(1);
  await w.settle();
  expect(contacts()).toHaveLength(1);
  expect(contactOf(p.id)).toEqual([contacts()[0]!.id]);
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'resolved']]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);
