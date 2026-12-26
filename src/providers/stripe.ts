import type { AttemptSink, Clock, StripeClient, Transport } from '../core/types.ts';
import { call } from './http.ts';
import type { Api } from './http.ts';

type Pair = [string, string | number | undefined];

/** Query string or form body. Keys keep their brackets (`types[]`), values are percent-encoded. */
function encode(pairs: Pair[]): string {
  return pairs.flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${encodeURIComponent(v)}`])).join('&');
}

export function createStripeClient(opts: {
  transport: Transport;
  apiKey: string;
  clock: Clock;
  onAttempt: AttemptSink;
  baseUrl?: string;
}): StripeClient {
  const api: Api = {
    provider: 'stripe',
    baseUrl: opts.baseUrl ?? 'https://api.stripe.com',
    transport: opts.transport,
    clock: opts.clock,
    onAttempt: opts.onAttempt,
    secret: () => opts.apiKey,
  };
  const get = <T>(template: string, params?: Record<string, string>, query?: Pair[]) =>
    call<T>(api, 'GET', template, { params, query: query && encode(query) });

  return {
    getAccount: () => get('/v1/account'),
    getCustomer: (id) => get('/v1/customers/:id', { id }),
    getPaymentIntent: (id) => get('/v1/payment_intents/:id', { id }),
    getCharge: (id) => get('/v1/charges/:id', { id }),
    listCustomers: (p = {}) =>
      get('/v1/customers', undefined, [
        ['email', p.email],
        ['limit', p.limit],
        ['starting_after', p.startingAfter],
      ]),
    listEvents: (p = {}) =>
      get('/v1/events', undefined, [
        ['limit', p.limit],
        ['starting_after', p.startingAfter],
        ['created[gte]', p.createdGte],
        ...(p.types ?? []).map((t): Pair => ['types[]', t]),
      ]),
    createWebhookEndpoint: (url, enabledEvents) =>
      call(api, 'POST', '/v1/webhook_endpoints', {
        contentType: 'application/x-www-form-urlencoded',
        body: encode([['url', url], ...enabledEvents.map((e): Pair => ['enabled_events[]', e])]),
      }),
  };
}
