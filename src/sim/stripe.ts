// The simulated Stripe (lab code). State is in memory; ids come from the seed, time from the clock.
import { createHmac } from 'node:crypto';
import type {
  Clock,
  CustomerInput,
  HttpRequest,
  HttpResponse,
  StripeAddress,
  StripeCharge,
  StripeCustomer,
  StripeEvent,
  StripePaymentIntent,
  StripeSim,
  StripeSimAdmin,
  Transport,
} from '../core/types.ts';

/** Wait before each retry of a failed webhook delivery. After the last one the delivery is given up. */
export const DEFAULT_RETRY_SCHEDULE_MS = [1_000, 5_000, 30_000, 120_000];

/** Stripe keeps an idempotency key for at least this long. */
const KEY_LIFE_MS = 24 * 3_600_000;
const CUSTOMER_LIMITS = { name: 256, email: 512, phone: 20 };
const NO_ADDRESS: StripeAddress = { line1: null, line2: null, city: null, state: null, postal_code: null, country: null };

interface Endpoint {
  id: string;
  object: 'webhook_endpoint';
  url: string;
  enabled_events: string[];
  secret: string;
  status: 'enabled';
}

interface Delivery {
  id: string;
  endpoint: Endpoint;
  event: StripeEvent;
  dueAt: number; // ms
  failures: number;
  /** Handed out by dueDeliveries and not yet reported. Not handed out again until it is. */
  inFlight: boolean;
}

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function createStripeSim(opts: { clock: Clock; seed: number; retryScheduleMs?: number[] }): StripeSim {
  const { clock } = opts;
  const schedule = opts.retryScheduleMs ?? DEFAULT_RETRY_SCHEDULE_MS;

  // mulberry32: small seeded generator, so the same seed gives the same ids
  let state = opts.seed >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const newId = (prefix: string, length = 16) => {
    let id = prefix;
    for (let i = 0; i < length; i++) id += ALPHABET.charAt(Math.floor(rand() * ALPHABET.length));
    return id;
  };
  const nowSec = () => Math.floor(clock.now().getTime() / 1000);

  let apiKey = newId('sk_test_', 24);
  const accountId = newId('acct_');
  // All oldest first. A deleted customer stays here with its fields plus deleted: true.
  const customers: StripeCustomer[] = [];
  const paymentIntents: StripePaymentIntent[] = [];
  const charges: StripeCharge[] = [];
  const events: StripeEvent[] = [];
  const endpoints: Endpoint[] = [];
  const deliveries: Delivery[] = [];
  let deliverySeq = 0;
  /** What was asked and answered under each idempotency key. */
  const answered = new Map<string, { asked: string; res: HttpResponse; at: number }>();

  function emit(type: string, object: object): void {
    const event: StripeEvent = {
      id: newId('evt_'),
      object: 'event',
      type,
      created: nowSec(),
      livemode: false,
      data: { object: structuredClone(object) as Record<string, unknown> },
    };
    events.push(event);
    for (const endpoint of endpoints) {
      if (endpoint.enabled_events.includes('*') || endpoint.enabled_events.includes(type)) {
        deliveries.push({ id: `whd_${++deliverySeq}`, endpoint, event, dueAt: clock.now().getTime(), failures: 0, inFlight: false });
      }
    }
  }

  function liveCustomer(id: string): StripeCustomer {
    const customer = customers.find((c) => c.id === id && !c.deleted);
    if (!customer) throw new Error(`No such customer: ${id}`);
    return customer;
  }

  const admin: StripeSimAdmin = {
    apiKey: () => apiKey,
    rotateApiKey() { apiKey = newId('sk_test_', 24); },

    createCustomer(input) {
      const customer: StripeCustomer = structuredClone({
        id: newId('cus_'),
        object: 'customer',
        email: input.email ?? null,
        name: input.name ?? null,
        phone: input.phone ?? null,
        address: input.address ?? null,
        metadata: input.metadata ?? {},
        created: nowSec(),
      });
      customers.push(customer);
      emit('customer.created', customer);
      return structuredClone(customer);
    },

    updateCustomer(id, patch) {
      const customer = liveCustomer(id);
      if (patch.email !== undefined) customer.email = patch.email;
      if (patch.name !== undefined) customer.name = patch.name;
      if (patch.phone !== undefined) customer.phone = patch.phone;
      if (patch.address !== undefined) customer.address = structuredClone(patch.address);
      if (patch.metadata) customer.metadata = { ...customer.metadata, ...patch.metadata };
      emit('customer.updated', customer);
      return structuredClone(customer);
    },

    deleteCustomer(id) {
      const customer = liveCustomer(id);
      customer.deleted = true;
      emit('customer.deleted', customer);
    },

    createSucceededPayment(input) {
      if (input.customer !== null) liveCustomer(input.customer);
      const created = nowSec();
      const currency = input.currency.toLowerCase();
      const paymentIntent: StripePaymentIntent = {
        id: newId('pi_'),
        object: 'payment_intent',
        amount: input.amount,
        amount_received: input.amount,
        currency,
        status: 'succeeded',
        customer: input.customer,
        description: input.description ?? null,
        latest_charge: newId('ch_'),
        metadata: {},
        created,
      };
      paymentIntents.push(paymentIntent);
      charges.push({
        id: paymentIntent.latest_charge!,
        object: 'charge',
        amount: input.amount,
        amount_refunded: 0,
        refunded: false,
        currency,
        payment_intent: paymentIntent.id,
        customer: input.customer,
        created,
      });
      emit('payment_intent.succeeded', paymentIntent);
      return structuredClone(paymentIntent);
    },

    refund(paymentIntentId, amount) {
      const charge = charges.find((c) => c.payment_intent === paymentIntentId);
      if (!charge) throw new Error(`No such payment_intent: ${paymentIntentId}`);
      const remaining = charge.amount - charge.amount_refunded;
      const refundAmount = amount ?? remaining;
      if (!(refundAmount > 0 && refundAmount <= remaining)) {
        throw new Error(`Refund of ${refundAmount} is not possible: ${remaining} left on ${charge.id}`);
      }
      charge.amount_refunded += refundAmount;
      charge.refunded = charge.amount_refunded === charge.amount;
      emit('charge.refunded', charge);
      return structuredClone(charge);
    },

    rotateWebhookSecret() {
      for (const endpoint of endpoints) endpoint.secret = newId('whsec_', 32);
    },

    snapshot: () => structuredClone({ customers, paymentIntents, charges, events }),

    dueDeliveries() {
      const now = clock.now().getTime();
      const t = Math.floor(now / 1000);
      return deliveries
        .filter((d) => !d.inFlight && d.dueAt <= now)
        .map((d) => {
          d.inFlight = true;
          const body = JSON.stringify(d.event);
          const v1 = createHmac('sha256', d.endpoint.secret).update(`${t}.${body}`).digest('hex');
          return {
            deliveryId: d.id,
            request: {
              method: 'POST',
              url: d.endpoint.url,
              headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` },
              body,
            },
          };
        });
    },

    reportDelivery(deliveryId, result) {
      const index = deliveries.findIndex((d) => d.id === deliveryId && d.inFlight);
      const delivery = deliveries[index];
      if (!delivery) return; // already settled, or never handed out
      const delivered = typeof result === 'number' && result >= 200 && result < 300;
      const wait = schedule[delivery.failures];
      if (delivered || wait === undefined) {
        deliveries.splice(index, 1); // done, or given up
        return;
      }
      delivery.failures++;
      delivery.inFlight = false;
      delivery.dueAt = clock.now().getTime() + wait;
    },
  };

  const json = (status: number, body: unknown): HttpResponse => ({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const error = (status: number, message: string, code?: string, type = 'invalid_request_error') =>
    json(status, { error: { type, ...(code ? { code } : {}), message } });
  const missing = (what: string, id: string) => error(404, `No such ${what}: '${id}'`, 'resource_missing');
  /** Values of a repeated form or query key: accepts both name[] and name[0]. */
  const many = (params: URLSearchParams, name: string) =>
    [...params].filter(([key]) => key.startsWith(`${name}[`)).map(([, value]) => value);

  function page(newestFirst: { id: string }[], query: URLSearchParams, what: string): HttpResponse {
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.get('limit'))) || 10));
    const after = query.get('starting_after');
    let start = 0;
    if (after) {
      const index = newestFirst.findIndex((x) => x.id === after);
      if (index < 0) return error(400, `No such ${what}: '${after}'`, 'resource_missing');
      start = index + 1;
    }
    return json(200, {
      object: 'list',
      data: newestFirst.slice(start, start + limit),
      has_more: start + limit < newestFirst.length,
    });
  }

  /** Changes only what the form names; a field sent empty becomes null. */
  function updateFromForm(customer: StripeCustomer, form: URLSearchParams): HttpResponse {
    const patch: CustomerInput = {};
    for (const [key, value] of form) {
      const part = /^address\[(\w+)\]$/.exec(key)?.[1];
      if (key === 'name' || key === 'email' || key === 'phone') {
        const max = CUSTOMER_LIMITS[key];
        if ([...value].length > max) return error(400, `${key} must be at most ${max} characters.`, 'parameter_invalid_string_length');
        patch[key] = value || null;
      } else if (part && part in NO_ADDRESS) patch.address = { ...NO_ADDRESS, ...customer.address, ...patch.address, [part]: value || null };
      else return error(400, `Received unknown parameter: ${key}`, 'parameter_unknown');
    }
    return json(200, admin.updateCustomer(customer.id, patch));
  }

  const handle: Transport = async (req) => {
    if (req.headers['authorization'] !== `Bearer ${apiKey}`) return error(401, 'Invalid API Key provided');
    const key = req.method === 'POST' ? req.headers['idempotency-key'] : undefined;
    if (!key) return serve(req);
    const asked = `${new URL(req.url).pathname}\n${req.body ?? ''}`;
    const now = clock.now().getTime();
    const before = answered.get(key);
    if (before && now - before.at < KEY_LIFE_MS) {
      if (before.asked === asked) return { ...before.res, headers: { ...before.res.headers, 'idempotent-replayed': 'true' } };
      return error(400, 'Keys for idempotent requests can only be used with the same parameters they were first used with.', undefined, 'idempotency_error');
    }
    const res = serve(req);
    if (res.status === 200) answered.set(key, { asked, res, at: now }); // a refused request was not carried out, so it can be sent again
    return res;
  };

  function serve(req: HttpRequest): HttpResponse {
    const url = new URL(req.url);
    const query = url.searchParams;
    const match = /^\/v1\/([a-z_]+)(?:\/([^/]+))?$/.exec(url.pathname);
    const route = `${req.method} ${match?.[1] ?? ''}`;
    const id = match?.[2];

    if (route === 'GET account' && !id) return json(200, { id: accountId, object: 'account' });

    if (route === 'GET customers') {
      const email = query.get('email');
      if (!id) return page(customers.filter((c) => !c.deleted && (email === null || c.email === email)).reverse(), query, 'customer');
      const customer = customers.find((c) => c.id === id);
      if (!customer) return missing('customer', id);
      return json(200, customer.deleted ? { id, object: 'customer', deleted: true } : customer);
    }

    if (route === 'POST customers' && id) {
      const customer = customers.find((c) => c.id === id && !c.deleted);
      return customer ? updateFromForm(customer, new URLSearchParams(req.body ?? '')) : missing('customer', id);
    }

    if (route === 'GET payment_intents') {
      if (!id) return page(paymentIntents.toReversed(), query, 'payment_intent');
      const paymentIntent = paymentIntents.find((p) => p.id === id);
      return paymentIntent ? json(200, paymentIntent) : missing('payment_intent', id);
    }

    if (route === 'GET charges' && id) {
      const charge = charges.find((c) => c.id === id);
      return charge ? json(200, charge) : missing('charge', id);
    }

    if (route === 'GET events' && !id) {
      const createdGte = Number(query.get('created[gte]') ?? 0);
      const types = many(query, 'types');
      const wanted = events.filter((e) => e.created >= createdGte && (types.length === 0 || types.includes(e.type)));
      return page(wanted.reverse(), query, 'event');
    }

    if (route === 'POST webhook_endpoints' && !id) {
      const form = new URLSearchParams(req.body ?? '');
      const target = form.get('url');
      const enabledEvents = many(form, 'enabled_events');
      if (!target) return error(400, 'Missing required param: url.', 'parameter_missing');
      if (enabledEvents.length === 0) return error(400, 'Missing required param: enabled_events.', 'parameter_missing');
      const endpoint: Endpoint = {
        id: newId('we_'),
        object: 'webhook_endpoint',
        url: target,
        enabled_events: enabledEvents,
        secret: newId('whsec_', 32),
        status: 'enabled',
      };
      endpoints.push(endpoint);
      return json(200, endpoint);
    }

    if (route === 'GET webhook_endpoints' && !id) {
      return page(endpoints.map(({ secret: _, ...shown }) => shown).reverse(), query, 'webhook_endpoint'); // the secret is told once, at creation
    }

    // Deleting an endpoint is how a customer cures a rotated secret: delete the old one, create a new one.
    if (route === 'DELETE webhook_endpoints' && id) {
      const index = endpoints.findIndex((e) => e.id === id);
      if (index < 0) return missing('webhook_endpoint', id);
      const [gone] = endpoints.splice(index, 1);
      for (let i = deliveries.length - 1; i >= 0; i--) if (deliveries[i]!.endpoint === gone) deliveries.splice(i, 1);
      return json(200, { id, object: 'webhook_endpoint', deleted: true });
    }

    return error(404, `Unrecognized request URL (${req.method}: ${url.pathname}).`);
  }

  return { handle, admin };
}
