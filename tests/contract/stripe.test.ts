// The real Stripe client against the simulated Stripe, over the network of this PC: do the two halves of the wire format fit?
import { describe, expect, it } from 'vitest';
import { fetchTransport } from '../../src/providers/fetch.ts';
import { createStripeClient } from '../../src/providers/stripe.ts';
import { verifyStripeSignature } from '../../src/providers/webhook.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import type { Attempt, StripeCustomer } from '../../src/core/types.ts';
import { makeClock, providerError, simServer } from './world.ts';

const serve = simServer();

function setup() {
  const clock = makeClock();
  const sim = createStripeSim({ clock, seed: 3 });
  const attempts: Attempt[] = [];
  const client = createStripeClient({
    transport: fetchTransport,
    baseUrl: serve(sim.handle),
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
    const client = createStripeClient({ transport: fetchTransport, baseUrl: serve(sim.handle), apiKey: 'sk_test_wrong', clock, onAttempt: (a) => void attempts.push(a) });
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
    // One after another: sent together over the network, they are recorded in any order.
    for (const call of [() => client.getCustomer('cus_nope'), () => client.getPaymentIntent('pi_nope'), () => client.getCharge('ch_nope')]) {
      expect(await providerError(call())).toMatchObject({ status: 404, errorClass: 'not_found', code: 'resource_missing' });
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

  it('lists the endpoints without their secrets, makes one only once under one key, and deletes one', async () => {
    const { sim, client, attempts } = setup();
    const url = 'https://slipway.test/webhooks/stripe/t1';
    const first = await client.createWebhookEndpoint(url, ['customer.created'], 'key-1');
    expect(await client.createWebhookEndpoint(url, ['customer.created'], 'key-1')).toEqual(first);
    const second = await client.createWebhookEndpoint(url, ['customer.created'], 'key-2');
    const { data } = await client.listWebhookEndpoints();
    expect(data).toMatchObject([{ id: second.id, url, status: 'enabled' }, { id: first.id, url, status: 'enabled' }]);
    expect(JSON.stringify(data)).not.toContain('whsec_');
    await client.deleteWebhookEndpoint(first.id);
    expect((await client.listWebhookEndpoints()).data.map((e) => e.id)).toEqual([second.id]);
    expect(attempts.at(-2)!.route).toBe('DELETE /v1/webhook_endpoints/:id');
    expect(await providerError(client.deleteWebhookEndpoint(first.id))).toMatchObject({ status: 404, errorClass: 'not_found' });
    sim.admin.createCustomer({ email: 'hook@quillfern.test' });
    expect(sim.admin.dueDeliveries()).toHaveLength(1);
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

describe('stripe client against the simulated Stripe: changing a customer', () => {
  const address = { line1: 'Kade 4', line2: null, city: 'Utrecht', state: 'UT', postal_code: '3511 AB', country: 'NL' };
  const start = { name: 'Ada Quill', email: 'ada@quillfern.test', phone: '555-0101', address, metadata: { plan: 'pro' } };
  const updates = (sim: ReturnType<typeof setup>['sim']) => sim.admin.snapshot().events.filter((e) => e.type === 'customer.updated');

  it.each([
    ['name', { name: 'Åse & Søn + 100%' }, { name: 'Åse & Søn + 100%' }],
    ['email', { email: 'ada+new@quillfern.test' }, { email: 'ada+new@quillfern.test' }],
    ['phone', { phone: '+31 555 0102' }, { phone: '+31 555 0102' }],
    ['city', { address: { city: 'Breda' } }, { address: { ...address, city: 'Breda' } }],
    ['country', { address: { country: 'BE' } }, { address: { ...address, country: 'BE' } }],
  ])('changes the %s and nothing else', async (_, change, want) => {
    const { sim, client, attempts } = setup();
    const made = sim.admin.createCustomer(start);
    expect(await client.updateCustomer(made.id, change, 'key-1')).toEqual({ ...made, ...want });
    expect(await client.getCustomer(made.id)).toEqual({ ...made, ...want });
    expect(updates(sim).map((e) => e.data.object)).toEqual([{ ...made, ...want }]);
    expect(attempts[0]).toMatchObject({ route: 'POST /v1/customers/:id', status: 200, errorClass: null });
  });

  it.each([
    ['name', { name: '' }, { name: null }],
    ['email', { email: '' }, { email: null }],
    ['phone', { phone: null }, { phone: null }],
    ['city', { address: { city: '' } }, { address: { ...address, city: null } }],
    ['country', { address: { country: null } }, { address: { ...address, country: null } }],
  ])('empties the %s and nothing else', async (_, change, want) => {
    const { sim, client } = setup();
    const made = sim.admin.createCustomer(start);
    await client.updateCustomer(made.id, change, 'key-1');
    expect(await client.getCustomer(made.id)).toEqual({ ...made, ...want });
  });

  it('changes all five at once, and gives an address to a customer without one', async () => {
    const { sim, client } = setup();
    const made = sim.admin.createCustomer({ email: 'old@quillfern.test' });
    const all = { name: 'Bo', email: 'bo@quillfern.test', phone: '555-0103', address: { city: 'Ghent', country: 'BE' } };
    expect(await client.updateCustomer(made.id, all, 'key-1')).toEqual({
      ...made, ...all, address: { line1: null, line2: null, city: 'Ghent', state: null, postal_code: null, country: 'BE' },
    });
  });

  it('makes a change sent twice with one key once, with one event, and answers it the same', async () => {
    const { sim, client } = setup();
    const made = sim.admin.createCustomer(start);
    const first = await client.updateCustomer(made.id, { name: 'Ada Vale' }, 'key-1');
    sim.admin.updateCustomer(made.id, { name: 'Changed since' });
    expect(await client.updateCustomer(made.id, { name: 'Ada Vale' }, 'key-1')).toEqual(first);
    expect((await client.getCustomer(made.id)).name).toBe('Changed since'); // the repeat did not write it again
    expect(updates(sim)).toHaveLength(2); // ours once, and the one made in between
  });

  it('refuses the same key with another change, or for another customer', async () => {
    const { sim, client, attempts } = setup();
    const [a, b] = [sim.admin.createCustomer(start), sim.admin.createCustomer(start)];
    await client.updateCustomer(a.id, { name: 'Ada Vale' }, 'key-1');
    for (const again of [() => client.updateCustomer(a.id, { name: 'Ada Moss' }, 'key-1'), () => client.updateCustomer(b.id, { name: 'Ada Vale' }, 'key-1')]) {
      const e = await providerError(again());
      expect(e).toMatchObject({ status: 400, errorClass: 'validation', code: null, detail: { error: { type: 'idempotency_error' } } });
    }
    expect(attempts.at(-1)).toMatchObject({ route: 'POST /v1/customers/:id', status: 400, errorClass: 'validation' });
    expect((await client.getCustomer(a.id)).name).toBe('Ada Vale');
    expect(await client.getCustomer(b.id)).toEqual(b);
    expect((await client.updateCustomer(a.id, { name: 'Ada Moss' }, 'key-2')).name).toBe('Ada Moss');
  });

  it('forgets a key after 24 hours, so a repeat that late is a new change', async () => {
    const { clock, sim, client } = setup();
    const made = sim.admin.createCustomer(start);
    await client.updateCustomer(made.id, { name: 'Ada Vale' }, 'key-1');
    clock.advance(24 * 3_600_000 - 1);
    await client.updateCustomer(made.id, { name: 'Ada Vale' }, 'key-1');
    expect(updates(sim)).toHaveLength(1);
    clock.advance(1);
    await client.updateCustomer(made.id, { name: 'Ada Vale' }, 'key-1');
    expect(updates(sim)).toHaveLength(2);
  });

  it('a deleted or unknown customer is not_found, and its id stays out of the attempt', async () => {
    const { sim, client, attempts } = setup();
    const gone = sim.admin.createCustomer(start);
    sim.admin.deleteCustomer(gone.id);
    for (const id of [gone.id, 'cus_nope']) {
      expect(await providerError(client.updateCustomer(id, { name: 'X' }, `key-${id}`))).toMatchObject({
        status: 404, errorClass: 'not_found', code: 'resource_missing',
      });
      expect(attempts.at(-1)).toMatchObject({ route: 'POST /v1/customers/:id', status: 404, errorClass: 'not_found', code: 'resource_missing' });
      expect(JSON.stringify(attempts)).not.toContain(id);
    }
    expect(updates(sim)).toEqual([]);
  });

  it('sends nothing without a key', async () => {
    const { sim, client, attempts } = setup();
    const made = sim.admin.createCustomer(start);
    await expect(client.updateCustomer(made.id, { name: 'X' }, '')).rejects.toThrow('missing idempotency key');
    expect(attempts).toEqual([]);
  });
});

describe('stripe client against the simulated Stripe: listing payments', () => {
  it('lists 250 payments newest first, page by page, each once, while new ones come in', async () => {
    const { clock, sim, client, attempts } = setup();
    const cus = sim.admin.createCustomer({ email: 'many@quillfern.test' });
    const pay = (n: number) => sim.admin.createSucceededPayment({ customer: cus.id, amount: 100 + n, currency: 'eur' });
    const made = Array.from({ length: 250 }, (_, n) => {
      if (n % 2) clock.advance(1000); // two in every second
      return pay(n);
    });
    const got = [];
    const pages = [];
    let startingAfter: string | undefined;
    do {
      const list = await client.listPaymentIntents({ limit: 100, startingAfter });
      got.push(...list.data);
      pages.push(list.data.length);
      startingAfter = list.has_more ? list.data.at(-1)!.id : undefined;
      pay(1000 + pages.length);
    } while (startingAfter);
    expect(got).toEqual(made.toReversed());
    expect(pages).toEqual([100, 100, 50]);
    expect(attempts.map((a) => a.route)).toEqual(Array(3).fill('GET /v1/payment_intents'));
  });

  it('gives ten without a limit, and an empty list when there are none', async () => {
    const { sim, client } = setup();
    expect(await client.listPaymentIntents()).toMatchObject({ object: 'list', data: [], has_more: false });
    for (let n = 1; n <= 11; n++) sim.admin.createSucceededPayment({ customer: null, amount: n, currency: 'usd' });
    const list = await client.listPaymentIntents();
    expect(list.data.map((p) => p.amount)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    expect(list.has_more).toBe(true);
  });
});
