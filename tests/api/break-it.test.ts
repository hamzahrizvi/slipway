// The Break it page's own web calls, against a real simulated customer running at the demo loop's rhythm.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { FAULT_TRUTH, GATE_TITLES } from '../../src/core/types.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import { liveFor } from '../../src/score/run.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
let w: World;
let app: ReturnType<typeof buildServer>;
const clock = createManualClock();
beforeAll(async () => {
  db = await createTestDb();
  app = buildServer({
    sql: db.sql, clock, sessionSecret: 's', webDir: 'no-such-folder',
    createWorld: async (o) => (w = await createWorld({ ...o, live: false, company: true })),
  });
}, 60_000);
afterAll(() => db?.drop());

/** A new visitor who has finished the go-live checklist. `wait` is time passing while they watch. */
async function visitor() {
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: { cookie }, payload });
    expect(res.statusCode, `${method} ${url}`).toBe(200);
    return res.json();
  };
  const world = w;
  const wait = liveFor([world], clock);
  for (const g of Object.keys(GATE_TITLES)) await call('POST', `/api/golive/${g}/check`, { signedOffBy: 'Ada Example' });
  await wait(10_000);
  const addCustomer = async () => {
    const state = await call('POST', '/api/lab/customers', { name: 'Dara Whitlock', email: 'dara.whitlock@example.test' });
    return state.stripe.customers.find((c: { email: string }) => c.email === 'dara.whitlock@example.test').id as string;
  };
  /** Takes a payment as the page does, and resolves its id. */
  const pay = async (customerId: string) => {
    const before = new Set(world.stripe.admin.snapshot().paymentIntents.map((p) => p.id));
    await call('POST', '/api/lab/payments', { customerId, amount: 4900 });
    return world.stripe.admin.snapshot().paymentIntents.find((p) => !before.has(p.id))!;
  };
  const dealNames = (paymentId: string) => world.hubspot.admin.snapshot().deals
    .filter((d) => d.properties.stripe_payment_intent_id === paymentId).map((d) => d.properties.dealname);
  const unsynced = async () => {
    const { stripe } = await call('GET', '/api/lab');
    return [...stripe.customers, ...stripe.payments].filter((r: { sync: string }) => r.sync !== 'in_sync');
  };
  return { world, call, wait, addCustomer, pay, dealNames, unsynced };
}

it('a payment taken on the page has a description, and its deal is named after it', async () => {
  const v = await visitor();
  const id = await v.addCustomer();
  const first = await v.pay(id);
  const second = await v.pay(id);
  expect(first.description).toBeTruthy();
  expect(second.description).not.toBe(first.description);
  await v.wait(10_000);
  expect(v.dealNames(first.id)).toEqual([first.description]);
  expect(v.dealNames(second.id)).toEqual([second.description]);
}, 60_000);

it('Field removed: the next payment raises one incident that names it, and switching off delivers the deal and closes it', async () => {
  const v = await visitor();
  const customer = (await v.call('GET', '/api/lab')).stripe.customers[0].id;
  await v.call('POST', '/api/lab/faults/schema_drift');
  const payment = await v.pay(customer);
  await v.wait(30_000);

  const raised = await v.call('GET', '/api/incidents');
  expect(raised).toHaveLength(1);
  expect(raised[0]).toMatchObject({ cause: 'SCHEMA_DRIFT', state: 'open', affected: [payment.id] });
  expect(v.dealNames(payment.id)).toEqual([]);

  await v.call('DELETE', '/api/lab/faults/schema_drift');
  await v.wait(90_000);
  expect(v.dealNames(payment.id)).toEqual([payment.description]);
  expect(await v.call('GET', '/api/incidents')).toMatchObject([{ cause: 'SCHEMA_DRIFT', state: 'resolved' }]);
  expect(await v.unsynced()).toEqual([]);
}, 60_000);

for (const fault of Object.keys(FAULT_TRUTH) as FaultId[]) {
  it(`${fault}: switch on, add a customer, take a payment, switch off finds its incident or note`, async () => {
    const v = await visitor();
    await v.call('POST', `/api/lab/faults/${fault}`);
    await v.wait(2_000);
    const customer = await v.addCustomer();
    await v.wait(2_000);
    await v.pay(customer);
    await v.wait(45_000);
    await v.call('DELETE', `/api/lab/faults/${fault}`);
    await v.wait(3 * 60_000);

    const incidents: { cause: string; side: string; provider: string | null; state: string }[] = await v.call('GET', '/api/incidents');
    // A note raises nothing on the page: it is only in the audit log.
    const notes = await db.admin<{ cause: string; side: string; provider: string | null }[]>`
      select detail->>'cause' as cause, detail->>'side' as side, detail->>'provider' as provider
      from audit_log where tenant_id = ${v.world.tenantId} and action = 'diagnosis.note'`;
    const truth = FAULT_TRUTH[fault];
    expect([...incidents, ...notes]).toContainEqual(expect.objectContaining(truth));
    expect(incidents.filter((i) => i.cause !== truth.cause)).toEqual([]);
    expect(incidents.filter((i) => i.state !== 'resolved')).toEqual([]);
    expect(await v.unsynced()).toEqual([]);
  }, 60_000);
}
