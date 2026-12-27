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

it('the answer that its deal is on the shared contact is lost, then the second one changes email: the deal is on its own contact only', async () => {
  add('Pat First');
  const second = add('Pat Second');
  await w.settle();
  const real = w.hubspot.handle;
  let lose = true;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    if (!lose || req.method !== 'PUT') return res;
    lose = false;
    return { status: 500, headers: {}, body: '' };
  };
  const p = pay(second.id);
  while (lose) await w.step();
  w.stripe.admin.updateCustomer(second.id, { email: 'pat.new@example.test' });
  await w.settle();
  expect(contactOf(p.id)).toEqual([contacts().find((c) => c.properties.stripe_customer_id === second.id)!.id]);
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

it('that incident stays open when a new customer signs up with the email too, and the new one shares the first contact', async () => {
  const first = add('Pat First');
  const other = add('Robin Other', 'robin@example.test');
  await w.settle();
  w.stripe.admin.updateCustomer(other.id, { email: EMAIL });
  const p = pay(add('Pat Third').id);
  await w.settle();
  expect(contacts()).toHaveLength(2);
  expect(contactOf(p.id)).toEqual([contacts().find((c) => c.properties.stripe_customer_id === first.id)!.id]);
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'open']]);
}, 60_000);

it('a customer that had the email while sharing a contact is not put on the contact of one that changes to it', async () => {
  const first = add('Pat First');
  const sharing = add('Pat Second');
  const other = add('Robin Other', 'robin@example.test');
  await w.settle();
  w.stripe.admin.updateCustomer(first.id, { email: 'pat.new@example.test' });
  await w.step(); // the first one's change is through, the second one's job is next
  w.stripe.admin.updateCustomer(other.id, { email: EMAIL });
  await w.settle();
  expect(contacts()).toHaveLength(3);
  expect(contacts().find((c) => c.properties.stripe_customer_id === sharing.id)!.properties.email).toBe(EMAIL);
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'open']]);
}, 60_000);

it('a new customer that is synced before the one that changed to its email waits on that contact, also when looked at twice', async () => {
  const first = add('Pat First', 'pat.old@example.test');
  await w.settle();
  const real = w.hubspot.handle;
  let refuse = true; // the first one's write does not get through yet
  w.hubspot.handle = async (req, o) => (refuse && req.body?.includes(first.id) ? { status: 500, headers: {}, body: '' } : real(req, o));
  w.stripe.admin.updateCustomer(first.id, { email: EMAIL });
  const p = pay(add('Pat Second').id);
  for (let i = 0; i < 10; i++) await w.step();
  w.stripe.admin.updateCustomer(w.stripe.admin.snapshot().customers.at(-1)!.id, { name: 'Pat Renamed' });
  for (let i = 0; i < 10; i++) await w.step();
  expect(contacts().map((c) => c.properties.email)).toEqual(['pat.old@example.test']);
  expect(contactOf(p.id)).toEqual([contacts()[0]!.id]);
  refuse = false;
  await w.settle();
  expect(contacts().map((c) => c.properties)).toMatchObject([{ stripe_customer_id: first.id, lastname: 'First', email: EMAIL }]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('a contact that is gone from HubSpot does not stop a new customer with that email, nor one that was sharing it', async () => {
  const first = add('Pat First');
  const sharing = add('Pat Second');
  const other = add('Robin Other', 'robin@example.test');
  const lone = add('Sam First', 'sam@example.test');
  await w.settle();
  const id = (cus: string) => contacts().find((c) => c.properties.stripe_customer_id === cus)?.id;
  // The simulator's only way to remove a contact.
  w.hubspot.admin.mergeContacts(id(other.id)!, id(first.id)!);
  w.hubspot.admin.mergeContacts(id(other.id)!, id(lone.id)!);
  const again = add('Sam Again', 'sam@example.test');
  const p = pay(again.id);
  w.stripe.admin.updateCustomer(sharing.id, { name: 'Pat Renamed' });
  await w.settle();
  expect(contacts()).toHaveLength(3);
  expect(contacts().find((c) => c.id === id(again.id))!.properties.email).toBe('sam@example.test');
  expect(contacts().find((c) => c.id === id(sharing.id))!.properties.email).toBe(EMAIL);
  expect(contactOf(p.id)).toEqual([id(again.id)]);
  expect(await deadJobs()).toBe(0);
  expect(await incidents()).toEqual([]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('when the contact of one customer with the email is gone, a new one shares the contact of the next that has it', async () => {
  const first = add('Pat First');
  const other = add('Robin Other', 'robin@example.test');
  await w.settle();
  w.stripe.admin.updateCustomer(other.id, { email: EMAIL });
  await w.settle();
  const id = (cus: string) => contacts().find((c) => c.properties.stripe_customer_id === cus)!.id;
  w.hubspot.admin.mergeContacts(id(other.id), id(first.id));
  const p = pay(add('Pat Third').id);
  await w.settle();
  expect(contacts().map((c) => c.properties)).toMatchObject([{ stripe_customer_id: other.id, email: EMAIL }]);
  expect(contactOf(p.id)).toEqual([contacts()[0]!.id]);
  expect(await deadJobs()).toBe(0);
  expect(await incidents()).toEqual([['EMAIL_CONFLICT', 'resolved']]);
}, 60_000);

it('syncing a new customer asks Stripe twice at most, however many customers there are', async () => {
  for (let i = 0; i < 120; i++) add(`Pat Number${i}`, `pat${i}@example.test`);
  await w.settle();
  const asked: string[] = [];
  const real = w.stripe.handle;
  w.stripe.handle = (req, o) => {
    const url = decodeURIComponent(req.url.replace('https://api.stripe.com', ''));
    if (!url.startsWith('/v1/events')) asked.push(url);
    return real(req, o);
  };
  const id = add('Pat New', 'Pat+New@example.test').id;
  await w.settle();
  expect(asked).toEqual([`/v1/customers/${id}`, '/v1/customers?email=Pat+New@example.test&limit=100']);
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
