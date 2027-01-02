// The Break it page's own web calls, against a real simulated customer running at the demo loop's rhythm.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { FaultId, World } from '../../src/core/types.ts';
import { FAULT_TRUTH, FAULTS, GATE_TITLES } from '../../src/core/types.ts';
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
afterEach(() => db.clear()); // left there, the customers of the tests before make every question slower
afterAll(() => db?.drop());

/** A new visitor who has finished the go-live checklist. `wait` is time passing while they watch. */
async function visitor() {
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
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
  return { world, cookie, call, wait, addCustomer, pay, dealNames, unsynced };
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

it('a payment too large is refused with a sentence that names the largest amount allowed', async () => {
  const v = await visitor();
  const customerId = (await v.call('GET', '/api/lab')).stripe.customers[0].id;
  const send = (amount: number) => app.inject({
    method: 'POST', url: '/api/lab/payments', payload: { customerId, amount },
    headers: { cookie: v.cookie },
  });
  const tooLarge = await send(123_456_789_000); // 1234567890 EUR, as the page sends it
  expect(tooLarge.statusCode).toBe(400);
  expect(tooLarge.json().error).toContain('1000000.00 EUR');
  expect((await send(100_000_000)).statusCode).toBe(200); // the largest itself goes through
  expect((await send(0)).json().error).toContain('above zero');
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
  const named = 'the deal field "dealname"';
  expect(raised[0].summary).toContain(named);
  expect(raised[0].fix).toMatch(new RegExp(`^Restore ${named}.* a new field with the same name starts empty`));
  expect((await v.call('GET', '/api/lab')).feed.find((l: Line) => l.incidentId === raised[0].id).text)
    .toBe(`Slipway noticed: A mapped field was removed or changed. ${raised[0].summary}`);
  const runbook = async () => (await app.inject({ url: '/api/golive/documents/runbook', headers: { cookie: v.cookie } })).body.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  expect(await runbook()).toMatch(new RegExp(`Open incident since [^<]*${raised[0].summary}[^<]*${payment.id}`));
  expect(await runbook()).toContain('HubSpot refused calls because the deal field "example_field" no longer exists there.');

  await v.call('DELETE', '/api/lab/faults/schema_drift');
  await v.wait(90_000);
  expect(v.dealNames(payment.id)).toEqual([payment.description]);
  expect(await v.call('GET', '/api/incidents')).toMatchObject([{ cause: 'SCHEMA_DRIFT', state: 'resolved' }]);
  expect(await runbook()).not.toContain(named);
  expect(await v.unsynced()).toEqual([]);
}, 60_000);

it('two fields removed and one put back: the runbook names the other within a minute, and the closing line fits one field and several', async () => {
  const v = await visitor();
  const { admin } = v.world.hubspot;
  const customer = (await v.call('GET', '/api/lab')).stripe.customers[0].id;
  await v.call('POST', '/api/lab/faults/schema_drift');
  admin.archiveProperty('deals', 'closedate');
  await v.pay(customer);
  await v.wait(30_000);
  const attention = async () => {
    const { body } = await app.inject({ url: '/api/golive/documents/runbook', headers: { cookie: v.cookie } });
    return body.slice(body.indexOf('What needs attention'), body.indexOf('When something goes wrong'));
  };
  expect(await attention()).toMatch(/closedate.*dealname/);
  admin.restoreProperty('deals', 'closedate');
  await v.wait(60_000);
  expect(await attention()).toContain('dealname');
  expect(await attention()).not.toContain('closedate');

  await v.call('DELETE', '/api/lab/faults/schema_drift');
  await v.wait(90_000);
  expect((await v.call('GET', '/api/lab')).feed.filter((l: Line) => l.kind === 'recovery').map((l: Line) => l.text))
    .toContain('Resolved: A mapped field was removed or changed. HubSpot takes every field we send again and no change is waiting.');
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

// ---------- Activity ----------

interface Line { id: number; at: string; kind: string; text: string; incidentId: string | null }
type Visitor = Awaited<ReturnType<typeof visitor>>;
const feed = async (v: Visitor): Promise<Line[]> => (await v.call('GET', '/api/lab')).feed;
const firstCustomer = async (v: Visitor) => (await v.call('GET', '/api/lab')).stripe.customers[0].id as string;
const rename = async (v: Visitor, id: string, name = 'Renamed Customer') => v.call('PATCH', `/api/lab/customers/${id}`, { name });

const CHANGES = {
  'a customer added': (v: Visitor) => v.addCustomer(),
  'a customer edited': async (v: Visitor) => rename(v, await firstCustomer(v)),
  'a payment': async (v: Visitor) => v.pay(await firstCustomer(v)),
};
/** The changes that the text under a fault's button says set it off. */
function setOffBy(fault: FaultId): (keyof typeof CHANGES)[] {
  const said = FAULTS[fault].simulates;
  if (said.includes('Any change sets it off.')) return ['a customer added', 'a customer edited', 'a payment'];
  if (said.includes('A customer added or edited sets it off.')) return ['a customer added', 'a customer edited'];
  if (said.includes('A payment sets it off')) return ['a payment'];
  throw new Error(`the text of ${fault} does not name what sets it off`);
}

const SLOW: Partial<Record<FaultId, string>> = {
  dropped_webhook: ' Slipway notices after about half a minute.',
  bad_signature: ' Slipway notices after about half a minute.',
  worker_crash: ' The worker stops as it starts its next job. Slipway notices after about a minute.',
};
it('only the three faults that take longer to be noticed say so under their button', () => {
  for (const fault of Object.keys(FAULT_TRUTH) as FaultId[]) {
    if (SLOW[fault]) expect(` ${FAULTS[fault].simulates}`).toContain(SLOW[fault].split('. ').at(-1));
    else expect(FAULTS[fault].simulates).not.toMatch(/notices/);
  }
  expect(FAULTS.worker_crash.simulates).toContain('The worker stops as it starts its next job.');
});

for (const fault of Object.keys(FAULT_TRUTH) as FaultId[]) {
  for (const change of setOffBy(fault)) {
    it(`Activity, ${fault} set off by ${change}: one line when it is noticed, one when it is resolved, and its text is true`, async () => {
      const v = await visitor();
      await v.call('POST', `/api/lab/faults/${fault}`);
      await CHANGES[change](v);
      await v.wait(75_000); // a crashed worker is noticed when its minute's lease runs out
      const { activeFaults } = await v.call('GET', '/api/lab');
      const stays = /It stays on until you switch it off/.test(FAULTS[fault].simulates);
      expect(/It ends by itself/.test(FAULTS[fault].simulates)).toBe(!stays);
      expect(activeFaults).toEqual(stays ? [fault] : []);
      await v.call('DELETE', `/api/lab/faults/${fault}`);
      await v.wait(2 * 60_000);

      const lines = await feed(v);
      const incidents: { id: string; cause: string; state: string }[] = await v.call('GET', '/api/incidents');
      const noticed = lines.filter((l) => l.text.startsWith('Slipway noticed: '));
      const resolved = lines.filter((l) => l.text.startsWith('Resolved: '));
      expect(noticed).toHaveLength(1);
      if (fault === 'duplicate_webhook' || fault === 'out_of_order') {
        expect(incidents).toEqual([]);
        expect(resolved).toEqual([]);
        expect(noticed[0]).toMatchObject({ kind: 'effect', incidentId: null, text: expect.stringMatching(/othing is needed\.$/) });
      } else {
        expect(incidents).toMatchObject([{ cause: FAULT_TRUTH[fault].cause, state: 'resolved' }]);
        expect(noticed[0]).toMatchObject({ kind: 'effect', incidentId: incidents[0]!.id });
        expect(resolved).toMatchObject([{ kind: 'recovery', incidentId: incidents[0]!.id }]);
        expect(lines.indexOf(resolved[0]!)).toBeLessThan(lines.indexOf(noticed[0]!)); // newest first
      }
      expect(lines.filter((l) => l.text.startsWith('HubSpot: '))).toHaveLength(1); // the change itself arrived
      expect(lines.map((l) => l.at)).toEqual(lines.map((l) => l.at).toSorted().reverse());
      // Faults go by the name on their button, and one that takes longer to be noticed says so.
      expect(lines.map((l) => l.text)).toContain(`Fault switched on: ${FAULTS[fault].title}.${SLOW[fault] ?? ''}`);
      for (const code of [...Object.keys(FAULT_TRUTH), ...Object.values(FAULT_TRUTH).map((t) => t.cause)]) {
        expect(lines.filter((l) => l.text.includes(code)), code).toEqual([]);
      }
    }, 60_000);
  }
}

it('Activity: a customer added, edited and paid for gets one line each, when HubSpot has it, in two tabs that never stop asking', async () => {
  const v = await visitor();
  const watch = async (ms: number) => {
    for (let t = 0; t < ms; t += 1_000) {
      await v.wait(1_000);
      await Promise.all([feed(v), feed(v)]);
    }
  };
  const arrived = async () => (await feed(v)).filter((l) => l.text.startsWith('HubSpot: ')).map((l) => l.text).reverse();
  await v.call('POST', '/api/lab/faults/auth_expired');
  const customer = await v.addCustomer();
  await watch(10_000);
  expect(await arrived()).toEqual([]); // HubSpot refuses it
  await v.call('DELETE', '/api/lab/faults/auth_expired');
  await watch(20_000);
  const contact = v.world.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === customer)!;
  const added = `HubSpot: contact Dara Whitlock (${contact.id}) is up to date with Stripe customer ${customer}.`;
  expect(await arrived()).toEqual([added]);

  // Nobody looks at the page between these two edits, and each still gets its line.
  await rename(v, customer, 'Dara First');
  await v.wait(10_000);
  await rename(v, customer, 'Dara Second');
  await v.wait(10_000);
  const payment = await v.pay(customer);
  await watch(10_000);
  const deal = v.world.hubspot.admin.snapshot().deals.find((d) => d.properties.stripe_payment_intent_id === payment.id)!;
  expect(await arrived()).toEqual([
    added,
    added.replace('Dara Whitlock', 'Dara First'),
    added.replace('Dara Whitlock', 'Dara Second'),
    `HubSpot: deal ${payment.description} (${deal.id}) is up to date with Stripe payment of 49.00 EUR (${payment.id}) from Dara Second (${customer}).`,
  ]);
  // What the visitor did goes by name and amount too, with the codes beside them.
  expect((await feed(v)).filter((l) => l.text.startsWith('Stripe: ')).map((l) => l.text).reverse()).toEqual([
    `Stripe: customer Dara Whitlock (${customer}) added.`,
    `Stripe: customer Dara First (${customer}) edited.`,
    `Stripe: customer Dara Second (${customer}) edited.`,
    `Stripe: payment of 49.00 EUR (${payment.id}) from Dara Second (${customer}) taken.`,
  ]);
  const lines = await feed(v);
  expect(lines.filter((l) => l.incidentId)).toHaveLength(2);
  expect(new Set(lines.map((l) => l.id)).size).toBe(lines.length);
}, 60_000);

it('Activity: an outage that ends in a refused login is not said to have left nothing waiting', async () => {
  const v = await visitor();
  await v.call('POST', '/api/lab/faults/provider_down');
  const customer = await v.addCustomer();
  await v.wait(45_000);
  await v.call('POST', '/api/lab/faults/auth_expired');
  await v.call('DELETE', '/api/lab/faults/provider_down');
  await v.wait(45_000);
  expect((await v.unsynced()).map((r: { id: string }) => r.id)).toEqual([customer]);
  const resolved = async () => (await feed(v)).filter((l) => l.kind === 'recovery' && l.text.startsWith('Resolved')).map((l) => l.text);
  const outage = 'Resolved: Provider outage. HubSpot answers again, but refuses our login.';
  expect(await resolved()).toEqual([outage]);

  await v.call('DELETE', '/api/lab/faults/auth_expired');
  await v.wait(60_000);
  expect(await v.unsynced()).toEqual([]);
  expect((await resolved()).toSorted()).toEqual(['Resolved: Login expired. HubSpot accepts our login again and no change is waiting for that.', outage]);
}, 60_000);

it('Activity: two tabs that press one fault at the same moment get one line, and a replay links to its incident', async () => {
  const v = await visitor();
  await Promise.all([v.call('POST', '/api/lab/faults/rate_limit'), v.call('POST', '/api/lab/faults/rate_limit')]);
  await v.addCustomer();
  await v.wait(10_000);
  await Promise.all([v.call('DELETE', '/api/lab/faults/rate_limit'), v.call('DELETE', '/api/lab/faults/rate_limit')]);
  const [incident] = await v.call('GET', '/api/incidents');
  await v.call('POST', `/api/incidents/${incident.id}/replay`);
  const lines = await feed(v);
  expect(lines.filter((l) => l.text.startsWith('Fault switched')).map((l) => l.text))
    .toEqual(['Fault switched off: Rate limit.', 'Fault switched on: Rate limit.']);
  expect(lines.find((l) => l.text.startsWith('Incident replayed'))).toMatchObject({ incidentId: incident.id });
}, 60_000);

it('Activity: a fault that raises no incident is said again only when it is switched on again', async () => {
  const v = await visitor();
  const noticed = async () => (await feed(v)).filter((l) => l.text.startsWith('Slipway noticed: ')).length;
  await v.call('POST', '/api/lab/faults/duplicate_webhook');
  const customer = await v.addCustomer();
  await v.wait(10_000);
  await v.pay(customer);
  await v.wait(10_000);
  expect(await noticed()).toBe(1);
  await v.call('DELETE', '/api/lab/faults/duplicate_webhook');
  await v.call('POST', '/api/lab/faults/duplicate_webhook');
  await v.wait(10_000);
  expect(await noticed()).toBe(1);
  await v.pay(customer);
  await v.wait(10_000);
  expect(await noticed()).toBe(2);
}, 60_000);

it("a renamed customer that shares another one's contact is told its name was not copied, on its row and once in Activity", async () => {
  const v = await visitor();
  const row = async (id: string) => (await v.call('GET', '/api/lab')).stripe.customers.find((c: { id: string }) => c.id === id);
  // The invented company has one person twice: the second one shares the first one's contact.
  const second = (await v.call('GET', '/api/lab')).stripe.customers.find((c: { sharedContactId: string | null }) => c.sharedContactId);
  expect(second.note).toBeNull(); // same name: there is nothing to say
  await rename(v, second.id, 'Someone Else');
  await v.wait(10_000);
  const note = "Joren Akintola's details stand: the name Someone Else was not copied.";
  expect(await row(second.id)).toMatchObject({ sync: 'in_sync', sharedContactId: second.sharedContactId, note });
  await v.wait(10_000);
  const about = (await feed(v)).filter((l) => l.text.startsWith('HubSpot: '));
  expect(about.map((l) => l.text)).toEqual([
    `HubSpot: Stripe customer Someone Else (${second.id}) shares contact Joren Akintola (${second.sharedContactId}), which has the same email. ${note}`,
  ]);
  expect((await row(await firstCustomer(v))).note).toBeNull();
}, 60_000);

it('what the visitor changed is listed newest first, each record once, and nothing else moves the list', async () => {
  const v = await visitor();
  const changed = async () => (await v.call('GET', '/api/lab')).changed;
  expect(await changed()).toEqual([]);
  const old = await firstCustomer(v);
  await v.call('POST', '/api/lab/faults/provider_down');
  const payment = await v.pay(old);
  const added = await v.addCustomer();
  expect((await rename(v, old)).changed).toEqual([old, added, payment.id]);
  await v.wait(10_000);
  await v.call('DELETE', '/api/lab/faults/provider_down');
  await v.wait(60_000); // what was held arrives
  expect(await v.unsynced()).toEqual([]);
  expect(await changed()).toEqual([old, added, payment.id]);
  await rename(v, added, 'Dara Again');
  expect(await changed()).toEqual([added, old, payment.id]);
}, 60_000);

it('a payment is refunded once: the second time is refused with a sentence that says so', async () => {
  const v = await visitor();
  const payment = await v.pay(await firstCustomer(v));
  const refund = () => app.inject({ method: 'POST', url: `/api/lab/payments/${payment.id}/refund`, headers: { cookie: v.cookie } });
  expect((await refund()).statusCode).toBe(200);
  const again = await refund();
  expect(again.statusCode).toBe(409);
  expect(again.json().error).toContain('already been refunded in full');
  expect((await feed(v)).filter((l) => l.text.includes('refunded'))).toHaveLength(1);
}, 60_000);

it('Reconnect says when, before go-live too, and whether HubSpot answered', async () => {
  const cookie = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']).split(';')[0]!;
  const ask = async (method: 'GET' | 'POST' | 'DELETE', url: string) => (await app.inject({ method, url, headers: { cookie } })).json();
  const never = { reconnectedAt: null, stillDown: false };
  expect(await ask('GET', '/api/connections')).toMatchObject([{ provider: 'stripe', ...never }, { provider: 'hubspot', ...never }]);
  const first = { provider: 'stripe', reconnectedAt: clock.now().toISOString(), stillDown: false };
  expect(await ask('POST', '/api/connections/stripe/reconnect')).toMatchObject(first);

  // No job runs before go-live, so nothing but the reconnect itself can have found out that HubSpot is down.
  await ask('POST', '/api/lab/faults/provider_down');
  clock.advance(10_000);
  const second = { provider: 'hubspot', reconnectedAt: clock.now().toISOString(), stillDown: true };
  expect(await ask('POST', '/api/connections/hubspot/reconnect')).toMatchObject(second);
  clock.advance(10_000);
  expect(await ask('GET', '/api/connections')).toMatchObject([first, second]);

  // Turning calls away is an answer.
  await ask('DELETE', '/api/lab/faults/provider_down');
  await ask('POST', '/api/lab/faults/rate_limit');
  expect(await ask('POST', '/api/connections/hubspot/reconnect')).toMatchObject({ reconnectedAt: clock.now().toISOString(), stillDown: false });
}, 60_000);
