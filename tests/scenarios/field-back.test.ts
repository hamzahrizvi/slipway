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

it('an empty field is told from a missing one by asking HubSpot for its fields: what a person fills in after our write is not taken for ours', async () => {
  const { w, s, h, clock } = await start(69);
  let lists = 0;
  let refuse = false;
  let afterWrite = () => {};
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    if (req.method === 'GET' && req.url.includes('/properties/')) {
      lists++;
      if (refuse) return { status: 503, headers: {}, body: '' };
    }
    const res = await real(req, o);
    if (req.url.endsWith('/upsert')) afterWrite();
    return res;
  };
  const work = async () => { lists = 0; for (let i = 0; i < 100 && (await w.step()); i++); return lists; };
  const contact = () => h.snapshot().contacts[0]!.id;
  const kept = () => db.admin`select route from attempts where route like '%/properties/%'`;
  const c = s.createCustomer({ email: 'ada@example.test', name: 'Ada Plain' });
  expect(await work()).toBe(0); // the contact is new: it had nothing before
  const before = (await kept()).length;

  afterWrite = () => h.updateContact(contact(), { phone: '555-0111' });
  s.updateCustomer(c.id, { name: 'Ada Renamed' });
  expect(await work()).toBe(1);
  expect((await raw(db, w))[c.id]).not.toHaveProperty('removed');
  await w.settle();
  expect((await raw(db, w))[c.id]!.hubspot.phone).toBe('');

  // Without an answer it cannot tell, so the fields are read later. The write itself went through.
  afterWrite = () => {};
  clock.advance(1_000);
  h.archiveProperty('contacts', 'phone');
  refuse = true;
  s.updateCustomer(c.id, { name: 'Ada Again' });
  expect(await work()).toBe(1);
  refuse = false;
  clock.advance(1_000);
  h.restoreProperty('contacts', 'phone');
  await w.settle();
  await allKnown(w);
  expect((await raw(db, w))[c.id]!.hubspot).toMatchObject({ lastname: 'Again', phone: '555-0111' });
  expect(await kept()).toHaveLength(before);
  expect(await db.admin`select 1 from jobs where last_error is not null`).toHaveLength(0);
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
  expect(reads).toEqual([100, 20]);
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
