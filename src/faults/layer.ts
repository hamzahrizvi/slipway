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
} from '../core/types.ts';

/** mulberry32: the layer's only source of randomness, so a seed replays exactly. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RATE_LIMIT_BODY = JSON.stringify({
  status: 'error',
  message: 'You have reached your ten_secondly_rolling limit.',
  errorType: 'RATE_LIMIT',
  policyName: 'TEN_SECONDLY_ROLLING',
  category: 'RATE_LIMITS',
});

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
  const log: GroundTruth[] = [];
  let held: HttpRequest[] = [];
  /** Writes already answered with a timeout once; their retry passes through. */
  const timedOut = new Set<string>();

  return {
    outbound(provider, next) {
      if (provider !== 'hubspot') return next;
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
            body: RATE_LIMIT_BODY,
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
      const out = held.reverse();
      held = [];
      return out;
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

    // Clearing never undoes a provider-side change (rotated secret, revoked token, archived property):
    // those are cured by the customer, not by the lab.
    clear(faultId) {
      if (!active.delete(faultId)) return;
      const open = log.findLast((g) => g.faultId === faultId);
      if (open) open.endedAt = opts.clock.now();
    },

    truth: () => log.map((g) => ({ ...g })),
  };
}
