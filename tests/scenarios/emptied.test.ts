// A value that is emptied in Stripe is emptied in HubSpot. One that Stripe never had wipes nothing there.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { GATE_TITLES } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { held, remembered } from '../helpers/remembered.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const start = async (seed: number, stopHere?: () => boolean) => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed, stopHere });
  return { w, clock, s: w.stripe.admin, h: w.hubspot.admin };
};
const contactOf = (w: World, id: string) => w.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === id)!;
const address = (city: string | null, country: string | null) => ({ line1: null, line2: null, city, state: null, postal_code: null, country });
const FULL = { email: 'mira@example.test', name: 'Mira Van Oost', phone: '555-0101', address: address('Tarnby', 'DK') };
const incidents = async () => [...await db.admin`select cause, state from incidents order by detected_at`];

it.each<[string, object, object]>([
  ['the phone', { phone: null }, { phone: '', lastname: 'Van Oost', city: 'Tarnby' }],
  ['the city', { address: address(null, 'DK') }, { city: '', country: 'DK', phone: '555-0101' }],
  ['the whole address', { address: null }, { city: '', country: '' }],
  ['the last name', { name: 'Mira' }, { firstname: 'Mira', lastname: '' }],
  ['the whole name', { name: '' }, { firstname: '', lastname: '', phone: '555-0101' }],
  ['the email', { email: null }, { email: '', firstname: 'Mira' }],
])('%s emptied in Stripe is empty in HubSpot, and comes back when it is filled again', async (_, change, want) => {
  const { w, s } = await start(21);
  const c = s.createCustomer(FULL);
  await w.settle();
  const before = contactOf(w, c.id).properties;
  s.updateCustomer(c.id, change);
  await w.settle();
  expect(contactOf(w, c.id).properties).toMatchObject(want);
  expect(checkWorld(w)).toEqual(CLEAN);
  expect(await remembered(db, w)).toEqual(held(w));
  s.updateCustomer(c.id, FULL);
  await w.settle();
  expect(contactOf(w, c.id).properties).toEqual(before);
  expect(w.hubspot.admin.snapshot().contacts).toHaveLength(1);
  expect(await incidents()).toEqual([]);
}, 60_000);

it('a payment whose description is emptied in Stripe loses it on the deal at the next refund', async () => {
  const { w, s, h } = await start(22);
  const p = s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await w.settle();
  const real = w.stripe.handle;
  w.stripe.handle = async (req, o) => {
    const res = await real(req, o);
    return req.url.includes(`/payment_intents/${p.id}`) ? { ...res, body: JSON.stringify({ ...JSON.parse(res.body), description: null }) } : res;
  };
  s.refund(p.id, 900);
  await w.settle();
  expect(h.snapshot().deals[0]!.properties).toMatchObject({ amount: '40.00', dealname: '' });
}, 60_000);

it('what someone typed in HubSpot stays while Stripe never had it, at the first sync of a contact that was there already too', async () => {
  const { w, s, h } = await start(23);
  const typed = { phone: '555-0999', city: 'Oldtown', lastname: 'Van Oost' };
  h.createContact({ email: 'mira@example.test', firstname: 'Mira', ...typed });
  const c = s.createCustomer({ email: 'mira@example.test', name: 'Mira' });
  await w.settle();
  expect(contactOf(w, c.id).properties).toMatchObject({ firstname: 'Mira', ...typed });
  s.updateCustomer(c.id, { name: 'Ada' });
  await w.settle();
  expect(contactOf(w, c.id).properties).toMatchObject({ firstname: 'Ada', ...typed });
  s.updateCustomer(c.id, { name: null });
  await w.settle();
  expect(contactOf(w, c.id).properties).toMatchObject({ firstname: '', ...typed });
}, 60_000);

it('a value that someone types after the emptied one arrived stays, whatever changes in Stripe next', async () => {
  const { w, s, h } = await start(24);
  const c = s.createCustomer(FULL);
  await w.settle();
  s.updateCustomer(c.id, { name: 'Mira', phone: null });
  await w.settle();
  const typed = { phone: '555-0999', lastname: 'Quill' };
  h.updateContact(contactOf(w, c.id).id, typed);
  for (const name of ['Ada', 'Eva']) {
    s.updateCustomer(c.id, { name });
    await w.settle();
    expect(contactOf(w, c.id).properties).toMatchObject({ firstname: name, ...typed });
  }
}, 60_000);

/** Something goes wrong while the phone and the last name are on their way to HubSpot, and then Stripe loses both. */
const CAME = { 'at the first sync': false, 'at a later one': true };
for (const [when, known] of Object.entries(CAME)) {
  const begin = async (seed: number, stopHere?: () => boolean) => {
    const x = await start(seed, stopHere);
    const c = x.s.createCustomer(known ? { email: FULL.email, name: 'Mira' } : FULL);
    if (known) {
      await x.w.settle();
      x.s.updateCustomer(c.id, FULL);
    }
    return { ...x, c };
  };
  const emptied = async (w: World, id: string) => {
    w.stripe.admin.updateCustomer(id, { name: 'Mira', phone: null });
    await w.settle();
    const { firstname, lastname, phone } = contactOf(w, id).properties; // a field that never got there is absent
    expect([firstname, lastname || '', phone || '']).toEqual(['Mira', '', '']);
    expect(checkWorld(w)).toEqual(CLEAN);
    expect(await remembered(db, w)).toEqual(held(w));
    expect(await db.admin`select 1 from sending`).toHaveLength(0);
  };

  it(`a value whose answer was lost ${when} and that is emptied before the next try is empty in HubSpot`, async () => {
    const { w, clock, c } = await begin(25);
    w.faults.inject('timeout_after_success');
    while (contactOf(w, c.id)?.properties.phone !== FULL.phone) if (!(await w.step())) clock.advance(1_000);
    await w.cure('timeout_after_success');
    await emptied(w, c.id);
  }, 60_000);

  it(`the same ${when}, when every try was lost and the job was given up`, async () => {
    const { w, clock, c } = await begin(26);
    const real = w.hubspot.handle;
    w.hubspot.handle = async (req, o) => {
      const res = await real(req, o);
      return req.url.endsWith('/upsert') ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR"}' } : res;
    };
    const dead = async () => (await db.admin`select 1 from jobs where state = 'dead'`).length;
    while (!(await dead())) if (!(await w.step())) clock.advance(1_000);
    expect(contactOf(w, c.id).properties.phone).toBe(FULL.phone);
    w.hubspot.handle = real;
    await emptied(w, c.id);
  }, 60_000);

  it(`the same ${when}, wherever in the job the worker stops`, async () => {
    let after = 0; // stops after the write and before it was noted
    for (let at = 0, last = false; !last; at++) {
      let asked = 0;
      const { w, c } = await begin(27, () => asked++ === at);
      w.faults.inject('worker_crash');
      while (w.faults.truth()[0]!.endedAt === null) expect(await w.step()).toBe(true);
      last = asked <= at;
      if (contactOf(w, c.id)?.properties.phone && !(await remembered(db, w))[c.id]?.stripe.phone) after++;
      await emptied(w, c.id);
      await db.clear();
    }
    expect(after).toBeGreaterThan(0);
  }, 120_000);
}

it('a field that is away in HubSpot when Stripe empties it is empty once it is back', async () => {
  const { w, clock, s, h } = await start(28);
  const c = s.createCustomer(FULL);
  await w.settle();
  h.archiveProperty('contacts', 'phone');
  s.updateCustomer(c.id, { phone: null });
  for (let i = 0; i < 20 && (await w.step()); i++);
  await w.engine.tick();
  expect(await incidents()).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'open' }]);
  clock.advance(5_000);
  h.restoreProperty('contacts', 'phone');
  expect(contactOf(w, c.id).properties.phone).toBe(FULL.phone);
  await w.settle();
  expect(contactOf(w, c.id).properties.phone).toBe('');
  expect(await incidents()).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'resolved' }]);
}, 60_000);

it('a customer that shared a contact and takes it over empties what it lost meanwhile', async () => {
  const { w, s } = await start(29);
  const first = s.createCustomer({ email: FULL.email, name: 'Mira Van Oost', phone: '555-0101' });
  await w.settle();
  const second = s.createCustomer({ email: FULL.email, name: 'Mira Van Oost', phone: '555-0101' });
  await w.settle();
  s.updateCustomer(second.id, { name: 'Mira', phone: null });
  await w.settle();
  expect(contactOf(w, first.id).properties).toMatchObject({ lastname: 'Van Oost', phone: '555-0101' }); // the first one's details stand
  s.deleteCustomer(first.id);
  await w.settle();
  expect(contactOf(w, second.id).properties).toMatchObject({ firstname: 'Mira', lastname: '', phone: '' });
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('an email that is emptied comes free for the customer that waits for it', async () => {
  const { w, s } = await start(30);
  const first = s.createCustomer({ email: 'pat@example.test', name: 'Pat First' });
  const other = s.createCustomer({ email: 'robin@example.test', name: 'Robin Other' });
  await w.settle();
  s.updateCustomer(other.id, { email: 'pat@example.test' });
  await w.settle();
  expect(await incidents()).toEqual([{ cause: 'EMAIL_CONFLICT', state: 'open' }]);
  s.updateCustomer(first.id, { email: null });
  await w.settle();
  expect(contactOf(w, first.id).properties.email).toBe('');
  expect(contactOf(w, other.id).properties.email).toBe('pat@example.test');
  expect(await incidents()).toEqual([{ cause: 'EMAIL_CONFLICT', state: 'resolved' }]);
}, 60_000);

it('Break it: a customer renamed from two words to one and back is in sync each time, and Activity has a line for both', async () => {
  const clock = createManualClock();
  let w!: World;
  const app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: { cookie }, payload });
    expect(res.statusCode, `${method} ${url}`).toBe(200);
    return res;
  };
  for (const g of Object.keys(GATE_TITLES)) await call('POST', `/api/golive/${g}/check`, { signedOffBy: 'Ada Example' });
  const wait = liveFor([w], clock);
  await wait(10_000);
  const { id } = w.stripe.admin.snapshot().customers[0]!;
  const contact = contactOf(w, id).id;
  const lines: string[] = [];
  for (const [name, firstname, lastname] of [['Mono', 'Mono', ''], ['Mono Brandvold', 'Mono', 'Brandvold']] as const) {
    await call('PATCH', `/api/lab/customers/${id}`, { name });
    await wait(10_000);
    const state = (await call('GET', '/api/lab')).json();
    expect(state.stripe.customers.find((c: { id: string }) => c.id === id)).toMatchObject({ name, sync: 'in_sync' });
    expect(contactOf(w, id).properties).toMatchObject({ firstname, lastname });
    lines.push(`HubSpot: contact ${name} (${contact}) is up to date with Stripe customer ${id}.`);
    expect(state.feed.filter((l: { text: string }) => l.text.startsWith('HubSpot: ')).map((l: { text: string }) => l.text).reverse()).toEqual(lines);
  }
  expect(checkWorld(w)).toEqual(CLEAN);

  const mapping = (await call('GET', '/api/golive/documents/mapping')).body;
  expect(mapping).toContain('A field that is emptied in Stripe is emptied in HubSpot too.');
  expect(mapping).toContain('One that Stripe never had leaves what is in HubSpot as it is.');
  expect(mapping).not.toContain('also when it was emptied later');
}, 60_000);

it('the comparison finds a value that Stripe lost and HubSpot still has, and leaves alone what Stripe never had', async () => {
  const { w, s, h } = await start(31);
  const c = s.createCustomer(FULL);
  await w.settle();
  s.updateCustomer(c.id, { name: 'Mira', phone: null, address: null });
  await w.settle();
  const contact = contactOf(w, c.id).id;
  h.updateContact(contact, { phone: '555-0999', lastname: 'Quill' });
  expect(checkWorld(w)).toEqual(CLEAN);
  h.updateContact(contact, { phone: FULL.phone, lastname: 'Van Oost', city: 'Tarnby' });
  expect(checkWorld(w)).toEqual({ ...CLEAN, mismatched: ['lastname', 'phone', 'city'].map((k) => `${c.id}.${k}`) });
}, 60_000);
