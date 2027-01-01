// A world with two ways on, for the tests of the job that brings Stripe and HubSpot in line.
import { expect } from 'vitest';
import { TransportError } from '../../src/core/types.ts';
import type { CustomerInput, World } from '../../src/core/types.ts';
import { withTenant } from '../../src/db/pool.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createWorld } from '../../src/lab/world.ts';
import type { Owner, Policy } from '../../src/mapping/reconcile.ts';
import { enqueue } from '../../src/queue/jobs.ts';
import type { TestDb } from './db.ts';

export const CLEAN = { lost: [], duplicated: [], mismatched: [] };
export const OWNERS = ['stripe', 'hubspot', 'both'] as const;
export const POLICIES = ['stripe_wins', 'hubspot_wins', 'ask'] as const;
export const FIELDS = ['email', 'firstname', 'lastname', 'phone', 'city', 'country'];
export const every = (owner: Owner) => Object.fromEntries(FIELDS.map((f) => [f, owner]));

export const start = async (db: TestDb, seed: number, owner: Owner | null = 'both', policy: Policy = 'ask', stopHere?: () => boolean) => {
  const clock = createManualClock();
  const w = await createWorld({ sql: db.sql, clock, seed, stopHere, twoWay: owner ? { settings: every(owner), policy } : undefined });
  /** Every call that can change something, as "hubspot PATCH ..." or "stripe POST ...", with its idempotency key. */
  const writes: { call: string; key?: string }[] = [];
  for (const [name, sim] of [['hubspot', w.hubspot], ['stripe', w.stripe]] as const) {
    const real = sim.handle;
    sim.handle = (req, o) => {
      if (req.method !== 'GET' && !/\/search$|\/batch\/read$/.test(req.url)) writes.push({ call: `${name} ${req.method} ${req.body}`, key: req.headers['idempotency-key'] });
      return real(req, o);
    };
  }
  /** Queues the customer's job, as a change in HubSpot will, and runs all that is due. */
  const run = async (...ids: string[]) => {
    await withTenant(db.sql, w.tenantId, async (tx) => {
      for (const id of ids) await enqueue(tx, { tenantId: w.tenantId, kind: 'customer', objectKey: id }, clock.now());
    });
    while (await w.step());
  };
  /** Until no job is left, a stopped worker's and a retry included. Quicker than `settle`, which also waits for the sweep. */
  const rest = async () => {
    for (;;) {
      clock.advance(10_000); // HubSpot's rate limit starts anew
      await w.engine.tick();
      while (await w.step());
      if (!(await db.admin`select 1 from jobs where state in ('ready', 'running')`).length) return;
    }
  };
  /** The job ten more times, each with a quiet moment before it for HubSpot's rate limit: neither side gets another write. */
  const quiet = async (...ids: string[]) => {
    await w.settle(); // Stripe's webhooks about our own writes included
    const before = [...writes];
    for (let i = 0; i < 10; i++) {
      clock.advance(10_000);
      await run(...ids);
    }
    expect(writes).toEqual(before);
    expect(w.stripe.admin.dueDeliveries()).toEqual([]); // the webhooks about our own writes came in too
    expect(await db.admin`select 1 from jobs where state <> 'done'`).toHaveLength(0);
    expect(await db.admin`select 1 from sending`).toHaveLength(0);
  };
  return { w, clock, s: w.stripe.admin, h: w.hubspot.admin, writes, run, rest, quiet };
};
export type Started = Awaited<ReturnType<typeof start>>;
export const contactOf = (w: World, id: string) => w.hubspot.admin.snapshot().contacts.find((c) => c.properties.stripe_customer_id === id)!;
export const customerOf = (w: World, id: string) => w.stripe.admin.snapshot().customers.find((c) => c.id === id)!;
export const address = (city: string | null, country: string | null) => ({ line1: 'Kaj 1', line2: null, city, state: null, postal_code: null, country });
export const FULL = { email: 'mira@example.test', name: 'Mira Van Oost', phone: '555-0101', address: address('Tarnby', 'DK') };
export const incidents = async (db: TestDb) => [...await db.admin`select cause, state from incidents order by detected_at`];
export const waiting = async (db: TestDb, id: string) => (await db.admin`select waiting from links where stripe_id = ${id}`)[0]?.waiting;

/** What both sides hold, a name as one value. */
export type Sides = Record<'name' | 'phone' | 'city', [stripe: string, hubspot: string]>;
export const sides = (w: World, id: string): Sides => {
  const [c, p] = [customerOf(w, id), contactOf(w, id).properties];
  return {
    name: [c.name ?? '', [p.firstname, p.lastname].filter(Boolean).join(' ')],
    phone: [c.phone ?? '', p.phone ?? ''],
    city: [c.address?.city ?? '', p.city ?? ''],
  };
};
export type Edit = Partial<Record<keyof Sides, string>>;
export const inStripe = (w: World, id: string, { name, phone, city }: Edit) => {
  const patch: CustomerInput = {};
  if (name !== undefined) patch.name = name || null;
  if (phone !== undefined) patch.phone = phone || null;
  if (city !== undefined) patch.address = address(city || null, 'DK');
  w.stripe.admin.updateCustomer(id, patch);
};
export const inHubspot = (w: World, id: string, { name, ...rest }: Edit) => {
  const [firstname = '', ...last] = (name ?? '').split(' ');
  w.hubspot.admin.updateContact(contactOf(w, id).id, { ...rest, ...(name === undefined ? {} : { firstname, lastname: last.join(' ') }) });
};

// A new value of each, for an edit in Stripe and one in HubSpot.
export const S = { name: 'Ada Moss', phone: '555-0202', city: 'Skagen' };
export const H = { name: 'Eva Quill', phone: '555-0303', city: 'Ghent' };

/** From now on the next write to that side is carried out and its answer is lost, once. */
export const loseAnswer = (w: World, side: 'stripe' | 'hubspot') => {
  const real = w[side].handle;
  w[side].handle = async (req, o) => {
    const res = await real(req, o);
    if (req.method === 'GET' || /\/search$|\/batch\/read$/.test(req.url)) return res;
    w[side].handle = real;
    throw new TransportError('timeout');
  };
};
export const failed = async (db: TestDb) => (await db.admin`select 1 from jobs where last_error is not null and state = 'ready'`).length > 0;
