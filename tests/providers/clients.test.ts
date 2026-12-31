import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ProviderError, TransportError } from '../../src/core/types.ts';
import type { Attempt, Clock, HttpRequest, HttpResponse, HubSpotClient, Transport } from '../../src/core/types.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createStripeClient } from '../../src/providers/stripe.ts';

const KEY = 'sk_test_slipwaySecretKey';
const TOKEN = 'pat-na1-slipway-secret-token';
const START = Date.UTC(2026, 0, 1);

/** A fake Transport: answers from a queue, and every call takes 25 ms on the fake clock. */
function harness(...queue: (HttpResponse | Error)[]) {
  let t = START;
  const requests: { req: HttpRequest; timeoutMs: number | undefined }[] = [];
  const attempts: Attempt[] = [];
  const clock: Clock = {
    now: () => new Date(t),
    sleep: async (ms) => {
      t += ms;
    },
  };
  const transport: Transport = async (req, opts) => {
    requests.push({ req, timeoutMs: opts?.timeoutMs });
    t += 25;
    const next = queue.shift();
    if (!next) throw new Error('no response queued');
    if (next instanceof Error) throw next;
    return next;
  };
  const onAttempt = (a: Attempt) => {
    attempts.push(a);
  };
  return {
    requests,
    attempts,
    stripe: createStripeClient({ transport, apiKey: KEY, clock, onAttempt }),
    hubspot: createHubSpotClient({ transport, token: TOKEN, clock, onAttempt }),
  };
}

const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers,
  body: JSON.stringify(body),
});

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProviderError) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

describe('routes', () => {
  it('fills the id into the url and keeps it out of the route', async () => {
    const h = harness(res(200, { id: 'cus_123', object: 'customer' }));
    await h.stripe.getCustomer('cus_123');
    expect(h.requests[0]!.req.method).toBe('GET');
    expect(h.requests[0]!.req.url).toBe('https://api.stripe.com/v1/customers/cus_123');
    expect(h.attempts[0]!.route).toBe('GET /v1/customers/:id');
  });

  it('templates every call that takes an id', async () => {
    const h = harness(res(200), res(200), res(200), res(200));
    await h.stripe.getPaymentIntent('pi_9');
    await h.stripe.getCharge('ch_9');
    await h.hubspot.update('contacts', '4411', { firstname: 'Ada' });
    await h.hubspot.associateDealToContact('7001', '4411');
    expect(h.attempts.map((a) => a.route)).toEqual([
      'GET /v1/payment_intents/:id',
      'GET /v1/charges/:id',
      'PATCH /crm/v3/objects/contacts/:id',
      'PUT /crm/v4/objects/deals/:dealId/associations/default/contacts/:contactId',
    ]);
    expect(h.requests.map((r) => r.req.url)).toEqual([
      'https://api.stripe.com/v1/payment_intents/pi_9',
      'https://api.stripe.com/v1/charges/ch_9',
      'https://api.hubapi.com/crm/v3/objects/contacts/4411',
      'https://api.hubapi.com/crm/v4/objects/deals/7001/associations/default/contacts/4411',
    ]);
    expect(h.requests[2]!.req.body).toBe('{"properties":{"firstname":"Ada"}}');
  });

  it('never lets any id into a route, on success or failure', async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9_ /?#%-]{3,24}$/), fc.boolean(), async (id, ok) => {
        const h = harness(ok ? res(200) : res(404, { error: { code: 'resource_missing' } }));
        await h.stripe.getCustomer(id).catch(() => {});
        expect(h.attempts).toHaveLength(1);
        expect(h.attempts[0]!.route).toBe('GET /v1/customers/:id');
        expect(h.requests[0]!.req.url).toBe(`https://api.stripe.com/v1/customers/${encodeURIComponent(id)}`);
      }),
      { numRuns: 50 },
    );
  });

  it('refuses an empty id instead of calling the list endpoint', async () => {
    const h = harness();
    await expect(h.stripe.getCustomer('')).rejects.toThrow('missing id');
    expect(h.requests).toHaveLength(0);
  });

  it('uses the base url it is given', async () => {
    const h = harness(res(200, { id: 'acct_1', object: 'account' }));
    const stripe = createStripeClient({
      transport: async (req) => {
        h.requests.push({ req, timeoutMs: undefined });
        return res(200, { id: 'acct_1' });
      },
      apiKey: KEY,
      clock: { now: () => new Date(START), sleep: async () => {} },
      onAttempt: () => {},
      baseUrl: 'http://127.0.0.1:4010',
    });
    expect(await stripe.getAccount()).toEqual({ id: 'acct_1' });
    expect(h.requests[0]!.req.url).toBe('http://127.0.0.1:4010/v1/account');
  });
});

describe('attempts', () => {
  it('records one on success, with the latency from the clock', async () => {
    const h = harness(res(200, { id: 'acct_1', object: 'account' }));
    expect(await h.stripe.getAccount()).toEqual({ id: 'acct_1', object: 'account' });
    expect(h.attempts).toEqual([
      { provider: 'stripe', route: 'GET /v1/account', status: 200, errorClass: null, code: null, latencyMs: 25, at: new Date(START) },
    ]);
    expect(h.requests[0]!.req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(h.requests[0]!.timeoutMs).toBe(10_000);
  });

  it('records one on an HTTP error and throws a ProviderError', async () => {
    const h = harness(res(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer' } }));
    const err = await failure(h.stripe.getCustomer('cus_gone'));
    expect(err).toMatchObject({ provider: 'stripe', status: 404, errorClass: 'not_found', code: 'resource_missing', retryAfterMs: null });
    expect(err.detail).toEqual({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer' } });
    expect(h.attempts).toEqual([
      { provider: 'stripe', route: 'GET /v1/customers/:id', status: 404, errorClass: 'not_found', code: 'resource_missing', latencyMs: 25, at: new Date(START) },
    ]);
  });

  it('records one on a timeout and on a refused connection', async () => {
    const h = harness(new TransportError('timeout'), new TransportError('connection'));
    const timeout = await failure(h.hubspot.update('deals', '7001', { amount: '12.50' }));
    const refused = await failure(h.hubspot.listProperties('contacts'));
    expect(timeout).toMatchObject({ provider: 'hubspot', status: null, errorClass: 'timeout', code: null });
    expect(refused).toMatchObject({ provider: 'hubspot', status: null, errorClass: 'connection', code: null });
    expect(h.attempts.map((a) => [a.route, a.status, a.errorClass, a.latencyMs])).toEqual([
      ['PATCH /crm/v3/objects/deals/:id', null, 'timeout', 25],
      ['GET /crm/v3/properties/contacts', null, 'connection', 25],
    ]);
  });

  it('treats a 2xx that is not JSON as a failure, still recorded', async () => {
    const h = harness({ status: 200, headers: {}, body: '<html>gateway</html>' });
    const err = await failure(h.stripe.getAccount());
    expect(err).toMatchObject({ status: 200, errorClass: 'unknown' });
    expect(h.attempts[0]).toMatchObject({ status: 200, errorClass: 'unknown' });
  });
});

describe('error classes', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limit'],
    [500, 'server'],
    [503, 'server'],
    [400, 'validation'],
    [422, 'validation'],
    [404, 'not_found'],
    [409, 'conflict'],
    [418, 'unknown'],
  ])('status %i is %s', async (status, errorClass) => {
    const h = harness(res(status, { status: 'error', message: 'no', category: 'SOMETHING' }));
    const err = await failure(h.hubspot.listProperties('deals'));
    expect(err).toMatchObject({ status, errorClass, code: 'SOMETHING' });
    expect(h.attempts[0]).toMatchObject({ status, errorClass, code: 'SOMETHING' });
  });

  it('a Stripe 401 has no code; a HubSpot 401 carries its category', async () => {
    const h = harness(
      res(401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } }),
      res(401, { status: 'error', message: 'expired', correlationId: 'c-1', category: 'EXPIRED_AUTHENTICATION' }),
    );
    expect(await failure(h.stripe.getAccount())).toMatchObject({ errorClass: 'auth', code: null });
    expect(await failure(h.hubspot.getTokenInfo())).toMatchObject({ errorClass: 'auth', code: 'EXPIRED_AUTHENTICATION' });
  });

  it('survives an error body that is not JSON', async () => {
    const h = harness({ status: 502, headers: {}, body: 'Bad Gateway' });
    expect(await failure(h.stripe.getAccount())).toMatchObject({ status: 502, errorClass: 'server', code: null, detail: undefined });
  });
});

describe('HubSpot error details', () => {
  it('names the property that no longer exists', async () => {
    const message =
      'Property values were not valid: [{"isValid":false,"message":"Property \\"stripe_plan\\" does not exist","error":"PROPERTY_DOESNT_EXIST","name":"stripe_plan"}]';
    const h = harness(res(400, { status: 'error', message, correlationId: 'c-2', category: 'VALIDATION_ERROR' }));
    const err = await failure(h.hubspot.upsert('contacts', 'stripe_customer_id', 'cus_1', { stripe_plan: 'pro' }));
    expect(err).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST' });
    expect(err.detail).toEqual({ properties: ['stripe_plan'] });
    expect(h.attempts[0]).toMatchObject({ route: 'POST /crm/v3/objects/contacts/batch/upsert', code: 'PROPERTY_DOESNT_EXIST', missingFields: ['stripe_plan'] });
  });

  const NAMING: [string, (hubspot: HubSpotClient) => Promise<unknown>][] = [
    ['upsert', (c) => c.upsert('deals', 'pi_id', 'pi_1', { plan: 'pro', email: 'a@b.test' })],
    ['update', (c) => c.update('deals', '1', { pi_id: 'pi_1', plan: 'pro', email: 'a@b.test' })],
    ['search', (c) => c.search('deals', 'pi_id', 'pi_1', ['plan'])],
    ['get', (c) => c.get('deals', 'pi_1', ['plan'], 'pi_id')],
    ['getMany', (c) => c.getMany('deals', ['1'], ['pi_id', 'plan'])],
    ['getHistory', (c) => c.getHistory('deals', ['1'], ['pi_id', 'plan'])],
  ];
  it.each(NAMING)('%s: of an answer about missing properties only the names that the call sent are kept', async (_, call) => {
    const list = [
      { name: 'pi_id', error: 'PROPERTY_DOESNT_EXIST' }, { name: 'a@b.test', error: 'PROPERTY_DOESNT_EXIST' }, null,
      { name: 'email', error: 'INVALID_EMAIL' }, { name: 'plan', error: 'PROPERTY_DOESNT_EXIST' }, { name: 'plan', error: 'PROPERTY_DOESNT_EXIST' },
    ];
    const h = harness(res(400, { message: `a@b.test was refused: ${JSON.stringify(list)}`, category: 'VALIDATION_ERROR' }));
    expect((await failure(call(h.hubspot))).detail).toEqual({ properties: ['pi_id', 'plan'] });
    expect(h.attempts[0]!.missingFields).toEqual(['pi_id', 'plan']);
  });

  it.each(['no list: PROPERTY_DOESNT_EXIST', 'cut off: [{"error":"PROPERTY_DOESNT_EXIST","name":"pl'])('names no property when the answer does not: "%s"', async (message) => {
    const h = harness(res(400, { message, category: 'VALIDATION_ERROR' }));
    expect(await failure(h.hubspot.update('contacts', '1', { plan: 'pro' }))).toMatchObject({ code: 'PROPERTY_DOESNT_EXIST', detail: { properties: [] } });
  });

  it('keeps nothing else of an answer that has it as its category', async () => {
    const h = harness(res(400, { category: 'PROPERTY_DOESNT_EXIST', message: 'a@b.test was refused', properties: ['a@b.test'] }));
    expect((await failure(h.hubspot.update('contacts', '1', { plan: 'pro' }))).detail).toEqual({ properties: [] });
    expect(h.attempts[0]!.missingFields).toEqual([]);
  });

  it('keeps the category and the whole body for any other 400', async () => {
    const body = { status: 'error', message: 'idProperty is not unique', correlationId: 'c-3', category: 'VALIDATION_ERROR' };
    const h = harness(res(400, body));
    const err = await failure(h.hubspot.upsert('contacts', 'email', 'a@b.test', {}));
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.detail).toEqual(body);
  });

  it('pulls the existing id out of a conflict', async () => {
    const h = harness(res(409, { status: 'error', message: 'Contact already exists. Existing ID: 12345', correlationId: 'c-4', category: 'CONFLICT' }));
    const err = await failure(h.hubspot.update('contacts', '1', { email: 'a@b.test' }));
    expect(err).toMatchObject({ status: 409, errorClass: 'conflict', code: 'CONFLICT' });
    expect(err.detail).toEqual({ existingId: '12345' });
  });
});

describe('retry wait on a 429', () => {
  const limited = { status: 'error', message: 'slow down', category: 'RATE_LIMITS', policyName: 'TEN_SECONDLY_ROLLING' };

  it('takes retry-after first, then the interval header, then 10 seconds', async () => {
    const h = harness(
      res(429, limited, { 'retry-after': '3', 'x-hubspot-ratelimit-interval-milliseconds': '7000' }),
      res(429, limited, { 'x-hubspot-ratelimit-max': '100', 'x-hubspot-ratelimit-remaining': '0', 'x-hubspot-ratelimit-interval-milliseconds': '7000' }),
      res(429, limited),
    );
    const waits = [];
    for (let i = 0; i < 3; i++) {
      const err = await failure(h.hubspot.listProperties('contacts'));
      expect(err).toMatchObject({ errorClass: 'rate_limit', code: 'RATE_LIMITS' });
      waits.push(err.retryAfterMs);
    }
    expect(waits).toEqual([3000, 7000, 10_000]);
  });

  it('sets no wait on an error that is not a rate limit', async () => {
    const h = harness(res(500, {}, { 'x-hubspot-ratelimit-interval-milliseconds': '7000' }));
    expect((await failure(h.hubspot.listProperties('contacts'))).retryAfterMs).toBeNull();
  });
});

describe('Stripe requests', () => {
  it('form-encodes the webhook endpoint call', async () => {
    const h = harness(res(200, { id: 'we_1', object: 'webhook_endpoint', secret: 'whsec_abc', status: 'enabled' }));
    const made = await h.stripe.createWebhookEndpoint('https://hooks.slipway.test/in/stripe?t=1&x=a b', ['customer.created', 'charge.refunded']);
    expect(made).toMatchObject({ id: 'we_1', secret: 'whsec_abc' });
    const { req } = h.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://api.stripe.com/v1/webhook_endpoints');
    expect(req.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(req.body).toBe(
      'url=https%3A%2F%2Fhooks.slipway.test%2Fin%2Fstripe%3Ft%3D1%26x%3Da%20b&enabled_events[]=customer.created&enabled_events[]=charge.refunded',
    );
    const form = new URLSearchParams(req.body);
    expect(form.get('url')).toBe('https://hooks.slipway.test/in/stripe?t=1&x=a b');
    expect(form.getAll('enabled_events[]')).toEqual(['customer.created', 'charge.refunded']);
    expect(h.attempts[0]!.route).toBe('POST /v1/webhook_endpoints');
  });

  it('builds list queries and leaves out what was not asked for', async () => {
    const list = { object: 'list', data: [], has_more: false };
    const h = harness(res(200, list), res(200, list), res(200, list));
    await h.stripe.listEvents({ createdGte: 1700000000, startingAfter: 'evt_5', limit: 100, types: ['customer.created', 'charge.refunded'] });
    await h.stripe.listCustomers({ limit: 2, startingAfter: 'cus_7' });
    expect(await h.stripe.listCustomers()).toEqual(list);
    expect(h.requests.map((r) => r.req.url)).toEqual([
      'https://api.stripe.com/v1/events?limit=100&starting_after=evt_5&created[gte]=1700000000&types[]=customer.created&types[]=charge.refunded',
      'https://api.stripe.com/v1/customers?limit=2&starting_after=cus_7',
      'https://api.stripe.com/v1/customers',
    ]);
    const query = new URL(h.requests[0]!.req.url).searchParams;
    expect(query.get('created[gte]')).toBe('1700000000');
    expect(query.getAll('types[]')).toEqual(['customer.created', 'charge.refunded']);
    expect(h.attempts.map((a) => a.route)).toEqual(['GET /v1/events', 'GET /v1/customers', 'GET /v1/customers']);
    expect(h.requests[0]!.req.body).toBeUndefined();
  });

  it('returns a deleted customer as data, not as an error', async () => {
    const h = harness(res(200, { id: 'cus_1', object: 'customer', deleted: true }));
    expect((await h.stripe.getCustomer('cus_1')).deleted).toBe(true);
  });
});

describe('HubSpot requests', () => {
  it('names the unique id field once for a batch read', async () => {
    const h = harness(res(207, { results: [] }));
    await h.hubspot.getMany('contacts', ['cus_1', 'cus_2'], ['email'], 'stripe_customer_id');
    expect(JSON.parse(h.requests[0]!.req.body!)).toEqual({
      idProperty: 'stripe_customer_id', inputs: [{ id: 'cus_1' }, { id: 'cus_2' }], properties: ['email'],
    });
  });

  it('upserts through the batch endpoint with one input and reads created from "new"', async () => {
    const row = { id: '101', properties: { email: 'a@b.test' }, createdAt: 'x', updatedAt: 'x', archived: false };
    const h = harness(res(200, { status: 'COMPLETE', results: [{ ...row, new: true }] }), res(200, { status: 'COMPLETE', results: [{ ...row, new: false }] }));
    expect(await h.hubspot.upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test' })).toEqual({ id: '101', created: true, properties: row.properties, updatedAt: 'x' });
    expect(await h.hubspot.upsert('contacts', 'stripe_customer_id', 'cus_1', { email: 'a@b.test' })).toEqual({ id: '101', created: false, properties: row.properties, updatedAt: 'x' });
    const { req } = h.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert');
    expect(req.headers).toEqual({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
    expect(JSON.parse(req.body!)).toEqual({ inputs: [{ idProperty: 'stripe_customer_id', id: 'cus_1', properties: { email: 'a@b.test' } }] });
  });

  it('fails an upsert that comes back with no result', async () => {
    const h = harness(res(207, { status: 'COMPLETE', results: [], numErrors: 1 }));
    expect(await failure(h.hubspot.upsert('deals', 'stripe_payment_intent_id', 'pi_1', {}))).toMatchObject({ errorClass: 'unknown' });
  });

  it('records an upsert with no result as a failed attempt and keeps the token out of detail (L1)', async () => {
    const h = harness(res(207, { status: 'COMPLETE', results: [], errors: [{ message: `bad token ${TOKEN}` }] }));
    const err = await failure(h.hubspot.upsert('deals', 'stripe_payment_intent_id', 'pi_1', {}));
    expect(err).toMatchObject({ status: 207, errorClass: 'unknown' });
    expect(JSON.stringify(err.detail)).toContain('[redacted]');
    expect(JSON.stringify(err.detail)).not.toContain(TOKEN);
    expect(h.attempts).toHaveLength(1);
    expect(h.attempts[0]).toMatchObject({ status: 207, errorClass: 'unknown' });
  });

  it('sends the documented bodies for the other calls', async () => {
    const prop = { name: 'stripe_customer_id', label: 'Stripe customer', type: 'string' as const, fieldType: 'text', groupName: 'contactinformation' };
    const found = { id: '5', properties: { email: 'a@b.test' }, createdAt: 'x', updatedAt: 'x', archived: false };
    const h = harness(
      res(200, { userId: 1, hubId: 12345, appId: 1, scopes: ['crm.objects.contacts.read'] }),
      res(200, { results: [{ ...prop, hasUniqueValue: true }] }),
      res(201, { ...prop, hasUniqueValue: true }),
      res(200, { total: 1, results: [found] }),
      res(200, {}),
    );
    expect(await h.hubspot.getTokenInfo()).toMatchObject({ hubId: 12345, scopes: ['crm.objects.contacts.read'] });
    expect(await h.hubspot.listProperties('contacts')).toEqual([{ ...prop, hasUniqueValue: true }]);
    expect(await h.hubspot.createProperty('contacts', { ...prop, hasUniqueValue: true })).toMatchObject({ name: 'stripe_customer_id' });
    expect(await h.hubspot.search('contacts', 'email', 'a@b.test')).toEqual([found]);
    expect(await h.hubspot.associateDealToContact('7001', '5')).toBeUndefined();

    expect(h.requests.map((r) => `${r.req.method} ${r.req.url.replace('https://api.hubapi.com', '')}`)).toEqual([
      'POST /oauth/v2/private-apps/get/access-token-info',
      'GET /crm/v3/properties/contacts',
      'POST /crm/v3/properties/contacts',
      'POST /crm/v3/objects/contacts/search',
      'PUT /crm/v4/objects/deals/7001/associations/default/contacts/5',
    ]);
    expect(JSON.parse(h.requests[0]!.req.body!)).toEqual({ tokenKey: TOKEN });
    expect(h.requests[1]!.req.body).toBeUndefined();
    expect(JSON.parse(h.requests[2]!.req.body!)).toEqual({ ...prop, hasUniqueValue: true });
    expect(JSON.parse(h.requests[3]!.req.body!)).toEqual({
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: 'a@b.test' }] }],
      limit: 10,
    });
    expect(h.requests[4]!.req.body).toBeUndefined();
  });

  it('asks for the token on every call, so a refreshed one is used', async () => {
    let current = 'pat-old';
    const seen: string[] = [];
    const hubspot = createHubSpotClient({
      transport: async (req) => {
        seen.push(req.headers.authorization!);
        return res(200, { results: [] });
      },
      token: () => current,
      clock: { now: () => new Date(START), sleep: async () => {} },
      onAttempt: () => {},
    });
    await hubspot.listProperties('contacts');
    current = 'pat-new';
    await hubspot.listProperties('contacts');
    expect(seen).toEqual(['Bearer pat-old', 'Bearer pat-new']);
  });
});

describe('credentials', () => {
  it('never reach an attempt or an error, even when the provider echoes them', async () => {
    const h = harness(
      res(401, { error: { type: 'invalid_request_error', message: `Invalid API Key provided: ${KEY}` } }),
      res(401, { status: 'error', message: `token ${TOKEN} is not valid`, category: 'INVALID_AUTHENTICATION' }),
      new TransportError('timeout'),
      res(200, { id: 'acct_1' }),
    );
    const errors = [await failure(h.stripe.getAccount()), await failure(h.hubspot.getTokenInfo()), await failure(h.hubspot.getTokenInfo())];
    await h.stripe.getAccount();
    const visible = JSON.stringify(h.attempts) + errors.map((e) => `${e.message} ${e.stack} ${JSON.stringify(e.detail)} ${String(e.cause)}`).join(' ');
    expect(h.attempts).toHaveLength(4);
    expect(visible).not.toContain(KEY);
    expect(visible).not.toContain(TOKEN);
    expect(errors[0]!.detail).toEqual({ error: { type: 'invalid_request_error', message: 'Invalid API Key provided: [redacted]' } });
  });
});
