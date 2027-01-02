// Replay as a visitor presses it, with the demo's rhythm running: what the incident and Activity say while nothing can get through
// yet, and after that.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let w: World;
let app: ReturnType<typeof buildServer>;
let company = false;
const clock = createManualClock();
beforeAll(async () => {
  db = await createTestDb();
  app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, company })),
  });
}, 60_000);
afterAll(() => db?.drop());

interface Incident { id: string; cause: string; state: string; affected: string[]; actions: { text: string; at: string | null }[] }

async function visitor() {
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const world = w;
  const ask = (method: 'GET' | 'POST' | 'DELETE', url: string) => app.inject({ method, url, headers: { cookie } });
  const c = world.stripe.admin.createCustomer({ name: 'Dara Whitlock', email: 'dara.whitlock@example.test' }).id;
  const wait = liveFor([world], clock);
  await wait(10_000);
  const pay = () => world.stripe.admin.createSucceededPayment({ customer: c, amount: 4_900, currency: 'eur', description: 'Order 1' }).id;
  const incident = async (cause?: string): Promise<Incident> => (await ask('GET', '/api/incidents')).json().find((i: Incident) => !cause || i.cause === cause);
  const replay = async (id: string): Promise<Incident> => (await ask('POST', `/api/incidents/${id}/replay`)).json();
  const fault = (id: FaultId, on: boolean) => ask(on ? 'POST' : 'DELETE', `/api/lab/faults/${id}`);
  const feed = async (): Promise<{ kind: string; text: string; incidentId: string | null }[]> => (await ask('GET', '/api/lab')).json().feed;
  const deals = () => world.hubspot.admin.snapshot().deals.map((d) => d.properties.stripe_payment_intent_id);
  return { world, ask, wait, pay, incident, replay, fault, feed, deals };
}

const WAITS = {
  auth_expired: ['AUTH_EXPIRED', /HubSpot still refuses our login\. Reconnect HubSpot first/],
  provider_down: ['PROVIDER_OUTAGE', /HubSpot does not answer yet\..*once it answers/],
  rate_limit: ['RATE_LIMITED', /HubSpot still turns our calls away\..*once it takes them again/],
  schema_drift: ['SCHEMA_DRIFT', /field.* still missing in HubSpot\..*once it is put back/],
} as const;
const EACH = Object.keys(WAITS) as (keyof typeof WAITS)[];

it.each(EACH)('pressed while it cannot get through (%s): Open at every moment, it says what the record waits for, and once that is so all ends well without a second replay', async (fault) => {
  const v = await visitor();
  const [cause, why] = WAITS[fault];
  await v.fault(fault, true);
  const paid = v.pay();
  await v.wait(30_000);
  const { id } = await v.incident();
  const pressed = clock.now().toISOString();
  expect(await v.replay(id)).toMatchObject({ cause, state: 'open', affected: [paid] });
  for (let s = 0; s < 90; s++) {
    await v.wait(1_000);
    const i = await v.incident();
    expect(i.state, `after ${s + 1} s`).toBe('open');
    if (s < 20) continue;
    expect(i.actions).toEqual([{ at: pressed, text: expect.stringMatching(/^Replayed: 1 record queued again\. The record did not get through: /) }]);
    expect(i.actions[0]!.text).toMatch(why);
  }
  expect(v.deals()).toEqual([]);

  await v.fault(fault, false);
  await v.wait(90_000);
  expect(v.deals()).toEqual([paid]);
  const after = await v.incident();
  expect(after.state).toBe('resolved');
  expect(after.actions[0]!.text).toMatch(why); // how that replay ended stays as it was
}, 60_000);

it.each(EACH)('pressed on an incident of another cause before Slipway has met the trouble itself (%s): that one is Open at every moment too', async (fault) => {
  const v = await visitor();
  await v.fault('bad_signature', true);
  const paid = v.pay();
  await v.wait(45_000);
  const { id } = await v.incident('SIGNATURE_MISMATCH');
  await v.fault(fault, true);
  expect((await v.replay(id)).state).toBe('open');
  for (let s = 0; s < 40; s++) {
    await v.wait(1_000);
    expect((await v.incident('SIGNATURE_MISMATCH')).state, `after ${s + 1} s`).toBe('open');
  }
  expect((await v.incident('SIGNATURE_MISMATCH')).actions.at(-1)!.text).toMatch(WAITS[fault][1]);
  expect(v.deals()).toEqual([paid]);
}, 60_000);

it('Field removed: a replay that failed and a later one that worked are told apart, by their time, by how they ended and in Activity', async () => {
  const v = await visitor();
  await v.fault('schema_drift', true);
  const paid = v.pay();
  await v.wait(10_000);
  const { id } = await v.incident();
  const first = clock.now().toISOString();
  await v.replay(id);
  await v.wait(10_000);
  await v.fault('schema_drift', false);
  const second = clock.now().toISOString();
  await v.replay(id);
  await v.wait(10_000);
  expect(v.deals()).toEqual([paid]);

  const i = await v.incident();
  expect(i.state).toBe('resolved');
  expect(i.actions.slice(0, 2)).toEqual([
    { at: first, text: expect.stringMatching(/^Replayed: 1 record queued again\. The record did not get through: a field/) },
    { at: second, text: 'Replayed: 1 record queued again. The record got through.' },
  ]);
  const lines = (await v.feed()).filter((l) => l.incidentId === id && /replay/i.test(l.text)).reverse();
  expect(lines.map((l) => l.text)).toEqual([
    'Incident replayed: 1 record queued again.',
    expect.stringMatching(/^Replay ended: A mapped field was removed or changed\. The record did not get through: a field.* still missing in HubSpot/),
    'Incident replayed: 1 record queued again.',
    'Replay ended: A mapped field was removed or changed. The record got through.',
  ]);
}, 60_000);

it.each((['provider_down', 'rate_limit'] as const).flatMap((fault) => [0, 1, 3].map((s) => [fault, s] as const)))(
  'pressed while HubSpot fails (%s) and again %i s after that is over: the second is not told as failed, and ends as got through', async (fault, s) => {
    const v = await visitor();
    await v.fault(fault, true);
    const paid = v.pay();
    await v.wait(30_000);
    const { id } = await v.incident();
    await v.replay(id);
    await v.wait(7_000); // how it ended is known by now
    // By itself Slipway asks HubSpot again in five seconds at the earliest, so it does not know yet that HubSpot answers.
    const soon = () => new Date(clock.now().getTime() + 5_000);
    while (!(await db.admin`
      select 1 from connections c where tenant_id = ${v.world.tenantId} and (not_before > ${soon()} or exists (
        select 1 from jobs j where j.tenant_id = c.tenant_id and j.kind = 'probe' and j.state = 'ready' and j.run_at > ${soon()}))`).length) await v.wait(1_000);
    await v.fault(fault, false);
    await v.wait(s * 1_000);
    expect(v.deals()).toEqual([]);
    const again = await v.replay(id);
    expect(again.actions).toEqual([
      { at: expect.any(String), text: expect.stringMatching(WAITS[fault][1]) },
      { at: clock.now().toISOString(), text: 'Replayed: 1 record queued again.' },
    ]);
    await v.wait(10_000);
    expect(v.deals()).toEqual([paid]);
    const i = await v.incident();
    expect(i.state).toBe('resolved');
    expect(i.actions.slice(0, 2)).toEqual([again.actions[0], { ...again.actions[1], text: 'Replayed: 1 record queued again. The record got through.' }]);
    expect((await v.feed()).filter((l) => l.text.startsWith('Replay ended')).map((l) => /got through\.$/.test(l.text))).toEqual([true, false]);
  }, 60_000);

it.each(['auth_expired', 'rate_limit', 'schema_drift'] as const)('HubSpot answers again but something else is wrong by then (%s): the replay says that, not that HubSpot does not answer', async (next) => {
  const v = await visitor();
  await v.fault('provider_down', true);
  v.pay();
  await v.wait(30_000);
  const { id } = await v.incident('PROVIDER_OUTAGE');
  await v.fault('provider_down', false);
  await v.fault(next, true);
  expect((await v.replay(id)).state).toBe('open');
  for (let s = 0; s < 10; s++) {
    await v.wait(1_000);
    expect((await v.incident('PROVIDER_OUTAGE')).state).not.toBe('recovering');
  }
  expect((await v.incident('PROVIDER_OUTAGE')).actions.find((a) => a.at)!.text).toMatch(WAITS[next][1]);
}, 60_000);

it('a contact field is gone and the incident lists only a payment, whose customer is not in HubSpot yet: Open at every moment', async () => {
  company = true;
  const v = await visitor().finally(() => { company = false; });
  v.world.hubspot.admin.archiveProperty('contacts', 'firstname');
  const customer = v.world.stripe.admin.snapshot().customers.find((c) => !c.deleted && c.email && c.name !== 'Dara Whitlock')!.id;
  const paid = v.world.stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur', description: 'Order 1' }).id;
  await v.wait(20_000);
  const { id } = await v.incident();
  expect(await v.replay(id)).toMatchObject({ cause: 'SCHEMA_DRIFT', state: 'open', affected: [paid] });
  for (let s = 0; s < 90; s++) {
    await v.wait(1_000);
    expect((await v.incident()).state, `after ${s + 1} s`).toBe('open');
  }
  expect((await v.incident()).actions[0]!.text).toMatch(WAITS.schema_drift[1]);
  v.world.hubspot.admin.restoreProperty('contacts', 'firstname');
  await v.wait(90_000);
  expect((await v.incident()).state).toBe('resolved');
}, 60_000);

it('a replay of a record that is given up on again says so, and one before go-live says that it waits for that', async () => {
  const v = await visitor();
  const real = v.world.hubspot.handle;
  v.world.hubspot.handle = async (req, o) => (req.url.endsWith('/batch/upsert') ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR"}' } : real(req, o));
  v.pay();
  await v.wait(60_000);
  const { id } = await v.incident('GAVE_UP');
  expect((await v.replay(id)).state).toBe('recovering');
  await v.wait(60_000);
  const i = await v.incident('GAVE_UP');
  expect(i).toMatchObject({ state: 'open', actions: [{ text: expect.stringMatching(/The record did not get through: HubSpot rejected the data as not valid \(VALIDATION_ERROR\)\./) }] });

  await db.admin`update tenants set live_at = null where id = ${v.world.tenantId}`;
  expect(await v.replay(id)).toMatchObject({ state: 'open', actions: [{}, { text: expect.stringMatching(/go-live checklist/) }] });
}, 60_000);

it('a replay of several records says how many of them did not get through', async () => {
  const v = await visitor();
  await v.fault('bad_signature', true);
  const c = v.world.stripe.admin.createCustomer({ name: 'Ada Example', email: 'ada@example.test' }).id;
  v.pay();
  await v.wait(45_000);
  const { id, affected } = await v.incident('SIGNATURE_MISMATCH');
  expect(affected).toContain(c);
  await v.replay(id);
  await v.wait(10_000);
  expect((await v.incident('SIGNATURE_MISMATCH')).actions.at(-1)!.text).toBe('Replayed: 2 records queued again. All 2 records got through.');
  await v.fault('schema_drift', true); // stops the payment only
  await v.replay(id);
  await v.wait(10_000);
  expect((await v.incident('SIGNATURE_MISMATCH')).actions.at(-1)!.text).toMatch(/^Replayed: 2 records queued again\. 1 of the 2 records did not get through: a field/);
}, 60_000);

it('Bad signature and Field removed: after Reconnect Stripe the signature incident closes and the card is well, while the payment still waits for the field', async () => {
  const v = await visitor();
  await v.fault('bad_signature', true);
  await v.fault('schema_drift', true);
  const paid = v.pay();
  await v.wait(60_000);
  expect((await v.ask('POST', '/api/connections/stripe/reconnect')).statusCode).toBe(200);
  await v.wait(2 * 60_000);
  expect(await v.incident('SIGNATURE_MISMATCH')).toMatchObject({ state: 'resolved' });
  expect(await v.incident('SCHEMA_DRIFT')).toMatchObject({ state: 'open', affected: [paid] });
  expect((await v.ask('GET', '/api/connections')).json()[0]).toMatchObject({ provider: 'stripe', label: 'Connected', note: null, incidents: [] });
  expect((await v.feed()).find((l) => l.text.startsWith('Resolved: Webhook signature'))!.text).not.toMatch(/handled/);
  await v.fault('schema_drift', false);
  await v.wait(90_000);
  expect(v.deals()).toEqual([paid]);
  expect((await v.incident('SCHEMA_DRIFT')).state).toBe('resolved');
}, 60_000);

it('Worker crash during a test call: the page has no record to replay, and a replay asked for past it is refused and queues nothing', async () => {
  const v = await visitor();
  await v.fault('provider_down', true);
  v.pay();
  await v.wait(20_000);
  await v.fault('worker_crash', true);
  await v.wait(90_000);
  const crash = await v.incident('WORKER_CRASH');
  expect(crash.affected).toEqual([]);
  const jobs = async () => [...await db.admin`select id, object_key from jobs where tenant_id = ${v.world.tenantId} order by seq`];
  const before = await jobs();
  expect((await v.ask('POST', `/api/incidents/${crash.id}/replay`)).statusCode).toBe(409);
  expect(await jobs()).toEqual(before);
}, 60_000);
