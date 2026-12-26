// The HTTP server for the public demo. Product code: it is handed a World per visitor and never
// imports the lab. Each visitor gets a throwaway tenant and a signed cookie that names it.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Sql } from 'postgres';
import { FAULT_TRUTH } from '../core/types.ts';
import type { Clock, FaultId, GateId, World } from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';

export interface ServerOptions {
  sql: Sql;
  clock: Clock;
  /** Must store the customer under `sandbox.id`, with `sandbox.expiresAt` in the same transaction. */
  createWorld: (opts: { sql: Sql; clock: Clock; seed: number; name: string; sandbox: { id: string; expiresAt: Date } }) => Promise<World>;
  sessionSecret: string;
  maxSandboxes?: number;
  sandboxTtlMs?: number;
  webDir?: string;
  /** Behind a gateway that overwrites X-Visitor-Address with the visitor's address: count the rate limit by that. */
  trustProxy?: boolean;
  /** Log requests and server errors as JSON lines on stdout. Off in tests. */
  logger?: boolean;
}

interface FeedEntry { id: number; at: string; kind: 'action' | 'fault' | 'effect' | 'recovery'; text: string }
interface Sandbox { world: World; expiresAt: number; feed: FeedEntry[]; feedSeq: number; live: boolean; expired: boolean }

const COOKIE = 'slipway_session';
const EXPIRED = 'This sandbox has expired. Start a new one.';
const WRITES_PER_WINDOW = 30;
const WINDOW_MS = 10_000;
const ROOT = path.resolve(import.meta.dirname, '../..');
const NOTES: Record<string, string> = {
  paused_auth: 'The provider refused the stored login. Reconnect to renew it.',
  paused_outage: 'The provider is answering with errors. Calls resume by themselves when a probe succeeds.',
  disconnected: 'Not connected.',
};

/** A name split into first and last and joined again loses its extra spaces, so names are compared without them. */
const words = (v: string) => v.trim().split(/\s+/).join(' ');

function refuse(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode, refusal: true });
}

export function buildServer(opts: ServerOptions) {
  const { sql, clock } = opts;
  const maxSandboxes = opts.maxSandboxes ?? 50;
  const ttlMs = opts.sandboxTtlMs ?? 3_600_000;
  const sandboxes = new Map<string, Sandbox>();
  const app = Fastify({ bodyLimit: 16 * 1024, logger: opts.logger ?? false });

  const sign = (id: string) => createHmac('sha256', opts.sessionSecret).update(id).digest('hex');

  // An expired sandbox is forgotten, and its customer deleted: the tenant row takes everything it owns with it
  // (the audit log has no link to it and stays). A delete that fails is tried again on the next beat.
  const toDelete = new Set<string>();
  const deleting = new Map<string, Promise<void>>();
  const deleteExpired = () => {
    for (const tenantId of toDelete) {
      if (deleting.has(tenantId)) continue;
      deleting.set(tenantId, withSystem(sql, (tx) => tx`delete from tenants where id = ${tenantId}`)
        .then(() => { toDelete.delete(tenantId); })
        .catch((err) => app.log.error(err, 'could not delete an expired demo customer; trying again'))
        .finally(() => { deleting.delete(tenantId); }));
    }
  };
  app.addHook('onClose', async () => { await Promise.all(deleting.values()); });

  const dropExpired = () => {
    const now = clock.now().getTime();
    for (const [id, s] of sandboxes) {
      if (s.expiresAt > now) continue;
      sandboxes.delete(id);
      s.expired = true;
      if (s.world) toDelete.add(s.world.tenantId);
    }
    deleteExpired();
  };

  // Which sandbox a request is using, so an answer made after that sandbox expired can be told apart.
  const using = new WeakMap<FastifyRequest, Sandbox>();

  /** The caller's own sandbox, from the signed cookie. There is no other way to reach a world. */
  const visitor = (req: FastifyRequest): Sandbox => {
    const raw = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
    const [id = '', mac = ''] = (raw?.slice(COOKIE.length + 1) ?? '').split('.');
    const want = Buffer.from(sign(id));
    const got = Buffer.from(mac);
    if (!id || got.length !== want.length || !timingSafeEqual(got, want)) refuse(401, 'Start a sandbox first.');
    dropExpired();
    const s = sandboxes.get(id) ?? refuse(401, EXPIRED);
    using.set(req, s);
    return s;
  };

  const say = (s: Sandbox, kind: FeedEntry['kind'], text: string) => {
    s.feed.unshift({ id: ++s.feedSeq, at: clock.now().toISOString(), kind, text });
    s.feed.length = Math.min(s.feed.length, 50);
  };

  // ponytail: sync is judged from the two simulators' own records against the default mapping's fields
  // (email, first and last name, amount). A custom mapping needs the links table's synced_hash instead.
  // The feed holds what this server did (actions, faults); the engine does not report effects or recoveries yet.
  // A customer with the email of another one shares that customer's contact, so it is in sync when the contact is there.
  const labState = (s: Sandbox) => {
    const stripe = s.world.stripe.admin.snapshot();
    const hub = s.world.hubspot.admin.snapshot();
    const contacts = hub.contacts.map((c) => ({
      id: c.id,
      stripeCustomerId: c.properties.stripe_customer_id ?? '',
      name: [c.properties.firstname, c.properties.lastname].filter(Boolean).join(' '),
      email: c.properties.email ?? '',
    }));
    const deals = hub.deals.map((d) => ({
      id: d.id,
      stripePaymentId: d.properties.stripe_payment_intent_id ?? '',
      amount: Math.round(Number(d.properties.amount ?? 0) * 100),
      contactId: hub.associations.find((a) => a.dealId === d.id)?.contactId ?? null,
    }));
    const alive = new Set(stripe.customers.filter((c) => !c.deleted).map((c) => c.id));
    return {
      stripe: {
        customers: stripe.customers.filter((c) => !c.deleted).map((c) => {
          const name = c.name ?? '';
          const email = c.email ?? '';
          const sameEmail = (h: { email: string }) => h.email.toLowerCase() === email.toLowerCase();
          const own = contacts.find((h) => h.stripeCustomerId === c.id);
          const shared = own || !email ? undefined : contacts.find((h) => sameEmail(h) && alive.has(h.stripeCustomerId));
          const match = shared || (own && words(own.name) === words(name) && sameEmail(own));
          return { id: c.id, name, email, sync: match ? 'in_sync' : 'pending', sharedContactId: shared?.id ?? null };
        }),
        // A refund shows on the charge. The deal carries what is left, so that is what the two sides are compared on.
        payments: stripe.paymentIntents.map((p) => {
          const amount = p.amount - (stripe.charges.find((c) => c.id === p.latest_charge)?.amount_refunded ?? 0);
          const sync = deals.some((d) => d.stripePaymentId === p.id && d.amount === amount) ? 'in_sync' : 'pending';
          return { id: p.id, customerId: p.customer ?? '', amount, currency: p.currency, sync };
        }),
      },
      hubspot: { contacts, deals },
      live: s.live,
      activeFaults: [...new Set(s.world.faults.truth().filter((t) => t.endedAt === null).map((t) => t.faultId))],
      feed: s.feed,
    };
  };

  const faultId = (req: FastifyRequest): FaultId => {
    const { faultId: id } = req.params as { faultId: string };
    return Object.hasOwn(FAULT_TRUTH, id) ? (id as FaultId) : refuse(404, 'No such fault.');
  };

  const text = (value: unknown, what: string): string =>
    typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : refuse(400, `${what} is needed, as text of at most 200 characters.`);

  // ---------- limits and errors ----------

  // ponytail: one fixed window for all addresses, held in memory. Behind several server processes each
  // keeps its own count; move it to Postgres if the demo is ever scaled out.
  let windowStart = 0;
  const writes = new Map<string, number>();
  app.addHook('onRequest', async (req) => {
    if (req.method === 'GET' || !req.url.startsWith('/api/')) return;
    const now = clock.now().getTime();
    if (now - windowStart >= WINDOW_MS) { writes.clear(); windowStart = now; }
    const visitorAddress = (opts.trustProxy && String(req.headers['x-visitor-address'] ?? '')) || req.ip;
    const count = (writes.get(visitorAddress) ?? 0) + 1;
    writes.set(visitorAddress, count);
    if (count > WRITES_PER_WINDOW) refuse(429, 'Too many changes in a short time. Wait a few seconds and try again.');
  });

  // Our own refusals and Fastify's 4xx answers go out as written. Anything else is a fault of ours: logged, not shown.
  // A request that was under way when its sandbox expired fails because its customer is gone: that is an expiry, not a fault.
  app.setErrorHandler((err: { statusCode?: number; refusal?: boolean; message: string }, req, reply) => {
    if (using.get(req)?.expired) return reply.status(401).send({ error: EXPIRED });
    const status = err.statusCode && (err.refusal || (err.statusCode >= 400 && err.statusCode < 500)) ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    return reply.status(status).send({ error: status === 500 ? 'Something went wrong on the server.' : err.message });
  });

  // The same goes for one that did not fail: with the rows gone, a read finds an empty customer, which is not true.
  app.addHook('onSend', async (req, reply, payload) => {
    if (!using.get(req)?.expired) return payload;
    reply.code(401).type('application/json; charset=utf-8');
    return JSON.stringify({ error: EXPIRED });
  });

  // ---------- sandbox ----------

  app.post('/api/sandbox', async (req, reply) => {
    dropExpired();
    if (sandboxes.size >= maxSandboxes) refuse(503, 'Every demo sandbox is in use. Try again in a few minutes.');
    const id = randomUUID();
    const expiresAt = clock.now().getTime() + ttlMs;
    // Reserve the place before the slow part, so a burst of visitors cannot pass the cap together.
    const s: Sandbox = { world: undefined as never, expiresAt, feed: [], feedSeq: 0, live: false, expired: false };
    sandboxes.set(id, s);
    try {
      s.world = await opts.createWorld({
        sql, clock, seed: Math.floor(Math.random() * 2 ** 31), name: `Demo sandbox ${id.slice(0, 8)} (invented data, simulated accounts)`,
        sandbox: { id, expiresAt: new Date(expiresAt) },
      });
    } catch (err) {
      sandboxes.delete(id);
      toDelete.add(id); // it may have failed after its customer was stored
      deleteExpired();
      throw err;
    }
    const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(req.hostname.replace(/:\d+$/, ''));
    reply.header('set-cookie', `${COOKIE}=${id}.${sign(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttlMs / 1000)}${local ? '' : '; Secure'}`);
    return { expiresAt: new Date(expiresAt).toISOString() };
  });

  // ---------- connections ----------

  const connections = async (s: Sandbox) => {
    const { tenantId } = s.world;
    return withTenant(sql, tenantId, async (tx) => {
      const rows = await tx`select provider, status, api_base_url from connections order by provider desc`;
      const [event] = await tx`select event_type, received_at from inbox_events where disposition <> 'rejected' order by received_at desc limit 1`;
      const [call] = await tx`select route, at from attempts where provider = 'hubspot' order by at desc limit 1`;
      return rows.map((r) => {
        const last = r.provider === 'stripe'
          ? event && { text: `${event.event_type} received`, at: event.received_at as Date }
          : call && { text: `${call.route} called`, at: call.at as Date };
        return {
          provider: r.provider,
          status: r.status,
          account: `Simulated ${r.provider === 'stripe' ? 'Stripe' : 'HubSpot'} account (${r.api_base_url})`,
          lastEvent: last?.text ?? null,
          lastEventAt: last?.at.toISOString() ?? null,
          note: NOTES[r.status] ?? null,
        };
      });
    });
  };

  app.get('/api/connections', async (req) => connections(visitor(req)));

  app.post('/api/connections/:provider/reconnect', async (req) => {
    const s = visitor(req);
    const { provider } = req.params as { provider: string };
    if (provider !== 'stripe' && provider !== 'hubspot') refuse(404, 'No such provider.');
    await s.world.cure(provider === 'stripe' ? 'bad_signature' : 'auth_expired');
    say(s, 'action', provider === 'stripe' ? 'Stripe reconnected with a new signing secret.' : 'HubSpot reconnected with a new token.');
    return (await connections(s)).find((c) => c.provider === provider) ?? refuse(404, 'This sandbox has no such connection.');
  });

  // ---------- go-live ----------

  app.get('/api/golive', async (req) => {
    const { world } = visitor(req);
    return world.golive.gates(world.tenantId);
  });

  app.post('/api/golive/:gate/check', async (req) => {
    const s = visitor(req);
    const { gate } = req.params as { gate: string };
    const { signedOffBy } = (req.body ?? {}) as { signedOffBy?: unknown };
    // The gate's name is checked by the checklist itself, which answers 404 to one it does not know.
    const gates = await s.world.golive.check(
      s.world.tenantId, gate as GateId, gate === 'sign_off' ? text(signedOffBy, 'The name of the person signing') : undefined);
    if (!s.live && gates.at(-1)?.status === 'passed') {
      s.live = true;
      say(s, 'recovery', 'Go-live passed. Changes that arrived before it are being synced now.');
    }
    return gates;
  });

  app.get('/api/golive/documents/:name', async (req, reply) => {
    const { world } = visitor(req);
    const { name } = req.params as { name: string };
    if (name !== 'mapping' && name !== 'test-report' && name !== 'runbook') refuse(404, 'No such document.');
    // The page shows names typed by others. They are escaped, and this stops a script even if one got through.
    reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").type('text/html; charset=utf-8');
    return world.golive.document(world.tenantId, name);
  });

  // ---------- the lab: simulated Stripe and the faults ----------

  app.get('/api/lab', async (req) => labState(visitor(req)));

  app.post('/api/lab/customers', async (req) => {
    const s = visitor(req);
    const body = (req.body ?? {}) as { name?: unknown; email?: unknown };
    const c = s.world.stripe.admin.createCustomer({ name: text(body.name, 'A name'), email: text(body.email, 'An email address') });
    // Saved in two steps, as a sign-up form does. "Events out of order" needs two events about one record to have
    // something to reorder. The tag is not mapped, so HubSpot is the same either way.
    s.world.stripe.admin.updateCustomer(c.id, { metadata: { signup: 'demo' } });
    say(s, 'action', `Stripe: customer ${c.id} added.`);
    return labState(s);
  });

  app.patch('/api/lab/customers/:id', async (req) => {
    const s = visitor(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { name?: unknown; email?: unknown };
    if (!s.world.stripe.admin.snapshot().customers.some((c) => c.id === id && !c.deleted)) refuse(404, 'No such customer.');
    const patch: { name?: string; email?: string } = {};
    if (body.name !== undefined) patch.name = text(body.name, 'A name');
    if (body.email !== undefined) patch.email = text(body.email, 'An email address');
    s.world.stripe.admin.updateCustomer(id, patch);
    say(s, 'action', `Stripe: customer ${id} edited.`);
    return labState(s);
  });

  app.post('/api/lab/payments', async (req) => {
    const s = visitor(req);
    const { customerId, amount } = (req.body ?? {}) as { customerId?: unknown; amount?: unknown };
    if (!s.world.stripe.admin.snapshot().customers.some((c) => c.id === customerId && !c.deleted)) refuse(404, 'No such customer.');
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0 || amount > 100_000_000) refuse(400, 'The amount must be a whole number of cents above zero.');
    // The description becomes the deal's name in HubSpot. The numbers go on from the company's history.
    const description = `Order ${1040 + s.world.stripe.admin.snapshot().paymentIntents.length}`;
    const p = s.world.stripe.admin.createSucceededPayment({ customer: customerId as string, amount, currency: 'eur', description });
    say(s, 'action', `Stripe: payment ${p.id} taken for ${customerId as string}.`);
    return labState(s);
  });

  app.post('/api/lab/payments/:id/refund', async (req) => {
    const s = visitor(req);
    const { id } = req.params as { id: string };
    if (!s.world.stripe.admin.snapshot().paymentIntents.some((p) => p.id === id)) refuse(404, 'No such payment.');
    s.world.stripe.admin.refund(id);
    say(s, 'action', `Stripe: payment ${id} refunded in full.`);
    return labState(s);
  });

  app.post('/api/lab/faults/:faultId', async (req) => {
    const s = visitor(req);
    const id = faultId(req);
    s.world.faults.inject(id);
    say(s, 'fault', `Fault switched on: ${id}.`);
    return labState(s);
  });

  app.delete('/api/lab/faults/:faultId', async (req) => {
    const s = visitor(req);
    const id = faultId(req);
    await s.world.cure(id);
    say(s, 'action', `Fault switched off: ${id}.`);
    return labState(s);
  });

  // ---------- incidents ----------

  const incidents = async (s: Sandbox) => {
    const rows = await withTenant(sql, s.world.tenantId, (tx) => tx`select * from incidents order by detected_at desc`);
    return rows.map((r) => ({
      id: r.id, cause: r.cause, side: r.side, provider: r.provider, state: r.state,
      detectedAt: (r.detected_at as Date).toISOString(), resolvedAt: (r.resolved_at as Date | null)?.toISOString() ?? null,
      summary: r.summary, fix: r.fix, affected: r.affected as string[], actions: r.actions as string[],
    }));
  };

  app.get('/api/incidents', async (req) => incidents(visitor(req)));

  app.post('/api/incidents/:id/replay', async (req) => {
    const s = visitor(req);
    const { id } = req.params as { id: string };
    const incident = (await incidents(s)).find((i) => i.id === id) ?? refuse(404, 'No such incident.');
    const count = await s.world.engine.replay(s.world.tenantId, incident.id as string);
    if (!count) refuse(409, 'This incident touched no records, so there is nothing to replay.');
    say(s, 'action', `Incident replayed: ${count} record${count === 1 ? '' : 's'} queued again.`);
    return (await incidents(s)).find((i) => i.id === id);
  });

  // ---------- score history ----------

  app.get('/api/score/runs', async (req) => {
    visitor(req);
    const dir = path.join(ROOT, 'score/history');
    if (!existsSync(dir)) return [];
    const runs: { startedAt?: string }[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      try { runs.push(JSON.parse(readFileSync(path.join(dir, f), 'utf8'))); } catch { /* a half-written file is skipped */ }
    }
    return runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  });

  // ---------- the built web app ----------

  const webDir = opts.webDir ?? path.join(ROOT, 'web/dist');
  if (existsSync(webDir)) {
    app.register(fastifyStatic, { root: path.resolve(webDir) });
    app.setNotFoundHandler((req, reply) =>
      req.method === 'GET' && !req.url.startsWith('/api/') ? reply.sendFile('index.html') : reply.status(404).send({ error: 'Not found.' }));
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'Not found.' }));
  }

  /** The live worlds, for the background loop. A sandbox still being created is left out. */
  const worlds = (): World[] => {
    dropExpired();
    return [...sandboxes.values()].filter((s) => s.world).map((s) => s.world);
  };
  return Object.assign(app, { worlds });
}
