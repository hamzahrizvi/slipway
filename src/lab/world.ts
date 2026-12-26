// Lab code: one simulated customer. Both simulators, the fault layer and the engine wired together.
import type { Clock, FaultId, Provider, World } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { createFaultLayer } from '../faults/layer.ts';
import { createGoLive } from '../golive/gates.ts';
import { createHubSpotClient } from '../providers/hubspot.ts';
import { createStripeClient } from '../providers/stripe.ts';
import { claim } from '../queue/jobs.ts';
import { createHubSpotSim } from '../sim/hubspot.ts';
import { createStripeSim } from '../sim/stripe.ts';
import { createSyncEngine, provisionTenant, SWEEP_GRACE_MS } from '../sync/engine.ts';
import type { ManualClock } from './clock.ts';
import { addHistory } from './company.ts';

export const WEBHOOK_EVENTS = [
  'customer.created', 'customer.updated', 'customer.deleted', 'payment_intent.succeeded', 'charge.refunded',
];
/** The property the schema_drift fault archives. */
export const DRIFT_PROPERTY = { objectType: 'deals', name: 'dealname' } as const;

export async function createWorld(opts: {
  sql: Sql; clock: Clock; seed: number; name?: string; sandbox?: { id: string; expiresAt: Date };
  /** False: the customer still has its go-live checklist ahead of it, and no job runs. Default true. */
  live?: boolean;
  /** Give the two accounts some history from before they were connected. */
  company?: boolean;
}): Promise<World> {
  const { sql, clock, seed } = opts;
  let agoMs = 0; // history is written by turning Stripe's clock back
  const stripe = createStripeSim({ clock: { ...clock, now: () => new Date(clock.now().getTime() - agoMs) }, seed });
  const hubspot = createHubSpotSim({ clock, seed });
  let token = hubspot.admin.issueToken();
  const faults = createFaultLayer({
    clock, seed, stripe: stripe.admin, hubspot: hubspot.admin, hubspotToken: () => token, driftProperty: DRIFT_PROPERTY,
  });
  if (opts.company) addHistory(stripe.admin, hubspot.admin, (days) => { agoMs = days * 86_400_000; });

  const registerEndpoint = () =>
    createStripeClient({ transport: stripe.handle, apiKey: stripe.admin.apiKey(), clock, onAttempt: () => {} })
      .createWebhookEndpoint('https://slipway.test/webhooks/stripe', WEBHOOK_EVENTS);
  let endpoint = await registerEndpoint();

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
    sandbox: opts.sandbox,
    stripe: { apiKey: stripe.admin.apiKey(), webhookSecret: endpoint.secret },
    hubspot: { token },
  });
  // The lab may skip the checklist. The product has no way to.
  if (opts.live !== false) await withTenant(sql, tenantId, (tx) => tx`update tenants set live_at = ${clock.now()}`);
  const engine = createSyncEngine(deps, [tenantId]);
  const golive = createGoLive(deps);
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
    if (faults.truth().some((t) => t.faultId === 'worker_crash' && t.endedAt === null)) {
      // A worker takes a job and dies with it. One crash per injection, so the fault ends here.
      if (!(await claim(sql, [tenantId], 'crashed-worker', clock.now()))) return did;
      faults.clear('worker_crash');
      return true;
    }
    return (await engine.runOnce('world')) || did;
  }

  async function settle(): Promise<void> {
    let quietMs = 0; // the sweep leaves young events alone, so rest means quiet for longer than its grace period
    for (let round = 0; round < 300; round++) {
      for (let i = 0; i < 2000 && (await step()); i++);
      const recovered = await engine.sweep(tenantId);
      await engine.tick();
      const [row] = await withTenant(sql, tenantId, (tx) =>
        tx<{ n: number }[]>`select count(*)::int as n from jobs where state in ('ready', 'running')`);
      quietMs = row!.n === 0 && recovered === 0 ? quietMs + 5_000 : 0;
      if (quietMs > SWEEP_GRACE_MS + 5_000) return;
      advance?.(5_000);
    }
    throw new Error('world did not settle in 300 rounds');
  }

  async function cure(faultId: FaultId): Promise<void> {
    faults.clear(faultId);
    if (faultId === 'bad_signature') {
      // Stripe shows a secret only when an endpoint is made, so the customer replaces the endpoint.
      const old = endpoint.id;
      endpoint = await registerEndpoint();
      await stripe.handle({
        method: 'DELETE', url: `https://api.stripe.com/v1/webhook_endpoints/${old}`,
        headers: { authorization: `Bearer ${stripe.admin.apiKey()}` },
      });
      await engine.reconnect(tenantId, 'stripe', { webhookSecret: endpoint.secret });
    }
    if (faultId === 'auth_expired') {
      token = hubspot.admin.issueToken();
      await engine.reconnect(tenantId, 'hubspot', { token });
    }
    if (faultId === 'schema_drift') {
      const { objectType, name } = DRIFT_PROPERTY;
      if (hubspot.admin.snapshot().properties[objectType].some((p) => p.name === name)) return;
      // The customer's admin does this with their own access: ours may have expired.
      await createHubSpotClient({ transport: hubspot.handle, token: hubspot.admin.issueToken(), clock, onAttempt: () => {} })
        .createProperty(objectType, { name, label: 'Deal Name', type: 'string', fieldType: 'text', groupName: 'dealinformation' });
    }
  }

  return { tenantId, stripe, hubspot, faults, engine, golive, step, settle, cure };
}
