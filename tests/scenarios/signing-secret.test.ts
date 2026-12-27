// Who sent the webhook we turned away: Stripe with a secret we do not have, or a stranger. Played at the demo server's rhythm.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { HttpRequest, World } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { checkWorld } from '../../src/lab/oracle.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const CLEAN = { lost: [], duplicated: [], mismatched: [] };

async function setup(seed: number) {
  const clock = createManualClock();
  const w: World = await createWorld({ sql: db.sql, clock, seed });
  let n = 0;
  const add = () => w.stripe.admin.createCustomer({ email: `person${++n}@example.test`, name: `Person Number${n}` }).id;
  const post = async (body: string) => {
    const req: HttpRequest = {
      method: 'POST', url: 'https://slipway.test/webhooks/stripe', body,
      headers: { 'stripe-signature': `t=${Math.floor(clock.now().getTime() / 1000)},v1=${'0'.repeat(64)}` },
    };
    expect(await w.engine.receiveWebhook(w.tenantId, 'stripe', req)).toMatchObject({ status: 400, body: 'bad_signature' });
  };
  /** Someone who knows our address and a customer's id, but no event of Stripe's. */
  const stranger = (customer: string) => post(JSON.stringify({
    id: `evt_madeup${++n}`, object: 'event', type: 'customer.updated', created: Math.floor(clock.now().getTime() / 1000),
    data: { object: { id: customer, object: 'customer', name: 'Mallory Madeup' } },
  }));
  const incidents = async () => [...await db.admin<{ id: string; cause: string; state: string; affected: string[]; detected_at: Date; summary: string }[]>`
    select id, cause, state, affected, detected_at, summary from incidents where tenant_id = ${w.tenantId} order by detected_at`];
  return { clock, w, live: liveFor([w], clock), add, post, stranger, incidents };
}

it('five minutes of made-up signatures raise nothing on a healthy customer, and its own webhooks keep arriving', async () => {
  const { w, live, add, stranger, incidents } = await setup(31);
  const first = add();
  for (let t = 0; t < 300; t += 10) {
    await stranger(first);
    if (t % 60 === 0) add();
    await live(10_000);
    expect(await incidents()).toEqual([]);
  }
  await live(60_000);
  expect(await incidents()).toEqual([]);
  expect(checkWorld(w)).toEqual(CLEAN);
  // Every one of Stripe's events came in at the door, none by way of the sweep.
  const own = await db.admin`select disposition from inbox_events where event_id is not null`;
  expect(own.map((r) => r.disposition)).toEqual(w.stripe.admin.snapshot().events.map(() => 'accepted'));
}, 120_000);

it('a changed secret is one incident within a minute, open through quiet, traffic, strangers and a replay, until the new secret is entered', async () => {
  const { clock, w, live, add, stranger, incidents } = await setup(32);
  const before = add();
  await live(60_000);
  w.faults.inject('bad_signature');
  const ids = [add()];
  const from = clock.now().getTime();
  await live(60_000);
  const [first] = await incidents();
  expect(first).toMatchObject({ cause: 'SIGNATURE_MISMATCH', state: 'open', affected: ids });
  expect(first!.detected_at.getTime() - from).toBeLessThanOrEqual(60_000);

  const still = async () => expect(await incidents()).toMatchObject([{ id: first!.id, state: 'open', affected: [...ids].sort() }]);
  for (let i = 0; i < 24; i++) { // two quiet minutes, looked at after every tick
    await live(5_000);
    await still();
  }
  ids.push(add());
  await stranger(before);
  await live(60_000);
  await still();
  expect(await w.engine.replay(w.tenantId, first!.id)).toBe(2);
  await live(10_000);
  await still();

  // The last change is rejected moments before the secret is entered: it still belongs to this incident.
  ids.push(add());
  await live(2_000);
  await w.cure('bad_signature');
  add();
  await live(90_000);
  expect(await incidents()).toMatchObject([{ id: first!.id, state: 'resolved', affected: [...ids].sort() }]);
  expect(checkWorld(w)).toEqual(CLEAN);
  await live(300_000);
  expect(await incidents()).toHaveLength(1);
}, 120_000);

it('a secret put right before the incident is up still leaves one incident, which closes', async () => {
  const { w, live, add, incidents } = await setup(33);
  w.faults.inject('bad_signature');
  const a = add();
  await live(12_000);
  const b = add();
  await live(3_000);
  await w.cure('bad_signature');
  await live(90_000);
  expect(await incidents()).toMatchObject([{ cause: 'SIGNATURE_MISMATCH', state: 'resolved', affected: [a, b].sort() }]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('entering the secret that is already on file puts nothing right', async () => {
  const { w, live, add, incidents } = await setup(34);
  await w.engine.reconnect(w.tenantId, 'stripe', { webhookSecret: 'whsec_mistyped' });
  await live(1_000);
  add();
  await live(40_000);
  await w.engine.reconnect(w.tenantId, 'stripe', { webhookSecret: 'whsec_mistyped' });
  await live(120_000);
  expect(await incidents()).toMatchObject([{ cause: 'SIGNATURE_MISMATCH', state: 'open' }]);
}, 60_000);

it('a webhook that got lost while a stranger sends made-up ones is a missed webhook', async () => {
  const { w, live, add, stranger, incidents } = await setup(35);
  const known = add();
  await live(60_000);
  w.faults.inject('dropped_webhook');
  const lost = add();
  for (let t = 0; t < 60; t += 5) {
    await stranger(known);
    await stranger(lost);
    await live(5_000);
  }
  expect((await incidents()).map((i) => [i.cause, i.affected])).toEqual([['MISSED_WEBHOOK', [lost]]]);
  await w.cure('dropped_webhook');
  await live(60_000);
  expect(await incidents()).toMatchObject([{ cause: 'MISSED_WEBHOOK', state: 'resolved' }]);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);

it('a later webhook that passes the check shows the secret on file is right, and closes the incident', async () => {
  const { w, live, add, post, incidents } = await setup(36);
  await live(1_000);
  // The webhook itself is lost, and a wrongly signed copy of it arrives, as from a second endpoint with another secret.
  w.faults.inject('dropped_webhook');
  add();
  await post(JSON.stringify(w.stripe.admin.snapshot().events.at(-1)));
  await live(40_000);
  expect(await incidents()).toMatchObject([{ cause: 'SIGNATURE_MISMATCH', state: 'open' }]);
  await w.cure('dropped_webhook');
  add();
  await live(15_000);
  expect(await incidents()).toMatchObject([{ cause: 'SIGNATURE_MISMATCH', state: 'resolved' }]);
}, 60_000);

it('in a flood of large made-up requests a changed secret and a lost webhook are each named, with their own records', async () => {
  const { w, live, add, post, incidents } = await setup(37);
  let sent = 0;
  const flood = async (seconds: number) => {
    for (let t = 0; t < seconds; t++) {
      for (let i = 0; i < 10; i++) await post(JSON.stringify({ id: `evt_flood${++sent}`, type: 'customer.updated', junk: 'x'.repeat(100_000) }));
      await live(1_000);
    }
  };
  await flood(5);
  w.faults.inject('dropped_webhook');
  const lost = add();
  await flood(2);
  await w.cure('dropped_webhook');
  w.faults.inject('bad_signature');
  const refused = [add(), add()];
  await flood(60);
  const named = async () => (await incidents()).map((i) => [i.cause, i.affected]).sort();
  const both = [['MISSED_WEBHOOK', [lost]], ['SIGNATURE_MISMATCH', refused.toSorted()]];
  expect(await named()).toEqual(both);
  await w.cure('bad_signature');
  await flood(60);
  expect(await named()).toEqual(both);
  expect((await incidents()).map((i) => i.state)).toEqual(['resolved', 'resolved']);
  expect(checkWorld(w)).toEqual(CLEAN);
}, 60_000);
