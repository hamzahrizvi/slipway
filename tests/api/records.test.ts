// Whose records an incident and the runbook are about: names and amounts out of the Stripe events that were stored.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { World } from '../../src/core/types.ts';
import { GATE_TITLES } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterEach(() => db.clear());
afterAll(() => db?.drop());

const text = (html: string) => html.replace(/<style>.*?<\/style>/s, '').replace(/<\/?(bdi|span)>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));

/** The server with its visitors, each a live customer with a history from before it connected. */
async function demo() {
  const clock = createManualClock();
  let w: World;
  const app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
  const enter = async () => {
    const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
    const world = w;
    for (const g of Object.keys(GATE_TITLES)) {
      await app.inject({ method: 'POST', url: `/api/golive/${g}/check`, headers: { cookie }, payload: { signedOffBy: 'Ada Example' } });
      clock.advance(10_000);
    }
    const get = (url: string) => app.inject({ url, headers: { cookie } });
    return {
      w: world,
      incidents: async () => (await get('/api/incidents')).json() as { id: string; cause: string; affected: string[]; about: Record<string, string> }[],
      runbook: async () => (await get('/api/golive/documents/runbook')).body,
      connections: async () => (await get('/api/connections')).json() as { lastEvent: string | null }[],
      work: async () => { while (await world.step()); await world.engine.tick(); },
    };
  };
  return { clock, enter };
}

it('with HubSpot down, the incident and the runbook name each payment and customer that waits, and ask no provider', async () => {
  const { clock, enter } = await demo();
  const a = await enter();
  const { admin } = a.w.stripe;
  // Nothing has been received yet: what was read from before the connection is no webhook, no job and no incident.
  expect((await a.connections())[0]!.lastEvent).toBeNull();
  expect(await db.admin`select 1 from jobs`).toHaveLength(0);
  const old = admin.snapshot().customers.find((c) => c.name === 'Ilse Brandvold')!;
  a.w.faults.inject('provider_down');
  const bold = admin.createCustomer({ name: '<b>x</b>', email: 'x@example.test' });
  const unnamed = admin.createCustomer({ email: 'unnamed@example.test' });
  const pay = (customer: string | null, amount: number, currency = 'eur') => admin.createSucceededPayment({ customer, amount, currency }).id;
  const [p1, p2, p3, p4, p5] = [pay(old.id, 4_900), pay(bold.id, 1_234_50), pay(null, 700), pay(unnamed.id, 500, 'jpy'), pay(bold.id, 300)];
  admin.refund(p5!, 100);
  await a.work();
  clock.advance(1_000);
  await a.work();

  const asked: string[] = [];
  for (const sim of [a.w.stripe, a.w.hubspot]) {
    const real = sim.handle;
    sim.handle = (req, o) => { asked.push(req.url); return real(req, o); };
  }
  const attempts = await db.admin`select 1 from attempts`;
  const [incident] = await a.incidents();
  expect(incident).toMatchObject({ cause: 'PROVIDER_OUTAGE', affected: expect.arrayContaining([bold.id, unnamed.id, p1, p2, p3, p4, p5]) });
  expect(incident!.about).toEqual({
    [bold.id]: '<b>x</b>',
    [p1!]: '49.00 EUR from Ilse Brandvold',
    [p2!]: '1234.50 EUR from <b>x</b>',
    [p3!]: '7.00 EUR, no customer',
    [p4!]: `500 JPY from customer ${unnamed.id}`,
    [p5!]: '3.00 EUR from <b>x</b>',
  });
  const html = await a.runbook();
  expect(html).not.toContain('<b>');
  const page = text(html);
  for (const line of [`${p1} (49.00 EUR from Ilse Brandvold)`, `${p2} (1234.50 EUR from <b>x</b>)`, `${bold.id} (<b>x</b>)`, `${p3} (7.00 EUR, no customer)`]) expect(page).toContain(line);
  expect(page).toMatch(new RegExp(`${unnamed.id}[,.]`)); // no name: its code alone
  expect(asked).toEqual([]);
  expect(await db.admin`select 1 from attempts`).toHaveLength(attempts.length);
}, 60_000);

it('a given-up record is named in its incident and in the runbook', async () => {
  const { enter } = await demo();
  const a = await enter();
  const customer = a.w.stripe.admin.createCustomer({ name: 'Never Arrives', email: 'never@example.test' });
  const payment = a.w.stripe.admin.createSucceededPayment({ customer: customer.id, amount: 4_900, currency: 'eur' });
  const real = a.w.hubspot.handle;
  a.w.hubspot.handle = async (req, o) => (req.method !== 'GET' && [customer.id, payment.id].some((id) => req.body?.includes(id))
    ? { status: 400, headers: {}, body: '{"category":"VALIDATION_ERROR"}' } : real(req, o));
  await a.w.settle();
  const about = Object.assign({}, ...(await a.incidents()).filter((i) => i.cause === 'GAVE_UP').map((i) => i.about));
  expect(about).toEqual({ [customer.id]: 'Never Arrives', [payment.id]: '49.00 EUR from Never Arrives' });
  const page = text(await a.runbook());
  expect(page).toContain(`Given up after 5 attempts: ${customer.id} (Never Arrives): `);
  expect(page).toContain(`Given up after 5 attempts: ${payment.id} (49.00 EUR from Never Arrives): `);
}, 60_000);

it('the newest event gives the name, a record without one its code alone, and nobody sees a name of another customer', async () => {
  const { clock, enter } = await demo();
  const [a, b] = [await enter(), await enter()];
  const { admin } = a.w.stripe;
  const c = admin.createCustomer({ name: 'First Name', email: 'c@example.test' });
  admin.updateCustomer(c.id, { name: 'Second Name' }); // in the same second
  clock.advance(2_000);
  // The older of these two arrives last.
  a.w.faults.inject('out_of_order');
  admin.updateCustomer(c.id, { name: 'Third Name' });
  clock.advance(2_000);
  admin.updateCustomer(c.id, { name: 'Last Name' });
  await a.w.settle();
  const odd = admin.createCustomer({ name: 'Zero \u0000 byte', email: 'odd@example.test' });
  await a.w.settle();
  const records = [c.id, odd.id, 'pi_unknown'];
  for (const v of [a, b]) {
    await db.admin`insert into incidents (tenant_id, cause, side, provider, detected_at, summary, fix, affected)
      values (${v.w.tenantId}, 'AUTH_EXPIRED', 'customer_config', 'hubspot', ${clock.now()}, 'For the test.', 'None.', ${records})`;
  }
  const mine = async (v: typeof a) => (await v.incidents()).find((i) => i.affected.includes('pi_unknown'))!;
  expect((await mine(a)).about).toEqual({ [c.id]: 'Last Name' });
  expect(text(await a.runbook())).toContain(`Records: ${c.id} (Last Name), ${odd.id}, pi_unknown.`);
  expect((await mine(b)).about).toEqual({});
  expect(text(await b.runbook())).toContain(`Records: ${records.join(', ')}.`);
}, 60_000);
