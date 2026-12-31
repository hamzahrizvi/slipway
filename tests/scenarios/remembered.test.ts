// Each link remembers what Stripe had and what HubSpot has, field by field, as they were at its last sync.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { held, remembered } from '../helpers/remembered.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const world = (seed: number, stopHere?: () => boolean) => createWorld({ sql: db.sql, clock: createManualClock(), seed, stopHere });
const contactOf = (w: World, id: string) => w.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === id)!;

it('every mapped field is remembered as each side has it, an empty one included', async () => {
  const w = await world(41);
  w.hubspot.admin.createContact({ email: 'ines@example.test', phone: '555-0199', firstname: 'I.' });
  const s = w.stripe.admin;
  const c = s.createCustomer({ email: 'Ines@Example.test', name: 'Ines Varga' });
  const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await w.settle();
  expect((await remembered(db, w))[c.id]).toEqual({
    stripe: { stripe_customer_id: c.id, email: 'Ines@Example.test', firstname: 'Ines', lastname: 'Varga', phone: '', city: '', country: '' },
    hubspot: { stripe_customer_id: c.id, email: 'ines@example.test', firstname: 'Ines', lastname: 'Varga', phone: '555-0199', city: '', country: '' },
  });
  s.refund(p.id, 900);
  await w.settle();
  const deal = { stripe_payment_intent_id: p.id, amount: '40.00', deal_currency_code: 'EUR', dealname: 'Order 1', closedate: String(p.created * 1000) };
  expect((await remembered(db, w))[p.id]).toEqual({ stripe: deal, hubspot: deal });

  // Emptied in Stripe is told apart from never filled: the last name is '' on both sides now, the phone only in Stripe.
  s.updateCustomer(c.id, { name: 'Ines' });
  await w.settle();
  expect((await remembered(db, w))[c.id]).toMatchObject({ stripe: { lastname: '', phone: '' }, hubspot: { lastname: '', phone: '555-0199' } });
  expect(await remembered(db, w)).toEqual(held(w));
}, 60_000);

it('what a person changes right after our write is not remembered as ours, and remembering takes no call of its own', async () => {
  const w = await world(50);
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    if (req.url.endsWith('/upsert')) w.hubspot.admin.updateContact(JSON.parse(res.body).results[0].id, { firstname: 'Edited', city: 'Newtown' });
    return res;
  };
  const c = w.stripe.admin.createCustomer({ email: 'ines@example.test', name: 'Ines Varga' });
  await w.settle();
  expect(contactOf(w, c.id).properties).toMatchObject({ firstname: 'Edited', city: 'Newtown' });
  expect((await remembered(db, w))[c.id]!.hubspot).toMatchObject({ firstname: 'Ines', city: '' });
  const calls = (await db.admin`select route from attempts where provider = 'hubspot' and job_id is not null order by id`).map((r) => r.route);
  expect(calls).toEqual(['POST /crm/v3/objects/contacts/search', 'POST /crm/v3/objects/contacts/batch/upsert']);
}, 60_000);

it('text that is no proper Unicode does not stop a sync, and is remembered as it is', async () => {
  const w = await world(42);
  const c = w.stripe.admin.createCustomer({ email: 'half@example.test', name: 'Half\ud83d Nul\u0000l' });
  await w.settle();
  expect((await remembered(db, w))[c.id]).toMatchObject({ stripe: { firstname: 'Half\ud83d', lastname: 'Nul\u0000l' } });
  expect(await remembered(db, w)).toEqual(held(w));
}, 60_000);

it('a field that was removed in HubSpot is remembered as empty there on every record, not as what a person emptied', async () => {
  const w = await world(49);
  const s = w.stripe.admin;
  const plain = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain', phone: '555-0101' });
  const odd = s.createCustomer({ email: 'odd@example.test', name: 'Odd\ud83d Name', phone: '555-0102' });
  const p = s.createSucceededPayment({ customer: plain.id, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await w.settle();
  const before = await remembered(db, w);

  w.hubspot.admin.archiveProperty('contacts', 'phone');
  s.createCustomer({ email: 'new@example.test', name: 'New One', phone: '555-0103' });
  for (let i = 0; i < 50 && (await w.step()); i++);
  const now = await remembered(db, w);
  expect(now[plain.id]).toEqual({ stripe: before[plain.id]!.stripe, hubspot: { ...before[plain.id]!.hubspot, phone: '' } });
  expect(now[odd.id]).toEqual({ stripe: before[odd.id]!.stripe, hubspot: { ...before[odd.id]!.hubspot, phone: '' } });
  expect(now[p.id]).toEqual(before[p.id]);
}, 60_000);

const quiet: [string, (w: World, customer: string) => void][] = [
  ['nothing happens', () => {}],
  ['a customer is added', (w) => { w.stripe.admin.createCustomer({ email: 'new@example.test', name: 'New One' }); }],
  ['a payment without a description is taken', (w, customer) => { w.stripe.admin.createSucceededPayment({ customer, amount: 900, currency: 'eur' }); }],
];
for (const minutes of [0, 2]) {
  it.each(quiet)(`a field removed for ${minutes} minutes in which no write is refused is remembered as empty on every deal while it is away, and with its old value once it is restored: %s`, async (_, meanwhile) => {
    const clock = createManualClock();
    const w = await createWorld({ sql: db.sql, clock, seed: 51 });
    const s = w.stripe.admin;
    const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
    const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: 'Order 1' });
    await w.settle();
    expect((await remembered(db, w))[p.id]!.hubspot.dealname).toBe('Order 1');

    w.faults.inject('schema_drift');
    meanwhile(w, c.id);
    if (minutes) {
      await w.settle(); // while the field is still away
      expect(await remembered(db, w)).toEqual(held(w));
      expect((await remembered(db, w))[p.id]).toMatchObject({ stripe: { dealname: 'Order 1' }, hubspot: { dealname: '' } });
      clock.advance(minutes * 60_000);
    }
    await w.cure('schema_drift');
    const after = s.createSucceededPayment({ customer: c.id, amount: 1_900, currency: 'eur', description: 'Order 2' });
    await w.settle();
    const now = await remembered(db, w);
    expect(now).toEqual(held(w));
    expect(now[p.id]).toMatchObject({ stripe: { dealname: 'Order 1' }, hubspot: { dealname: 'Order 1' } });
    expect(now[after.id]!.hubspot.dealname).toBe('Order 2');
    expect(await db.admin`select 1 from attempts where error_class is not null`).toHaveLength(0);
    expect(await db.admin`select 1 from incidents`).toHaveLength(0);
  }, 60_000);
}

it('a value that a person empties stays remembered, because the field is still there', async () => {
  const w = await world(52);
  const c = w.stripe.admin.createCustomer({ email: 'ada@example.test', name: 'Ada Plain', phone: '555-0101' });
  await w.settle();
  const before = await remembered(db, w);
  w.hubspot.admin.updateContact(contactOf(w, c.id).id, { phone: '' });
  await w.settle();
  expect(await remembered(db, w)).toEqual(before);
}, 60_000);

it('looking for removed fields leaves no trace, a refused look included, and is done again when HubSpot answers', async () => {
  const w = await world(53);
  const lists: number[] = [];
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    if (req.method === 'GET' && req.url.includes('/properties/')) lists.push(res.status);
    return res;
  };
  const c = w.stripe.admin.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  const p = w.stripe.admin.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await w.settle();
  const calls = () => db.admin`select route from attempts where provider = 'hubspot' order by id`;
  const before = [...await calls()];
  w.faults.inject('auth_expired');
  await w.settle();
  expect(lists).toContain(401);
  expect([...await calls()]).toEqual(before);
  expect(await db.admin`select 1 from incidents`).toHaveLength(0);

  w.faults.inject('schema_drift');
  await w.cure('auth_expired');
  await w.settle();
  expect(lists.at(-1)).toBe(200);
  expect((await remembered(db, w))[p.id]!.hubspot.dealname).toBe('');
}, 60_000);

for (const fault of Object.keys(FAULT_TRUTH) as FaultId[]) {
  it(`${fault}: once it is over, what is remembered is what the two sides hold`, async () => {
    const clock = createManualClock();
    const w = await createWorld({ sql: db.sql, clock, seed: 43 });
    const s = w.stripe.admin;
    let n = 0;
    const next = <T>(made: T): T => { clock.advance(2_000); n++; return made; };
    const add = (email = `Person${n}@example.test`) =>
      next(s.createCustomer({ email, name: `Person Number${n}`, phone: `555-01${n}`, address: { city: 'Oldtown', country: 'NL' } as never }));
    const pay = (customer: string) => next(s.createSucceededPayment({ customer, amount: 1_000 + n, currency: 'usd', description: `Order ${n}` }));
    const work = (of: { id: string }[], paid: { id: string }[]) => {
      s.updateCustomer(of[0]!.id, next({ name: `Renamed Person${n}`, email: `New${n}@example.test` }));
      s.updateCustomer(of[1]!.id, next({ phone: null, name: 'Single' }));
      s.deleteCustomer(next(of[2]!).id);
      s.refund(next(paid[0]!).id, 300);
      pay(of[3]!.id);
      pay(add().id);
      add(s.snapshot().customers.find((c) => c.id === of[3]!.id)!.email!); // shares that one's contact
    };
    const first = [add(), add(), add(), add()];
    const paid = first.map((c) => pay(c.id));
    for (let i = 0; i < 500 && (await w.step()); i++);
    work(first, paid);
    const later = [add(), add(), add(), add()];
    const paidLater = later.map((c) => pay(c.id));
    for (let i = 0; i < 500 && (await w.step()); i++);

    w.faults.inject(fault);
    work(later, paidLater);
    for (let i = 0; i < 500 && (await w.step()); i++);
    await w.cure(fault);
    await w.settle();

    expect(w.faults.truth().every((t) => t.endedAt)).toBe(true);
    expect(checkWorld(w)).toEqual(CLEAN);
    const now = await remembered(db, w);
    expect(now).toEqual(held(w));
    expect(Object.values(now).filter((r) => r === null)).toHaveLength(4); // two deleted, two on another one's contact
  }, 120_000);
}

/** Everything a contact or deal ever held, by Stripe id. */
function recordOf(w: World) {
  const seen: Record<string, Set<string>> = {};
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    for (const id of Object.keys(held(w)).filter((x) => x.startsWith('cus_') && contactOf(w, x))) {
      for (const [k, v] of Object.entries(held(w)[id]!.hubspot)) (seen[`${id}.${k}`] ??= new Set()).add(v);
    }
    return res;
  };
  /** The remembered values of a contact that HubSpot never had. */
  return async () => Object.entries(await remembered(db, w)).filter(([id]) => id.startsWith('cus_'))
    .flatMap(([id, r]) => Object.entries(r?.hubspot ?? {}).filter(([k, v]) => !seen[`${id}.${k}`]?.has(v)).map(([k]) => `${id}.${k}`));
}

it('an answer that was lost, or a write that never arrived, leaves what was remembered before', async () => {
  for (const fault of ['timeout_after_success', 'provider_down'] as const) {
    const w = await world(44);
    const never = recordOf(w);
    const c = w.stripe.admin.createCustomer({ email: 'olu@example.test', name: 'Olu Before' });
    await w.settle();
    const before = await remembered(db, w);
    expect(before[c.id]!.hubspot.lastname).toBe('Before');

    w.faults.inject(fault);
    w.stripe.admin.updateCustomer(c.id, { name: 'Olu After' });
    const failed = async () => (await db.admin`select 1 from jobs where last_error is not null and state = 'ready'`).length > 0;
    while (!(await failed())) expect(await w.step()).toBe(true);
    expect(contactOf(w, c.id).properties.lastname).toBe(fault === 'provider_down' ? 'Before' : 'After');
    expect(await remembered(db, w)).toEqual(before);
    expect(await never()).toEqual([]);

    await w.cure(fault);
    await w.settle();
    expect((await remembered(db, w))[c.id]!.hubspot.lastname).toBe('After');
    expect(await remembered(db, w)).toEqual(held(w));
    await db.clear();
  }
}, 60_000);

it('a worker that stops at any point of a job never leaves a value that HubSpot did not get', async () => {
  let kept = 0; // stops after the write and before it was noted
  for (const kind of ['customer', 'payment']) {
    for (let at = 0, last = false; !last; at++) {
      let asked = 0;
      const w = await world(45, () => asked++ === at);
      const never = recordOf(w);
      const s = w.stripe.admin;
      const c = s.createCustomer({ email: 'olu@example.test', name: 'Olu Before' });
      const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur' });
      await w.settle();
      const before = await remembered(db, w);
      if (kind === 'customer') s.updateCustomer(c.id, { name: 'Olu After', email: 'olu.new@example.test' });
      else s.refund(p.id, 900);
      w.faults.inject('worker_crash');
      while (w.faults.truth()[0]!.endedAt === null) expect(await w.step()).toBe(true);
      last = asked <= at;

      const now = await remembered(db, w);
      expect(await never()).toEqual([]);
      const wrote = held(w);
      for (const id of [c.id, p.id]) expect([before[id], wrote[id]], `${kind}, stopped at point ${at}`).toContainEqual(now[id]);
      if (JSON.stringify(wrote) !== JSON.stringify(before) && JSON.stringify(now) === JSON.stringify(before)
        && (contactOf(w, c.id).properties.lastname === 'After'
          || w.hubspot.admin.snapshot().deals[0]!.properties.amount === '40.00')) kept++;
      await w.settle();
      expect(await remembered(db, w)).toEqual(held(w));
      await db.clear();
    }
  }
  expect(kept).toBeGreaterThan(1);
}, 120_000);

it('a customer that shares a contact has nothing remembered, also when it had a contact of its own, and gets it when it has one', async () => {
  const w = await world(46);
  const s = w.stripe.admin;
  const first = s.createCustomer({ email: 'pat@example.test', name: 'Pat First' });
  const second = s.createCustomer({ email: 'pat@example.test', name: 'Pat Second' });
  await w.settle();
  expect(contactOf(w, second.id)).toBeUndefined();
  expect(await remembered(db, w)).toEqual({ ...held(w), [second.id]: null });
  expect((await remembered(db, w))[first.id]).not.toBeNull();

  s.updateCustomer(first.id, { email: 'pat.new@example.test' });
  await w.settle();
  expect((await remembered(db, w))[second.id]!.hubspot).toMatchObject({ lastname: 'Second', email: 'pat@example.test' });

  // Its own contact goes, and it changes to the email of the first: from now on it shares again.
  w.hubspot.admin.deleteContact(contactOf(w, second.id).id);
  s.deleteCustomer(first.id);
  await w.settle();
  s.updateCustomer(second.id, { email: 'pat.new@example.test' });
  await w.settle();
  expect(await remembered(db, w)).toEqual(held(w));
  expect((await remembered(db, w))[first.id]).toBeNull();
}, 60_000);

it('an email that another contact has is not remembered as written, and is once it could be', async () => {
  const w = await world(47);
  const s = w.stripe.admin;
  const first = s.createCustomer({ email: 'pat@example.test', name: 'Pat First' });
  const other = s.createCustomer({ email: 'robin@example.test', name: 'Robin Other' });
  await w.settle();
  s.updateCustomer(other.id, { email: 'pat@example.test', name: 'Robin Renamed' });
  await w.settle();
  expect((await remembered(db, w))[other.id]).toMatchObject({
    stripe: { email: 'pat@example.test', lastname: 'Renamed' }, hubspot: { email: 'robin@example.test', lastname: 'Renamed' },
  });
  const [link] = await db.admin`select synced_hash, email_held_by from links where stripe_id = ${other.id}`;
  expect(link).toMatchObject({ synced_hash: expect.stringMatching(/^[0-9a-f]{64}$/), email_held_by: contactOf(w, first.id).id });

  s.updateCustomer(first.id, { email: 'pat.new@example.test' });
  await w.settle();
  expect((await remembered(db, w))[other.id]!.hubspot.email).toBe('pat@example.test');
  expect(await remembered(db, w)).toEqual(held(w));
}, 60_000);

it('a database from before this gets it at the next start: its links keep working, and their next sync fills it in', async () => {
  const w = await world(48);
  const s = w.stripe.admin;
  const c = s.createCustomer({ email: 'olu@example.test', name: 'Olu Before' });
  const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur' });
  await w.settle();
  await db.admin`alter table links drop column remembered`;
  await db.admin`delete from schema_migrations where name = '011_remembered.sql'`;
  const before = [...await db.admin`select * from links order by id`];
  expect(await migrate(db.admin)).toEqual(['011_remembered.sql']);
  expect([...await db.admin`select * from links order by id`]).toEqual(before.map((r) => ({ ...r, remembered: null })));

  const p2 = s.createSucceededPayment({ customer: c.id, amount: 900, currency: 'eur' }); // uses the old link and leaves it
  await w.settle();
  expect(await remembered(db, w)).toEqual({ ...held(w), [c.id]: null, [p.id]: null });
  expect((await remembered(db, w))[p2.id]).not.toBeNull();
  s.updateCustomer(c.id, { name: 'Olu After' });
  s.refund(p.id, 900);
  await w.settle();
  expect(await remembered(db, w)).toEqual(held(w));
  expect(w.hubspot.admin.snapshot().contacts).toHaveLength(1);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);
