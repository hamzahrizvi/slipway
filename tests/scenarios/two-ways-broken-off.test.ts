// Two ways on, and the job breaks off: an answer is lost or the worker stops, and people go on typing on both sides.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { TransportError } from '../../src/core/types.ts';
import type { World } from '../../src/core/types.ts';
import { withTenant } from '../../src/db/pool.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import {
  address, CLEAN, contactOf, every, failed, FULL, H, incidents, inHubspot, inStripe, loseAnswer, POLICIES, S, sides, start, waiting,
} from '../helpers/two-ways.ts';
import type { Sides, Started } from '../helpers/two-ways.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

/** Both sides changed since the last sync, a field each, so the job writes to both. */
const BEFORE = { phone: S.phone, name: S.name };
const changeBoth = (w: World, id: string) => {
  inStripe(w, id, BEFORE);
  inHubspot(w, id, { city: H.city });
};
/** What someone types while the job is broken off: over our writes, or where we were about to write. */
const TYPED = {
  'the phone in HubSpot': (w: World, id: string) => inHubspot(w, id, { phone: '555-0909' }),
  'the name in HubSpot': (w: World, id: string) => inHubspot(w, id, { name: 'Eva Quill' }),
  'the city in Stripe': (w: World, id: string) => inStripe(w, id, { city: 'Oldtown' }),
  'an emptied phone in HubSpot': (w: World, id: string) => inHubspot(w, id, { phone: '' }),
  'an emptied city in Stripe': (w: World, id: string) => inStripe(w, id, { city: '' }),
  'the old city in Stripe': (w: World, id: string) => inStripe(w, id, { city: FULL.address.city! }),
};

for (const policy of POLICIES) {
  it(`${policy}: with either answer lost, what a person types before the next try ends as if the job had been done`, async () => {
    for (const lost of ['hubspot', 'stripe'] as const) {
      const x = await start(db, 74, 'both', policy);
      const ends: Record<string, [undisturbed?: object, disturbed?: object]> = {};
      // Without HubSpot's answer Stripe was not written yet: what is typed there then came before our write to it (see the stops).
      const typed = Object.entries({ nothing: () => {}, ...TYPED }).filter(([what]) => lost === 'stripe' || !what.endsWith('in Stripe'));
      for (const disturbed of [0, 1] as const) {
        for (const [what, type] of typed) {
          const c = x.s.createCustomer({ ...FULL, email: `${lost}${disturbed}${what.replaceAll(' ', '.')}@example.test` });
          await x.rest();
          changeBoth(x.w, c.id);
          const from = x.writes.length;
          if (disturbed) loseAnswer(x.w, lost);
          await x.run(c.id);
          expect(await failed(db)).toBe(!!disturbed);
          type(x.w, c.id);
          await x.run(c.id);
          await x.rest();
          (ends[what] ??= [])[disturbed] = { ...sides(x.w, c.id), waiting: await waiting(db, c.id) };
          if (!disturbed || what !== 'nothing') continue;
          // A write that went through is not made again, and one that is tried again has the key it had.
          const calls = x.writes.slice(from).map((r) => r.call);
          expect(calls).toHaveLength(2);
        }
      }
      for (const [what, [undisturbed, disturbed]] of Object.entries(ends)) expect(disturbed, `${lost} lost, then ${what}`).toEqual(undisturbed);
      await db.clear();
    }
  }, 120_000);
}

it('a write to Stripe that is tried again has the same key, and another change never has an earlier one', async () => {
  const x = await start(db, 75);
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  const toStripe = () => x.writes.filter((r) => r.call.startsWith('stripe'));
  // Stripe answers with an error twice and does nothing.
  const real = x.w.stripe.handle;
  let errors = 2;
  x.w.stripe.handle = async (req, o) => {
    if (req.method !== 'POST' || !errors) return real(req, o);
    errors--;
    x.writes.push({ call: `stripe POST ${req.body}`, key: req.headers['idempotency-key'] });
    return { status: 500, headers: {}, body: '{}' };
  };
  inHubspot(x.w, c.id, { phone: H.phone });
  await x.run(c.id);
  await x.w.settle();
  expect(toStripe()).toHaveLength(3);
  expect(new Set(toStripe().map((r) => r.key)).size).toBe(1);
  expect(sides(x.w, c.id).phone).toEqual([H.phone, H.phone]);

  // The same value again after another one, and after a person put the old one back while the answer was lost: new changes.
  for (const phone of [FULL.phone, H.phone]) {
    inHubspot(x.w, c.id, { phone });
    await x.run(c.id);
  }
  await x.quiet(c.id);
  const keys = toStripe().map((r) => r.key);
  expect(keys).toHaveLength(5);
  expect(new Set(keys).size).toBe(3);
  expect(sides(x.w, c.id).phone).toEqual([H.phone, H.phone]);
  expect((await incidents(db)).filter((i) => i.state !== 'resolved')).toEqual([]);
}, 60_000);

it("a change that is wanted again after its answer was lost and a person undid it is a new one, when the field is HubSpot's", async () => {
  const x = await start(db, 76, 'hubspot');
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  inHubspot(x.w, c.id, { phone: H.phone });
  loseAnswer(x.w, 'stripe');
  await x.run(c.id);
  inStripe(x.w, c.id, { phone: FULL.phone });
  await x.w.settle();
  await x.quiet(c.id);
  expect(sides(x.w, c.id).phone).toEqual([H.phone, H.phone]);
  expect(new Set(x.writes.filter((r) => r.call.startsWith('stripe')).map((r) => r.key)).size).toBe(2);
}, 60_000);

/** Runs `begin` for a new customer each time with the worker stopped at the next point of its job, until there is none left. */
const everyStop = async (x: Started, points: { left: number }, one: (n: number, stop: () => Promise<void>) => Promise<void>) => {
  let n = 0;
  for (let last = false; !last; n++) {
    await one(n, async () => {
      points.left = n;
      x.w.faults.inject('worker_crash');
      while (x.w.faults.truth().some((t) => !t.endedAt)) expect(await x.w.step()).toBe(true);
      last = points.left >= 0;
      points.left = Infinity;
    });
  }
  return n;
};

for (const policy of POLICIES) {
  it(`${policy}: wherever in the job the worker stops, both sides end as they do undisturbed, and what is typed meanwhile counts as before or after it`, async () => {
    const points = { left: Infinity };
    const x = await start(db, 77, 'both', policy, () => points.left-- === 0);
    const typed = { nothing: () => {}, 'both fields': (w: World, id: string) => { inHubspot(w, id, { phone: '555-0909' }); inStripe(w, id, { city: 'Oldtown' }); } };
    for (const [what, type] of Object.entries(typed)) {
      if (what === 'nothing' && policy !== 'ask') continue; // without a clash the rule changes nothing
      const add = async (name: string) => {
        const c = x.s.createCustomer({ ...FULL, email: `${name}${what.length}@example.test` });
        await x.rest();
        changeBoth(x.w, c.id);
        return c.id;
      };
      const end = async (id: string) => {
        await x.run(id);
        await x.rest();
        return { ...sides(x.w, id), asks: await waiting(db, id) } as Sides & { asks: { field: string }[] | null };
      };
      const first = await add('first');
      type(x.w, first);
      const before = await end(first);
      const later = await add('later');
      await x.run(later);
      await x.rest();
      type(x.w, later);
      const after = await end(later);
      const stops = await everyStop(x, points, async (n, stop) => {
        const id = await add(`stop${n}`);
        await withTenant(db.sql, x.w.tenantId, (tx) => enqueue(tx, { tenantId: x.w.tenantId, kind: 'customer', objectKey: id }, x.clock.now()));
        await stop();
        type(x.w, id);
        const got = await end(id);
        for (const f of ['name', 'phone', 'city'] as const) {
          expect([before[f], after[f]], `${what}, stopped at ${n}: ${f}`).toContainEqual(got[f]);
          expect(!!got.asks?.some((a) => a.field === f)).toBe(got[f][0] !== got[f][1]);
        }
      });
      expect(stops).toBeGreaterThan(12);
    }
    expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
    await x.w.settle();
    expect(new Set((await incidents(db)).map((i) => `${i.cause} ${i.state}`))).toEqual(new Set(['WORKER_CRASH resolved']));
  }, 240_000);
}

it('a contact that is made, and one that was there before its customer, come through a stop at every point and either answer lost', async () => {
  const points = { left: Infinity };
  const x = await start(db, 78, 'both', 'stripe_wins', () => points.left-- === 0);
  let made = 0;
  const begin = async (there: boolean) => {
    const email = `new${made++}@example.test`;
    if (there) {
      x.h.createContact({ email, firstname: 'Mira', lastname: 'Quill', phone: H.phone });
      x.clock.advance(11_000); // HubSpot's search shows it
    }
    return { email, id: x.s.createCustomer({ email, name: 'Mira', address: address('Tarnby', 'DK') }).id };
  };
  const ends = async ({ email, id }: { email: string; id: string }, there: boolean) => {
    await x.rest();
    expect(x.h.snapshot().contacts.filter((c) => c.properties.email === email)).toHaveLength(1);
    const phone = there ? [H.phone, H.phone] : ['555-0909', '555-0909'];
    const name = there ? 'Mira Quill' : 'Mira';
    expect(sides(x.w, id)).toEqual({ name: [name, name], phone, city: ['Tarnby', 'Tarnby'] });
  };
  for (const there of [true, false]) {
    // A phone typed on the new contact as soon as it is there.
    const type = (id: string) => { if (!there && contactOf(x.w, id)) inHubspot(x.w, id, { phone: '555-0909' }); };
    await everyStop(x, points, async (_, stop) => {
      const c = await begin(there);
      await stop();
      type(c.id);
      await x.rest();
      if (!there) type(c.id);
      await x.run(c.id);
      await ends(c, there);
    });
    for (const side of there ? (['hubspot', 'stripe'] as const) : (['hubspot'] as const)) {
      const c = await begin(there);
      loseAnswer(x.w, side);
      while (await x.w.step());
      expect(await failed(db)).toBe(true);
      type(c.id);
      await ends(c, there);
    }
  }
  expect(checkWorld(x.w, every('both'))).toEqual(CLEAN);
}, 240_000);

it('a second write that breaks off does not make Slipway forget that the first one went through', async () => {
  const x = await start(db, 80, 'both', 'stripe_wins');
  const c = x.s.createCustomer(FULL);
  await x.w.settle();
  inStripe(x.w, c.id, { phone: S.phone });
  loseAnswer(x.w, 'hubspot');
  await x.run(c.id);
  inHubspot(x.w, c.id, { phone: '555-0909' }); // over our write, so no clash
  inStripe(x.w, c.id, { city: S.city });
  const real = x.w.hubspot.handle;
  x.w.hubspot.handle = async (req, o) => {
    if (req.method !== 'PATCH') return real(req, o);
    x.w.hubspot.handle = real;
    throw new TransportError('connection'); // this one never got there
  };
  await x.rest();
  expect(x.w.hubspot.handle).toBe(real);
  expect(sides(x.w, c.id)).toMatchObject({ phone: ['555-0909', '555-0909'], city: [S.city, S.city] });
}, 60_000);

it('what a person types in HubSpot between our look and our write is not remembered as ours, and goes to Stripe with the next job', async () => {
  const x = await start(db, 79);
  const c = x.s.createCustomer(FULL);
  await x.rest();
  const real = x.w.hubspot.handle;
  x.w.hubspot.handle = async (req, o) => {
    if (req.method === 'PATCH') {
      x.w.hubspot.handle = real;
      inHubspot(x.w, c.id, { city: H.city });
    }
    return real(req, o);
  };
  inStripe(x.w, c.id, { phone: S.phone });
  await x.rest();
  expect(sides(x.w, c.id).city).toEqual([FULL.address.city, H.city]);
  await x.run(c.id);
  expect(sides(x.w, c.id)).toMatchObject({ phone: [S.phone, S.phone], city: [H.city, H.city] });
}, 60_000);

it("a payment that brings in its customer leaves Stripe's part to the customer's own job, so a break-off anywhere loses none of it", async () => {
  const points = { left: Infinity };
  const x = await start(db, 89, 'both', 'hubspot_wins', () => points.left-- === 0);
  /** A customer that Slipway has not heard of, whose contact has another phone. Its first payment comes in. */
  const pay = (name: string) => {
    const email = `${name}@example.test`;
    x.h.createContact({ email, firstname: 'Mira', lastname: 'Van Oost', phone: H.phone });
    x.clock.advance(11_000); // HubSpot's search shows it
    const { id } = x.s.createCustomer({ ...FULL, email });
    for (const d of x.s.dueDeliveries()) x.s.reportDelivery(d.deliveryId, 200); // as if from before we connected
    x.s.createSucceededPayment({ customer: id, amount: 4_900, currency: 'eur' });
    return id;
  };
  const ends = async (id: string, what: string) => {
    await x.rest();
    expect(sides(x.w, id).phone, what).toEqual([H.phone, H.phone]);
    const contact = contactOf(x.w, id).id;
    expect(x.h.snapshot().associations.filter((a) => a.contactId === contact), what).toHaveLength(1);
    expect(await db.admin`select 1 from sending`, what).toHaveLength(0);
    expect(await db.admin`select 1 from jobs where state <> 'done'`, what).toHaveLength(0);
  };
  await ends(pay('undisturbed'), 'undisturbed');
  for (const status of [500, 429]) {
    const id = pay(`refused${status}`);
    const real = x.w.stripe.handle;
    x.w.stripe.handle = async (req, o) => {
      if (req.method !== 'POST') return real(req, o);
      x.w.stripe.handle = real;
      return { status, headers: {}, body: '{}' };
    };
    await ends(id, `${status}`);
    expect(x.w.stripe.handle).toBe(real);
  }
  const lost = pay('lost');
  loseAnswer(x.w, 'stripe');
  await ends(lost, 'answer lost');
  expect(await everyStop(x, points, async (n, stop) => {
    const id = pay(`stop${n}`);
    await stop();
    await ends(id, `stopped at ${n}`);
  })).toBeGreaterThan(12);
}, 240_000);
