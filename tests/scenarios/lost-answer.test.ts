// HubSpot stored a new customer's contact, but Slipway never noted it: the worker stopped first, or the answer was lost.
// The contact carries the customer's Stripe id, so it is that customer's own, whatever happens before the next try.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { LEASE_MS } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const OLD = 'pat.old@example.test';
const NEW = 'pat.new@example.test';
const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const HOW = ['the worker stopped', 'the answer was lost'] as const;

const linked = async () => (await db.admin`select stripe_id from links where stripe_type = 'customer' order by id`).map((r) => r.stripe_id);
const incidents = async () => [...await db.admin`select cause from incidents where state <> 'resolved' or cause = 'EMAIL_CONFLICT'`];
const contacts = (w: World) => w.hubspot.admin.snapshot().contacts;
const pay = (w: World, customer: string) => w.stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur' });

/** A new customer whose contact is in HubSpot and not in Slipway. Its job is still to be tried again. */
async function unnoted(how: (typeof HOW)[number]) {
  const clock = createManualClock();
  const w: World = await createWorld({ sql: db.sql, clock, seed: 31, stopHere: () => contacts(w).length > 0 });
  const fault = how === 'the worker stopped' ? 'worker_crash' : 'timeout_after_success';
  const { id } = w.stripe.admin.createCustomer({ name: 'Pat First', email: OLD });
  w.faults.inject(fault);
  while (!contacts(w).length || (fault === 'worker_crash' && !w.faults.truth()[0]!.endedAt)) if (!(await w.step())) clock.advance(1_000);
  w.faults.clear(fault);
  expect(contacts(w).map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, email: OLD }]);
  expect(await linked()).toEqual([]);
  return { clock, w, id };
}

/** Its job is due before anything that happens from now on. Without this it still waits, and what is new goes first. */
async function makeDue(w: World, clock: ManualClock) {
  clock.advance(LEASE_MS + 1_000);
  await w.engine.tick();
}

for (const how of HOW) {
  for (const firstRuns of ['first', 'second']) {
    it(`${how}, then the customer changes email and a second one signs up with it, whose job goes ${firstRuns === 'first' ? 'last' : 'first'}: they share the contact`, async () => {
      const { clock, w, id } = await unnoted(how);
      if (firstRuns === 'first') await makeDue(w, clock);
      w.stripe.admin.updateCustomer(id, { email: NEW });
      const second = w.stripe.admin.createCustomer({ name: 'Pat Second', email: NEW });
      pay(w, second.id);
      pay(w, id);
      while (!(await linked()).length) expect(await w.step()).toBe(true);
      expect(await linked()).toEqual([firstRuns === 'first' ? id : second.id]);
      await w.settle();

      expect(contacts(w).map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, lastname: 'First', email: NEW }]);
      expect(w.hubspot.admin.snapshot().associations.map((a) => a.contactId)).toEqual(Array(2).fill(contacts(w)[0]!.id));
      expect(checkWorld(w)).toEqual(CLEAN);
      expect(await incidents()).toEqual([]);
    }, 60_000);
  }

  for (const when of ['after that', 'before Slipway has seen it']) {
    it(`${how}, then the customer is deleted: its contact is marked, and one who signs up with the email ${when} takes it over`, async () => {
      const { w, id } = await unnoted(how);
      w.stripe.admin.deleteCustomer(id);
      if (when === 'after that') {
        await w.settle();
        expect(contacts(w).map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, stripe_customer_deleted: 'true' }]);
      }
      const later = w.stripe.admin.createCustomer({ name: 'Pat Later', email: OLD });
      pay(w, later.id);
      await w.settle();

      expect(contacts(w).map((c) => c.properties)).toMatchObject([
        { stripe_customer_id: later.id, stripe_customer_deleted: 'false', lastname: 'Later', email: OLD },
      ]);
      expect(w.hubspot.admin.snapshot().associations).toHaveLength(1);
      expect(checkWorld(w)).toEqual(CLEAN);
      expect(await incidents()).toEqual([]);
    }, 60_000);
  }

  it(`${how}, then the customer changes to the email of another live one: a person has to settle it, as when the contact was noted`, async () => {
    const { w, id } = await unnoted(how);
    const other = w.stripe.admin.createCustomer({ name: 'Pat Other', email: NEW });
    while (!(await linked()).length) expect(await w.step()).toBe(true);
    w.stripe.admin.updateCustomer(id, { email: NEW, name: 'Pat Renamed' });
    await w.settle();
    expect(contacts(w).map((c) => c.properties)).toMatchObject([
      { stripe_customer_id: id, lastname: 'Renamed', email: OLD }, { stripe_customer_id: other.id, email: NEW },
    ]);
    expect((await incidents()).map((i) => i.cause)).toEqual(['EMAIL_CONFLICT']);
  }, 60_000);
}

it('a customer that shared a contact got its own and that was never noted: it keeps it, and its deal follows', async () => {
  for (const then of ['changes email again', 'is deleted']) {
    const w: World = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 33, stopHere: () => contacts(w).length > 1 });
    const s = w.stripe.admin;
    const owner = s.createCustomer({ name: 'Pat Owner', email: OLD });
    const { id } = s.createCustomer({ name: 'Pat First', email: OLD });
    pay(w, id);
    await w.settle();
    expect(contacts(w)).toHaveLength(1);
    s.updateCustomer(id, { email: 'pat.between@example.test' });
    w.faults.inject('worker_crash');
    while (!w.faults.truth()[0]!.endedAt) expect(await w.step()).toBe(true);
    expect(contacts(w)).toHaveLength(2);
    if (then === 'is deleted') s.deleteCustomer(id);
    else {
      s.updateCustomer(id, { email: NEW });
      s.createCustomer({ name: 'Pat Second', email: NEW });
    }
    await w.settle();
    expect(contacts(w).map((c) => c.properties), then).toMatchObject([
      { stripe_customer_id: owner.id, email: OLD },
      { stripe_customer_id: id, ...(then === 'is deleted' ? { stripe_customer_deleted: 'true' } : { email: NEW }) },
    ]);
    expect(w.hubspot.admin.snapshot().associations.map((a) => a.contactId)).toEqual([contacts(w)[1]!.id]);
    expect(checkWorld(w)).toEqual(CLEAN);
    expect(await incidents()).toEqual([]);
    await db.clear();
  }
}, 60_000);

it('the owner of a shared contact was never noted, and both change to one email: they stay on that contact', async () => {
  const { w, id } = await unnoted('the worker stopped');
  const second = w.stripe.admin.createCustomer({ name: 'Pat Second', email: OLD });
  while (!(await linked()).length) expect(await w.step()).toBe(true);
  w.stripe.admin.updateCustomer(second.id, { email: NEW });
  w.stripe.admin.updateCustomer(id, { email: NEW });
  await w.settle();
  expect(contacts(w).map((c) => c.properties)).toMatchObject([{ stripe_customer_id: id, email: NEW }]);
  expect(checkWorld(w)).toEqual(CLEAN);
  expect(await incidents()).toEqual([]);
}, 60_000);

it('a customer deleted before it ever reached HubSpot gets no contact and raises no incident, its payment included', async () => {
  const w = await createWorld({ sql: db.sql, clock: createManualClock(), seed: 32 });
  const { id } = w.stripe.admin.createCustomer({ name: 'Pat Gone', email: OLD });
  pay(w, id);
  w.stripe.admin.deleteCustomer(id);
  await w.settle();
  expect(contacts(w)).toEqual([]);
  expect(w.hubspot.admin.snapshot().deals).toHaveLength(1);
  expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
  expect(await db.admin`select 1 from incidents`).toHaveLength(0);
}, 60_000);

it('the same while our property is missing in HubSpot: its job is held like the others, not given up', async () => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed: 34 });
  const property = w.hubspot.admin.snapshot().properties.contacts.find((p) => p.name === 'stripe_customer_id')!;
  w.hubspot.admin.archiveProperty('contacts', property.name);
  const gone = w.stripe.admin.createCustomer({ name: 'Pat Gone', email: OLD });
  w.stripe.admin.deleteCustomer(gone.id);
  const live = w.stripe.admin.createCustomer({ name: 'Pat Live', email: NEW });
  for (const until = clock.now().getTime() + 5 * 60_000; clock.now().getTime() < until;) if (!(await w.step())) clock.advance(1_000);
  await w.engine.tick();
  expect(await db.admin`select 1 from jobs where state = 'dead'`).toHaveLength(0);
  expect((await incidents()).map((i) => i.cause)).toEqual(['SCHEMA_DRIFT']);

  await w.hubspot.handle({
    method: 'POST', url: 'https://api.hubapi.com/crm/v3/properties/contacts',
    headers: { authorization: `Bearer ${w.hubspot.admin.issueToken()}` }, body: JSON.stringify(property),
  }, { timeoutMs: 1_000 });
  await w.settle();
  expect(contacts(w).map((c) => c.properties)).toMatchObject([{ stripe_customer_id: live.id, email: NEW }]);
  expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
  expect([...await db.admin`select cause, state from incidents`]).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'resolved' }]);
}, 60_000);
