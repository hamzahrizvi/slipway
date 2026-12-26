// The fault layer on the real simulators, with the real clients on top, read by the real diagnosis rules.
// For each fault: does the client record what diagnose() needs to name the cause in FAULT_TRUTH?
import { describe, expect, it } from 'vitest';
import { diagnose } from '../../src/diagnosis/diagnose.ts';
import { createFaultLayer } from '../../src/faults/layer.ts';
import { createHubSpotClient } from '../../src/providers/hubspot.ts';
import { createStripeClient } from '../../src/providers/stripe.ts';
import { verifyStripeSignature } from '../../src/providers/webhook.ts';
import { createHubSpotSim } from '../../src/sim/hubspot.ts';
import { createStripeSim } from '../../src/sim/stripe.ts';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import type { Attempt, Evidence, FaultId } from '../../src/core/types.ts';
import { makeClock, providerError } from './world.ts';

async function setup(seed = 11) {
  const clock = makeClock();
  const stripeSim = createStripeSim({ clock, seed });
  const hubspotSim = createHubSpotSim({ clock, seed });
  const token = hubspotSim.admin.issueToken();
  const faults = createFaultLayer({
    clock,
    seed,
    stripe: stripeSim.admin,
    hubspot: hubspotSim.admin,
    hubspotToken: () => token,
    driftProperty: { objectType: 'contacts', name: 'firstname' },
  });
  const attempts: Attempt[] = [];
  const onAttempt = (a: Attempt) => void attempts.push(a);
  const stripe = createStripeClient({ transport: faults.outbound('stripe', stripeSim.handle), apiKey: stripeSim.admin.apiKey(), clock, onAttempt });
  const hubspot = createHubSpotClient({ transport: faults.outbound('hubspot', hubspotSim.handle), token, clock, onAttempt });
  const endpoint = await stripe.createWebhookEndpoint('https://slipway.test/webhooks/stripe/t1', ['*']);
  attempts.length = 0;
  /** What a receiver does with one delivery: the signature check against the secret on file. */
  const verify = (req: { body?: string; headers: Record<string, string> }) =>
    verifyStripeSignature(req.body ?? '', req.headers['stripe-signature'], endpoint.secret, clock.now());
  /** Stripe's due deliveries, passed through the fault layer. */
  const deliver = () => stripeSim.admin.dueDeliveries().flatMap((d) => faults.inbound('stripe', d.request));
  return { clock, stripeSim, hubspotSim, faults, stripe, hubspot, attempts, verify, deliver };
}

const evidence = (part: Partial<Evidence>): Evidence => ({
  attempts: [], webhookRejections: [], duplicateDeliveries: [], outOfOrderEvents: [], sweepRecovered: [], expiredLeases: [], openCircuits: [], emailConflicts: [], givenUp: [], ...part,
});

/** The findings must name exactly the cause, side and provider the answer key holds for this fault. */
function expectDiagnosed(faultId: FaultId, ev: Evidence) {
  const { cause, side, provider } = FAULT_TRUTH[faultId];
  expect(diagnose(ev).map((f) => ({ cause: f.cause, side: f.side, provider: f.provider }))).toEqual([{ cause, side, provider }]);
}

const contact = { email: 'ada@quillfern.test', firstname: 'Ada' };
const eventId = (req: { body?: string }) => (JSON.parse(req.body ?? '{}') as { id: string }).id;

describe('no fault: the layer is invisible', () => {
  it('both clients work through it and nothing is diagnosed', async () => {
    const w = await setup();
    expect((await w.stripe.getAccount()).id).toMatch(/^acct_/);
    expect(await w.hubspot.upsert('contacts', 'email', contact.email, contact)).toMatchObject({ created: true });
    w.stripeSim.admin.createCustomer({ email: contact.email });
    const got = w.deliver();
    expect(got).toHaveLength(1);
    expect(w.verify(got[0]!)).toEqual({ ok: true });
    expect(w.attempts.every((a) => a.errorClass === null)).toBe(true);
    expect(diagnose(evidence({ attempts: w.attempts }))).toEqual([]);
    expect(w.faults.truth()).toEqual([]);
  });
});

describe('hubspot faults: what the client records is what the diagnosis rules read', () => {
  it('auth_expired: the token is really revoked, attempts are auth', async () => {
    const w = await setup();
    w.faults.inject('auth_expired');
    const e = await providerError(w.hubspot.upsert('contacts', 'email', contact.email, contact));
    expect(e).toMatchObject({ status: 401, errorClass: 'auth' });
    expect(w.attempts).toMatchObject([{ provider: 'hubspot', route: 'POST /crm/v3/objects/contacts/batch/upsert', status: 401, errorClass: 'auth' }]);
    expectDiagnosed('auth_expired', evidence({ attempts: w.attempts }));
    // Clearing the fault does not un-revoke the token: only a reconnect cures it.
    w.faults.clear('auth_expired');
    expect(await providerError(w.hubspot.getTokenInfo())).toMatchObject({ errorClass: 'auth' });
  });

  it('rate_limit: attempts are rate_limit, with the wait HubSpot asks for', async () => {
    const w = await setup();
    w.faults.inject('rate_limit');
    const e = await providerError(w.hubspot.upsert('contacts', 'email', contact.email, contact));
    expect(e).toMatchObject({ status: 429, errorClass: 'rate_limit', retryAfterMs: 10_000 });
    expect(w.attempts).toMatchObject([{ provider: 'hubspot', status: 429, errorClass: 'rate_limit' }]);
    expect(w.hubspotSim.admin.snapshot().contacts).toEqual([]);
    expectDiagnosed('rate_limit', evidence({ attempts: w.attempts }));
    w.faults.clear('rate_limit');
    expect(await w.hubspot.upsert('contacts', 'email', contact.email, contact)).toMatchObject({ created: true });
  });

  it('provider_down: attempts are server or connection, never anything else', async () => {
    const w = await setup();
    w.faults.inject('provider_down');
    for (let i = 0; i < 6; i++) {
      const e = await providerError(w.hubspot.upsert('contacts', 'email', contact.email, contact));
      expect(['server', 'connection']).toContain(e.errorClass);
      expect(e.status).toBe(e.errorClass === 'server' ? 503 : null);
    }
    expect(w.attempts).toHaveLength(6);
    expect(w.hubspotSim.admin.snapshot().contacts).toEqual([]);
    expectDiagnosed('provider_down', evidence({ attempts: w.attempts }));
    w.faults.clear('provider_down');
    expect(await w.hubspot.upsert('contacts', 'email', contact.email, contact)).toMatchObject({ created: true });
  });

  it('timeout_after_success: the attempt is a timeout, the write happened, and the retry leaves one record', async () => {
    const w = await setup();
    w.faults.inject('timeout_after_success');
    const e = await providerError(w.hubspot.upsert('contacts', 'email', contact.email, contact));
    expect(e).toMatchObject({ status: null, errorClass: 'timeout' });
    expect(w.attempts).toMatchObject([{ provider: 'hubspot', status: null, errorClass: 'timeout', code: null }]);
    expect(w.hubspotSim.admin.snapshot().contacts).toHaveLength(1);

    // The retry of the same write goes through and finds the record the lost answer belonged to.
    const retry = await w.hubspot.upsert('contacts', 'email', contact.email, contact);
    expect(retry.created).toBe(false);
    expect(w.hubspotSim.admin.snapshot().contacts).toHaveLength(1);
    // Reads are never timed out by this fault.
    expect(await w.hubspot.listProperties('contacts')).not.toHaveLength(0);
    expectDiagnosed('timeout_after_success', evidence({ attempts: w.attempts }));
  });

  it('schema_drift: the property is really archived, attempts are validation PROPERTY_DOESNT_EXIST', async () => {
    const w = await setup();
    await w.hubspot.upsert('contacts', 'email', contact.email, contact);
    w.faults.inject('schema_drift');
    const e = await providerError(w.hubspot.upsert('contacts', 'email', contact.email, contact));
    expect(e).toMatchObject({ status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST', detail: { property: 'firstname' } });
    expect(w.attempts.at(-1)).toMatchObject({ provider: 'hubspot', status: 400, errorClass: 'validation', code: 'PROPERTY_DOESNT_EXIST' });
    expectDiagnosed('schema_drift', evidence({ attempts: w.attempts }));
    // A write that does not name the archived property still works.
    expect(await w.hubspot.upsert('contacts', 'email', contact.email, { email: contact.email })).toMatchObject({ created: false });
  });

  it('no hubspot fault touches the stripe client', async () => {
    const w = await setup();
    for (const f of ['auth_expired', 'rate_limit', 'provider_down', 'timeout_after_success', 'schema_drift'] as const) w.faults.inject(f);
    expect((await w.stripe.getAccount()).id).toMatch(/^acct_/);
    expect(w.attempts).toMatchObject([{ provider: 'stripe', status: 200, errorClass: null }]);
  });
});

describe('stripe webhook faults: what the receiver would see', () => {
  it('bad_signature: the secret is really rotated, so the secret on file rejects the delivery', async () => {
    const w = await setup();
    w.faults.inject('bad_signature');
    w.stripeSim.admin.createCustomer({ email: contact.email });
    const got = w.deliver();
    expect(got).toHaveLength(1);
    const result = w.verify(got[0]!);
    expect(result).toEqual({ ok: false, reason: 'bad_signature' });
    // The event is still in Stripe's own log, which is what the sweep reads.
    const listed = (await w.stripe.listEvents()).data.map((e) => e.id);
    expect(listed).toContain(eventId(got[0]!));
    const at = w.clock.now();
    expectDiagnosed('bad_signature', evidence({
      attempts: w.attempts,
      webhookRejections: [{ provider: 'stripe', reason: 'bad_signature', at }],
      sweepRecovered: [{ provider: 'stripe', eventId: eventId(got[0]!), at }],
    }));
  });

  it('dropped_webhook: nothing arrives, and the client can still list the event', async () => {
    const w = await setup();
    w.faults.inject('dropped_webhook');
    const cus = w.stripeSim.admin.createCustomer({ email: contact.email });
    expect(w.deliver()).toEqual([]);
    const listed = (await w.stripe.listEvents({ types: ['customer.created'] })).data;
    expect(listed).toHaveLength(1);
    expect((listed[0]!.data.object as { id: string }).id).toBe(cus.id);
    expectDiagnosed('dropped_webhook', evidence({
      attempts: w.attempts,
      sweepRecovered: [{ provider: 'stripe', eventId: listed[0]!.id, at: w.clock.now() }],
    }));
  });

  it('duplicate_webhook: every copy verifies and carries the same event id', async () => {
    const w = await setup();
    w.faults.inject('duplicate_webhook');
    w.stripeSim.admin.createCustomer({ email: contact.email });
    const got = w.deliver();
    expect(got.length).toBeGreaterThanOrEqual(2);
    expect(got.length).toBeLessThanOrEqual(4);
    for (const req of got) expect(w.verify(req)).toEqual({ ok: true });
    expect(new Set(got.map(eventId)).size).toBe(1);
    expect(eventId(got[0]!)).toMatch(/^evt_/);
    const at = w.clock.now();
    expectDiagnosed('duplicate_webhook', evidence({
      attempts: w.attempts,
      duplicateDeliveries: got.slice(1).map((r) => ({ provider: 'stripe' as const, eventId: eventId(r), at })),
    }));
  });

  it('out_of_order: deliveries are held, then released newest first, and still verify', async () => {
    const w = await setup();
    w.faults.inject('out_of_order');
    const cus = w.stripeSim.admin.createCustomer({ email: contact.email });
    w.clock.advance(1000);
    w.stripeSim.admin.updateCustomer(cus.id, { name: 'Ada Quill' });
    expect(w.deliver()).toEqual([]);
    const released = w.faults.releaseHeld('stripe');
    expect(released.map((r) => (JSON.parse(r.body!) as { type: string }).type)).toEqual(['customer.updated', 'customer.created']);
    for (const req of released) expect(w.verify(req)).toEqual({ ok: true });
    expect(w.faults.releaseHeld('stripe')).toEqual([]);
    expectDiagnosed('out_of_order', evidence({
      attempts: w.attempts,
      outOfOrderEvents: [{ provider: 'stripe', eventId: eventId(released[1]!), at: w.clock.now() }],
    }));
  });
});

describe('the answer key', () => {
  it('worker_crash changes nothing on the wire; every injected fault is in truth() with its FAULT_TRUTH row', async () => {
    const w = await setup();
    w.faults.inject('worker_crash');
    expect(await w.hubspot.upsert('contacts', 'email', contact.email, contact)).toMatchObject({ created: true });
    w.stripeSim.admin.createCustomer({ email: contact.email });
    expect(w.deliver()).toHaveLength(1);
    expect(w.attempts.every((a) => a.errorClass === null)).toBe(true);
    expect(w.faults.truth()).toMatchObject([{ faultId: 'worker_crash', ...FAULT_TRUTH.worker_crash, endedAt: null }]);
    expectDiagnosed('worker_crash', evidence({ attempts: w.attempts, expiredLeases: [{ jobId: 'job_1', at: w.clock.now() }] }));
  });
});

describe('recovery', () => {
  it('after auth_expired, a client that reads a newly issued token works again', async () => {
    const w = await setup();
    let current = w.hubspotSim.admin.issueToken();
    const faults = createFaultLayer({
      clock: w.clock, seed: 5, stripe: w.stripeSim.admin, hubspot: w.hubspotSim.admin,
      hubspotToken: () => current, driftProperty: { objectType: 'contacts', name: 'firstname' },
    });
    const attempts: Attempt[] = [];
    const hubspot = createHubSpotClient({
      transport: faults.outbound('hubspot', w.hubspotSim.handle), token: () => current, clock: w.clock, onAttempt: (a) => void attempts.push(a),
    });
    faults.inject('auth_expired');
    expect(await providerError(hubspot.getTokenInfo())).toMatchObject({ status: 401, errorClass: 'auth' });
    current = w.hubspotSim.admin.issueToken(); // the customer reconnects
    expect(typeof (await hubspot.getTokenInfo()).hubId).toBe('number');
    expect(attempts.map((a) => a.errorClass)).toEqual(['auth', null]);
  });
});

describe('the product cannot tell the layer is there', () => {
  /** The simulated HubSpot's own 429 and the fault layer's 429, both as the client reports them. */
  async function both429() {
    const w = await setup();
    w.hubspotSim.admin.setRateLimit(1);
    await w.hubspot.listProperties('contacts');
    const real = await providerError(w.hubspot.listProperties('contacts'));
    w.hubspotSim.admin.setRateLimit(null);
    w.faults.inject('rate_limit');
    const injected = await providerError(w.hubspot.listProperties('contacts'));
    return { real, injected };
  }

  it('the injected 429 gives the client the same status, class, code and wait as the simulated HubSpot\'s own 429', async () => {
    const { real, injected } = await both429();
    const seen = (e: typeof real) => ({ status: e.status, errorClass: e.errorClass, code: e.code, retryAfterMs: e.retryAfterMs, message: e.message });
    expect(seen(injected)).toEqual(seen(real));
    expect(seen(real)).toMatchObject({ status: 429, errorClass: 'rate_limit', code: 'RATE_LIMITS', retryAfterMs: 10_000 });
  });

  // Was mismatch M1 in docs/review/contract-tests.md: the fault layer's body had errorType and no correlationId.
  it('the injected 429 body has the same fields as the simulated HubSpot\'s own 429 body', async () => {
    const { real, injected } = await both429();
    expect(Object.keys(injected.detail as object).sort()).toEqual(Object.keys(real.detail as object).sort());
  });

  it('out_of_order: a held delivery verifies only if released within the 300 s signature tolerance', async () => {
    const w = await setup();
    w.faults.inject('out_of_order');
    // Two events for one record: the layer releases nothing less (lab M5).
    const cus = w.stripeSim.admin.createCustomer({ email: contact.email });
    w.stripeSim.admin.updateCustomer(cus.id, { name: 'Ada Quill' });
    expect(w.deliver()).toEqual([]);
    w.clock.advance(300_000);
    const [held] = w.faults.releaseHeld('stripe');
    expect(w.verify(held!)).toEqual({ ok: true });
    // One second later the same delivery would be rejected as stale, and the event would then be
    // found by the sweep and diagnosed as MISSED_WEBHOOK, not OUT_OF_ORDER. Whoever calls releaseHeld
    // must do it inside the tolerance.
    w.clock.advance(1_000);
    expect(w.verify(held!)).toEqual({ ok: false, reason: 'stale_timestamp' });
  });
});
