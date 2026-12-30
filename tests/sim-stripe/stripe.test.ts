import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, StripeEvent } from '../../src/core/types.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';

const BASE = 'https://api.stripe.com';

function setup(seed = 1, retryScheduleMs?: number[]) {
  let now = 1_700_000_000_000;
  const clock = { now: () => new Date(now), sleep: async (ms: number) => void (now += ms) };
  const sim = createStripeSim({ clock, seed, retryScheduleMs });
  const auth = { authorization: `Bearer ${sim.admin.apiKey()}` };
  const call = async (method: 'GET' | 'POST', path: string, headers: Record<string, string> = auth, body?: string) => {
    const res = await sim.handle({ method, url: BASE + path, headers, body });
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const get = (path: string, headers?: Record<string, string>) => call('GET', path, headers);
  const createEndpoint = async (enabledEvents: string[], url = 'https://hooks.example.test/stripe') => {
    const form = [`url=${encodeURIComponent(url)}`, ...enabledEvents.map((e) => `enabled_events[]=${encodeURIComponent(e)}`)];
    return call('POST', '/v1/webhook_endpoints', { ...auth, 'content-type': 'application/x-www-form-urlencoded' }, form.join('&'));
  };
  return { sim, admin: sim.admin, get, call, createEndpoint, advance: (ms: number) => void (now += ms) };
}

function verifies(req: HttpRequest, secret: string): boolean {
  const parts = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers['stripe-signature'] ?? '');
  if (!parts) return false;
  return createHmac('sha256', secret).update(`${parts[1]}.${req.body}`).digest('hex') === parts[2];
}

describe('auth and errors', () => {
  it('serves the account to the right key', async () => {
    const { get } = setup();
    const res = await get('/v1/account');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: expect.stringMatching(/^acct_/), object: 'account' });
  });

  it('answers 401 without a code for a wrong or missing key', async () => {
    const { get } = setup();
    const wrong: Record<string, string>[] = [{ authorization: 'Bearer sk_test_wrong' }, {}];
    for (const headers of wrong) {
      const res = await get('/v1/account', headers);
      expect(res.status).toBe(401);
      expect(res.body.error.type).toBe('invalid_request_error');
      expect(res.body.error.message).toEqual(expect.any(String));
      expect(res.body.error).not.toHaveProperty('code');
    }
  });

  it('answers 404 for a path it does not serve', async () => {
    const { get } = setup();
    expect((await get('/v1/invoices')).status).toBe(404);
  });
});

describe('customers', () => {
  it.each([['name', 256], ['email', 512], ['phone', 20]] as const)('refuses the whole change past the %s limit of %i', async (field, max) => {
    const { admin, call } = setup();
    const { id } = admin.createCustomer({ name: 'Before' });
    const before = admin.snapshot();
    const headers = { authorization: `Bearer ${admin.apiKey()}`, 'idempotency-key': 'retry' };
    const change = (value: string) => call('POST', `/v1/customers/${id}`, headers,
      new URLSearchParams({ 'address[city]': 'Bergen', [field]: value }).toString());
    const value = '1'.repeat(max);
    expect(await change(value + '2')).toMatchObject({ status: 400, body: { error: { type: 'invalid_request_error' } } });
    expect(admin.snapshot()).toEqual(before);
    expect(await change(value)).toMatchObject({ status: 200, body: { [field]: value } });
  });

  it('returns a customer by id and 404 resource_missing for an unknown one', async () => {
    const { admin, get } = setup();
    const created = admin.createCustomer({ email: 'ada@example.test', name: 'Ada Vale', metadata: { plan: 'pro' } });
    expect(created.id).toMatch(/^cus_/);
    expect(created).toMatchObject({ object: 'customer', phone: null, address: null, created: 1_700_000_000 });

    expect(await get(`/v1/customers/${created.id}`)).toEqual({ status: 200, body: created });

    const unknown = await get('/v1/customers/cus_nope');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({ type: 'invalid_request_error', code: 'resource_missing' });
  });

  it('merges an update and keeps what was not named', async () => {
    const { admin, get } = setup();
    const { id } = admin.createCustomer({ email: 'old@example.test', name: 'Ada Vale', metadata: { plan: 'pro' } });
    admin.updateCustomer(id, { email: 'new@example.test', metadata: { seats: '4' } });
    expect((await get(`/v1/customers/${id}`)).body).toMatchObject({
      email: 'new@example.test',
      name: 'Ada Vale',
      metadata: { plan: 'pro', seats: '4' },
    });
  });

  it('refuses a form field it does not know, changes nothing and leaves the idempotency key free', async () => {
    const { admin, call } = setup();
    const { id } = admin.createCustomer({ email: 'ada@example.test', name: 'Ada Vale' });
    const headers = { authorization: `Bearer ${admin.apiKey()}`, 'idempotency-key': 'k1' };
    const refused = await call('POST', `/v1/customers/${id}`, headers, 'name=Bo&city=Ghent');
    expect(refused).toMatchObject({ status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_unknown' } } });
    expect(admin.snapshot()).toMatchObject({ customers: [{ name: 'Ada Vale' }], events: [{ type: 'customer.created' }] });
    expect(await call('POST', `/v1/customers/${id}`, headers, 'name=Bo')).toMatchObject({ status: 200, body: { name: 'Bo' } });
  });

  it('returns a deleted customer as 200 with only id, object and deleted', async () => {
    const { admin, get } = setup();
    const { id } = admin.createCustomer({ email: 'gone@example.test' });
    admin.deleteCustomer(id);
    expect(await get(`/v1/customers/${id}`)).toEqual({ status: 200, body: { id, object: 'customer', deleted: true } });
    expect(() => admin.updateCustomer(id, { name: 'x' })).toThrow();
  });

  it('lists newest first, pages with starting_after and leaves out deleted customers', async () => {
    const { admin, get } = setup();
    const ids = [1, 2, 3, 4, 5].map((n) => admin.createCustomer({ email: `c${n}@example.test` }).id);
    admin.deleteCustomer(ids[2]!);
    const newestFirst = [ids[4], ids[3], ids[1], ids[0]];

    const first = await get('/v1/customers?limit=3');
    expect(first.body.object).toBe('list');
    expect(first.body.data.map((c: { id: string }) => c.id)).toEqual(newestFirst.slice(0, 3));
    expect(first.body.has_more).toBe(true);

    const second = await get(`/v1/customers?limit=3&starting_after=${newestFirst[2]}`);
    expect(second.body.data.map((c: { id: string }) => c.id)).toEqual(newestFirst.slice(3));
    expect(second.body.has_more).toBe(false);
  });
});

describe('payments', () => {
  it('serves the payment intent and its charge, and 404 for unknown ids', async () => {
    const { admin, get } = setup();
    const customer = admin.createCustomer({ email: 'pay@example.test' });
    const pi = admin.createSucceededPayment({ customer: customer.id, amount: 1250, currency: 'EUR', description: 'Order 7' });
    expect(pi).toMatchObject({ object: 'payment_intent', status: 'succeeded', amount: 1250, amount_received: 1250, currency: 'eur', customer: customer.id, description: 'Order 7' });
    expect(pi.id).toMatch(/^pi_/);
    expect(pi.latest_charge).toMatch(/^ch_/);

    expect(await get(`/v1/payment_intents/${pi.id}`)).toEqual({ status: 200, body: pi });
    const charge = await get(`/v1/charges/${pi.latest_charge}`);
    expect(charge.status).toBe(200);
    expect(charge.body).toMatchObject({ object: 'charge', amount: 1250, amount_refunded: 0, refunded: false, payment_intent: pi.id, customer: customer.id });

    for (const path of ['/v1/payment_intents/pi_nope', '/v1/charges/ch_nope']) {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('resource_missing');
    }
  });

  it('refunds part, then the rest, and refuses more', async () => {
    const { admin, get } = setup();
    const pi = admin.createSucceededPayment({ customer: null, amount: 1000, currency: 'usd' });
    expect(admin.refund(pi.id, 400)).toMatchObject({ amount_refunded: 400, refunded: false });
    expect(admin.refund(pi.id)).toMatchObject({ amount_refunded: 1000, refunded: true });
    expect((await get(`/v1/charges/${pi.latest_charge}`)).body).toMatchObject({ amount_refunded: 1000, refunded: true });
    expect(() => admin.refund(pi.id, 1)).toThrow();
    expect(() => admin.refund('pi_nope')).toThrow();
  });
});

describe('events', () => {
  it('emits one event per admin change, each a snapshot of the object at that moment', async () => {
    const { admin, get } = setup();
    const customer = admin.createCustomer({ email: 'first@example.test' });
    admin.updateCustomer(customer.id, { email: 'second@example.test' });
    const pi = admin.createSucceededPayment({ customer: customer.id, amount: 500, currency: 'usd' });
    admin.refund(pi.id);
    admin.deleteCustomer(customer.id);

    const { body } = await get('/v1/events?limit=100');
    const events: StripeEvent[] = body.data;
    expect(events.map((e) => e.type)).toEqual([
      'customer.deleted',
      'charge.refunded',
      'payment_intent.succeeded',
      'customer.updated',
      'customer.created',
    ]);
    for (const e of events) expect(e).toMatchObject({ id: expect.stringMatching(/^evt_/), object: 'event', livemode: false, created: 1_700_000_000 });
    expect(events[4]!.data.object).toEqual(customer); // not changed by the later update
    expect(events[3]!.data.object).toMatchObject({ id: customer.id, email: 'second@example.test' });
    expect(events[2]!.data.object).toEqual(pi);
    expect(events[1]!.data.object).toMatchObject({ id: pi.latest_charge, refunded: true, amount_refunded: 500 });
    expect(events[0]!.data.object).toMatchObject({ id: customer.id, object: 'customer', deleted: true });
  });

  it('lists newest first with created[gte], types[] and paging', async () => {
    const { admin, get, advance } = setup();
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) {
      admin.createCustomer({ email: `e${n}@example.test` }); // one event every 10 seconds
      advance(10_000);
    }
    admin.createSucceededPayment({ customer: null, amount: 100, currency: 'usd' });
    for (const e of admin.snapshot().events) ids.unshift(e.id); // newest first

    const idsOf = (res: { body: { data: { id: string }[] } }) => res.body.data.map((e) => e.id);

    const recent = await get(`/v1/events?${encodeURIComponent('created[gte]')}=${1_700_000_000 + 30}`);
    expect(idsOf(recent)).toEqual(ids.slice(0, 3)); // the payment and the customers made at +40s and +30s
    expect(recent.body.has_more).toBe(false);

    const typed = await get('/v1/events?types[]=payment_intent.succeeded&types[]=charge.refunded');
    expect(idsOf(typed)).toEqual([ids[0]]);

    const page1 = await get('/v1/events?limit=4');
    expect(idsOf(page1)).toEqual(ids.slice(0, 4));
    expect(page1.body.has_more).toBe(true);
    const page2 = await get(`/v1/events?limit=4&starting_after=${ids[3]}`);
    expect(idsOf(page2)).toEqual(ids.slice(4));
    expect(page2.body.has_more).toBe(false);
  });
});

describe('webhooks', () => {
  it('creates an endpoint from a form body', async () => {
    const { createEndpoint, call, admin } = setup();
    const res = await createEndpoint(['customer.created', 'charge.refunded']);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^we_/),
      object: 'webhook_endpoint',
      url: 'https://hooks.example.test/stripe',
      enabled_events: ['customer.created', 'charge.refunded'],
      secret: expect.stringMatching(/^whsec_/),
      status: 'enabled',
    });
    const noUrl = await call('POST', '/v1/webhook_endpoints', { authorization: `Bearer ${admin.apiKey()}` }, 'enabled_events[]=*');
    expect(noUrl.status).toBe(400);
  });

  it('delivers only the enabled event types, signed with the secret from creation', async () => {
    const { admin, createEndpoint } = setup();
    const { body: endpoint } = await createEndpoint(['customer.created']);
    const customer = admin.createCustomer({ email: 'hook@example.test' });
    admin.updateCustomer(customer.id, { name: 'Not Enabled' });

    const due = admin.dueDeliveries();
    expect(due).toHaveLength(1);
    const { request } = due[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe(endpoint.url);
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers['stripe-signature']).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(JSON.parse(request.body!)).toEqual(admin.snapshot().events[0]);
    expect(verifies(request, endpoint.secret)).toBe(true);

    expect(admin.dueDeliveries()).toEqual([]); // in flight until reported
    admin.reportDelivery(due[0]!.deliveryId, 200);
    expect(admin.dueDeliveries()).toEqual([]);
  });

  it('sends every type to an endpoint enabled for "*", and to each matching endpoint', async () => {
    const { admin, createEndpoint } = setup();
    await createEndpoint(['*'], 'https://a.example.test/hook');
    await createEndpoint(['payment_intent.succeeded'], 'https://b.example.test/hook');
    admin.createCustomer({});
    admin.createSucceededPayment({ customer: null, amount: 1, currency: 'usd' });
    expect(admin.dueDeliveries().map((d) => d.request.url)).toEqual([
      'https://a.example.test/hook',
      'https://a.example.test/hook',
      'https://b.example.test/hook',
    ]);
  });

  it('stops verifying with the old secret after rotation', async () => {
    const { admin, createEndpoint } = setup();
    const { body: endpoint } = await createEndpoint(['*']);
    admin.createCustomer({});
    admin.rotateWebhookSecret();
    admin.createCustomer({});
    const due = admin.dueDeliveries();
    expect(due).toHaveLength(2); // queued before and after rotation: both use the current secret
    for (const d of due) {
      expect(d.request.headers['stripe-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(verifies(d.request, endpoint.secret)).toBe(false);
    }
  });

  it('retries a failed delivery after 1s, 5s, 30s and 2min, then gives up', async () => {
    const { admin, createEndpoint, advance } = setup();
    await createEndpoint(['*']);
    admin.createCustomer({});
    const results: (number | 'failed')[] = [500, 'failed', 429, 503];
    const waits = [1_000, 5_000, 30_000, 120_000];

    let due = admin.dueDeliveries();
    for (let n = 0; n < waits.length; n++) {
      expect(due).toHaveLength(1);
      admin.reportDelivery(due[0]!.deliveryId, results[n]!);
      advance(waits[n]! - 1);
      expect(admin.dueDeliveries()).toEqual([]); // one millisecond early
      advance(1);
      due = admin.dueDeliveries();
    }
    expect(due).toHaveLength(1); // the fourth and last retry
    expect(due[0]!.request.headers['stripe-signature']).toMatch(/^t=1700000156,/); // signed when sent, not when queued
    admin.reportDelivery(due[0]!.deliveryId, 500);
    advance(24 * 3_600_000);
    expect(admin.dueDeliveries()).toEqual([]);
  });

  it('stops retrying once a retry is accepted, and takes the schedule as an option', async () => {
    const { admin, createEndpoint, advance } = setup(1, [50]);
    await createEndpoint(['*']);
    admin.createCustomer({});
    admin.createCustomer({});
    let due = admin.dueDeliveries();
    admin.reportDelivery(due[0]!.deliveryId, 'failed');
    admin.reportDelivery(due[1]!.deliveryId, 'failed');
    advance(50);
    due = admin.dueDeliveries();
    expect(due).toHaveLength(2);
    admin.reportDelivery(due[0]!.deliveryId, 204); // accepted
    admin.reportDelivery(due[1]!.deliveryId, 500); // schedule used up: given up
    advance(3_600_000);
    expect(admin.dueDeliveries()).toEqual([]);
  });
});

describe('repeatability', () => {
  async function run(seed: number) {
    const { admin, createEndpoint, get } = setup(seed);
    const endpoint = (await createEndpoint(['*'])).body;
    const customer = admin.createCustomer({ email: 'same@example.test' });
    const pi = admin.createSucceededPayment({ customer: customer.id, amount: 900, currency: 'usd' });
    admin.refund(pi.id);
    return {
      key: admin.apiKey(),
      account: (await get('/v1/account')).body.id,
      endpoint,
      snapshot: admin.snapshot(),
      deliveries: admin.dueDeliveries(),
    };
  }

  it('gives the same ids, secrets and signatures for the same seed, and different ones for another', async () => {
    const a = await run(42);
    expect(await run(42)).toEqual(a);
    const b = await run(43);
    expect(b.key).not.toBe(a.key);
    expect(b.endpoint.secret).not.toBe(a.endpoint.secret);
    expect(b.snapshot.customers[0]!.id).not.toBe(a.snapshot.customers[0]!.id);
  });

  it('returns deep copies from snapshot and from the admin calls', async () => {
    const { admin, get } = setup();
    const created = admin.createCustomer({ email: 'safe@example.test', metadata: { plan: 'pro' } });
    created.metadata.plan = 'changed';
    const snap = admin.snapshot();
    snap.customers[0]!.email = 'changed@example.test';
    (snap.events[0]!.data.object as { email: string }).email = 'changed@example.test';
    snap.events.length = 0;

    const again = admin.snapshot();
    expect(again.customers[0]).toMatchObject({ email: 'safe@example.test', metadata: { plan: 'pro' } });
    expect(again.events).toHaveLength(1);
    expect(again.events[0]!.data.object).toMatchObject({ email: 'safe@example.test' });
    expect((await get(`/v1/customers/${created.id}`)).body.email).toBe('safe@example.test');
  });

  it('keeps a deleted customer in the snapshot, marked deleted', () => {
    const { admin } = setup();
    const { id } = admin.createCustomer({ email: 'kept@example.test' });
    admin.deleteCustomer(id);
    expect(admin.snapshot().customers).toEqual([expect.objectContaining({ id, email: 'kept@example.test', deleted: true })]);
  });
});

describe('deleting a webhook endpoint (lab M4)', () => {
  it('removes the endpoint and its pending deliveries, so a rotated secret can be cured', async () => {
    const { sim, admin, createEndpoint } = setup();
    const old = (await createEndpoint(['*'])).body;
    admin.rotateWebhookSecret();
    admin.createCustomer({ email: 'ada@example.test' });
    const del = (path: string) => sim.handle({ method: 'DELETE', url: BASE + path, headers: { authorization: `Bearer ${admin.apiKey()}` } });
    const res = await del(`/v1/webhook_endpoints/${old.id}`);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ id: old.id, object: 'webhook_endpoint', deleted: true });
    expect(admin.dueDeliveries()).toEqual([]);
    expect((await del(`/v1/webhook_endpoints/${old.id}`)).status).toBe(404);
    const fresh = (await createEndpoint(['*'])).body;
    admin.createCustomer({ email: 'bea@example.test' });
    const due = admin.dueDeliveries();
    expect(due).toHaveLength(1);
    expect(verifies(due[0]!.request, fresh.secret)).toBe(true);
  });
});
