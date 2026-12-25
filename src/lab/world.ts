// Lab code: one simulated customer. Both simulators, the fault layer and the engine wired together.
import type { Clock, Provider, World } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { createFaultLayer } from '../faults/layer.ts';
import { createStripeClient } from '../providers/stripe.ts';
import { createHubSpotSim } from '../sim/hubspot.ts';
import { createStripeSim } from '../sim/stripe.ts';
import { createSyncEngine, provisionTenant } from '../sync/engine.ts';
import type { ManualClock } from './clock.ts';

export const WEBHOOK_EVENTS = [
  'customer.created', 'customer.updated', 'customer.deleted', 'payment_intent.succeeded', 'charge.refunded',
];
/** The property the schema_drift fault archives. */
export const DRIFT_PROPERTY = { objectType: 'deals', name: 'dealname' } as const;

export async function createWorld(opts: { sql: Sql; clock: Clock; seed: number; name?: string }): Promise<World> {
  const { sql, clock, seed } = opts;
  const stripe = createStripeSim({ clock, seed });
  const hubspot = createHubSpotSim({ clock, seed });
  const token = hubspot.admin.issueToken();
  const faults = createFaultLayer({
    clock, seed, stripe: stripe.admin, hubspot: hubspot.admin, hubspotToken: () => token, driftProperty: DRIFT_PROPERTY,
  });
  const endpoint = await createStripeClient({
    transport: stripe.handle, apiKey: stripe.admin.apiKey(), clock, onAttempt: () => {},
  }).createWebhookEndpoint('https://slipway.test/webhooks/stripe', WEBHOOK_EVENTS);

  let s = seed >>> 0;
  const deps = {
    sql,
    clock,
    secretsKey: Buffer.alloc(32, seed & 0xff),
    transportFor: (_tenantId: string, provider: Provider) =>
      faults.outbound(provider, provider === 'stripe' ? stripe.handle : hubspot.handle),
    rand: () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296,
  };
  const tenantId = await provisionTenant(deps, {
    name: opts.name ?? `world-${seed}`,
    stripe: { apiKey: stripe.admin.apiKey(), webhookSecret: endpoint.secret },
    hubspot: { token },
  });
  const engine = createSyncEngine(deps);
  const advance = (clock as Partial<ManualClock>).advance?.bind(clock);

  async function step(): Promise<boolean> {
    let did = false;
    for (const d of stripe.admin.dueDeliveries()) {
      did = true;
      // A delivery the fault layer swallowed or held is reported as 200: Stripe believes it arrived.
      let status = 200;
      for (const [i, req] of faults.inbound('stripe', d.request).entries()) {
        const res = await engine.receiveWebhook(tenantId, 'stripe', req);
        if (i === 0) status = res.status;
      }
      stripe.admin.reportDelivery(d.deliveryId, status);
    }
    for (const req of faults.releaseHeld('stripe')) {
      did = true;
      await engine.receiveWebhook(tenantId, 'stripe', req);
    }
    return (await engine.runOnce('world')) || did;
  }

  async function settle(): Promise<void> {
    for (let round = 0; round < 300; round++) {
      for (let i = 0; i < 2000 && (await step()); i++);
      const recovered = await engine.sweep(tenantId);
      await engine.tick();
      const [row] = await withTenant(sql, tenantId, (tx) =>
        tx<{ n: number }[]>`select count(*)::int as n from jobs where state in ('ready', 'running')`);
      if (row!.n === 0 && recovered === 0) return;
      advance?.(5_000);
    }
    throw new Error('world did not settle in 300 rounds');
  }

  return { tenantId, stripe, hubspot, faults, engine, step, settle };
}
