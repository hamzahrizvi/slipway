import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../src/api/server.ts';
import type { Clock, GroundTruth, StripeCustomer, World } from '../../src/core/types.ts';
import { FAULT_TRUTH } from '../../src/core/types.ts';
import { fakeSql } from '../helpers/fake-sql.ts';

/** Just enough of a World for the routes that never touch the database. */
function stubWorld(tenantId: string) {
  const customers: StripeCustomer[] = [];
  const truth: GroundTruth[] = [];
  const inject = vi.fn((faultId: GroundTruth['faultId']) => {
    truth.push({ faultId, ...FAULT_TRUTH[faultId], startedAt: new Date(0), endedAt: null });
  });
  const world = {
    tenantId,
    stripe: {
      admin: {
        createCustomer: (input: { name?: string | null; email?: string | null }) => {
          const c = { id: `cus_${tenantId}_${customers.length + 1}`, object: 'customer', name: input.name ?? null, email: input.email ?? null, phone: null, address: null, metadata: {}, created: 0 } as StripeCustomer;
          customers.push(c);
          return c;
        },
        updateCustomer: () => {},
        snapshot: () => ({ customers, paymentIntents: [], charges: [], events: [] }),
      },
    },
    hubspot: { admin: { snapshot: () => ({ contacts: [], deals: [], associations: [], properties: { contacts: [], deals: [] } }) } },
    faults: { inject, clear: vi.fn(), truth: () => truth },
  } as unknown as World;
  return { world, inject, customers };
}

function setup(opts: { maxSandboxes?: number; sandboxTtlMs?: number; visitorHeader?: string } = {}) {
  let now = Date.UTC(2031, 0, 1);
  const clock: Clock = { now: () => new Date(now), sleep: async () => {} };
  const made: ReturnType<typeof stubWorld>[] = [];
  const app = buildServer({
    sql: fakeSql(),
    clock,
    sessionSecret: 'test-secret',
    webDir: 'no-such-folder',
    createWorld: async () => {
      const w = stubWorld(`t${made.length + 1}`);
      made.push(w);
      return w.world;
    },
    ...opts,
  });
  /** Starts a sandbox and returns its cookie as the browser would send it back. */
  const enter = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/sandbox' });
    expect(res.statusCode).toBe(200);
    return String(res.headers['set-cookie']).split(';')[0]!;
  };
  return { app, made, enter, advance: (ms: number) => { now += ms; } };
}

describe('sandbox session', () => {
  it('sets a signed, HttpOnly cookie and marks it Secure off localhost', async () => {
    const { app } = setup();
    const local = String((await app.inject({ method: 'POST', url: '/api/sandbox' })).headers['set-cookie']);
    expect(local).toMatch(/^slipway_session=[0-9a-f-]{36}\.[0-9a-f]{64}; /);
    expect(local).toContain('HttpOnly');
    expect(local).toContain('SameSite=Lax');
    expect(local).not.toContain('Secure');
    const remote = await app.inject({ method: 'POST', url: '/api/sandbox', headers: { host: 'demo.example.test' } });
    expect(String(remote.headers['set-cookie'])).toContain('; Secure');
  });

  it('refuses a request with no cookie, a tampered one, or another id under a valid signature', async () => {
    const { app, enter } = setup();
    const a = await enter();
    const b = await enter();
    expect((await app.inject({ url: '/api/lab' })).statusCode).toBe(401);
    const flipped = a.slice(0, -1) + (a.endsWith('0') ? '1' : '0');
    expect((await app.inject({ url: '/api/lab', headers: { cookie: flipped } })).statusCode).toBe(401);
    const spliced = `${a.split('.')[0]}.${b.split('.')[1]}`; // visitor B's signature on visitor A's id
    expect((await app.inject({ url: '/api/lab', headers: { cookie: spliced } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/lab', headers: { cookie: a } })).statusCode).toBe(200);
  });

  it("keeps one visitor out of another's world", async () => {
    const { app, made, enter } = setup();
    const a = await enter();
    const b = await enter();
    const added = await app.inject({ method: 'POST', url: '/api/lab/customers', headers: { cookie: a }, payload: { name: 'Ilse Brandvold', email: 'ilse@example.test' } });
    expect(added.json().stripe.customers).toHaveLength(1);
    expect(made[0]!.customers).toHaveLength(1);
    expect(made[1]!.customers).toHaveLength(0);
    expect((await app.inject({ url: '/api/lab', headers: { cookie: b } })).json().stripe.customers).toEqual([]);
    // B names A's customer: it does not exist in B's world.
    const edit = await app.inject({ method: 'PATCH', url: `/api/lab/customers/${made[0]!.customers[0]!.id}`, headers: { cookie: b }, payload: { name: 'Changed' } });
    expect(edit.statusCode).toBe(404);
  });

  it('caps the number of sandboxes and drops them when they expire', async () => {
    const { app, enter, advance } = setup({ maxSandboxes: 2, sandboxTtlMs: 60_000 });
    const a = await enter();
    await enter();
    const full = await app.inject({ method: 'POST', url: '/api/sandbox' });
    expect(full.statusCode).toBe(503);
    expect(full.headers['set-cookie']).toBeUndefined();
    advance(60_001);
    expect((await app.inject({ url: '/api/lab', headers: { cookie: a } })).statusCode).toBe(401);
    expect(app.worlds()).toHaveLength(0);
    await enter(); // room again
  });
});

describe('routes', () => {
  it('switches a fault on through the fault layer, and refuses an unknown fault', async () => {
    const { app, made, enter } = setup();
    const cookie = await enter();
    const res = await app.inject({ method: 'POST', url: '/api/lab/faults/rate_limit', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(made[0]!.inject).toHaveBeenCalledExactlyOnceWith('rate_limit');
    expect(res.json().activeFaults).toEqual(['rate_limit']);
    expect(res.json().feed[0].kind).toBe('fault');
    expect((await app.inject({ method: 'POST', url: '/api/lab/faults/toString', headers: { cookie } })).statusCode).toBe(404);
    expect(made[0]!.inject).toHaveBeenCalledTimes(1);
  });

  it('passes a gate check on, shows a refusal as written, and refuses a sign-off without a name', async () => {
    const { app, made, enter } = setup();
    const cookie = await enter();
    const check = vi.fn(async (_tenant: string, gate: string) => {
      if (gate === 'dry_run') throw Object.assign(new Error('An earlier check has not passed yet.'), { statusCode: 409 });
      return [{ id: 'live', status: gate === 'live' ? 'passed' : 'waiting' }];
    });
    Object.assign(made[0]!.world, { golive: { check } });
    const post = (gate: string, payload = {}) => app.inject({ method: 'POST', url: `/api/golive/${gate}/check`, headers: { cookie }, payload });
    expect(await post('dry_run')).toMatchObject({ statusCode: 409 });
    expect((await post('dry_run')).json()).toEqual({ error: 'An earlier check has not passed yet.' });
    expect((await post('sign_off', { signedOffBy: ' ' })).statusCode).toBe(400);
    expect((await post('sign_off', { signedOffBy: ' Ada ' })).statusCode).toBe(200);
    expect(check).toHaveBeenLastCalledWith('t1', 'sign_off', 'Ada');
    const lab = async () => (await app.inject({ url: '/api/lab', headers: { cookie } })).json();
    expect((await lab()).live).toBe(false);
    await post('live');
    expect((await lab()).live).toBe(true);
  });

  it('trips the rate limit on writes and lets them through again after the window', async () => {
    const { app, enter, advance } = setup();
    const cookie = await enter(); // write 1
    const post = () => app.inject({ method: 'POST', url: '/api/lab/faults/rate_limit', headers: { cookie } });
    for (let i = 0; i < 29; i++) expect((await post()).statusCode).toBe(200);
    const tripped = await post(); // write 31
    expect(tripped.statusCode).toBe(429);
    expect(tripped.json().error).toMatch(/Too many/);
    expect((await app.inject({ url: '/api/lab', headers: { cookie } })).statusCode).toBe(200); // reads are not limited
    advance(10_000);
    expect((await post()).statusCode).toBe(200);
  });

  it('behind a gateway counts each visitor alone, by the address the gateway gives; without one that header means nothing', async () => {
    const post = (app: ReturnType<typeof setup>['app'], headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/lab/faults/rate_limit', headers }).then((r) => r.statusCode);
    const behind = setup({ visitorHeader: 'X-Visitor-Address' }).app;
    for (let i = 0; i < 30; i++) await post(behind, { 'x-visitor-address': '192.0.2.1' });
    expect(await post(behind, { 'x-visitor-address': '192.0.2.1', 'x-forwarded-for': '198.51.100.9' })).toBe(429); // X-Forwarded-For can be forged
    expect(await post(behind, { 'x-visitor-address': '192.0.2.2' })).toBe(401); // counted alone: past the limit, and asked for a sandbox
    // A gateway that puts the address behind a made-up one, or gives none: no address, so all of these count as one.
    for (let i = 0; i < 30; i++) await post(behind, { 'x-visitor-address': `192.0.2.${i}, 198.51.100.7` });
    expect(await post(behind, {})).toBe(429);
    const alone = setup().app;
    for (let i = 0; i < 30; i++) await post(alone, { 'x-visitor-address': `192.0.2.${i}` });
    expect(await post(alone, { 'x-visitor-address': '192.0.2.99' })).toBe(429);
  });

  it('answers a failure with one sentence and no stack trace, and refuses an oversized body', async () => {
    const app = buildServer({
      sql: fakeSql(), clock: { now: () => new Date(), sleep: async () => {} }, sessionSecret: 's', webDir: 'no-such-folder',
      createWorld: async () => { throw new Error('secret detail at C:/somewhere/file.ts'); },
    });
    const res = await app.inject({ method: 'POST', url: '/api/sandbox' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Something went wrong on the server.' });
    expect(app.worlds()).toHaveLength(0);
    const big = await app.inject({ method: 'POST', url: '/api/lab/customers', payload: { name: 'x'.repeat(20_000), email: 'a@example.test' } });
    expect(big.statusCode).toBe(413);
    expect(big.body).not.toMatch(/\bat\b.*\.(ts|js)/);
  });
});
