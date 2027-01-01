// The HTTP server for the public demo. Product code: it is handed a World per visitor and never
// imports the lab. Each visitor gets a throwaway tenant and a signed cookie that names it.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Sql } from 'postgres';
import { CAUSE_TITLES, FAULTS, TransportError } from '../core/types.ts';
import type { Cause, Clock, FaultId, GateId, HttpRequest, HttpResponse, Provider, World } from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';
import { connectionStates } from '../golive/connections.ts';
import { describeRecords, HISTORY } from '../golive/records.ts';
import { ENDED_REFUSED } from '../sync/engine.ts';
import type { Replay } from '../sync/engine.ts';

/** The largest payment a visitor can take, in cents. */
const MAX_PAYMENT = 100_000_000;
/** Where Stripe sends the lasting customer's webhooks. */
export const STRIPE_WEBHOOK_PATH = '/webhooks/stripe';
/** A customer with all the metadata Stripe allows fits. What does not is refused, and the sweep fetches it. */
const MAX_WEBHOOK = 256 * 1024;

export interface ServerOptions {
  sql: Sql;
  clock: Clock;
  /** Must store the customer under `sandbox.id`, with `sandbox.expiresAt` in the same transaction. */
  createWorld: (opts: { sql: Sql; clock: Clock; seed: number; name: string; sandbox: { id: string; expiresAt: Date } }) => Promise<World>;
  sessionSecret: string;
  maxSandboxes?: number;
  sandboxTtlMs?: number;
  webDir?: string;
  /** Behind a gateway: the header it overwrites with the visitor's address on every request. The rate limit counts by that. */
  visitorHeader?: string;
  /** What to do with the lasting customer's webhooks (src/demo/lasting.ts). Absent: there is no such address. */
  receiveStripe?: (req: HttpRequest) => Promise<HttpResponse>;
  /** Log requests and server errors as JSON lines on stdout. Off in tests. */
  logger?: boolean;
}

interface FeedEntry { id: number; at: string; kind: 'action' | 'fault' | 'effect' | 'recovery'; text: string; incidentId: string | null }
interface Sandbox {
  /** When the visitor last asked for anything, and last asked for a change, in ms. The demo loop goes by these. */
  seenAt: number; changedAt: number;
  /** The loop, or a change, did something since `lab` was made. Absent: no loop says so, and every look is a fresh one. */
  news?: boolean;
  /** The last answer to GET /api/lab. The page asks twice a second and seldom is there anything new. */
  lab?: Promise<object>;
  world: World; expiresAt: number; feed: FeedEntry[]; feedSeq: number; live: boolean; expired: boolean;
  /** What Activity has already said, so no line comes twice. */
  said: Set<string>;
  /** Records changed on the page and not in HubSpot yet, with the time of the last change. */
  waiting: Map<string, number>;
  /** Records added, edited or paid on the page, the last one first. The page shows them on top, in this order. */
  changed: string[];
  /** When a fault that raises no incident was last switched on. */
  since: Map<FaultId, number>;
  /** The last time each account was reconnected, and whether it was still down then. */
  reconnected: Map<Provider, { reconnectedAt: string; stillDown: boolean }>;
}

const COOKIE = 'slipway_session';
const EXPIRED = 'This sandbox has expired. Start a new one.';
const DOCUMENT = '/api/golive/documents/:name';
/** The page shows names typed by others. They are escaped, and this stops a script even if one got through. */
const NO_SCRIPT = "default-src 'none'; style-src 'unsafe-inline'";
/** A document opens in a tab of its own, so there the visitor reads the refusal itself. */
const ENDED_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>This demo has ended - Slipway</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#111;background:#fff}</style>
<h1>This demo has ended</h1>
<p>The document was written from the records of a demo that is over, and they were deleted with it. A demo lasts an hour, or
until Slipway is updated. In a new one you can go live again and open the document from there.</p>
<p><a href="/#/go-live">Back to the demo</a></p></html>`;
const WRITES_PER_WINDOW = 30;
const WINDOW_MS = 10_000;
const ROOT = path.resolve(import.meta.dirname, '../..');
/** The causes that only the demo itself can end: the fault sits in the simulated HubSpot, which has no screen here. */
const ONLY_SWITCHED_OFF: Partial<Record<Cause, FaultId>> = { SCHEMA_DRIFT: 'schema_drift', PROVIDER_OUTAGE: 'provider_down', RATE_LIMITED: 'rate_limit' };

/** The two faults that raise no incident: what Activity says when the inbox has seen one. */
const NOTED = {
  duplicate_webhook: `${CAUSE_TITLES.DUPLICATE_DELIVERY}. Stripe sent the same event more than once. Each repeat was recognised by its event id and dropped, so nothing is needed.`,
  out_of_order: `${CAUSE_TITLES.OUT_OF_ORDER}. An event came after a newer one for the same record. Slipway reads the record itself from Stripe, so the late event changed nothing and nothing is needed.`,
};
/** How each kind of incident ends. `them` is the provider it was about. A change may still wait for something else, such as the other one. */
const RECOVERED: Record<Exclude<Cause, 'DUPLICATE_DELIVERY' | 'OUT_OF_ORDER'>, (them: string) => string> = {
  MISSED_WEBHOOK: (them) => `The missing events were found in ${them}'s own log and handled.`,
  SIGNATURE_MISMATCH: (them) => `The rejected events were found in ${them}'s own log and no change is waiting for ${them}.`,
  AUTH_EXPIRED: (them) => `${them} accepts our login again and no change is waiting for that.`,
  RATE_LIMITED: (them) => `${them} takes our calls again and no change is waiting for that.`,
  PROVIDER_OUTAGE: (them) => `${them} answers again and no change is waiting for that.`,
  AMBIGUOUS_TIMEOUT: (them) => `${them} answers again. Writes are keyed on the Stripe id, so making the call again leaves no second record.`,
  SCHEMA_DRIFT: (them) => `${them} takes every field we send again and no change is waiting.`,
  WORKER_CRASH: () => 'The job went back to the queue and another worker ran it, unless that was its last try.',
  EMAIL_CONFLICT: () => 'The email clash is settled.',
  GAVE_UP: () => 'The record went through after all.',
};

/** A name split into first and last and joined again loses its extra spaces, so names are compared without them. */
const words = (v: string) => v.trim().split(/\s+/).join(' ');

function refuse(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode, refusal: true });
}

export function buildServer(opts: ServerOptions) {
  const { sql, clock } = opts;
  const maxSandboxes = opts.maxSandboxes ?? 30;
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
      deleting.set(tenantId, Promise.resolve().then(() => withSystem(sql, (tx) => tx`delete from tenants where id = ${tenantId}`))
        .then(() => { toDelete.delete(tenantId); })
        .catch((err) => app.log.error(err, 'could not delete an expired demo customer; trying again'))
        .finally(() => { deleting.delete(tenantId); }));
    }
  };
  // A server that stops takes its visitors' customers with it: no other server knows their cookies.
  app.addHook('onClose', async () => {
    for (const s of sandboxes.values()) s.expiresAt = 0;
    dropExpired();
    await Promise.all(deleting.values());
  });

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
    s.seenAt = clock.now().getTime();
    if (req.method !== 'GET') s.changedAt = s.seenAt;
    return s;
  };

  /** `at` is when it happened, which may be before the newest line: nobody asks while the visitor is on another page. */
  const say = (s: Sandbox, kind: FeedEntry['kind'], text: string, incidentId: string | null = null, at = clock.now()) => {
    s.feed.push({ id: ++s.feedSeq, at: at.toISOString(), kind, text, incidentId });
    s.feed.sort((a, b) => b.at.localeCompare(a.at) || b.id - a.id);
    s.feed.length = Math.min(s.feed.length, 50);
  };

  // ponytail: sync is judged from the two simulators' own records against the default mapping's fields
  // (email, first and last name, amount). A custom mapping needs the links table's synced_hash instead.
  // A customer with the email of another one shares that customer's contact, so it is in sync when the contact is there.
  const records = (s: Sandbox) => {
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
    const alive = new Map(stripe.customers.filter((c) => !c.deleted).map((c) => [c.id, c.name ?? c.id]));
    return {
      stripe: {
        customers: stripe.customers.filter((c) => !c.deleted).map((c) => {
          const name = c.name ?? '';
          const email = c.email ?? '';
          const sameEmail = (h: { email: string }) => h.email.toLowerCase() === email.toLowerCase();
          const own = contacts.find((h) => h.stripeCustomerId === c.id);
          const shared = own || !email ? undefined : contacts.find((h) => sameEmail(h) && alive.has(h.stripeCustomerId));
          const match = shared || (own && words(own.name) === words(name) && sameEmail(own));
          const note = shared && words(shared.name) !== words(name)
            ? `${alive.get(shared.stripeCustomerId)}'s details stand: the name ${name} was not copied.` : null;
          return { id: c.id, name, email, sync: match ? 'in_sync' : 'pending', sharedContactId: shared?.id ?? null, note };
        }),
        // A refund shows on the charge. The deal carries what is left, so that is what the two sides are compared on.
        payments: stripe.paymentIntents.map((p) => {
          const amount = p.amount - (stripe.charges.find((c) => c.id === p.latest_charge)?.amount_refunded ?? 0);
          const sync = deals.some((d) => d.stripePaymentId === p.id && d.amount === amount) ? 'in_sync' : 'pending';
          return { id: p.id, customerId: p.customer ?? '', amount, currency: p.currency, sync };
        }),
      },
      hubspot: { contacts, deals },
    };
  };

  /** A record in words, each with its code beside it: "Ada Example (cus_1)", "49.00 EUR (pi_1) from Ada Example (cus_1)". */
  const named = ({ customers, payments }: ReturnType<typeof records>['stripe'], id: string): string => {
    const p = payments.find((x) => x.id === id);
    if (p) return `${(p.amount / 100).toFixed(2)} ${p.currency.toUpperCase()} (${id}) from ${named({ customers, payments: [] }, p.customerId)}`;
    const name = customers.find((c) => c.id === id)?.name;
    return name ? `${name} (${id})` : id;
  };

  /** The visitor changed a record: it goes to the top of the page, and Activity says so and waits for it to arrive. */
  const change = (s: Sandbox, id: string, line: (record: string) => string) => {
    s.waiting.set(id, clock.now().getTime());
    s.changed = [id, ...s.changed.filter((x) => x !== id)];
    say(s, 'action', line(named(records(s).stripe, id)));
  };

  const activeFaults = (s: Sandbox) =>
    [...new Set(s.world.faults.truth().filter((t) => t.endedAt === null).map((t) => t.faultId))];

  /**
   * Tells Activity what Slipway did since the last look, from Slipway's own tables. Everything after the read is done
   * without waiting, so two requests at the same moment cannot both say a line.
   */
  // ponytail: three small reads for every poll of the page. Let the engine report as it goes if many visitors watch at once.
  const catchUp = async (s: Sandbox) => {
    const seen = await withTenant(sql, s.world.tenantId, async (tx) => ({
      incidents: await tx`select id, cause, provider, summary, detected_at, resolved_at, actions, replays from incidents order by detected_at`,
      inbox: await tx`
        select out_of_order, received_at, last_duplicate_at from inbox_events
        where out_of_order or last_duplicate_at is not null order by received_at`,
      links: await tx`select stripe_id, hubspot_id, synced_at from links where stripe_id = any(${[...s.waiting.keys()]}::text[])`,
    }));
    const once = (key: string, ...line: [kind: FeedEntry['kind'], text: string, incidentId: string | null, at: Date]) => {
      if (s.said.has(key)) return;
      s.said.add(key);
      say(s, ...line);
    };

    for (const i of seen.incidents) {
      const cause = i.cause as keyof typeof RECOVERED;
      once(`noticed ${i.id}`, 'effect', `Slipway noticed: ${CAUSE_TITLES[cause]}. ${i.summary}`, i.id, i.detected_at);
      for (const { action, ended } of i.replays as Replay[]) {
        if (ended) once(`replay ${i.id} ${action}`, ended.ok ? 'recovery' : 'effect', `Replay ended: ${CAUSE_TITLES[cause]}. ${ended.how}`, i.id, new Date(ended.at));
      }
      if (!i.resolved_at) continue;
      const them = (i.provider as Provider | null) === 'stripe' ? 'Stripe' : 'HubSpot';
      const how = i.actions.includes(ENDED_REFUSED) ? `${them} answers again, but refuses our login.` : RECOVERED[cause](them);
      once(`resolved ${i.id}`, 'recovery', `Resolved: ${CAUSE_TITLES[cause]}. ${how}`, i.id, i.resolved_at);
    }
    // These two raise no incident that takes the later ones in, so each is said once for every time it is switched on.
    for (const fault of ['duplicate_webhook', 'out_of_order'] as const) {
      const since = s.since.get(fault) ?? 0;
      const at = seen.inbox.map((e) => (fault === 'duplicate_webhook' ? e.last_duplicate_at : e.out_of_order ? e.received_at : null) as Date | null)
        .find((t) => t && t.getTime() >= since);
      if (at) once(`${fault} ${since}`, 'effect', `Slipway noticed: ${NOTED[fault]}`, null, at);
    }

    if (!seen.links.length) return;
    // Slipway has worked on the record since the change, and HubSpot now holds what Stripe has.
    const { stripe, hubspot } = records(s);
    for (const l of seen.links) {
      const id = l.stripe_id as string;
      const at = l.synced_at as Date;
      if (at.getTime() < (s.waiting.get(id) ?? Infinity)) continue;
      const customer = stripe.customers.find((c) => c.id === id);
      if ((customer ?? stripe.payments.find((p) => p.id === id))?.sync !== 'in_sync') continue;
      s.waiting.delete(id);
      const contact = `contact ${hubspot.contacts.find((c) => c.id === l.hubspot_id)?.name} (${l.hubspot_id})`;
      const deal = `deal ${s.world.hubspot.admin.snapshot().deals.find((d) => d.id === l.hubspot_id)?.properties.dealname} (${l.hubspot_id})`;
      say(s, 'effect', customer?.sharedContactId
        ? `HubSpot: Stripe customer ${named(stripe, id)} shares ${contact}, which has the same email.${customer.note ? ` ${customer.note}` : ''}`
        : `HubSpot: ${customer ? contact : deal} is up to date with Stripe ${customer ? `customer ${id}` : `payment of ${named(stripe, id)}`}.`, null, at);
    }
  };

  const labState = async (s: Sandbox) => {
    await catchUp(s);
    return { ...records(s), live: s.live, activeFaults: activeFaults(s), changed: s.changed, feed: s.feed };
  };
  /** The same for a page that only looks: the answer it got last time, unless there is news. */
  const lookAtLab = (s: Sandbox) => {
    if (s.lab && s.news === false) return s.lab;
    if (s.news) s.news = false; // before the read: what happens during it is news again
    s.lab = labState(s);
    s.lab.catch(() => { s.lab = undefined; });
    return s.lab;
  };

  const faultId = (req: FastifyRequest): FaultId => {
    const { faultId: id } = req.params as { faultId: string };
    return Object.hasOwn(FAULTS, id) ? (id as FaultId) : refuse(404, 'No such fault.');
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
    // Anything but one plain address was not written by the gateway alone, so it does not say who this is.
    const given = opts.visitorHeader ? String(req.headers[opts.visitorHeader.toLowerCase()]) : '';
    const visitorAddress = isIP(given) ? given : req.ip;
    const count = (writes.get(visitorAddress) ?? 0) + 1;
    writes.set(visitorAddress, count);
    if (count > WRITES_PER_WINDOW) refuse(429, 'Too many changes in a short time. Wait a few seconds and try again.');
  });

  /** The answer to a visitor without a demo: in words for the page, or as a page of its own where a document was asked for. */
  const refusal = (req: FastifyRequest, reply: FastifyReply, error: string): string => {
    const page = req.routeOptions.url === DOCUMENT;
    reply.code(401).type(page ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8');
    if (page) reply.header('content-security-policy', NO_SCRIPT);
    return page ? ENDED_PAGE : JSON.stringify({ error });
  };

  // Our own refusals and Fastify's 4xx answers go out as written. Anything else is a fault of ours: logged, not shown.
  // A request that was under way when its sandbox expired fails because its customer is gone: that is an expiry, not a fault.
  app.setErrorHandler((err: { statusCode?: number; refusal?: boolean; message: string }, req, reply) => {
    if (using.get(req)?.expired) return reply.send(refusal(req, reply, EXPIRED));
    const status = err.statusCode && (err.refusal || (err.statusCode >= 400 && err.statusCode < 500)) ? err.statusCode : 500;
    if (status === 401) return reply.send(refusal(req, reply, err.message));
    if (status === 500) req.log.error(err);
    return reply.status(status).send({ error: status === 500 ? 'Something went wrong on the server.' : err.message });
  });

  // The same goes for one that did not fail: with the rows gone, a read finds an empty customer, which is not true.
  app.addHook('onSend', async (req, reply, payload) => {
    const s = using.get(req);
    if (s?.news === false && req.method !== 'GET') s.news = true;
    return s?.expired ? refusal(req, reply, EXPIRED) : payload;
  });

  // ---------- sandbox ----------

  app.post('/api/sandbox', async (req, reply) => {
    dropExpired();
    if (sandboxes.size >= maxSandboxes) refuse(503, 'Every demo sandbox is in use. Try again in a few minutes.');
    const id = randomUUID();
    const expiresAt = clock.now().getTime() + ttlMs;
    // Reserve the place before the slow part, so a burst of visitors cannot pass the cap together.
    const s: Sandbox = {
      seenAt: clock.now().getTime(), changedAt: 0,
      world: undefined as never, expiresAt, feed: [], feedSeq: 0, live: false, expired: false,
      said: new Set(), waiting: new Map(), changed: [], since: new Map(), reconnected: new Map(),
    };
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
      const rows = await connectionStates(tx);
      const [event] = await tx`select event_type, received_at from inbox_events
        where disposition <> 'rejected' and reason is distinct from ${HISTORY} order by received_at desc limit 1`;
      return rows.map((r) => {
        const last = r.provider === 'stripe'
          ? event && { text: `${event.event_type} received`, at: event.received_at as Date }
          : r.at && { text: `${r.route} called`, at: r.at };
        return {
          provider: r.provider,
          status: r.status,
          account: `Simulated ${r.provider === 'stripe' ? 'Stripe' : 'HubSpot'} account (${r.url})`,
          lastEvent: last?.text ?? null,
          lastEventAt: last?.at.toISOString() ?? null,
          label: r.label, tone: r.tone, note: r.note, incidents: r.incidents,
          ...(s.reconnected.get(r.provider) ?? { reconnectedAt: null, stillDown: false }),
        };
      });
    });
  };

  app.get('/api/connections', async (req) => connections(visitor(req)));

  app.post('/api/connections/:provider/reconnect', async (req) => {
    const s = visitor(req);
    const { provider } = req.params as { provider: string };
    if (provider !== 'stripe' && provider !== 'hubspot') refuse(404, 'No such provider.');
    const card = async () => (await connections(s)).find((c) => c.provider === provider) ?? refuse(404, 'This sandbox has no such connection.');
    // The account is asked, because the connection's status cannot say it before a job or a sweep has failed. HubSpot is
    // asked with its new login. Stripe's key stays the same, so it is asked first: with a refused one nothing can be renewed.
    if (provider === 'hubspot') await s.world.cure('auth_expired');
    const trouble = await s.world.golive.ask(s.world.tenantId, provider);
    if (provider === 'stripe') {
      if (trouble === 'refused' || (trouble && (await card()).status === 'paused_auth')) {
        s.reconnected.delete(provider);
        refuse(409, 'Stripe refuses our key, so it was not reconnected. Slipway needs a new key from Stripe: Reconnect Stripe renews only the signing secret.');
      }
      await s.world.cure('bad_signature');
    }
    s.reconnected.set(provider, { reconnectedAt: clock.now().toISOString(), stillDown: trouble === 'no_answer' });
    say(s, 'action', provider === 'stripe' ? 'Stripe reconnected with a new signing secret.' : 'HubSpot reconnected with a new token.');
    return card();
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

  app.get(DOCUMENT, async (req, reply) => {
    const { world } = visitor(req);
    const { name } = req.params as { name: string };
    if (name !== 'mapping' && name !== 'test-report' && name !== 'runbook') refuse(404, 'No such document.');
    reply.header('content-security-policy', NO_SCRIPT).type('text/html; charset=utf-8');
    return world.golive.document(world.tenantId, name);
  });

  // ---------- the lab: simulated Stripe and the faults ----------

  app.get('/api/lab', async (req) => lookAtLab(visitor(req)));

  app.post('/api/lab/customers', async (req) => {
    const s = visitor(req);
    const body = (req.body ?? {}) as { name?: unknown; email?: unknown };
    const c = s.world.stripe.admin.createCustomer({ name: text(body.name, 'A name'), email: text(body.email, 'An email address') });
    // Saved in two steps, as a sign-up form does. "Events out of order" needs two events about one record to have
    // something to reorder. The tag is not mapped, so HubSpot is the same either way.
    s.world.stripe.admin.updateCustomer(c.id, { metadata: { signup: 'demo' } });
    change(s, c.id, (customer) => `Stripe: customer ${customer} added.`);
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
    await catchUp(s); // an earlier change that has arrived gets its line before this one takes its place
    s.world.stripe.admin.updateCustomer(id, patch);
    // Saved in two steps too. Stripe stamps its events in whole seconds, so two updates can only be told apart, and seen
    // to be out of order, when the second is a second later.
    void clock.sleep(1_100).then(() => s.world.stripe.admin.updateCustomer(id, { metadata: { edited: 'demo' } }))
      .catch((err) => app.log.error(err, 'the second step of an edit failed'));
    change(s, id, (customer) => `Stripe: customer ${customer} edited.`);
    return labState(s);
  });

  app.post('/api/lab/payments', async (req) => {
    const s = visitor(req);
    const { customerId, amount } = (req.body ?? {}) as { customerId?: unknown; amount?: unknown };
    if (!s.world.stripe.admin.snapshot().customers.some((c) => c.id === customerId && !c.deleted)) refuse(404, 'No such customer.');
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) refuse(400, 'The amount must be a whole number of cents above zero.');
    if (amount > MAX_PAYMENT) refuse(400, `A payment can be at most ${(MAX_PAYMENT / 100).toFixed(2)} EUR.`);
    // The description becomes the deal's name in HubSpot. The numbers go on from the company's history.
    const description = `Order ${1040 + s.world.stripe.admin.snapshot().paymentIntents.length}`;
    const p = s.world.stripe.admin.createSucceededPayment({ customer: customerId as string, amount, currency: 'eur', description });
    change(s, p.id, (payment) => `Stripe: payment of ${payment} taken.`);
    return labState(s);
  });

  app.post('/api/lab/payments/:id/refund', async (req) => {
    const s = visitor(req);
    const { id } = req.params as { id: string };
    const { paymentIntents, charges } = s.world.stripe.admin.snapshot();
    if (!paymentIntents.some((p) => p.id === id)) refuse(404, 'No such payment.');
    if (charges.some((c) => c.payment_intent === id && c.refunded)) refuse(409, 'This payment has already been refunded in full, so there is nothing left to refund.');
    s.world.stripe.admin.refund(id);
    say(s, 'action', `Stripe: payment ${id} refunded in full.`);
    return labState(s);
  });

  app.post('/api/lab/faults/:faultId', async (req) => {
    const s = visitor(req);
    const id = faultId(req);
    await catchUp(s);
    // Two tabs can both press the button. The second press changes nothing, so it is not said.
    if (!activeFaults(s).includes(id)) {
      s.world.faults.inject(id);
      s.since.set(id, clock.now().getTime());
      say(s, 'fault', [`Fault switched on: ${FAULTS[id].title}.`, FAULTS[id].slow].filter(Boolean).join(' '));
    }
    return labState(s);
  });

  app.delete('/api/lab/faults/:faultId', async (req) => {
    const s = visitor(req);
    const id = faultId(req);
    const wasOn = activeFaults(s).includes(id);
    await s.world.cure(id);
    // That gave HubSpot's login a new token too. It is asked with it, or the card would go on telling of the old one.
    if (id === 'auth_expired') await s.world.golive.ask(s.world.tenantId, 'hubspot');
    if (wasOn) say(s, 'action', `Fault switched off: ${FAULTS[id].title}.`);
    return labState(s);
  });

  // ---------- incidents ----------

  const incidents = async (s: Sandbox) => {
    const { rows, about } = await withTenant(sql, s.world.tenantId, async (tx) => {
      const rows = await tx`select * from incidents order by detected_at desc`;
      return { rows, about: await describeRecords(tx, [...new Set(rows.flatMap((r) => r.affected as string[]))]) };
    });
    /** The fault that keeps an open incident going until the visitor switches it off. */
    const demoFault = (r: (typeof rows)[number]) => {
      const fault = r.state !== 'resolved' && r.provider === 'hubspot' ? ONLY_SWITCHED_OFF[r.cause as Cause] : undefined;
      return fault && activeFaults(s).includes(fault) ? fault : null;
    };
    /** A replay is told with its time and, once that is known, how it ended. */
    const done = (r: (typeof rows)[number]) => (r.actions as string[]).map((text, n) => {
      const replay = (r.replays as Replay[]).find((x) => x.action === n);
      return { text: replay?.ended ? `${text} ${replay.ended.how}` : text, at: replay?.at ?? null };
    });
    return rows.map((r) => ({
      id: r.id, cause: r.cause, side: r.side, provider: r.provider, state: r.state,
      detectedAt: (r.detected_at as Date).toISOString(), resolvedAt: (r.resolved_at as Date | null)?.toISOString() ?? null,
      summary: r.summary, fix: r.fix, demoFault: demoFault(r), affected: r.affected as string[],
      about: Object.fromEntries((r.affected as string[]).flatMap((id) => (about[id] ? [[id, about[id]]] : []))), actions: done(r),
    }));
  };

  app.get('/api/incidents', async (req) => incidents(visitor(req)));

  app.post('/api/incidents/:id/replay', async (req) => {
    const s = visitor(req);
    const { id } = req.params as { id: string };
    const incident = (await incidents(s)).find((i) => i.id === id) ?? refuse(404, 'No such incident.');
    const pressed = clock.now(); // the line about how it ended comes after this one
    const count = await s.world.engine.replay(s.world.tenantId, incident.id as string);
    if (!count) refuse(409, 'This incident touched no records, so there is nothing to replay.');
    say(s, 'action', `Incident replayed: ${count} record${count === 1 ? '' : 's'} queued again.`, id, pressed);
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

  // ---------- the lasting customer's webhooks ----------

  const { receiveStripe } = opts;
  if (receiveStripe) {
    app.register(async (hooks) => {
      // The signature is over the bytes as they came, so nothing reads the body as JSON before it is checked.
      hooks.removeAllContentTypeParsers();
      hooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
      hooks.post(STRIPE_WEBHOOK_PATH, { bodyLimit: MAX_WEBHOOK }, async (req, reply) => {
        const body = (req.body as Buffer | undefined)?.toString('utf8');
        const answer = await receiveStripe({ method: 'POST', url: req.url, headers: req.headers as Record<string, string>, body });
        return reply.status(answer.status).type('text/plain; charset=utf-8').send(answer.body);
      });
    });
  }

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
  /** When the visitor of a world last asked for something. One whose sandbox expired never did. */
  const visit = (w: World) => [...sandboxes.values()].find((s) => s.world === w) ?? { seenAt: 0, changedAt: 0 };
  return Object.assign(app, { worlds, visit });
}
