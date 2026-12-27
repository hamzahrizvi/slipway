import { describe, expect, it } from 'vitest';
import { createFaultLayer } from '../../src/faults/layer.ts';
import { FAULT_TRUTH, TransportError } from '../../src/core/types.ts';
import type { FaultId, HttpRequest, HttpResponse, HubSpotSimAdmin, StripeSimAdmin, Transport } from '../../src/core/types.ts';

function setup(seed = 1) {
  const calls: string[] = [];
  let ms = 1_000;
  const stripe = { rotateWebhookSecret: () => void calls.push('rotate'), rotateApiKey: () => void calls.push('new key') } as unknown as StripeSimAdmin;
  const hubspot = {
    revokeToken: (t: string) => void calls.push(`revoke ${t}`),
    archiveProperty: (o: string, n: string) => void calls.push(`archive ${o}.${n}`),
  } as unknown as HubSpotSimAdmin;
  const layer = createFaultLayer({
    clock: { now: () => new Date(ms), sleep: async () => {} },
    seed,
    stripe,
    hubspot,
    hubspotToken: () => 'tok_lab',
    driftProperty: { objectType: 'contacts', name: 'plan_tier' },
  });
  /** A stub provider: counts what reaches it and answers 200. */
  const seen: HttpRequest[] = [];
  const next: Transport = async (req) => {
    seen.push(req);
    return { status: 200, headers: {}, body: `ok ${seen.length}` };
  };
  return { layer, calls, seen, next, advance: (by: number) => void (ms += by) };
}

const hook = (n: number): HttpRequest => ({ method: 'POST', url: 'https://slipway.test/webhooks/stripe', headers: {}, body: `evt_${n}` });
/** A webhook whose body is a Stripe event about one record. */
const evt = (n: number, record: string): HttpRequest => ({ ...hook(n), body: JSON.stringify({ id: `evt_${n}`, data: { object: { id: record } } }) });
const idOf = (d: HttpRequest) => (JSON.parse(d.body!) as { id: string }).id;
const write = (body = '{"a":"1"}'): HttpRequest => ({ method: 'POST', url: 'https://api.hubapi.com/crm/v3/objects/contacts', headers: {}, body });
const read: HttpRequest = { method: 'GET', url: 'https://api.hubapi.com/crm/v3/properties/contacts', headers: {} };

/** What one outbound call did: a status, or the kind of TransportError. */
async function outcome(t: Transport, req: HttpRequest): Promise<string> {
  try {
    return String((await t(req)).status);
  } catch (e) {
    if (e instanceof TransportError) return e.kind;
    throw e;
  }
}

describe('idle', () => {
  it('passes webhooks and calls straight through', async () => {
    const { layer, next, seen } = setup();
    expect(layer.inbound('stripe', hook(1))).toEqual([hook(1)]);
    expect(layer.releaseHeld('stripe')).toEqual([]);
    for (const p of ['stripe', 'hubspot'] as const) {
      expect((await layer.outbound(p, next)(write())).status).toBe(200);
    }
    expect(seen).toHaveLength(2);
    expect(layer.truth()).toEqual([]);
  });
});

describe('stripe webhook faults', () => {
  it('duplicate_webhook delivers 2 to 4 copies', () => {
    const { layer } = setup();
    layer.inject('duplicate_webhook');
    const sizes = new Set<number>();
    for (let i = 0; i < 60; i++) {
      const out = layer.inbound('stripe', hook(i));
      expect(out.every((d) => d.body === `evt_${i}`)).toBe(true);
      sizes.add(out.length);
    }
    expect([...sizes].sort()).toEqual([2, 3, 4]);
    expect(layer.inbound('hubspot', hook(0))).toHaveLength(1);
    layer.clear('duplicate_webhook');
    expect(layer.inbound('stripe', hook(0))).toHaveLength(1);
  });

  it('out_of_order holds deliveries and releases them newest first, once', () => {
    const { layer } = setup();
    layer.inject('out_of_order');
    for (const n of [1, 2, 3]) expect(layer.inbound('stripe', evt(n, 'cus_1'))).toEqual([]);
    expect(layer.releaseHeld('hubspot')).toEqual([]);
    expect(layer.releaseHeld('stripe').map(idOf)).toEqual(['evt_3', 'evt_2', 'evt_1']);
    expect(layer.releaseHeld('stripe')).toEqual([]);
  });

  it('out_of_order releases nothing until two held events are about one record (lab M5)', () => {
    const { layer } = setup();
    layer.inject('out_of_order');
    layer.inbound('stripe', evt(1, 'cus_1'));
    layer.inbound('stripe', evt(2, 'cus_2'));
    expect(layer.releaseHeld('stripe')).toEqual([]);
    layer.inbound('stripe', evt(3, 'cus_1'));
    expect(layer.releaseHeld('stripe').map(idOf)).toEqual(['evt_3', 'evt_2', 'evt_1']);
    // It has hit a record, so it is over: the next event is not held.
    expect(layer.truth()[0]!.endedAt).not.toBeNull();
    expect(layer.inbound('stripe', evt(4, 'cus_3')).map(idOf)).toEqual(['evt_4']);
  });

  it('out_of_order cleared with one event still held lets it go as a plain late delivery', () => {
    const { layer } = setup();
    layer.inject('out_of_order');
    layer.inbound('stripe', evt(4, 'cus_3'));
    expect(layer.releaseHeld('stripe')).toEqual([]);
    layer.clear('out_of_order');
    expect(layer.releaseHeld('stripe').map(idOf)).toEqual(['evt_4']);
  });

  it('out_of_order with duplicate_webhook: held deliveries come out duplicated, newest first (lab M5)', () => {
    const { layer } = setup();
    layer.inject('out_of_order');
    layer.inject('duplicate_webhook');
    for (const n of [1, 2]) expect(layer.inbound('stripe', evt(n, 'cus_1'))).toEqual([]);
    const out = layer.releaseHeld('stripe').map(idOf);
    for (const id of ['evt_1', 'evt_2']) {
      const copies = out.filter((x) => x === id).length;
      expect(copies).toBeGreaterThanOrEqual(2);
      expect(copies).toBeLessThanOrEqual(4);
    }
    expect(out[0]).toBe('evt_2');
    expect(out.at(-1)).toBe('evt_1');
  });

  it('dropped_webhook loses the delivery for good', () => {
    const { layer } = setup();
    layer.inject('dropped_webhook');
    expect(layer.inbound('stripe', hook(1))).toEqual([]);
    expect(layer.releaseHeld('stripe')).toEqual([]);
    layer.clear('dropped_webhook');
    expect(layer.releaseHeld('stripe')).toEqual([]);
  });
});

describe('faults that change the provider on inject', () => {
  it('bad_signature rotates the secret once and clearing does not undo it', () => {
    const { layer, calls } = setup();
    layer.inject('bad_signature');
    layer.inject('bad_signature');
    layer.clear('bad_signature');
    expect(calls).toEqual(['rotate']);
    expect(layer.inbound('stripe', hook(1))).toHaveLength(1);
  });

  it('auth_expired revokes the current hubspot token', () => {
    const { layer, calls } = setup();
    layer.inject('auth_expired');
    expect(calls).toEqual(['revoke tok_lab']);
  });

  it('schema_drift archives the drift property', () => {
    const { layer, calls } = setup();
    layer.inject('schema_drift');
    expect(calls).toEqual(['archive contacts.plan_tier']);
  });

  it('worker_crash is only recorded', async () => {
    const { layer, calls, next, seen } = setup();
    layer.inject('worker_crash');
    expect(calls).toEqual([]);
    expect(layer.inbound('stripe', hook(1))).toHaveLength(1);
    expect(await outcome(layer.outbound('hubspot', next), write())).toBe('200');
    expect(seen).toHaveLength(1);
    expect(layer.truth()[0]).toMatchObject({ faultId: 'worker_crash', cause: 'WORKER_CRASH', side: 'platform', provider: null });
  });
});

describe('hubspot call faults', () => {
  it('rate_limit answers 429 in HubSpot shape without forwarding', async () => {
    const { layer, next, seen } = setup();
    const hub = layer.outbound('hubspot', next);
    layer.inject('rate_limit');
    const res: HttpResponse = await hub(write());
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toMatchObject({ category: 'RATE_LIMITS', policyName: 'TEN_SECONDLY_ROLLING' });
    expect(res.headers['x-hubspot-ratelimit-remaining']).toBe('0');
    expect(res.headers['x-hubspot-ratelimit-interval-milliseconds']).toBe('10000');
    expect(Number(res.headers['x-hubspot-ratelimit-max'])).toBeGreaterThan(0);
    expect(seen).toHaveLength(0);
    expect(await outcome(layer.outbound('stripe', next), write())).toBe('200');
    layer.clear('rate_limit');
    expect((await hub(write())).status).toBe(200);
  });

  it('provider_down never forwards and mixes 503 with connection errors', async () => {
    const { layer, next, seen } = setup();
    const hub = layer.outbound('hubspot', next);
    layer.inject('provider_down');
    const kinds = new Set<string>();
    for (let i = 0; i < 40; i++) kinds.add(await outcome(hub, i % 2 ? read : write()));
    expect([...kinds].sort()).toEqual(['503', 'connection']);
    expect(seen).toHaveLength(0);
    expect(await outcome(layer.outbound('stripe', next), read)).toBe('200');
  });

  it('timeout_after_success forwards the write, loses the answer once, and lets the retry through', async () => {
    const { layer, next, seen } = setup();
    const hub = layer.outbound('hubspot', next);
    layer.inject('timeout_after_success');

    expect(await outcome(hub, write())).toBe('timeout');
    expect(seen).toHaveLength(1); // the write happened
    const retry = await hub(write());
    expect(retry).toEqual({ status: 200, headers: {}, body: 'ok 2' });
    expect(seen).toHaveLength(2); // exactly once per attempt

    expect(await outcome(hub, write('{"a":"2"}'))).toBe('timeout'); // a different request is a new first time
    expect(await outcome(hub, { ...write(), method: 'PATCH' })).toBe('timeout');
    expect(await outcome(hub, { ...write(), method: 'PUT' })).toBe('timeout');
    expect(await outcome(hub, read)).toBe('200');
    expect(await outcome(hub, { ...read, method: 'DELETE' })).toBe('200');
    expect(seen).toHaveLength(7);
    expect(await outcome(layer.outbound('stripe', next), write('s'))).toBe('200');
  });
});

describe('seed', () => {
  async function trace(seed: number): Promise<string> {
    const { layer, next } = setup(seed);
    const hub = layer.outbound('hubspot', next);
    const out: string[] = [];
    layer.inject('duplicate_webhook');
    for (let i = 0; i < 10; i++) out.push(String(layer.inbound('stripe', hook(i)).length));
    layer.inject('provider_down');
    for (let i = 0; i < 10; i++) out.push(await outcome(hub, read));
    return out.join(',');
  }

  it('same seed, same behaviour; a different seed can differ', async () => {
    expect(await trace(42)).toBe(await trace(42));
    const traces = new Set<string>();
    for (let s = 1; s <= 5; s++) traces.add(await trace(s));
    expect(traces.size).toBeGreaterThan(1);
  });
});

describe('trouble at Stripe itself', () => {
  it('fails every call to Stripe and none to HubSpot until it is over, and is no fault of the answer key', async () => {
    const { layer, calls, next, seen } = setup();
    const said: string[] = [];
    for (const how of ['server_errors', 'timeouts', 'rate_limit', 'key_refused'] as const) {
      layer.breakStripe(how);
      said.push(await outcome(layer.outbound('stripe', next), read));
      expect(await outcome(layer.outbound('hubspot', next), read)).toBe('200');
    }
    expect(said).toEqual(['500', 'timeout', '429', '200']); // a rolled key: Stripe itself refuses the old one
    expect(calls).toEqual(['new key']);
    layer.breakStripe('server_errors');
    layer.breakStripe(null);
    expect(await outcome(layer.outbound('stripe', next), read)).toBe('200');
    expect(seen).toHaveLength(6);
    expect(layer.truth()).toEqual([]);
  });
});

describe('truth', () => {
  it('records the answer key with clock timestamps and returns copies', () => {
    const { layer, advance } = setup();
    for (const id of Object.keys(FAULT_TRUTH) as FaultId[]) {
      layer.inject(id);
      layer.inject(id); // no-op while active
    }
    expect(layer.truth()).toEqual(
      (Object.keys(FAULT_TRUTH) as FaultId[]).map((faultId) => ({ faultId, ...FAULT_TRUTH[faultId], startedAt: new Date(1_000), endedAt: null })),
    );

    advance(4_000);
    layer.clear('rate_limit');
    layer.clear('rate_limit'); // no-op once cleared
    const rate = layer.truth().find((g) => g.faultId === 'rate_limit')!;
    expect(rate).toMatchObject({ startedAt: new Date(1_000), endedAt: new Date(5_000) });
    expect(layer.truth().filter((g) => g.endedAt === null)).toHaveLength(9);

    rate.endedAt = null; // a copy: the layer's record is untouched
    expect(layer.truth().find((g) => g.faultId === 'rate_limit')!.endedAt).toEqual(new Date(5_000));

    advance(1_000);
    layer.inject('rate_limit'); // a second occurrence is a second entry
    const rates = layer.truth().filter((g) => g.faultId === 'rate_limit');
    expect(rates.map((g) => [g.startedAt.getTime(), g.endedAt?.getTime() ?? null])).toEqual([[1_000, 5_000], [6_000, null]]);
  });
});
