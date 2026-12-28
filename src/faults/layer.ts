// Lab code: the fault layer. Sits between the product and the providers and keeps the answer key.
import { FAULT_TRUTH, TransportError } from '../core/types.ts';
import type {
  Clock,
  FaultId,
  FaultLayer,
  GroundTruth,
  HttpRequest,
  HubSpotObjectType,
  HubSpotSimAdmin,
  StripeSimAdmin,
  StripeTrouble,
} from '../core/types.ts';

/** mulberry32: the lab's only source of randomness, so a seed replays exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The same fields, in the same order, as the simulated HubSpot's own 429 body. */
const rateLimitBody = (correlationId: string) =>
  JSON.stringify({
    status: 'error',
    message: 'You have reached your ten_secondly_rolling limit.',
    correlationId,
    category: 'RATE_LIMITS',
    policyName: 'TEN_SECONDLY_ROLLING',
  });

/** The record a Stripe event is about, or undefined for a body that is not an event. */
function recordOf(d: HttpRequest): unknown {
  try {
    return JSON.parse(d.body ?? '').data.object.id;
  } catch {
    return undefined;
  }
}

export function createFaultLayer(opts: {
  clock: Clock;
  seed: number;
  stripe: StripeSimAdmin;
  hubspot: HubSpotSimAdmin;
  hubspotToken: () => string;
  driftProperty: { objectType: HubSpotObjectType; name: string };
}): FaultLayer {
  const rand = seeded(opts.seed);
  const active = new Set<FaultId>();
  let atStripe: StripeTrouble | null = null;
  const log: GroundTruth[] = [];
  let held: HttpRequest[] = [];
  let serial = 0;
  /** Writes already answered with a timeout once; their retry passes through. */
  const timedOut = new Set<string>();

  const end = (faultId: FaultId) => {
    if (!active.delete(faultId)) return;
    const open = log.findLast((g) => g.faultId === faultId);
    if (open) open.endedAt = opts.clock.now();
  };

  return {
    outbound(provider, next) {
      if (provider === 'stripe') {
        return async (req, o) => {
          const error = (status: number, body: object) =>
            ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: body }) });
          if (atStripe === 'server_errors') return error(500, { type: 'api_error', message: 'An unknown error occurred' });
          if (atStripe === 'rate_limit') return error(429, { type: 'invalid_request_error', code: 'rate_limit', message: 'Too many requests' });
          if (atStripe === 'timeouts') {
            await opts.clock.sleep(o?.timeoutMs ?? 0); // the caller waits all of it
            throw new TransportError('timeout');
          }
          return next(req, o); // a refused key is refused by Stripe itself
        };
      }
      return async (req, o) => {
        if (active.has('provider_down')) {
          if (rand() < 0.5) throw new TransportError('connection');
          return { status: 503, headers: {}, body: '' };
        }
        if (active.has('rate_limit')) {
          return {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'x-hubspot-ratelimit-max': '100',
              'x-hubspot-ratelimit-remaining': '0',
              'x-hubspot-ratelimit-interval-milliseconds': '10000',
            },
            body: rateLimitBody(`sim-${opts.seed}-f${++serial}`),
          };
        }
        if (active.has('timeout_after_success') && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
          const key = `${req.method} ${req.url} ${req.body ?? ''}`;
          if (!timedOut.has(key)) {
            timedOut.add(key);
            await next(req, o); // the write really happens; only the answer is lost
            throw new TransportError('timeout');
          }
        }
        return next(req, o);
      };
    },

    inbound(provider, delivery) {
      if (provider !== 'stripe') return [delivery];
      if (active.has('dropped_webhook')) return [];
      if (active.has('out_of_order')) {
        held.push(delivery);
        return [];
      }
      if (active.has('duplicate_webhook')) return Array<HttpRequest>(2 + Math.floor(rand() * 3)).fill(delivery);
      return [delivery];
    },

    releaseHeld(provider) {
      if (provider !== 'stripe') return [];
      // While the fault is on, hold until two held events are about one record: releasing fewer is only
      // a late delivery, and nothing would arrive after a newer event for the same record.
      if (active.has('out_of_order')) {
        const ids = held.map(recordOf).filter((id) => id !== undefined);
        if (new Set(ids).size === ids.length) return [];
        end('out_of_order'); // it has hit a record: later events are not held
      }
      const out = held.reverse();
      held = [];
      if (!active.has('duplicate_webhook')) return out;
      return out.flatMap((d) => Array<HttpRequest>(2 + Math.floor(rand() * 3)).fill(d));
    },

    inject(faultId) {
      if (active.has(faultId)) return;
      active.add(faultId);
      log.push({ faultId, ...FAULT_TRUTH[faultId], startedAt: opts.clock.now(), endedAt: null });
      if (faultId === 'bad_signature') opts.stripe.rotateWebhookSecret();
      else if (faultId === 'auth_expired') opts.hubspot.revokeToken(opts.hubspotToken());
      else if (faultId === 'schema_drift') opts.hubspot.archiveProperty(opts.driftProperty.objectType, opts.driftProperty.name);
      else if (faultId === 'timeout_after_success') timedOut.clear();
    },

    breakStripe(how) {
      atStripe = how;
      if (how === 'key_refused') opts.stripe.rotateApiKey();
    },

    // Clearing never undoes a provider-side change (rotated secret, revoked token, archived property):
    // those are cured by the customer, not by the lab.
    clear: end,

    truth: () => log.map((g) => ({ ...g })),
  };
}
