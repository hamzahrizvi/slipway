// The dry run against what the test run then does: everything in HubSpot before and after it, compared with the lines.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Gate, GateId, HttpRequest, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const CHECKS: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run', 'sign_off', 'live'];

let db: TestDb;
let clock: ManualClock;
let w: World;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
beforeEach(async () => {
  clock = createManualClock();
  w = await createWorld({ sql: db.sql, clock, seed: 11, live: false, company: true });
}, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const check = async (id: GateId): Promise<Gate> => (await w.golive.check(w.tenantId, id, 'Ada Example')).find((g) => g.id === id)!;
/** Runs the checks up to and including this one, and resolves its result. */
async function upTo(last: GateId): Promise<Gate> {
  for (const id of CHECKS.slice(0, CHECKS.indexOf(last))) await check(id);
  clock.advance(15_000); // so no check waits for HubSpot's rate limit
  return check(last);
}
const customer = (name: string) => w.stripe.admin.snapshot().customers.find((c) => c.name === name)!;
const contactOf = (id: string) => w.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === id);
const add = (name: string, more: object = {}) =>
  w.stripe.admin.createCustomer({ name, email: `${name.toLowerCase().replaceAll(' ', '.')}@example.test`, ...more });
const pay = (id: string | null) => w.stripe.admin.createSucceededPayment({ customer: id, amount: 4_900, currency: 'eur', description: 'New order' });
const text = (html: string) => html.replace(/<style>.*?<\/style>/s, '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
const report = async () => text(await w.golive.document(w.tenantId, 'test-report'));

/** Every contact and deal, by kind and id. */
const inHubSpot = () => {
  const { contacts, deals } = w.hubspot.admin.snapshot();
  return new Map([...contacts.map((c) => [`contact ${c.id}`, { ...c.properties }] as const), ...deals.map((d) => [`deal ${d.id}`, { ...d.properties }] as const)]);
};
/** What is different now: a line for each new record, by its Stripe id, and one for each field of an old one. */
function changedSince(before: ReturnType<typeof inHubSpot>): string[] {
  const shown = (name: string, v: string | null | undefined) => (!v ? 'empty' : name === 'closedate' ? new Date(/^\d+$/.test(v) ? Number(v) : v).toISOString() : `"${v}"`);
  return [...inHubSpot()].flatMap(([record, now]) => {
    const was = before.get(record);
    if (!was) return [`new: ${now.stripe_customer_id ?? now.stripe_payment_intent_id}`];
    return Object.keys({ ...was, ...now }).filter((k) => (now[k] ?? '') !== (was[k] ?? '')).map((k) => `${record}: ${k}: ${shown(k, was[k])} -> ${shown(k, now[k])}`);
  }).sort();
}
/** The same, as the lines of the dry run say it. */
const announced = (g: Gate): string[] => g.details.flatMap((line) => {
  if (/create a (contact|deal)/.test(line)) return [`new: ${line.split(':')[0]}`];
  const [, record, fields] = /((?:contact|deal) \d+) \((.*)\)$/.exec(line) ?? [];
  return [...(fields ?? '').matchAll(/(\w+): (empty|"[^"]*"|\S+Z) -> (empty|"[^"]*"|\S+Z)/g)].map((m) => `${record}: ${m[0]}`);
}).sort();

async function testRunDoesWhatWasAnnounced(): Promise<Gate> {
  const before = inHubSpot();
  const dry = await upTo('dry_run');
  expect(dry.status, dry.details.join('\n')).toBe('passed');
  expect(changedSince(before)).toEqual([]);
  clock.advance(15_000);
  const ran = await check('test_run');
  expect(ran, ran.details.join('\n')).toMatchObject({ status: 'passed', details: [] });
  expect(changedSince(before)).toEqual(announced(dry));
  const payments = dry.details.filter((l) => l.startsWith('pi_')).length;
  expect(ran.evidence).toBe(`Synced ${dry.details.length - payments} customers and ${payments} payments to HubSpot and read them back. Every field matched.`);
  return dry;
}

it('one new customer and one payment: the customer who falls off the list has paid, so it is listed with what is written over in its contact', async () => {
  const ilse = customer('Ilse Brandvold');
  pay(add('Dara Whitlock').id);
  const dry = await testRunDoesWhatWasAnnounced();
  expect(dry.details[0]).toBe(`${ilse.id}: Ilse Brandvold, take over existing contact 101 (stripe_customer_id: empty -> "${ilse.id}", `
    + 'lastname: empty -> "Brandvold", phone: empty -> "555-0100", city: empty -> "Bergen", country: empty -> "NO")');
  expect(dry.evidence).toBe('Dry run on 21 records: all would sync. Nothing was written.'); // nobody is left out
});

it('customers that are left out are not touched by the test run, and the sentence about them is true after go-live', async () => {
  for (const name of ['Dara Whitlock', 'Teun Okonjo', 'Marit Solheimer', 'Aske Velloran', 'Noor Ibekwe']) pay(add(name).id);
  const dry = await testRunDoesWhatWasAnnounced();
  expect(dry.evidence).toContain('Stripe has older customers that are not listed. The test run leaves them alone, and after go-live each is synced when it next changes, pays or gets a refund.');
  const listed = (id: string) => dry.details.some((l) => l.startsWith(`${id}:`));
  // Not the one who is in Stripe twice: his contact is that of the newer record, which is listed.
  const left = w.stripe.admin.snapshot().customers.filter((c) => !listed(c.id) && c.name !== 'Joren Akintola');
  expect(left.length).toBeGreaterThan(1);
  for (const c of left) expect(contactOf(c.id)).toBeUndefined();
  await check('sign_off');
  await check('live');
  await w.settle();
  for (const c of left) expect(contactOf(c.id)).toBeUndefined();
  w.stripe.admin.updateCustomer(left[0]!.id, { phone: '555-0999' });
  pay(left[1]!.id);
  await w.settle();
  for (const c of left.slice(0, 2)) expect(contactOf(c.id)?.properties.lastname).toBe(c.name!.split(' ')[1]);
}, 60_000);

it('the older customer whose contact a listed one shares is listed too, with what is changed on that contact', async () => {
  await upTo('test_run');
  const maren = customer('Maren Oduya');
  const anselm = customer('Anselm Duarte');
  w.stripe.admin.updateCustomer(maren.id, { address: { ...maren.address!, city: 'Bremen' } });
  w.stripe.admin.updateCustomer(anselm.id, { email: 'moved@example.test' });
  for (let i = 0; i < 20; i++) {
    add(`New Person${i}`, i === 15 ? { email: maren.email } : i === 16 ? { email: 'moved@example.test' } : {});
    pay(null);
  }
  const dry = await testRunDoesWhatWasAnnounced();
  expect(dry.details).toContain(`${maren.id}: Maren Oduya, update contact ${contactOf(maren.id)!.id} (city: "Hamburg" -> "Bremen")`);
  expect(dry.details).toContain(`${anselm.id}: Anselm Duarte, update contact ${contactOf(anselm.id)!.id} (email: "anselm.duarte@example.test" -> "moved@example.test")`);
  expect(dry.details.filter((l) => l.includes('share the contact of'))).toHaveLength(2);
}, 60_000);

it('an older customer that nobody could know of without asking for each: the test run stops before it, and the dry run then lists it', async () => {
  await upTo('test_run');
  const maren = customer('Maren Oduya');
  for (let i = 0; i < 110; i++) add(`Between Person${i}`); // it is no longer among the newest hundred
  w.stripe.admin.updateCustomer(maren.id, { email: 'moved@example.test' });
  const twin = add('Moved Twin', { email: 'moved@example.test' });
  for (let i = 0; i < 10; i++) pay(null);
  const contact = contactOf(maren.id)!;
  expect((await upTo('dry_run')).status).toBe('passed');
  clock.advance(15_000);
  const gates = await w.golive.check(w.tenantId, 'test_run');
  expect(gates.slice(4).map((g) => g.status)).toEqual(['failed', 'waiting', 'waiting', 'waiting']);
  expect(gates[4]!.evidence).toContain(`${twin.id} shares the contact of ${maren.id}`);
  expect(contactOf(maren.id)!.properties).toEqual(contact.properties);
  clock.advance(15_000);
  const dry = await testRunDoesWhatWasAnnounced();
  expect(dry.details).toContain(`${maren.id}: Maren Oduya, update contact ${contact.id} (email: "maren.oduya@example.test" -> "moved@example.test")`);
}, 60_000);

it('a phone number and a city changed in HubSpot: exactly those are named and changed back, and the others say that nothing changes', async () => {
  await upTo('test_run');
  const { id } = contactOf(customer('Rosalind Okafor').id)!;
  w.hubspot.admin.updateContact(id, { phone: '555-7777', city: '' });
  const before = inHubSpot();
  const dry = await testRunDoesWhatWasAnnounced();
  expect(changedSince(before)).toEqual([`contact ${id}: city: empty -> "Leeds"`, `contact ${id}: phone: "555-7777" -> "555-0103"`]);
  expect(dry.details.filter((l) => l.endsWith('(no field changes)'))).toHaveLength(17); // 19 records: one changed, one shares a contact
});

it('a deal that is there already: a refund and a new description are named with both values, 49 and 49.00 are the same', async () => {
  const p = pay(customer('Pim Castellane').id);
  await upTo('test_run');
  const deal = w.hubspot.admin.snapshot().deals.find((d) => d.properties.stripe_payment_intent_id === p.id)!;
  // As the real HubSpot answers: a number without its zeros, a date in words.
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    return req.url.endsWith('/batch/read') ? { ...res, body: res.body.replaceAll('"49.00"', '"49"').replace(/"closedate":"(\d+)"/g, (_, ms) => `"closedate":"${new Date(Number(ms)).toISOString()}"`) } : res;
  };
  expect((await upTo('dry_run')).details).toContain(`${p.id}: 49.00 EUR from Pim Castellane (${p.customer}): update deal ${deal.id} (no field changes)`);
  w.stripe.admin.refund(p.id, 900);
  expect((await check('dry_run')).details).toContain(`${p.id}: 40.00 EUR from Pim Castellane (${p.customer}): update deal ${deal.id} (amount: "49" -> "40.00")`);
});

it('a value emptied in Stripe is named as emptied, on a contact and on a deal, and is then emptied', async () => {
  const freya = customer('Freya Mbeki');
  const p = pay(freya.id);
  await upTo('test_run');
  const { id } = contactOf(freya.id)!;
  w.stripe.admin.updateCustomer(freya.id, { phone: null });
  const real = w.stripe.handle;
  w.stripe.handle = async (req, o) => {
    const res = await real(req, o);
    return req.url.includes(`/payment_intents/${p.id}`) ? { ...res, body: JSON.stringify({ ...JSON.parse(res.body), description: null }) } : res;
  };
  const { details } = await testRunDoesWhatWasAnnounced();
  expect(details).toContain(`${freya.id}: Freya Mbeki, update contact ${id} (phone: "${freya.phone}" -> empty)`);
  expect(details).toContainEqual(expect.stringMatching(new RegExp(`^${p.id}: .* \\(dealname: "New order" -> empty\\)$`)));
  expect(contactOf(freya.id)!.properties.phone ?? '').toBe('');
});

it('a contact that names a customer this Stripe account does not know stops nothing, and that customer is not listed', async () => {
  // Left by an earlier connection to another Stripe account, or typed by hand.
  const { id } = w.hubspot.admin.createContact({ email: 'dara@example.test', stripe_customer_id: 'cus_FromOldAccount' });
  const dara = add('Dara Whitlock', { email: 'dara@example.test' });
  const contact = inHubSpot().get(`contact ${id}`);
  const asked: string[] = [];
  const real = w.stripe.handle;
  w.stripe.handle = (req, o) => { asked.push(req.url); return real(req, o); };
  const again = async () => {
    const dry = await testRunDoesWhatWasAnnounced();
    expect(dry.details).toContain(`${dara.id}: Dara Whitlock, share the contact of cus_FromOldAccount, which has the same email (nothing is written)`);
    expect(dry.details.filter((l) => l.startsWith('cus_FromOldAccount'))).toEqual([]);
    expect(asked.filter((url) => url.includes('cus_FromOldAccount'))).toHaveLength(1); // by the dry run, not by the test run
    asked.length = 0;
  };
  await again();
  await again(); // now Dara's own link says that she shares it
  for (const step of ['sign_off', 'live'] as const) expect((await check(step)).status).toBe('passed');
  await w.settle();
  expect(inHubSpot().get(`contact ${id}`)).toEqual(contact);
}, 60_000);

it('a payment in a currency that HubSpot does not offer fails the dry run, and its line names the currency and the field', async () => {
  const ilse = customer('Ilse Brandvold');
  const bad = w.stripe.admin.createSucceededPayment({ customer: ilse.id, amount: 700, currency: 'chf' });
  const good = pay(ilse.id);
  const dry = await upTo('dry_run');
  expect(dry).toMatchObject({ status: 'failed', evidence: expect.stringMatching(/^Dry run on \d+ records: 1 would fail\. Nothing was written\./) });
  expect(dry.details[0]).toBe(`${bad.id}: 7.00 CHF from Ilse Brandvold (${ilse.id}): HubSpot's field deal_currency_code does not offer CHF`);
  expect(dry.details.filter((l) => l.startsWith(bad.id))).toHaveLength(1);
  expect(dry.details).toContain(`${good.id}: 49.00 EUR from Ilse Brandvold (${ilse.id}): create a deal`);
  await expect(check('test_run')).rejects.toMatchObject({ statusCode: 409 });
});

it('a payment names who paid, or says that it has no customer, and a customer deleted in Stripe is not made', async () => {
  const [paid, none, gone] = [pay(customer('Freya Mbeki').id), pay(null), pay(add('Gone Person').id)];
  const known = w.hubspot.admin.createContact({ email: 'known.person@example.test' });
  const marked = pay(add('Known Person').id);
  w.hubspot.admin.updateContact(known.id, { stripe_customer_id: marked.customer! });
  for (const p of [gone, marked]) w.stripe.admin.deleteCustomer(p.customer!);
  const { details } = await testRunDoesWhatWasAnnounced();
  expect(details).toContain(`${paid.id}: 49.00 EUR from Freya Mbeki (${paid.customer}): create a deal`);
  expect(details).toContain(`${none.id}: 49.00 EUR, no customer: create a deal`);
  expect(details).toContain(`${gone.id}: 49.00 EUR from customer ${gone.customer}: create a deal`);
  expect(details).toContain(`${gone.customer}: is deleted in Stripe and has no contact of its own (nothing is written)`);
  expect(details).toContain(`${marked.customer}: is deleted in Stripe: mark contact ${known.id} (stripe_customer_deleted: empty -> "true")`);
});

it.each([['emptied', ''], ['another one typed', 'cus_FromOldAccount']])('a payer deleted in Stripe whose contact no longer has its Stripe id (%s) stops nothing: nothing is written there and nothing expected', async (_, typed) => {
  const dara = add('Dara Whitlock');
  pay(dara.id);
  await upTo('test_run');
  const { id } = contactOf(dara.id)!;
  w.hubspot.admin.updateContact(id, { stripe_customer_id: typed });
  w.stripe.admin.deleteCustomer(dara.id);
  const contact = inHubSpot().get(`contact ${id}`);
  for (let round = 0; round < 2; round++) {
    const dry = await testRunDoesWhatWasAnnounced();
    expect(dry.details).toContain(`${dara.id}: is deleted in Stripe and has no contact of its own (nothing is written)`);
  }
  for (const step of ['sign_off', 'live'] as const) expect((await check(step)).status).toBe('passed');
  expect(inHubSpot().get(`contact ${id}`)).toEqual(contact);
}, 60_000);

it('a contact of a customer deleted in Stripe that did not keep the mark fails the test run', async () => {
  const dara = add('Dara Whitlock');
  pay(dara.id);
  await upTo('test_run');
  w.stripe.admin.deleteCustomer(dara.id);
  const { id } = contactOf(dara.id)!;
  await upTo('dry_run');
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    if (req.method === 'PATCH' && req.body?.includes('stripe_customer_deleted')) w.hubspot.admin.updateContact(id, { stripe_customer_deleted: '' });
    return res;
  };
  clock.advance(15_000);
  expect(await check('test_run')).toMatchObject({ status: 'failed', details: [`${dara.id}: stripe_customer_deleted should be "true" and is ""`] });
});

it('two customers with one email, of whom the newer has the contact: the older one shares it, as the test run does', async () => {
  const old = add('Older One', { email: 'first@example.test' });
  const newer = add('Newer One', { email: 'second@example.test' });
  const { id } = w.hubspot.admin.createContact({ email: 'second@example.test', stripe_customer_id: newer.id });
  w.stripe.admin.updateCustomer(newer.id, { email: 'first@example.test' });
  const { details } = await testRunDoesWhatWasAnnounced();
  expect(details).toContain(`${old.id}: Older One, share the contact of ${newer.id}, which has the same email (nothing is written)`);
  expect(contactOf(newer.id)?.id).toBe(id);
});

it('the test run writes what the dry run listed, also when Stripe has newer records by then', async () => {
  await upTo('dry_run');
  const late = pay(add('Late Person').id);
  expect((await check('test_run')).evidence).toMatch(/^Synced 11 customers and 8 payments /);
  expect(contactOf(late.customer!)).toBeUndefined();
  expect(w.hubspot.admin.snapshot().deals).toHaveLength(8);
});

it('the dry run writes nothing, asks no more about a record it listed before, and at most three things about one it lists in addition', async () => {
  const calls: HttpRequest[] = [];
  for (const provider of ['stripe', 'hubspot'] as const) {
    const real = w[provider].handle;
    w[provider].handle = (req, o) => { calls.push(req); return real(req, o); };
  }
  const count = async () => { calls.length = 0; const g = await check('dry_run'); return { n: calls.length, g }; };
  /**
   * Without the older customers and the currencies: one for each of Stripe's two lists, a payment and its charge for each
   * payment, and in HubSpot the contacts by Stripe id, the contacts by email and the deals, each in one call.
   */
  const before = (payments: number) => 2 + 2 * payments + 3;
  const currencies = 1;
  await upTo('mapping');
  const all = await count();
  expect(all.g.details).toHaveLength(19);
  expect(all.n).toBeLessThanOrEqual(before(8) + currencies);

  for (let i = 0; i < 110; i++) add(`New Person${i}`); // the payers are not even among the newest hundred now
  clock.advance(15_000);
  const more = await count();
  const extra = more.g.details.length - 20;
  expect(extra).toBe(8);
  expect(more.n).toBeLessThanOrEqual(before(8) + currencies + 3 * extra);
  const writes = calls.filter((r) => r.method !== 'GET' && !r.url.endsWith('/batch/read'));
  expect(writes).toEqual([]);
}, 60_000);

it('the test report has the lines of the dry run, and keeps what the contacts held before', async () => {
  pay(add('Dara Whitlock').id);
  const { details } = await upTo('dry_run');
  for (const id of ['test_run', 'sign_off'] as const) await check(id);
  for (const line of details) expect(await report()).toContain(`<li>${line}</li>`);
  // Also when the checks had to be run again: the later dry run finds nothing to change.
  clock.advance(15_000);
  for (const id of ['dry_run', 'test_run', 'sign_off'] as const) await check(id);
  expect(await report()).toContain('phone: empty -> "555-0100"');
}, 60_000);

it('every run in the test report that failed says what failed, also after it has passed', async () => {
  const field = 'deals: HubSpot has no property "dealname"';
  w.faults.inject('schema_drift');
  expect((await upTo('mapping')).details).toEqual([field]);
  await check('mapping');
  await w.cure('schema_drift');
  expect((await check('mapping')).status).toBe('passed');
  const runs = (await report()).split('Every run, failed ones included')[1]!;
  const failed = runs.split('<tr>').filter((row) => row.includes('Mapping valid') && row.includes('Failed'));
  expect(failed).toHaveLength(2);
  for (const row of failed) expect(row).toContain(field);
});

it('"customer" is somebody who pays the connected company, never that company', async () => {
  const old = /this customer|customer is (not |already )?live|connect a customer|Customer: /i;
  const documents = async () => {
    for (const id of ['mapping', 'test-report', 'runbook'] as const) expect(await w.golive.document(w.tenantId, id)).not.toMatch(old);
  };
  await documents();
  expect(await w.golive.document(w.tenantId, 'mapping')).toContain('Draft: your company has not gone live yet.');
  await upTo('live');
  await documents();
  await expect(check('live')).rejects.toMatchObject({ statusCode: 409, message: 'Your company is already live.' });
  const pages = readFileSync(path.resolve(import.meta.dirname, '../../web/src/App.tsx'), 'utf8').replace(/\/\*\*?.*?\*\//gs, '').replace(/^\s*\/\/.*$/gm, '');
  expect(pages).not.toMatch(old);
}, 60_000);
