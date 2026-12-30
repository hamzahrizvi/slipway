// The lasting customer while two real servers run on one database, as during an update online. Its accounts are two
// simulators behind web servers, and each real server reaches them at an address of its own, so its calls can be told apart.
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import type { Transport } from '../../src/core/types.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { simServer } from '../contract/world.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';
import { startServer, until } from '../helpers/server.ts';

const clock = { now: () => new Date(), sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) };
const stripeServer = simServer();
const hubspotServer = simServer();

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

test('one of them works, and the next takes over within a minute when it is told to stop and when it is killed', { timeout: 300_000 }, async () => {
  const stripe = createStripeSim({ clock, seed: 10 });
  const hubspot = createHubSpotSim({ clock, seed: 10 });
  const token = hubspot.admin.issueToken();
  /** Which server made each call. */
  const calls: number[] = [];
  let count = 0;
  const open = async () => {
    const by = ++count;
    const behind = (handle: Transport): Transport => (req) => { calls.push(by); return handle(req); };
    const { server, listening } = await startServer(db, {
      STRIPE_SECRET_KEY: stripe.admin.apiKey(), HUBSPOT_TOKEN: token, PUBLIC_URL: 'https://slipway.example.test',
      STRIPE_API_URL: stripeServer(behind(stripe.handle)), HUBSPOT_API_URL: hubspotServer(behind(hubspot.handle)),
    });
    await listening;
    return server;
  };

  // Stripe's webhooks go to the newest server that listens, as Render sends the visits.
  let newest = '';
  const mail = setInterval(() => {
    for (const { deliveryId, request } of stripe.admin.dueDeliveries()) {
      fetch(`${newest}/webhooks/stripe`, { method: 'POST', headers: request.headers, body: request.body! })
        .then((res) => stripe.admin.reportDelivery(deliveryId, res.status), () => stripe.admin.reportDelivery(deliveryId, 'failed'));
    }
  }, 50);
  onTestFinished(() => clearInterval(mail));
  const { id: customer } = stripe.admin.createCustomer({ name: 'Ada Example', email: 'ada@example.test' });
  const payments: string[] = [];
  const pay = () => { payments.push(stripe.admin.createSucceededPayment({ customer, amount: 4_900, currency: 'eur', description: 'Order 1' }).id); };
  const deals = () => hubspot.admin.snapshot().deals.map((d) => d.properties.stripe_payment_intent_id);
  const allIn = () => payments.every((p) => deals().includes(p));

  let working = await open();
  newest = working.address;
  await until('set up', () => working.said.includes('lasting customer: set up'));
  for (const goodbye of [true, false]) {
    const next = await open();
    newest = next.address;
    await until('the new server waits', () => next.said.includes('another server works for it'));
    pay();
    await until('the payment while both run', allIn, 45_000);
    expect(new Set(calls)).toEqual(new Set([count - 1]));

    if (goodbye) {
      working.sigterm();
      expect(await working.gone).toEqual([0, null]);
    } else await working.stop();
    calls.length = 0;
    pay();
    await until('the new server works', () => next.said.includes('lasting customer: set up'), 60_000);
    await until('the payment after it', allIn);
    expect(new Set(calls)).toEqual(new Set([count]));
    calls.length = 0;
    working = next;
  }
  expect(deals().sort()).toEqual(payments.sort());
  const list = await stripe.handle({ method: 'GET', url: 'https://api.stripe.com/v1/webhook_endpoints', headers: { authorization: `Bearer ${stripe.admin.apiKey()}` } });
  expect(JSON.parse(list.body).data).toHaveLength(1);
});
