// What is kept of a request we turned away, and for how long. Anyone can send one, as often and as large as they like.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const DAY_MS = 86_400_000;

async function setup(seed: number) {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed });
  const post = (body: string) => w.engine.receiveWebhook(w.tenantId, 'stripe', {
    method: 'POST', url: 'https://slipway.test/webhooks/stripe', body,
    headers: { 'stripe-signature': `t=${Math.floor(clock.now().getTime() / 1000)},v1=${'0'.repeat(64)}` },
  });
  return { clock, w, post };
}
const REFUSED = { status: 400, body: 'bad_signature' };

it('a thousand made-up requests of 100 kB make the database at most 1 MB larger', async () => {
  const { w, post } = await setup(41);
  const size = async () => Number((await db.admin`select pg_total_relation_size('inbox_events') as size`)[0]!.size);
  const before = await size();
  for (let i = 0; i < 1_000; i++) {
    const junk = randomBytes(75_000).toString('base64'); // nothing Postgres could compress
    expect(await post(JSON.stringify({ id: `evt_madeup${i}`, type: 'customer.updated', junk }))).toMatchObject(REFUSED);
  }
  await w.engine.tick();
  expect(await db.admin`select 1 from inbox_events`).toHaveLength(1_000);
  expect(await size() - before).toBeLessThanOrEqual(1_000_000);
}, 60_000);

it('only the event id is kept of a rejected request, and only when it looks like one', async () => {
  const { post } = await setup(42);
  const kept = async (body: string) => {
    expect(await post(body)).toMatchObject(REFUSED);
    return (await db.admin`delete from inbox_events returning body`).map((r) => r.body);
  };
  expect(await kept('{"id":"evt_1AbC","type":"customer.updated","data":{"object":{"email":"pat@example.test"}}}')).toEqual(['evt_1AbC']);
  for (const body of ['', 'not json', 'null', '[]', '{}', '{"id":7}', '{"id":"pat@example.test"}', JSON.stringify({ id: 'e'.repeat(100_000) })]) {
    expect(await kept(body), body.slice(0, 40)).toEqual(['']);
  }
});

it('a NUL character in a made-up request is answered 400 like any other', async () => {
  const { post } = await setup(43);
  for (const body of ['\0', '{"id":"evt_1\0"}', '{"id":"evt_1\\u0000"}', '{"id":"evt_1","type":"a\\u0000"}']) {
    expect(await post(body), JSON.stringify(body)).toMatchObject(REFUSED);
  }
});

it('rejected requests are deleted after a day, those stored whole before that rule too, and accepted events stay', async () => {
  const { clock, w, post } = await setup(44);
  w.stripe.admin.createCustomer({ email: 'stays@example.test', name: 'Stays Here' });
  await w.step();
  await post('{"id":"evt_madeup"}');
  await db.admin`
    insert into inbox_events (tenant_id, provider, disposition, reason, body, received_at, diagnosed)
    values (${w.tenantId}, 'stripe', 'rejected', 'bad_signature', ${JSON.stringify({ id: 'evt_old', junk: 'x'.repeat(100_000) })}, ${clock.now()}, true)`;
  const left = async () => (await db.admin`select disposition from inbox_events order by disposition`).map((r) => r.disposition);
  clock.advance(DAY_MS);
  await w.engine.tick();
  expect(await left()).toEqual(['accepted', 'rejected', 'rejected']);
  clock.advance(1);
  await w.engine.tick();
  expect(await left()).toEqual(['accepted']);
});
