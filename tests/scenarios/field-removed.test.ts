// The incident for a field that was removed in HubSpot says which one, and keeps nothing else of HubSpot's answer.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { HttpResponse, World } from '../../src/core/types.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const start = async (seed: number) => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed });
  /** Every job that is due runs, and the tick reads what came of it. */
  const work = async () => { for (let i = 0; i < 100 && (await w.step()); i++); await w.engine.tick(); };
  return { w, clock, work, s: w.stripe.admin, h: w.hubspot.admin };
};
const incidents = async () => [...await db.admin<{ cause: string; state: string; summary: string; fix: string; affected: string[] }[]>`
  select cause, state, summary, fix, array(select unnest(affected) order by 1) as affected from incidents order by detected_at`];
/** Each write to HubSpot is refused like this. */
const refuseWrites = (w: World, answer: HttpResponse) => {
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) => (req.url.endsWith('/upsert') ? answer : real(req, o));
  return () => { w.hubspot.handle = real; };
};
const invalid = (message: string): HttpResponse => ({
  status: 400, headers: {}, body: JSON.stringify({ status: 'error', category: 'VALIDATION_ERROR', message }),
});
const PAT = { email: 'pat.private@example.test', name: 'Pat Private', phone: '555-0142' };

it('two fields missing in one answer are both named in the one incident', async () => {
  const { w, work, s, h } = await start(71);
  h.archiveProperty('deals', 'dealname');
  h.archiveProperty('deals', 'closedate');
  s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await work();
  const [incident, ...more] = await incidents();
  expect(more).toEqual([]);
  expect(incident).toMatchObject({ cause: 'SCHEMA_DRIFT', state: 'open' });
  for (const text of [incident!.summary, incident!.fix]) expect(text).toContain('the deal field "closedate" and the deal field "dealname"');

  h.restoreProperty('deals', 'dealname');
  h.restoreProperty('deals', 'closedate');
  await w.settle();
  expect(await incidents()).toMatchObject([{ state: 'resolved', summary: incident!.summary }]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);

it('a second field that goes missing while the incident is open is added to it, and the next incident starts afresh', async () => {
  const { w, clock, work, s, h } = await start(72);
  h.archiveProperty('deals', 'dealname');
  const payment = s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await work();
  expect((await incidents())[0]!.summary).not.toContain('contact');
  h.archiveProperty('contacts', 'phone');
  clock.advance(5_000);
  const customer = s.createCustomer(PAT);
  await work();
  const both = await incidents();
  expect(both).toMatchObject([{ cause: 'SCHEMA_DRIFT', state: 'open', affected: [customer.id, payment.id].sort() }]);
  for (const text of [both[0]!.summary, both[0]!.fix]) expect(text).toContain('the contact field "phone" and the deal field "dealname"');
  clock.advance(60_000); // the payment is refused again, which names only its own field
  await work();
  expect(await incidents()).toEqual(both);

  h.restoreProperty('deals', 'dealname');
  h.restoreProperty('contacts', 'phone');
  await w.settle();
  h.archiveProperty('contacts', 'city');
  s.updateCustomer(customer.id, { address: { city: 'Oldtown' } as never });
  await work();
  const [first, second, ...more] = await incidents();
  expect(more).toEqual([]);
  expect(first).toMatchObject({ state: 'resolved' });
  expect(second).toMatchObject({ state: 'open' });
  expect(second!.summary).toContain('the contact field "city"');
  expect(second!.summary).not.toMatch(/phone|dealname/);
}, 60_000);

it.each([['deals', 'closedate', 'the deal field'], ['contacts', 'phone', 'the contact field']] as const)('of two removed fields one comes back (%s.%s): within a minute the incident names only the other', async (type, back, words) => {
  const { w, clock, work, s, h } = await start(78);
  h.archiveProperty('deals', 'dealname');
  h.archiveProperty(type, back);
  s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  s.createCustomer(PAT);
  await work();
  const [both] = await incidents();
  for (const text of [both!.summary, both!.fix]) for (const name of [`${words} "${back}"`, 'the deal field "dealname"']) expect(text).toContain(name);

  h.restoreProperty(type, back);
  const live = async (ms: number) => { for (let t = 0; t < ms; t += 5_000) { clock.advance(5_000); await work(); } };
  await live(55_000);
  const one = [{
    cause: 'SCHEMA_DRIFT', state: 'open', affected: both!.affected, summary: 'HubSpot refused calls because the deal field "dealname" no longer exists there.',
    fix: expect.stringMatching(/^Restore the deal field "dealname" in HubSpot's settings and do not make it anew/),
  }];
  expect(await incidents()).toEqual(one);
  await live(120_000); // the calls that are refused meanwhile name only that one too
  expect(await incidents()).toEqual(one);

  h.restoreProperty('deals', 'dealname');
  await w.settle();
  expect(await incidents()).toEqual([{ ...one[0], state: 'resolved' }]);
  expect(checkWorld(w)).toEqual({ lost: [], duplicated: [], mismatched: [] });
}, 60_000);

it('an answer that names no field opens the incident too, which says so until a later answer names it', async () => {
  const { w, clock, work, s, h } = await start(73);
  const stop = refuseWrites(w, invalid('A property is unknown (PROPERTY_DOESNT_EXIST)'));
  s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await work();
  expect(await incidents()).toMatchObject([{
    cause: 'SCHEMA_DRIFT', state: 'open', summary: 'HubSpot refused calls because a deal field no longer exists there, and HubSpot did not name the deal field.',
  }]);
  stop();
  h.archiveProperty('deals', 'dealname');
  clock.advance(60_000);
  await work();
  expect(await incidents()).toMatchObject([{ state: 'open', summary: 'HubSpot refused calls because the deal field "dealname" no longer exists there.' }]);
}, 60_000);

it('a look-up that HubSpot refuses for a missing field names it, for a deleted customer that never reached HubSpot', async () => {
  const { work, s, h } = await start(74);
  h.archiveProperty('contacts', 'stripe_customer_id');
  const { id } = s.createCustomer(PAT);
  s.deleteCustomer(id);
  await work();
  expect(await db.admin`select 1 from attempts where error_class = 'validation' and route not like 'GET %'`).toHaveLength(0);
  expect(await incidents()).toMatchObject([{
    cause: 'SCHEMA_DRIFT', affected: [id], summary: 'HubSpot refused calls because the contact field "stripe_customer_id" no longer exists there.',
  }]);
}, 60_000);

it("a customer's details in HubSpot's error text are in no incident, no recorded call and nothing else that is kept of it", async () => {
  const { w, work, s } = await start(75);
  const entry = (name: string) => ({ isValid: false, message: `${PAT.email} (${PAT.name}): Property "${name}" does not exist`, error: 'PROPERTY_DOESNT_EXIST', name });
  refuseWrites(w, invalid(`Property values were not valid for ${PAT.email}: ${JSON.stringify([entry(PAT.email), entry('Pat'), entry('phone')])}`));
  s.createCustomer(PAT);
  await work();
  expect(await incidents()).toMatchObject([{ summary: 'HubSpot refused calls because the contact field "phone" no longer exists there.' }]);
  const calls = await db.admin`select * from attempts where code = 'PROPERTY_DOESNT_EXIST'`;
  expect(calls).toMatchObject([{ missing_fields: ['phone'] }]);
  const kept = JSON.stringify([
    await db.admin`select * from incidents`, await db.admin`select * from attempts`, await db.admin`select last_error from jobs`,
    await db.admin`select detail from audit_log where tenant_id = ${w.tenantId}`,
  ]);
  expect(kept).not.toMatch(/\bpat\b|private/i);
}, 60_000);

// As two-faults.test.ts has it with a 404: the look-up for a customer deleted in Stripe is what HubSpot does answer.
it.each([402, 423])('three lost answers beside a call that HubSpot refused with %i are no outage', async (status) => {
  const { w, work, s } = await start(76);
  await w.engine.tick(); // reads the calls that set the customer up
  w.faults.inject('timeout_after_success');
  const real = w.hubspot.handle;
  w.hubspot.handle = async (req, o) =>
    (req.url.includes('idProperty') ? { status, headers: {}, body: '{"status":"error","message":"not now"}' } : real(req, o));
  s.deleteCustomer(s.createCustomer(PAT).id);
  for (const n of [1, 2, 3]) s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: `Order ${n}` });
  await work();
  const calls = await db.admin`select status, error_class from attempts where provider = 'hubspot'`;
  expect(calls.filter((a) => a.error_class === 'timeout')).toHaveLength(3);
  expect(calls.filter((a) => a.status === status)).toHaveLength(1);
  expect((await incidents()).map((i) => i.cause)).toEqual(['AMBIGUOUS_TIMEOUT']);
}, 60_000);

it('a database from before the names were kept is brought up to date, and its open incident gets the name at the next refused call', async () => {
  const { w, clock, work, s, h } = await start(77);
  h.archiveProperty('deals', 'dealname');
  s.createSucceededPayment({ customer: null, amount: 4_900, currency: 'eur', description: 'Order 1' });
  await work();
  const NEW = '013_missing_fields.sql';
  await db.admin`alter table attempts drop column missing_fields`;
  await db.admin`alter table incidents drop column missing_fields`;
  await db.admin`delete from schema_migrations where name = ${NEW}`;
  await db.admin`update incidents set summary = 'HubSpot rejected 1 write because a mapped property no longer exists there.', fix = 'Restore it.'`;
  expect(await migrate(db.admin)).toEqual([NEW]);
  await w.engine.tick();
  expect(await incidents()).toMatchObject([{ state: 'open', fix: 'Restore it.' }]);
  clock.advance(60_000);
  await work();
  const [incident, ...more] = await incidents();
  expect(more).toEqual([]);
  for (const text of [incident!.summary, incident!.fix]) expect(text).toContain('the deal field "dealname"');
  h.restoreProperty('deals', 'dealname');
  await w.settle();
  expect(await incidents()).toMatchObject([{ state: 'resolved' }]);
}, 60_000);
