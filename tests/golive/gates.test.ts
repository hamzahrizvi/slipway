import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Gate, GateId, World } from '../../src/core/types.ts';
import { GATE_TITLES } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import type { ManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const CHECKS: GateId[] = ['credentials', 'permissions', 'required_fields', 'mapping', 'dry_run', 'test_run'];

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

const check = (id: GateId, name?: string) => w.golive.check(w.tenantId, id, name);
const gate = (gates: Gate[], id: GateId) => gates.find((g) => g.id === id)!;
/** Runs the checks up to and including this one, and resolves its result. */
async function upTo(last: GateId): Promise<Gate> {
  let gates: Gate[] = [];
  for (const id of CHECKS.slice(0, CHECKS.indexOf(last) + 1)) gates = await check(id);
  return gate(gates, last);
}
const statuses = async () => (await w.golive.gates(w.tenantId)).map((g) => g.status);

it('goes live only through all eight gates, and nothing is synced before', async () => {
  expect(await statuses()).toEqual(Array(8).fill('waiting'));
  const early = w.stripe.admin.createCustomer({ email: 'early@example.test', name: 'Early Bird' });
  for (let i = 0; i < 20 && (await w.step()); i++);
  expect(w.hubspot.admin.snapshot().contacts.some((c) => c.properties.stripe_customer_id)).toBe(false);

  const dry = await upTo('dry_run');
  expect(dry).toMatchObject({ status: 'passed' });
  expect(dry.evidence).toMatch(/^Dry run on 20 records: all would sync\. Nothing was written\./);
  expect(dry.details).toHaveLength(20);
  expect(dry.details.filter((l) => l.includes('take over existing contact'))).toHaveLength(4);
  expect(dry.details.filter((l) => l.includes('share the contact of'))).toHaveLength(1);
  expect(w.hubspot.admin.snapshot().deals).toEqual([]);

  expect(gate(await check('test_run'), 'test_run')).toMatchObject({
    status: 'passed', evidence: 'Synced 12 customers and 8 payments to HubSpot and read them back. Every field matched.',
  });
  await expect(check('live')).rejects.toMatchObject({ statusCode: 409 });
  await expect(check('sign_off', '  ')).rejects.toMatchObject({ statusCode: 400 });
  expect(gate(await check('sign_off', 'Ada Example'), 'sign_off').evidence).toContain('Ada Example');

  w.stripe.admin.updateCustomer(early.id, { name: 'Early Riser' });
  while (await w.step());
  const live = gate(await check('live'), 'live');
  expect(live).toMatchObject({ status: 'passed', evidence: 'Live. 1 change that arrived before this is now being synced.' });
  await w.settle();
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect(await db.admin`select cause from incidents`).toHaveLength(0); // old records are not "missed webhooks"
  const audit = await db.admin`select actor, action from audit_log where tenant_id = ${w.tenantId} and action like 'golive.%' order by id`;
  expect(audit.map((a) => [a.actor, a.action])).toEqual([['Ada Example', 'golive.sign_off'], ['system', 'golive.live']]);
  await expect(check('live')).rejects.toMatchObject({ statusCode: 409 });
}, 60_000);

it('a gate cannot be run before the ones ahead of it, and an unknown gate is refused', async () => {
  await expect(check('mapping')).rejects.toMatchObject({ statusCode: 409 });
  await expect(check('toString' as GateId)).rejects.toMatchObject({ statusCode: 404 });
});

it('dry run: finds a customer whose new email is on a different contact, and the test run would too', async () => {
  const [one, , two] = w.stripe.admin.snapshot().customers;
  await upTo('test_run');
  w.stripe.admin.updateCustomer(two!.id, { email: one!.email });
  const g = gate(await check('dry_run'), 'dry_run');
  expect(g).toMatchObject({ status: 'failed', evidence: expect.stringContaining('1 would fail') });
  expect(g.details[0]).toMatch(new RegExp(`^${two!.id}: its email already belongs to contact \\d+, and it has a contact of its own`));
});

it('the dry run has no number in its name, on the page and in the test report: its result says how many', async () => {
  w = await createWorld({ sql: db.sql, clock, seed: 12, live: false });
  for (let i = 0; i < 19; i++) w.stripe.admin.createCustomer({ name: `New Person${i}`, email: `new${i}@example.test` });
  expect((await upTo('dry_run')).evidence).toMatch(/^Dry run on 19 records: all would sync\./);
  expect(GATE_TITLES.dry_run).toBe('Dry run');
  const report = await w.golive.document(w.tenantId, 'test-report');
  expect(report).toContain('>5. Dry run<');
  expect(report).toContain('<h3>Dry run: in detail</h3>');
  expect(report).not.toMatch(/20 records/);
});

it('dry run: an empty Stripe account has nothing to prove', async () => {
  w = await createWorld({ sql: db.sql, clock, seed: 12, live: false });
  expect(await upTo('dry_run')).toMatchObject({ status: 'failed', evidence: expect.stringContaining('nothing to try') });
});

it('test run: names each record HubSpot refuses and still tries the others', async () => {
  await upTo('dry_run');
  const [first] = w.stripe.admin.snapshot().customers;
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) =>
    req.body?.includes(first!.id) && req.url.includes('/objects/contacts')
      ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR","message":"no"}' } : real(req, o);
  const g = gate(await check('test_run'), 'test_run');
  expect(g.status).toBe('failed');
  expect(g.details.filter((l) => l.startsWith(first!.id))).toEqual([`${first!.id}: HubSpot refused a call: VALIDATION_ERROR.`]);
  expect(w.hubspot.admin.snapshot().contacts.filter((c) => c.properties.stripe_customer_id)).toHaveLength(9);
});

it('a currency that HubSpot offers no more after the dry run fails the test run with the payment id, and other payments are written', async () => {
  const bad = w.stripe.admin.createSucceededPayment({ customer: null, amount: 700, currency: 'cad' });
  const good = w.stripe.admin.createSucceededPayment({ customer: null, amount: 800, currency: 'usd' });
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    return req.method === 'GET' && req.url.endsWith('/properties/deals') ? { ...res, body: res.body.replaceAll('"value":"GBP"', '"value":"CAD"') } : res;
  };
  expect((await upTo('dry_run')).status).toBe('passed');
  w.hubspot.handle = real;
  expect(gate(await check('test_run'), 'test_run')).toMatchObject({ status: 'failed', details: [expect.stringContaining(bad.id)] });
  const ids = w.hubspot.admin.snapshot().deals.map((d) => d.properties.stripe_payment_intent_id);
  expect(ids).not.toContain(bad.id);
  expect(ids).toContain(good.id);
});

it('after go-live an unsupported currency raises one incident for that payment alone', async () => {
  await upTo('test_run');
  await check('sign_off', 'Demo operator');
  expect(gate(await check('live'), 'live').status).toBe('passed');
  const bad = w.stripe.admin.createSucceededPayment({ customer: null, amount: 700, currency: 'cad' });
  const good = w.stripe.admin.createSucceededPayment({ customer: null, amount: 800, currency: 'usd' });
  await w.settle();
  expect(await db.admin`select cause, affected, summary from incidents`).toMatchObject([
    { cause: 'GAVE_UP', affected: [bad.id], summary: expect.stringContaining(bad.id) },
  ]);
  const ids = w.hubspot.admin.snapshot().deals.map((d) => d.properties.stripe_payment_intent_id);
  expect(ids).not.toContain(bad.id);
  expect(ids).toContain(good.id);
});

it('test run: a value that HubSpot stored differently is caught by reading it back', async () => {
  await upTo('dry_run');
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    return req.url.endsWith('/batch/read') ? { ...res, body: res.body.replace('"city":"Bergen"', '"city":"Berg"') } : res;
  };
  const g = gate(await check('test_run'), 'test_run');
  expect(g.status).toBe('failed');
  expect(g.details).toEqual([expect.stringContaining('city should be "Bergen" and is "Berg"')]);
});

it('test run: a partial batch read names the missing payment even when results arrive in reverse order', async () => {
  await upTo('dry_run');
  const real = w.hubspot.handle;
  let missing: string | undefined;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    if (!req.url.endsWith('/deals/batch/read')) return res;
    const body = JSON.parse(res.body);
    expect(body.results).toHaveLength(8);
    missing = body.results.pop().properties.stripe_payment_intent_id;
    body.results.reverse();
    return { ...res, status: 207, body: JSON.stringify(body) };
  };
  const result = gate(await check('test_run'), 'test_run');
  expect(missing).toBeTruthy();
  expect(result).toMatchObject({ status: 'failed', details: [`${missing}: HubSpot did not return the record.`] });
});

it('test run: a new customer with the email that an older one, no longer in the sample, just changed to', async () => {
  await upTo('test_run');
  const old = w.stripe.admin.snapshot().customers.find((c) => c.name === 'Maren Oduya')!;
  w.stripe.admin.updateCustomer(old.id, { email: 'moved@example.test' });
  for (let i = 0; i < 12; i++) w.stripe.admin.createCustomer({ name: `New Person${i}`, email: i === 8 ? 'moved@example.test' : `new${i}@example.test` });
  while (await w.step());
  clock.advance(15_000);
  expect(await upTo('test_run')).toMatchObject({ status: 'passed', details: [] });
  await check('sign_off', 'Ada Example');
  expect(gate(await check('live'), 'live').status).toBe('passed');
  await w.settle();
  const moved = w.hubspot.admin.snapshot().contacts.filter((c) => c.properties.email === 'moved@example.test');
  expect(moved.map((c) => c.properties.stripe_customer_id)).toEqual([old.id]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
  expect(await db.admin`select 1 from incidents where cause = 'EMAIL_CONFLICT'`).toHaveLength(0);
}, 60_000);

it('test run: the contact of a customer that was synced before was deleted in HubSpot, whichever of its records are in the sample', async () => {
  await upTo('test_run');
  const synced = w.stripe.admin.snapshot().customers.find((c) => c.name === 'Maren Oduya')!;
  const contact = () => w.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === synced.id);
  for (const newer of [0, 12]) { // twelve newer customers push it out of the sample, its payment stays in
    for (let i = 0; i < newer; i++) w.stripe.admin.createCustomer({ name: `New Person${i}`, email: `new${i}@example.test` });
    w.stripe.admin.createSucceededPayment({ customer: synced.id, amount: 4_900, currency: 'eur' });
    w.hubspot.admin.deleteContact(contact()!.id);
    clock.advance(15_000);
    expect(await upTo('test_run')).toMatchObject({ status: 'passed', details: [] });
    expect(contact()?.properties.email).toBe(synced.email);
  }
}, 60_000);

it('test run: a change from just before the connection, whose webhook comes only after go-live, is still synced', async () => {
  const { admin } = w.stripe;
  const quiet = admin.createCustomer({ name: 'Old Name', email: 'old@example.test' });
  const payment = admin.createSucceededPayment({ customer: null, amount: 700, currency: 'eur' });
  clock.advance(5_000);
  for (let i = 0; i < 12; i++) { // these push both out of the sample
    admin.createCustomer({ name: `New Person${i}`, email: `new${i}@example.test` });
    admin.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur' });
  }
  for (const name of ['Between Name', 'New Name']) { admin.updateCustomer(quiet.id, { name }); clock.advance(5_000); }
  const failed = admin.dueDeliveries(); // nobody is listening yet, and Stripe tries each again after go-live
  await db.admin`update connections set created_at = ${clock.now()}, sweep_checkpoint = ${Math.floor(clock.now().getTime() / 1000)}`; // connected only now
  await upTo('test_run');
  await check('test_run');
  const history = await db.admin`select body from inbox_events where reason = 'before_connecting'`;
  expect(history.filter((e) => e.body.includes('"New Name"'))).toHaveLength(1); // a repeated test run does not pile it up
  await check('sign_off', 'Ada Example');
  expect(gate(await check('live'), 'live').status).toBe('passed');
  const inHubSpot = () => {
    const { contacts, deals } = w.hubspot.admin.snapshot();
    return [contacts.some((c) => c.properties.firstname === 'New' && c.properties.lastname === 'Name'), deals.some((d) => d.properties.stripe_payment_intent_id === payment.id)];
  };
  await w.settle();
  expect(inHubSpot()).toEqual([false, false]);

  for (const d of failed) admin.reportDelivery(d.deliveryId, 404);
  clock.advance(5_000);
  const answers: string[] = [];
  for (const d of admin.dueDeliveries()) {
    const res = await w.engine.receiveWebhook(w.tenantId, 'stripe', d.request);
    admin.reportDelivery(d.deliveryId, res.status);
    answers.push(res.body);
  }
  expect(new Set(answers)).toEqual(new Set(['accepted']));
  await w.settle();
  expect(inHubSpot()).toEqual([true, true]);
  // Neither repeats nor out of order: the notes would say so.
  expect(await db.admin`select detail from audit_log where action = 'diagnosis.note'`).toHaveLength(0);
  expect(checkWorld(w)).toMatchObject({ duplicated: [], mismatched: [] });
}, 60_000);

it('a check run again makes everything after it, the sign-off included, count for nothing', async () => {
  await upTo('test_run');
  await check('sign_off', 'Ada Example');
  await check('mapping');
  expect(await statuses()).toEqual(['passed', 'passed', 'passed', 'passed', 'waiting', 'waiting', 'waiting', 'waiting']);
  await expect(check('live')).rejects.toMatchObject({ statusCode: 409 });
});

it('going live looks again: a field removed after sign-off sends the checklist back', async () => {
  await upTo('test_run');
  await check('sign_off', 'Ada Example');
  w.faults.inject('schema_drift');
  const gates = await check('live');
  expect(gates.map((g) => g.status)).toEqual(['passed', 'passed', 'passed', 'failed', 'waiting', 'waiting', 'waiting', 'waiting']);
  expect(await db.admin`select 1 from tenants where live_at is not null`).toHaveLength(0);
});
