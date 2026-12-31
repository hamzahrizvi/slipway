// A field that was removed in HubSpot comes back: restored with its old values, or made anew and empty.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { HubSpotObjectType, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { defaultMappings } from '../../src/mapping/mapping.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { held, raw, remembered } from '../helpers/remembered.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };
const start = async (seed: number) => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed });
  const admin = createHubSpotClient({ transport: w.hubspot.handle, token: w.hubspot.admin.issueToken(), clock, onAttempt: () => {} });
  return { w, clock, admin, s: w.stripe.admin, h: w.hubspot.admin };
};
const text = (name: string) => ({ name, label: name, type: 'string', fieldType: 'text', groupName: 'any' } as const);
/** Restored, or made anew under the same name. */
const BACK: [string, (x: Awaited<ReturnType<typeof start>>, type: HubSpotObjectType, name: string) => unknown][] = [
  ['restored', ({ h }, type, name) => h.restoreProperty(type, name)],
  ['made anew', ({ admin }, type, name) => admin.createProperty(type, text(name))],
];
/** Nothing is left to look up either. */
const allKnown = async (w: World) => {
  expect(await remembered(db, w)).toEqual(held(w));
  expect(Object.values(await raw(db, w)).filter((r) => r && 'removed' in r)).toEqual([]);
};

const { fields, constants } = defaultMappings().payment_to_deal;
const DEAL = [...fields.map((f) => f.to), ...Object.keys(constants!)];
// Valid for the field, but wrong for the payment.
const wrong: Record<string, string> = {
  amount: '50.00', deal_currency_code: 'USD', closedate: '2030-01-02T00:00:00Z',
  dealstage: 'closedlost', pipeline: 'renewals',
};
it.each(DEAL.filter((name) => name !== 'stripe_payment_intent_id'))('a deal whose %s is wrong or empty is mismatched, and only that deal', async (name) => {
  const { w, s, h, admin } = await start(61);
  const alternative = wrong[name] ?? 'something else';
  if (name === 'pipeline') {
    // The simulated account normally has only the default pipeline.
    const pipeline = h.snapshot().properties.deals.find((p) => p.name === name)!;
    pipeline.options!.push({ value: alternative, label: 'Renewals' });
    h.archiveProperty('deals', name);
    await admin.createProperty('deals', pipeline);
  }
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  const [p] = [1, 2].map((i) => s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: `Order ${i}` }));
  await w.settle();
  expect(checkWorld(w)).toEqual(CLEAN);
  const deal = h.snapshot().deals.find((d) => d.properties.stripe_payment_intent_id === p!.id)!;
  for (const value of [alternative, '']) {
    await admin.update('deals', deal.id, { [name]: value });
    expect(checkWorld(w)).toEqual({ ...CLEAN, mismatched: [`${p!.id}.${name}`] });
  }
  h.archiveProperty('deals', name);
  expect(checkWorld(w).mismatched).toHaveLength(2);
}, 60_000);

it('a deal that has a name although its payment has none is mismatched', async () => {
  const { w, s, h, admin } = await start(62);
  const p = s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur' });
  await w.settle();
  expect(checkWorld(w)).toEqual(CLEAN);
  await admin.update('deals', h.snapshot().deals[0]!.id, { dealname: 'Somebody else' });
  expect(checkWorld(w).mismatched).toEqual([`${p.id}.dealname`]);
}, 60_000);

it('ten named deals, the field removed, a payment, the field put back: eleven deals have their names and the incident closes', async () => {
  const { w, s, h } = await start(63);
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  const pay = (i: number) => s.createSucceededPayment({ customer: c.id, amount: 1_000 * i, currency: 'eur', description: `Order ${i}` });
  for (let i = 1; i <= 10; i++) pay(i);
  await w.settle();
  const names = () => h.snapshot().deals.map((d) => d.properties.dealname);
  const orders = (n: number) => Array.from({ length: n }, (_, i) => `Order ${i + 1}`);
  expect(names().sort()).toEqual(orders(10).sort());

  w.faults.inject('schema_drift');
  pay(11);
  for (let i = 0; i < 100 && (await w.step()); i++);
  await w.engine.tick();
  expect(names()).toEqual(Array(10).fill(undefined));
  const incidents = () => db.admin`select cause, state from incidents`;
  expect([...await incidents()]).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'open' }]);

  await w.cure('schema_drift');
  await w.settle();
  expect(names().sort()).toEqual(orders(11).sort());
  expect([...await incidents()]).toEqual([{ cause: 'SCHEMA_DRIFT', state: 'resolved' }]);
  expect(checkWorld(w)).toEqual(CLEAN);
  await allKnown(w);
}, 60_000);

for (const [how, putBack] of BACK) {
  for (const noticed of ['by a look', 'by a refused write', 'not at all'] as const) {
    it(`${how}, the removal noticed ${noticed}: what is remembered is what both sides hold, on every link`, async () => {
      const x = await start(64);
      const { w, s, h, clock } = x;
      const add = (n: number, more: object = {}) => s.createCustomer({ email: `p${n}@example.test`, name: `Person Number${n}`, ...more });
      h.createContact({ email: 'p1@example.test', phone: '555-0199', city: 'Oldtown' }); // values that Stripe never had
      h.createContact({ email: 'p5@example.test', phone: '555-0195' });
      const plain = add(1);
      const phoned = add(2, { phone: '555-0102' });
      const typed = add(6);
      const odd = add(3, { name: 'Odd\ud83d Nul\u0000l', phone: '555-0103\ud83d' });
      const pays = [plain, phoned, odd].map((c, i) => s.createSucceededPayment({ customer: c.id, amount: 900 + i, currency: 'eur', description: i ? `Order ${i} \\ "removed":["dealname"]` : undefined }));
      await w.settle();
      await allKnown(w);
      const before = await remembered(db, w);
      clock.advance(60_000);

      // A person fills it in, so the link still remembers it as empty when the field goes.
      h.updateContact(h.snapshot().contacts.find((c) => c.properties.stripe_customer_id === typed.id)!.id, { phone: '555-0196' });
      h.archiveProperty('contacts', 'phone');
      h.archiveProperty('deals', 'dealname');
      if (noticed === 'by a refused write') {
        add(4, { phone: '555-0104' });
        s.createSucceededPayment({ customer: phoned.id, amount: 5_000, currency: 'eur', description: 'Late' });
      }
      if (noticed === 'by a look') {
        await w.settle();
        expect(await remembered(db, w)).toEqual(held(w));
      }
      // Writes that do not name the field get through while it is away, and one of them takes over a contact that has it.
      const taken = add(5);
      s.updateCustomer(typed.id, { name: 'Renamed Typed' });
      s.updateCustomer(plain.id, { name: 'Renamed Person' });
      s.refund(pays[0]!.id, 100);
      if (noticed === 'by a look') await w.settle();
      else for (let i = 0; i < 100 && (await w.step()); i++);
      if (noticed === 'by a refused write') await w.engine.tick();

      clock.advance(1_000);
      await putBack(x, 'contacts', 'phone');
      await putBack(x, 'deals', 'dealname');
      await w.settle();
      await allKnown(w);
      const now = await remembered(db, w);
      const kept = how === 'restored';
      expect(now[plain.id]!.hubspot).toMatchObject({ phone: kept ? '555-0199' : '', lastname: 'Person', city: 'Oldtown' });
      expect(now[taken.id]!.hubspot.phone).toBe(kept ? '555-0195' : '');
      expect(now[typed.id]!.hubspot).toMatchObject({ phone: kept ? '555-0196' : '', lastname: 'Typed' });
      expect(now[phoned.id]).toEqual(kept ? before[phoned.id] : { ...before[phoned.id], hubspot: { ...before[phoned.id]!.hubspot, phone: '' } });
      expect(now[odd.id]!.hubspot.phone).toBe(kept ? '555-0103\ud83d' : '');
      expect(now[pays[1]!.id]!.hubspot.dealname).toBe(kept ? 'Order 1 \\ "removed":["dealname"]' : '');
      if (kept) expect(checkWorld(w)).toEqual(CLEAN);
    }, 60_000);
  }
}

it('a deal without a name that a person named, refunded while the field is away for a moment: the name is remembered', async () => {
  const { w, s, h, clock, admin } = await start(68);
  const p = s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur' });
  await w.settle();
  await admin.update('deals', h.snapshot().deals[0]!.id, { dealname: 'Typed by hand' });
  clock.advance(1_000);
  h.archiveProperty('deals', 'dealname');
  s.refund(p.id, 900);
  for (let i = 0; i < 100 && (await w.step()); i++);
  clock.advance(1_000);
  h.restoreProperty('deals', 'dealname');
  await w.settle();
  await allKnown(w);
  expect((await remembered(db, w))[p.id]).toMatchObject({ stripe: { dealname: '', amount: '40.00' }, hubspot: { dealname: 'Typed by hand', amount: '40.00' } });
}, 60_000);

/** Runs `at` before HubSpot handles a call and `after` when it has, for the first call whose method and address fit. */
const onCall = (w: World, method: string, part: string, { at, after }: { at?: () => unknown; after?: () => unknown }) => {
  const real = w.hubspot.handle;
  let met = false;
  w.hubspot.handle = async (req, o) => {
    if (met || req.method !== method || !req.url.includes(part)) return real(req, o);
    met = true;
    await at?.();
    const res = await real(req, o);
    await after?.();
    return res;
  };
};
const work = async (w: World) => { for (let i = 0; i < 100 && (await w.step()); i++); };
/** Time passes at the demo's rhythm. */
const live = async ({ w, clock }: Awaited<ReturnType<typeof start>>, ms: number) => {
  for (let t = 0; t < ms; t += 5_000) { await work(w); await w.engine.sweep(w.tenantId); await w.engine.tick(); clock.advance(5_000); }
};
const syncedAt = async (id: string) => (await db.admin`select synced_at from links where stripe_id = ${id}`)[0]!.synced_at as Date;

/** When the field goes and comes back around one write. `gone` and `back` do it, `write` changes the record in Stripe. */
type Moment = (x: Awaited<ReturnType<typeof start>>, does: { fields: string; gone: () => void; back: () => void; write: () => void }) => Promise<void>;
const MOMENTS: Record<string, Moment> = {
  'removed just before the write, restored before its answer': async ({ w }, { gone, back, write }) => {
    onCall(w, 'POST', '/upsert', { at: gone, after: back });
    write();
    await work(w);
  },
  'removed just before the write, restored after its job': async ({ w }, { gone, back, write }) => {
    onCall(w, 'POST', '/upsert', { at: gone });
    write();
    await work(w);
    back();
  },
  'removed just before the write, restored as Slipway asks for the fields': async ({ w }, { fields, gone, back, write }) => {
    onCall(w, 'POST', '/upsert', { at: gone });
    onCall(w, 'GET', fields, { at: back });
    write();
    await work(w);
  },
  'removed just after Slipway asked for the fields, restored before the answer to the next write': async (x, { fields, gone, back, write }) => {
    onCall(x.w, 'GET', fields, { after: gone });
    await live(x, 35_000);
    onCall(x.w, 'POST', '/upsert', { after: back });
    write();
    await work(x.w);
  },
  'removed just after Slipway asked for the fields, restored after the next look': async (x, { fields, gone, back, write }) => {
    onCall(x.w, 'GET', fields, { after: gone });
    await live(x, 30_000);
    write();
    await live(x, 35_000);
    back();
  },
};
for (const [moment, play] of Object.entries(MOMENTS)) {
  for (const type of ['contacts', 'deals'] as const) {
    for (const known of [true, false]) {
      it(`${type}, a value that the link ${known ? 'knew' : 'did not know'}, ${moment}: it is remembered within two minutes`, async () => {
        const x = await start(70);
        const { w, s, h, admin } = x;
        const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
        const p = s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur' });
        await w.settle();
        const [id, field] = type === 'contacts' ? [c.id, 'phone'] : [p.id, 'dealname'];
        let n = 0;
        const write = () => { if (type === 'contacts') s.updateCustomer(id, { name: `Ada Renamed${++n}` }); else s.refund(id, 100); };
        await admin.update(type, h.snapshot()[type][0]!.id, { [field]: 'typed by hand' });
        if (known) { write(); await w.settle(); }
        expect((await remembered(db, w))[id]!.hubspot[field]).toBe(known ? 'typed by hand' : '');

        await play(x, { fields: `/properties/${type}`, gone: () => h.archiveProperty(type, field), back: () => h.restoreProperty(type, field), write });
        const at = await syncedAt(id);
        await live(x, 115_000);
        expect(h.snapshot()[type][0]!.properties[field]).toBe('typed by hand');
        await allKnown(w);
        expect(await syncedAt(id)).toEqual(at);
      }, 60_000);
    }
  }
}

it('what a person types into an empty field right after our write is not taken for ours, and a write asks HubSpot nothing more', async () => {
  const x = await start(69);
  const { w, s, h } = x;
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur' });
  await w.settle();
  const kept = () => db.admin`select route from attempts where route like '%/properties/%' or route like '%/batch/read'`;
  const before = (await kept()).length;
  const calls: string[] = [];
  const real = w.hubspot.handle;
  w.hubspot.handle = (req, o) => { calls.push(new URL(req.url).pathname); return real(req, o); };
  const contact = h.snapshot().contacts[0]!.id;
  onCall(w, 'POST', '/contacts/batch/upsert', { after: () => h.updateContact(contact, { phone: '555-0111' }) });
  onCall(w, 'POST', '/deals/batch/upsert', { after: () => x.admin.update('deals', h.snapshot().deals[0]!.id, { dealname: 'Typed by hand' }) });
  s.updateCustomer(c.id, { name: 'Ada Renamed' });
  s.refund(p.id, 100);
  await work(w);
  expect(calls).toEqual(['/crm/v3/objects/contacts/batch/upsert', '/crm/v3/objects/deals/batch/upsert', expect.stringContaining('/associations/')]);
  await live(x, 120_000);
  const now = await remembered(db, w);
  expect(now[c.id]!.hubspot).toMatchObject({ lastname: 'Renamed', phone: '' });
  expect(now[p.id]!.hubspot).toMatchObject({ amount: '48.00', dealname: '' });
  expect(Object.values(await raw(db, w)).filter((r) => r && 'removed' in r)).toEqual([]);
  expect(await kept()).toHaveLength(before);
}, 60_000);

it('what a person changes in a restored field before Slipway has read it is not taken for its old value', async () => {
  const x = await start(71);
  const { w, s, h } = x;
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  await w.settle();
  const contact = h.snapshot().contacts[0]!.id;
  h.updateContact(contact, { phone: '555-0111' });
  h.archiveProperty('contacts', 'phone');
  s.updateCustomer(c.id, { name: 'Ada Renamed' });
  await work(w);
  h.restoreProperty('contacts', 'phone');
  h.updateContact(contact, { phone: '555-0222' });
  await live(x, 120_000);
  expect((await remembered(db, w))[c.id]!.hubspot.phone).toBe('555-0111');
}, 60_000);

/** HubSpot's clock is this far ahead of ours: every time in its answers is. */
const skew = (w: World, ms: number) => {
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    return { ...res, body: res.body.replace(/"(createdAt|updatedAt|timestamp)":"([^"]+)"/g, (_, k, t) => `"${k}":"${new Date(Date.parse(t) + ms).toISOString()}"`) };
  };
};
it.each([20, 0, -20])("a field made anew between two payments, HubSpot's clock %i seconds ahead of ours: what is remembered is what HubSpot holds", async (ahead) => {
  const x = await start(72);
  const { w, s, h, clock, admin } = x;
  skew(w, ahead * 1_000);
  const pay = (n: number) => s.createSucceededPayment({ customer: null, amount: 1_000 + n, currency: 'eur', description: `Order ${n}` });
  const anew = async () => { h.archiveProperty('deals', 'dealname'); await admin.createProperty('deals', text('dealname')); };
  await live(x, 60_000);
  const before = pay(1);
  await work(w);
  clock.advance(2_000);
  await anew();
  clock.advance(2_000);
  const after = pay(2);
  await work(w);
  await live(x, 120_000);
  await allKnown(w);
  let now = await remembered(db, w);
  expect([before, after].map((p) => now[p.id]!.hubspot.dealname)).toEqual(['', 'Order 2']);

  // While the payment's job runs: before its write, and between the write and what is remembered of it.
  onCall(w, 'POST', '/upsert', { at: anew });
  const first = pay(3);
  await work(w);
  onCall(w, 'POST', '/upsert', { after: anew });
  const second = pay(4);
  await work(w);
  await live(x, 120_000);
  await allKnown(w);
  now = await remembered(db, w);
  expect([first, second].map((p) => now[p.id]!.hubspot.dealname)).toEqual(['', '']);
}, 60_000);

it('nothing is remembered for a customer that was deleted in Stripe and whose contact no longer names it', async () => {
  const { w, s, h } = await start(73);
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  await w.settle();
  h.updateContact(h.snapshot().contacts[0]!.id, { stripe_customer_id: '' });
  s.deleteCustomer(c.id);
  await w.settle();
  expect(await remembered(db, w)).toEqual({ [c.id]: null });
}, 60_000);

it('one of two removed fields comes back, then the other, and one is removed a second time after it was made anew', async () => {
  const x = await start(65);
  const { w, s, h, clock, admin } = x;
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain', phone: '555-0101', address: { city: 'Oldtown', country: 'NL' } as never });
  await w.settle();
  const now = async () => (await remembered(db, w))[c.id]!.hubspot;
  clock.advance(1_000);
  h.archiveProperty('contacts', 'phone');
  h.archiveProperty('contacts', 'city');
  await w.settle();
  expect(await now()).toMatchObject({ phone: '', city: '' });
  h.restoreProperty('contacts', 'city');
  await w.settle();
  expect(await now()).toMatchObject({ phone: '', city: 'Oldtown' });
  await admin.createProperty('contacts', text('phone'));
  await w.settle();
  await allKnown(w);
  expect(await now()).toMatchObject({ phone: '', city: 'Oldtown' });

  s.updateCustomer(c.id, { phone: '555-0177' });
  await w.settle();
  clock.advance(1_000);
  h.archiveProperty('contacts', 'phone');
  await w.settle();
  h.restoreProperty('contacts', 'phone');
  await w.settle();
  await allKnown(w);
  expect(await now()).toMatchObject({ phone: '555-0177' });
}, 60_000);

it('more records than one call reads: all are remembered again, one that was deleted in HubSpot is no obstacle, and then no more calls are made', async () => {
  const { w, s, h } = await start(66);
  const reads: number[] = [];
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    if (req.url.endsWith('/batch/read')) reads.push(JSON.parse(req.body!).inputs.length);
    return real(req, o);
  };
  const made = Array.from({ length: 120 }, (_, i) => s.createCustomer({ email: `p${i}@example.test`, name: `Person Number${i}`, phone: `555-${i}` }));
  await w.settle();
  const before = await remembered(db, w);
  h.archiveProperty('contacts', 'phone');
  await w.settle();
  const gone = made[7]!.id;
  h.deleteContact(h.snapshot().contacts.find((c) => c.properties.stripe_customer_id === gone)!.id);
  h.restoreProperty('contacts', 'phone');
  await w.settle();
  await w.settle();
  expect(reads).toEqual([50, 50, 20]);
  const now = await remembered(db, w);
  expect({ ...now, [gone]: null }).toEqual({ ...before, [gone]: null });
  expect(await db.admin`select 1 from links where remembered::text like '%"removed"%'`).toHaveLength(0);
}, 120_000);

it('while HubSpot refuses the login nothing is read, and once it answers again everything is', async () => {
  const { w, s } = await start(67);
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  const p = s.createSucceededPayment({ customer: c.id, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await w.settle();
  w.faults.inject('schema_drift');
  await w.settle();
  w.faults.inject('auth_expired');
  await w.cure('schema_drift');
  await w.settle();
  expect((await remembered(db, w))[p.id]!.hubspot.dealname).toBe('');
  await w.cure('auth_expired');
  await w.settle();
  expect((await remembered(db, w))[p.id]!.hubspot.dealname).toBe('Order 1');
  await allKnown(w);
}, 60_000);
