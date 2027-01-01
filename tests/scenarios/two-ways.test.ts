// Two ways on: one job reads the customer and its contact as they are now and brings both in line.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { withTenant } from '../../src/db/pool.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import type { Owner, Policy } from '../../src/mapping/reconcile.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { raw } from '../helpers/remembered.ts';
import {
  address, CLEAN, contactOf, customerOf, every, failed, FULL, H, incidents, inHubspot, inStripe, OWNERS, POLICIES, S, sides, start, waiting,
} from '../helpers/two-ways.ts';
import type { Sides, Started } from '../helpers/two-ways.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

// SPEC.md's table, for a field that both sides held alike before.
const table = (owner: Owner, policy: Policy, was: string, s: string, h: string): [string, string] | 'ask' => {
  if (s === h) return [s, h];
  if (!was && !s) return owner === 'stripe' ? [s, h] : [h, h];
  if (!was && !h) return owner === 'hubspot' ? [s, h] : [s, s];
  if (owner !== 'both') return owner === 'stripe' ? [s, s] : [h, h];
  if (h === was) return [s, s];
  if (s === was) return [h, h];
  return policy === 'ask' ? 'ask' : policy === 'stripe_wins' ? [s, s] : [h, h];
};
const WAS = { name: 'Mira Van Oost', phone: '555-0101', city: 'Tarnby' };
const EMPTY = { name: '', phone: '', city: '' };

for (const owner of OWNERS) {
  for (const policy of POLICIES) {
    it(`${owner}, ${policy}: an edit and an emptied field in Stripe, in HubSpot and in both end as the table says, and nothing goes round`, async () => {
      const x = await start(db, 71, owner, policy);
      const cases = [WAS, EMPTY].flatMap((was) => [was, S, EMPTY].flatMap((s) => [was, H, S, EMPTY].map((h) => ({ was, s, h }))))
        .filter((c, i, all) => all.findIndex((d) => JSON.stringify(d) === JSON.stringify(c)) === i)
        .map((c, i) => ({ ...c, id: x.s.createCustomer({ email: `p${i}@example.test`, name: c.was.name || null, phone: c.was.phone || null, address: address(c.was.city || null, 'DK') }).id }));
      await x.w.settle();
      for (const { id, s, h } of cases) {
        inStripe(x.w, id, s);
        inHubspot(x.w, id, h);
      }
      const ids = cases.map((c) => c.id);
      const ends = async () => {
        for (const { id, was, s, h } of cases) {
          const want: Partial<Sides> = {};
          const ask: object[] = [];
          for (const f of ['name', 'phone', 'city'] as const) {
            const end = table(owner, policy, was[f], s[f], h[f]);
            if (end === 'ask') ask.push({ field: f, stripe: s[f], hubspot: h[f] });
            want[f] = end === 'ask' ? [s[f], h[f]] : end;
          }
          const what = JSON.stringify({ was, s, h });
          expect(sides(x.w, id), what).toEqual(want);
          expect(await waiting(db, id), what).toEqual(ask.length ? ask : null);
          expect(customerOf(x.w, id).address, what).toMatchObject({ line1: 'Kaj 1', country: 'DK' });
          // Where both sides agree now, that is what is remembered of HubSpot.
          const { firstname, lastname, phone, city } = contactOf(x.w, id).properties;
          const now: Record<keyof Sides, object> = { name: { firstname: firstname ?? '', lastname: lastname ?? '' }, phone: { phone: phone ?? '' }, city: { city: city ?? '' } };
          for (const f of ['name', 'phone', 'city'] as const) {
            if (want[f]![0] === want[f]![1]) expect((await raw(db, x.w))[id]!.hubspot, what).toMatchObject(now[f]);
          }
        }
      };
      await x.run(...ids);
      await x.quiet(...ids);
      await ends();
      expect(await incidents(db)).toEqual([]);
      const asked = checkWorld(x.w, every(owner)).mismatched;
      if (policy !== 'ask' || owner !== 'both') expect(asked).toEqual([]);
      else {
        expect(asked.length).toBeGreaterThan(0);
        // A person settles one on either side: it is off the file at the next job.
        for (const { id, s } of cases) inHubspot(x.w, id, s);
        await x.run(...ids);
        await x.quiet(...ids);
        expect(await db.admin`select 1 from links where waiting is not null`).toHaveLength(0);
        expect(checkWorld(x.w, every(owner))).toEqual(CLEAN);
      }
    }, 120_000);
  }
}

it('what waits for a person is readable by that customer only, and one way without a switch is what everybody has', async () => {
  const x = await start(db, 72);
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  inStripe(x.w, c.id, { phone: S.phone });
  inHubspot(x.w, c.id, { phone: H.phone });
  await x.run(c.id);
  const mine = (tenantId: string) => withTenant(db.sql, tenantId, (tx) => tx`select waiting from links where waiting is not null`);
  expect([...await mine(x.w.tenantId)]).toEqual([{ waiting: [{ field: 'phone', stripe: S.phone, hubspot: H.phone }] }]);
  const other = await start(db, 73, null);
  expect(await mine(other.w.tenantId)).toHaveLength(0);
  expect((await db.admin`select two_way, field_settings, clash_rule from tenants where id = ${other.w.tenantId}`)[0])
    .toEqual({ two_way: false, field_settings: {}, clash_rule: 'ask' });
  for (const wrong of ["field_settings = '{\"phone\": \"mine\"}'", "field_settings = '[]'", "clash_rule = 'coin'"]) {
    await expect(db.admin.unsafe(`update tenants set ${wrong}`)).rejects.toThrow(/check constraint/);
  }
}, 60_000);

// ---------- nothing false goes to Stripe ----------

const stripeWrites = (x: Started) => x.writes.filter((r) => r.call.startsWith('stripe'));

it("a customer that shares another one's contact changes neither side", async () => {
  for (const owner of ['hubspot', 'both'] as const) {
    const x = await start(db, 80, owner, 'hubspot_wins');
    const first = x.s.createCustomer(FULL);
    await x.w.settle();
    const second = x.s.createCustomer({ email: FULL.email, name: 'Other Name', phone: '555-0999' });
    await x.w.settle();
    inHubspot(x.w, first.id, { phone: H.phone, city: H.city });
    const [before, contact] = [customerOf(x.w, second.id), contactOf(x.w, first.id).properties];
    x.writes.length = 0;
    await x.run(second.id);
    expect(x.writes).toEqual([]);
    expect(customerOf(x.w, second.id)).toEqual(before);
    expect(contactOf(x.w, first.id).properties).toEqual(contact);
    await x.run(first.id);
    await x.quiet(first.id, second.id);
    expect(sides(x.w, first.id)).toMatchObject({ phone: [H.phone, H.phone], city: [H.city, H.city] });
    expect(customerOf(x.w, second.id)).toEqual(before);
    await db.clear();
  }
}, 60_000);

it('the old email of a contact that waits for a new one does not go to Stripe, and one that a person types there does', async () => {
  for (const policy of POLICIES) {
    const x = await start(db, 81, 'both', policy);
    const first = x.s.createCustomer({ ...FULL, email: 'pat@example.test' });
    const other = x.s.createCustomer({ ...FULL, email: 'robin@example.test' });
    await x.w.settle();
    x.s.updateCustomer(other.id, { email: 'pat@example.test', phone: S.phone });
    await x.w.settle();
    for (let i = 0; i < 3; i++) {
      x.clock.advance(10_000);
      await x.run(other.id);
    }
    expect(stripeWrites(x)).toEqual([]);
    expect(customerOf(x.w, other.id).email).toBe('pat@example.test');
    expect(contactOf(x.w, other.id).properties).toMatchObject({ email: 'robin@example.test', phone: S.phone });
    expect(await incidents(db)).toEqual([{ cause: 'EMAIL_CONFLICT', state: 'open' }]);
    if (policy === 'ask') {
      x.h.updateContact(contactOf(x.w, other.id).id, { email: 'typed@example.test' });
      await x.run(other.id);
      expect(customerOf(x.w, other.id).email).toBe('typed@example.test');
    } else {
      x.s.updateCustomer(first.id, { email: 'pat.new@example.test' });
      await x.w.settle();
      expect(contactOf(x.w, other.id).properties.email).toBe('pat@example.test');
    }
    await x.quiet(first.id, other.id);
    expect(checkWorld(x.w, every('both'))).toEqual(CLEAN);
    expect(await incidents(db)).toEqual([{ cause: 'EMAIL_CONFLICT', state: 'resolved' }]);
    await db.clear();
  }
}, 60_000);

it.each(['is away', 'was restored', 'was made anew'] as const)('a field that %s in HubSpot empties nothing in Stripe, whether Slipway saw it go or not', async (how) => {
  for (const owner of ['hubspot', 'both'] as const) {
    for (const seen of [true, false]) {
      const x = await start(db, 82, owner, 'hubspot_wins');
      const c = x.s.createCustomer(FULL);
      await x.w.settle();
      const admin = createHubSpotClient({ transport: x.w.hubspot.handle, token: x.h.issueToken(), clock: x.clock, onAttempt: () => {} });
      for (const name of ['phone', 'lastname']) x.h.archiveProperty('contacts', name);
      if (seen) {
        x.clock.advance(31_000);
        await x.w.engine.tick();
      }
      if (how === 'was restored') for (const name of ['phone', 'lastname']) x.h.restoreProperty('contacts', name);
      if (how === 'was made anew') for (const name of ['phone', 'lastname']) await admin.createProperty('contacts', { name, label: name, type: 'string', fieldType: 'text', groupName: 'any' });
      inHubspot(x.w, c.id, { city: H.city });
      await x.run(c.id);
      if (how === 'is away') {
        // As today: HubSpot refuses the write that names the field, the incident opens, and the job waits.
        await x.w.engine.tick();
        expect(await incidents(db)).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'open' }]);
        expect(customerOf(x.w, c.id)).toMatchObject({ name: FULL.name, phone: FULL.phone });
        for (const name of ['phone', 'lastname']) x.h.restoreProperty('contacts', name);
      }
      await x.w.settle();
      await x.quiet(c.id);
      expect(customerOf(x.w, c.id), `${owner}, ${seen}`).toMatchObject({ name: FULL.name, phone: FULL.phone, address: { city: H.city } });
      const filled = how !== 'was made anew' || owner === 'both';
      expect(contactOf(x.w, c.id).properties.phone || '').toBe(filled ? FULL.phone : '');
      // One that a person empties once it is back is a change like any other.
      if (filled) {
        inHubspot(x.w, c.id, { phone: '' });
        await x.run(c.id);
        expect(customerOf(x.w, c.id).phone).toBeNull();
      }
      await db.clear();
    }
  }
}, 120_000);

it('a field that changed in Stripe while it was away in HubSpot is no clash with its restored value', async () => {
  const x = await start(db, 83, 'both', 'hubspot_wins');
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  x.h.archiveProperty('contacts', 'phone');
  x.clock.advance(31_000);
  await x.w.engine.tick();
  inStripe(x.w, c.id, { phone: S.phone });
  await x.run(c.id);
  x.h.restoreProperty('contacts', 'phone');
  x.clock.advance(60_000);
  while (await x.w.step()); // before the look at HubSpot's fields
  await x.w.settle();
  expect(sides(x.w, c.id).phone).toEqual([S.phone, S.phone]);
}, 60_000);

it('a name of one word that changes while the last name is away in HubSpot waits for that field, on whichever side it changed', async () => {
  const [one, renamed] = ['Ada', 'Eva'];
  for (const owner of OWNERS) {
    for (const seen of [true, false]) {
      const x = await start(db, 90, owner, 'hubspot_wins');
      const c = x.s.createCustomer({ ...FULL, name: one });
      await x.w.settle();
      x.h.archiveProperty('contacts', 'lastname');
      if (seen) {
        x.clock.advance(31_000);
        await x.w.engine.tick();
      }
      // Another change does not wait: of the name there is nothing to do.
      inStripe(x.w, c.id, { city: S.city });
      inHubspot(x.w, c.id, { city: S.city });
      await x.run(c.id);
      expect(await failed(db)).toBe(false);

      if (owner === 'stripe') inStripe(x.w, c.id, { name: renamed, phone: S.phone });
      else x.h.updateContact(contactOf(x.w, c.id).id, { firstname: renamed, phone: S.phone });
      await x.run(c.id);
      await x.w.engine.tick();
      expect(await failed(db), `${owner}, ${seen}`).toBe(true);
      expect(await incidents(db)).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'open' }]);
      x.h.restoreProperty('contacts', 'lastname');
      await x.w.settle(); // nobody asks for a job: the one that waits does it
      expect(sides(x.w, c.id), `${owner}, ${seen}`).toEqual({ name: [renamed, renamed], phone: [S.phone, S.phone], city: [S.city, S.city] });
      await x.quiet(c.id);
      expect((await incidents(db)).map((i) => i.state)).toEqual(['resolved']);
      await db.clear();
    }
  }
}, 120_000);

it('a contact that was deleted in HubSpot is made again with all that Stripe has, and nothing is emptied there', async () => {
  for (const owner of OWNERS) {
    const x = await start(db, 84, owner, 'hubspot_wins');
    const c = x.s.createCustomer(FULL);
    x.s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur' });
    await x.w.settle();
    const old = contactOf(x.w, c.id).id;
    const before = customerOf(x.w, c.id);
    x.h.deleteContact(old);
    await x.run(c.id);
    await x.quiet(c.id);
    expect(contactOf(x.w, c.id).id).not.toBe(old);
    expect(customerOf(x.w, c.id)).toEqual(before);
    expect(checkWorld(x.w, every(owner))).toEqual(CLEAN);
    expect(x.h.snapshot().associations).toHaveLength(1);
    expect(sides(x.w, c.id)).toEqual({ name: [FULL.name, FULL.name], phone: [FULL.phone, FULL.phone], city: ['Tarnby', 'Tarnby'] });
    await db.clear();
  }
}, 60_000);

it('a customer that takes over the contact of a deleted one gets none of its details, until a person types something there', async () => {
  for (const owner of ['hubspot', 'both'] as const) {
    const x = await start(db, 85, owner, 'hubspot_wins');
    const first = x.s.createCustomer(FULL);
    await x.w.settle();
    const second = x.s.createCustomer({ email: FULL.email, name: 'Ada' });
    await x.w.settle();
    const before = customerOf(x.w, second.id);
    x.s.deleteCustomer(first.id);
    await x.w.settle();
    await x.quiet(second.id);
    expect(customerOf(x.w, second.id)).toEqual(before);
    expect(contactOf(x.w, second.id).properties).toMatchObject({ firstname: 'Ada', lastname: 'Van Oost', phone: FULL.phone });
    inHubspot(x.w, second.id, { phone: H.phone });
    await x.run(second.id);
    await x.quiet(second.id);
    expect(customerOf(x.w, second.id)).toEqual({ ...before, phone: H.phone });
    await db.clear();
  }
}, 60_000);

it('a customer that is deleted in Stripe marks its contact and gets nothing from it, also with a write to it under way', async () => {
  const x = await start(db, 86);
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  inHubspot(x.w, c.id, { phone: H.phone });
  const real = x.w.stripe.handle;
  x.w.stripe.handle = async (req, o) => {
    if (req.method === 'POST') {
      x.w.stripe.handle = real;
      x.s.deleteCustomer(c.id);
    }
    return real(req, o);
  };
  await x.run(c.id);
  await x.w.settle();
  expect(contactOf(x.w, c.id).properties).toMatchObject({ stripe_customer_deleted: 'true', phone: H.phone });
  expect(await db.admin`select 1 from sending`).toHaveLength(0);
  expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
  expect(await incidents(db)).toEqual([]);
}, 60_000);

// ---------- what one way gets wrong ----------

it("Stripe's 'Quill' beside an empty first name and the last name 'Quill' in HubSpot stays 'Quill', and is 'Ada' once it is renamed", async () => {
  for (const owner of ['stripe', 'both'] as const) {
    const x = await start(db, 87, owner);
    x.h.createContact({ email: 'quill@example.test', lastname: 'Quill' });
    const c = x.s.createCustomer({ email: 'quill@example.test', name: 'Quill' });
    await x.w.settle();
    await x.quiet(c.id);
    expect(sides(x.w, c.id).name).toEqual(['Quill', 'Quill']);
    expect(contactOf(x.w, c.id).properties).toMatchObject({ lastname: 'Quill' });
    x.s.updateCustomer(c.id, { name: 'Ada' });
    await x.w.settle();
    await x.quiet(c.id);
    expect(sides(x.w, c.id).name).toEqual(['Ada', 'Ada']);
    await db.clear();
  }
}, 60_000);

it.each(['is down', 'refuses the write'] as const)('a phone and last name typed in HubSpot before the first sync stay when Stripe had such values and lost them while HubSpot %s', async (how) => {
  for (const owner of OWNERS) {
    const x = await start(db, 88, owner);
    x.h.createContact({ email: FULL.email, firstname: 'Mira', lastname: 'Quill', phone: H.phone });
    x.clock.advance(11_000);
    const real = x.w.hubspot.handle;
    if (how === 'refuses the write') {
      x.w.hubspot.handle = async (req, o) => (req.method === 'PATCH' ? { status: 503, headers: {}, body: '' } : real(req, o));
    } else x.w.faults.inject('provider_down');
    const c = x.s.createCustomer(FULL);
    await x.run(c.id);
    expect(await failed(db)).toBe(true);
    x.s.updateCustomer(c.id, { name: 'Mira', phone: null });
    x.w.hubspot.handle = real;
    if (how === 'is down') await x.w.cure('provider_down');
    await x.w.settle();
    await x.quiet(c.id);
    expect(contactOf(x.w, c.id).properties).toMatchObject({ firstname: 'Mira', lastname: 'Quill', phone: H.phone });
    expect(customerOf(x.w, c.id)).toMatchObject(owner === 'stripe' ? { name: 'Mira', phone: null } : { name: 'Mira Quill', phone: H.phone });
    await db.clear();
  }
}, 60_000);
