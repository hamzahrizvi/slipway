// The real Stripe client against the simulated Stripe: do the two halves of the wire format fit?
import { describe, expect, it } from 'vitest';
import { createStripeClient } from '../../src/providers/stripe.ts';
import { verifyStripeSignature } from '../../src/providers/webhook.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import type { Attempt, StripeCustomer } from '../../src/core/types.ts';
import { makeClock, providerError } from './world.ts';

function setup() {
  const clock = makeClock();
  const sim = createStripeSim({ clock, seed: 3 });
  const attempts: Attempt[] = [];
  const client = createStripeClient({
    transport: sim.handle,
    apiKey: sim.admin.apiKey(),
    clock,
    onAttempt: (a) => void attempts.push(a),
  });
  return { clock, sim, client, attempts };
}

describe('stripe client against the simulated Stripe: reads', () => {
  it('getAccount', async () => {
    const { client, attempts } = setup();
    expect((await client.getAccount()).id).toMatch(/^acct_/);
    expect(attempts).toMatchObject([{ provider: 'stripe', route: 'GET /v1/account', status: 200, errorClass: null, code: null }]);
  });

  it('a wrong key is auth with no code', async () => {
    const { clock, sim, attempts } = setup();
    const client = createStripeClient({ transport: sim.handle, apiKey: 'sk_test_wrong', clock, onAttempt: (a) => void attempts.push(a) });
    const e = await providerError(client.getAccount());
    expect(e).toMatchObject({ provider: 'stripe', status: 401, errorClass: 'auth', code: null });
    expect(JSON.stringify(e.detail ?? null)).not.toContain('sk_test_wrong');
    expect(attempts).toMatchObject([{ route: 'GET /v1/account', status: 401, errorClass: 'auth', code: null }]);
  });

  it('getCustomer returns what the admin created', async () => {
    const { sim, client } = setup();
    const made = sim.admin.createCustomer({ email: 'ada@quillfern.test', name: 'Ada Quill', metadata: { plan: 'pro' } });
    expect(await client.getCustomer(made.id)).toEqual(made);
  });

  it('a deleted customer comes back with deleted: true, not as an error', async () => {
    const { sim, client, attempts } = setup();
    const made = sim.admin.createCustomer({ email: 'gone@quillfern.test' });
    sim.admin.deleteCustomer(made.id);
    const got = await client.getCustomer(made.id);
    expect(got).toMatchObject({ id: made.id, object: 'customer', deleted: true });
    expect(attempts).toMatchObject([{ route: 'GET /v1/customers/:id', status: 200, errorClass: null }]);
  });

  it('an unknown id is not_found with code resource_missing, on every get', async () => {
    const { client, attempts } = setup();
    for (const call of [client.getCustomer('cus_nope'), client.getPaymentIntent('pi_nope'), client.getCharge('ch_nope')]) {
      expect(await providerError(call)).toMatchObject({ status: 404, errorClass: 'not_found', code: 'resource_missing' });
    }
    expect(attempts.map((a) => [a.route, a.status, a.errorClass, a.code])).toEqual([
      ['GET /v1/customers/:id', 404, 'not_found', 'resource_missing'],
      ['GET /v1/payment_intents/:id', 404, 'not_found', 'resource_missing'],
      ['GET /v1/charges/:id', 404, 'not_found', 'resource_missing'],
    ]);
  });

  it('getPaymentIntent and getCharge, before and after a refund', async () => {
    const { sim, client } = setup();
    const cus = sim.admin.createCustomer({ email: 'pay@quillfern.test' });
    const pi = sim.admin.createSucceededPayment({ customer: cus.id, amount: 4200, currency: 'eur', description: 'Order 17' });
    expect(await client.getPaymentIntent(pi.id)).toEqual(pi);
    expect(pi.latest_charge).toMatch(/^ch_/);
    expect(await client.getCharge(pi.latest_charge!)).toMatchObject({
      id: pi.latest_charge, object: 'charge', amount: 4200, amount_refunded: 0, refunded: false, payment_intent: pi.id, customer: cus.id,
    });
    const refunded = sim.admin.refund(pi.id);
    expect(await client.getCharge(pi.latest_charge!)).toEqual(refunded);
    expect(refunded).toMatchObject({ amount_refunded: 4200, refunded: true });
  });
});

describe('stripe client against the simulated Stripe: lists', () => {
  it('pages through customers newest first, leaving deleted ones out', async () => {
    const { clock, sim, client } = setup();
    const made: StripeCustomer[] = [];
    for (let i = 0; i < 5; i++) {
      made.push(sim.admin.createCustomer({ email: `c${i}@quillfern.test` }));
      clock.advance(1000);
    }
    sim.admin.deleteCustomer(made[2]!.id);
    const want = made.filter((c) => c.id !== made[2]!.id).map((c) => c.id).reverse();

    const got: string[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await client.listCustomers({ limit: 2, startingAfter });
      expect(list.object).toBe('list');
      expect(list.data.length).toBeLessThanOrEqual(2);
      got.push(...list.data.map((c) => c.id));
      if (!list.has_more) break;
      startingAfter = list.data.at(-1)!.id;
    }
    expect(got).toEqual(want);
  });

  it('listCustomers by email gives the live ones with exactly that email, newest first', async () => {
    const { sim, client, attempts } = setup();
    const add = (email: string) => sim.admin.createCustomer({ email }).id;
    const old = add('ada+shop@quillfern.test');
    add('Ada+Shop@quillfern.test');
    sim.admin.deleteCustomer(add('ada+shop@quillfern.test'));
    add('other@quillfern.test');
    const newer = add('ada+shop@quillfern.test');
    expect((await client.listCustomers({ email: 'ada+shop@quillfern.test' })).data.map((c) => c.id)).toEqual([newer, old]);
    expect((await client.listCustomers({ email: 'nobody@quillfern.test' })).data).toEqual([]);
    expect(attempts[0]!.route).toBe('GET /v1/customers'); // the email stays out of the evidence
  });

  it('pages through events newest first', async () => {
    const { clock, sim, client } = setup();
    for (let i = 0; i < 5; i++) {
      sim.admin.createCustomer({ email: `e${i}@quillfern.test` });
      clock.advance(1000);
    }
    const want = sim.admin.snapshot().events.map((e) => e.id);
    expect(want).toHaveLength(5);

    const got: string[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await client.listEvents({ limit: 2, startingAfter });
      got.push(...list.data.map((e) => e.id));
      if (!list.has_more) break;
      startingAfter = list.data.at(-1)!.id;
    }
    expect(got).toHaveLength(5);
    expect([...got].sort()).toEqual([...want].sort());
    const created = (id: string) => sim.admin.snapshot().events.find((e) => e.id === id)!.created;
    expect(got.map(created)).toEqual(got.map(created).sort((a, b) => b - a));
  });

  it('created[gte] keeps only events from that second on', async () => {
    const { clock, sim, client } = setup();
    sim.admin.createCustomer({ email: 'early@quillfern.test' });
    clock.advance(60_000);
    const cut = Math.floor(clock.now().getTime() / 1000);
    const late = sim.admin.createCustomer({ email: 'late@quillfern.test' });
    const list = await client.listEvents({ createdGte: cut });
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ object: 'event', type: 'customer.created', livemode: false });
    expect((list.data[0]!.data.object as { id: string }).id).toBe(late.id);
    expect((await client.listEvents({ createdGte: cut + 1 })).data).toEqual([]);
    expect((await client.listEvents()).data).toHaveLength(2);
  });

  it('types[] keeps only the named event types', async () => {
    const { sim, client } = setup();
    const cus = sim.admin.createCustomer({ email: 'types@quillfern.test' });
    sim.admin.updateCustomer(cus.id, { name: 'Renamed' });
    const pi = sim.admin.createSucceededPayment({ customer: cus.id, amount: 900, currency: 'usd' });
    sim.admin.refund(pi.id, 100);
    const types = async (t: string[]) => (await client.listEvents({ types: t })).data.map((e) => e.type).sort();
    expect(await types(['payment_intent.succeeded'])).toEqual(['payment_intent.succeeded']);
    expect(await types(['customer.updated', 'charge.refunded'])).toEqual(['charge.refunded', 'customer.updated']);
    expect((await client.listEvents()).data).toHaveLength(4);
  });
});

describe('stripe client against the simulated Stripe: webhooks', () => {
  it('creates an endpoint, and a delivered webhook verifies with the returned secret', async () => {
    const { clock, sim, client, attempts } = setup();
    const url = 'https://slipway.test/webhooks/stripe/t1';
    const endpoint = await client.createWebhookEndpoint(url, ['customer.created', 'payment_intent.succeeded']);
    expect(endpoint.id).toMatch(/^we_/);
    expect(endpoint.secret).toMatch(/^whsec_/);
    expect(attempts).toMatchObject([{ route: 'POST /v1/webhook_endpoints', status: 200, errorClass: null }]);

    const cus = sim.admin.createCustomer({ email: 'hook@quillfern.test' });
    sim.admin.updateCustomer(cus.id, { name: 'Not subscribed to updates' });
    const due = sim.admin.dueDeliveries();
    // Only customer.created was asked for, so the update must not be delivered.
    expect(due).toHaveLength(1);
    const { request } = due[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe(url);
    const event = JSON.parse(request.body!) as { type: string; data: { object: { id: string } } };
    expect(event).toMatchObject({ object: 'event', type: 'customer.created' });
    expect(event.data.object.id).toBe(cus.id);

    expect(verifyStripeSignature(request.body!, request.headers['stripe-signature'], endpoint.secret, clock.now())).toEqual({ ok: true });
    expect(verifyStripeSignature(request.body! + ' ', request.headers['stripe-signature'], endpoint.secret, clock.now())).toEqual({
      ok: false, reason: 'bad_signature',
    });
    clock.advance(301_000);
    expect(verifyStripeSignature(request.body!, request.headers['stripe-signature'], endpoint.secret, clock.now())).toEqual({
      ok: false, reason: 'stale_timestamp',
    });
  });

  it('after the secret is rotated, the returned secret no longer verifies', async () => {
    const { clock, sim, client } = setup();
    const endpoint = await client.createWebhookEndpoint('https://slipway.test/webhooks/stripe/t1', ['customer.created']);
    sim.admin.rotateWebhookSecret();
    sim.admin.createCustomer({ email: 'rotated@quillfern.test' });
    const { request } = sim.admin.dueDeliveries()[0]!;
    expect(verifyStripeSignature(request.body!, request.headers['stripe-signature'], endpoint.secret, clock.now())).toEqual({
      ok: false, reason: 'bad_signature',
    });
  });
});

describe('stripe client against the simulated Stripe: the sweep and the edges', () => {
  it('pages with created[gte] and starting_after together, as the sweep does', async () => {
    const { clock, sim, client } = setup();
    sim.admin.createCustomer({ email: 'before@quillfern.test' });
    clock.advance(60_000);
    const cut = Math.floor(clock.now().getTime() / 1000);
    for (let i = 0; i < 5; i++) {
      sim.admin.createCustomer({ email: `s${i}@quillfern.test` });
      clock.advance(1000);
    }
    const got: string[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await client.listEvents({ createdGte: cut, limit: 2, startingAfter, types: ['customer.created'] });
      got.push(...list.data.map((e) => e.id));
      if (!list.has_more) break;
      startingAfter = list.data.at(-1)!.id;
    }
    const want = sim.admin.snapshot().events.filter((e) => e.created >= cut).map((e) => e.id);
    expect(want).toHaveLength(5);
    expect(new Set(got).size).toBe(got.length);
    expect([...got].sort()).toEqual([...want].sort());
  });

  it('an unknown starting_after is a validation error with code resource_missing', async () => {
    const { client } = setup();
    expect(await providerError(client.listCustomers({ startingAfter: 'cus_nope' }))).toMatchObject({
      status: 400, errorClass: 'validation', code: 'resource_missing',
    });
    expect(await providerError(client.listEvents({ startingAfter: 'evt_nope' }))).toMatchObject({
      status: 400, errorClass: 'validation', code: 'resource_missing',
    });
  });

  it('a webhook url with a query string and a space survives the form encoding', async () => {
    const { sim, client } = setup();
    const url = 'https://slipway.test/webhooks/stripe?tenant=t 1&x=a+b';
    await client.createWebhookEndpoint(url, ['*']);
    sim.admin.createCustomer({ email: 'enc@quillfern.test' });
    expect(sim.admin.dueDeliveries()[0]!.request.url).toBe(url);
  });

  it('a redelivery after a failed one is signed afresh and still verifies', async () => {
    const { clock, sim, client } = setup();
    const endpoint = await client.createWebhookEndpoint('https://slipway.test/webhooks/stripe/t1', ['*']);
    sim.admin.createCustomer({ email: 'retry@quillfern.test' });
    const first = sim.admin.dueDeliveries()[0]!;
    sim.admin.reportDelivery(first.deliveryId, 503);
    expect(sim.admin.dueDeliveries()).toEqual([]);
    clock.advance(400_000); // longer than the 300 s tolerance: only a fresh signature can pass
    const again = sim.admin.dueDeliveries();
    expect(again).toHaveLength(1);
    expect(again[0]!.request.body).toBe(first.request.body);
    expect(verifyStripeSignature(again[0]!.request.body!, again[0]!.request.headers['stripe-signature'], endpoint.secret, clock.now())).toEqual({ ok: true });
  });
});
