import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Gate, GateId, World } from '../../src/core/types.ts';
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
beforeEach(async () => {
  db = await createTestDb();
  clock = createManualClock();
  w = await createWorld({ sql: db.sql, clock, seed: 11, live: false, company: true });
}, 60_000);
afterEach(async () => { await db?.drop(); });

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
  expect(dry.evidence).toMatch(/^Dry run on 19 records: all would sync\. Nothing was written\./);
  expect(dry.details).toHaveLength(19);
  expect(dry.details.filter((l) => l.includes('take over existing contact'))).toHaveLength(4);
  expect(w.hubspot.admin.snapshot().deals).toEqual([]);

  expect(gate(await check('test_run'), 'test_run')).toMatchObject({
    status: 'passed', evidence: 'Wrote 11 customers and 8 payments to HubSpot and read them back. Every field matched.',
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
  const audit = await db.admin`select actor, action from audit_log where action like 'golive.%' order by id`;
  expect(audit.map((a) => [a.actor, a.action])).toEqual([['Ada Example', 'golive.sign_off'], ['system', 'golive.live']]);
  await expect(check('live')).rejects.toMatchObject({ statusCode: 409 });
}, 60_000);

it('a gate cannot be run before the ones ahead of it, and an unknown gate is refused', async () => {
  await expect(check('mapping')).rejects.toMatchObject({ statusCode: 409 });
  await expect(check('toString' as GateId)).rejects.toMatchObject({ statusCode: 404 });
});

it('credentials: a refused token fails, raises no incident, and passes after a reconnect', async () => {
  w.faults.inject('auth_expired');
  expect(gate(await check('credentials'), 'credentials')).toMatchObject({ status: 'failed', evidence: expect.stringContaining('HubSpot refused our access (401)') });
  await w.engine.tick();
  expect(await db.admin`select 1 from incidents`).toHaveLength(0);
  await w.cure('auth_expired');
  expect(gate(await check('credentials'), 'credentials').status).toBe('passed');
});

it('permissions: names the missing HubSpot permission', async () => {
  await w.engine.reconnect(w.tenantId, 'hubspot', { token: w.hubspot.admin.issueToken(['crm.objects.contacts.read']) });
  const g = await upTo('permissions');
  expect(g.status).toBe('failed');
  expect(g.details).toContain('HubSpot: crm.objects.deals.write');
  expect(g.details).not.toContain('HubSpot: crm.objects.contacts.read');
});

it('required fields: a missing id field fails', async () => {
  w.hubspot.admin.archiveProperty('deals', 'stripe_payment_intent_id');
  expect(await upTo('required_fields')).toMatchObject({ status: 'failed', details: ['deals: "stripe_payment_intent_id" does not exist'] });
});

it('mapping: a field removed in HubSpot fails', async () => {
  w.faults.inject('schema_drift');
  expect(await upTo('mapping')).toMatchObject({ status: 'failed', details: ['deals: HubSpot has no property "dealname"'] });
});

it('dry run: finds two customers with one email, which HubSpot would refuse', async () => {
  const twin = w.stripe.admin.createCustomer({ email: 'Freya.Mbeki@example.test', name: 'Freya Again' });
  const g = await upTo('dry_run');
  expect(g).toMatchObject({ status: 'failed', evidence: expect.stringContaining('1 would fail') });
  expect(g.details[0]).toContain(`has the same email as ${twin.id}`);
});

it('dry run: an empty Stripe account has nothing to prove', async () => {
  w = await createWorld({ sql: db.sql, clock, seed: 12, live: false });
  expect(await upTo('dry_run')).toMatchObject({ status: 'failed', evidence: expect.stringContaining('nothing to try') });
});

it('test run: names each record HubSpot refuses and still tries the others', async () => {
  await upTo('dry_run');
  // Trouble that appears between the dry run and the test run: the email now belongs to someone else's copy.
  const [first] = w.stripe.admin.snapshot().customers;
  w.hubspot.admin.createContact({ email: 'blocker@example.test', stripe_customer_id: 'cus_someone_else' });
  w.stripe.admin.updateCustomer(first!.id, { email: 'blocker@example.test' });
  const g = gate(await check('test_run'), 'test_run');
  expect(g.status).toBe('failed');
  expect(g.details.filter((l) => l.startsWith(first!.id))).toEqual([`${first!.id}: HubSpot refused a call: CONFLICT.`]);
  const { contacts } = w.hubspot.admin.snapshot();
  expect(contacts.filter((c) => c.properties.stripe_customer_id && c.properties.stripe_customer_id !== 'cus_someone_else')).toHaveLength(9);
});

it('test run: a value that HubSpot stored differently is caught by reading it back', async () => {
  await upTo('dry_run');
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => {
    const res = await real(req, o);
    return req.method === 'GET' ? { ...res, body: res.body.replace('"city":"Bergen"', '"city":"Berg"') } : res;
  };
  const g = gate(await check('test_run'), 'test_run');
  expect(g.status).toBe('failed');
  expect(g.details).toEqual([expect.stringContaining('city should be "Bergen" and is "Berg"')]);
});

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
