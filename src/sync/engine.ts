// The sync engine: receiver, job handlers, sweep, connection health and the incident book-keeping.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { ProviderError } from '../core/types.ts';
import type {
  Attempt, Cause, Clock, ErrorClass, Evidence, FieldMap, Flow, HubSpotClient, HubSpotObject, HubSpotObjectType, HubSpotProperty, HttpResponse, MappingDoc,
  Provider, StripeClient, StripeCustomer, StripeCustomerChange, StripeEvent, StripePaymentIntent, SyncEngine, TenantId, Transport,
} from '../core/types.ts';
import { withSystem, withTenant } from '../db/pool.ts';
import type { Sql, Tx } from '../db/pool.ts';
import { aboutMissing, diagnose, replayEnded, stuckOn, WAITS_FOR } from '../diagnosis/diagnose.ts';
import { applyMapping, CHANGEABLE, defaultMappings, oneWay, read } from '../mapping/mapping.ts';
import { reconcile } from '../mapping/reconcile.ts';
import type { Owner, Policy, Reconciled } from '../mapping/reconcile.ts';
import { createHubSpotClient } from '../providers/hubspot.ts';
import { createStripeClient } from '../providers/stripe.ts';
import { verifyStripeSignature } from '../providers/webhook.ts';
import { claim, complete, completeIn, enqueue, fail, reapExpired } from '../queue/jobs.ts';
import type { Job } from '../queue/jobs.ts';

export const LEASE_MS = 60_000;
export const CIRCUIT_AT = 3; // failures in a row before the circuit opens
const NO_ANSWER: ErrorClass[] = ['server', 'connection', 'timeout'];
/** How a call fails when the account does not take our calls at the moment. */
const NOT_TAKEN: ErrorClass[] = ['auth', 'rate_limit', ...NO_ANSWER];
export const PROBE_EVERY_MS = 15_000;
const FLOW_RETRY_MS = 60_000;
/** An event younger than this may still be on its way as a webhook, so the sweep does not call it missed yet. */
export const SWEEP_GRACE_MS = 30_000;
const TIMEOUT_VERDICT_MS = 60_000;
/** The last line of an outage's or a rate limit's incident that ended in a refused key: jobs may still wait. */
export const ENDED_REFUSED = 'Resolved: the provider answers again, but refuses our access.';
/** Trouble that is over as soon as the provider answers our calls again. */
const UNTIL_ANSWERED: Cause[] = ['AUTH_EXPIRED', 'PROVIDER_OUTAGE', 'RATE_LIMITED', 'AMBIGUOUS_TIMEOUT'];
const KEEP_REJECTED_MS = 24 * 60 * 60_000;
/**
 * The kinds of event Slipway follows. Stripe has some hundred more: the sweep asks for these only, or each of the others would
 * count as a webhook that never came.
 */
export const STRIPE_EVENTS = [
  'customer.created', 'customer.updated', 'customer.deleted', 'payment_intent.succeeded', 'charge.refunded',
];
/** How often HubSpot is asked which fields it has. No job asks. */
const FIELDS_EVERY_MS = 30_000;

export interface EngineDeps {
  sql: Sql;
  clock: Clock;
  transportFor: (tenantId: TenantId, provider: Provider) => Transport;
  secretsKey: Buffer;
  rand?: () => number;
}

/** What is on file for a connection. The last two are the lasting customer's (src/demo/lasting.ts). */
export interface Secrets { apiKey?: string; token?: string; webhookSecret?: string; webhookId?: string; webhookTry?: string }
export interface Clients { stripe: StripeClient; hubspot: HubSpotClient }

// AES-256-GCM: 12 bytes of iv, 16 of tag, then the ciphertext.
export function seal(key: Buffer, secrets: Secrets): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(secrets), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function unseal(key: Buffer, sealed: Buffer): Secrets {
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(sealed.subarray(28)), d.final()]).toString('utf8')) as Secrets;
}

/** What the provider's API is called with. */
const keyOf = (s: Secrets) => s.apiKey ?? s.token;

async function secretsFor(deps: EngineDeps, tenantId: TenantId): Promise<Record<Provider, Secrets>> {
  const rows = await withTenant(deps.sql, tenantId, (tx) =>
    tx<{ provider: Provider; secrets_encrypted: Buffer }[]>`select provider, secrets_encrypted from connections`);
  const out: Record<Provider, Secrets> = { stripe: {}, hubspot: {} };
  for (const r of rows) out[r.provider] = unseal(deps.secretsKey, r.secrets_encrypted);
  return out;
}

/**
 * Every call is recorded. A refused one pauses the connection until a new key is entered, also when it was paused for an
 * outage, but only while the refused key is the one on file: a new one may have been saved with the call under way.
 * `diagnosed` marks the calls as already accounted for: the go-live checks report their own failures, and pause nothing.
 */
export async function clientsFor(deps: EngineDeps, tenantId: TenantId, jobId: string | null, diagnosed = false): Promise<Clients> {
  const secrets = await secretsFor(deps, tenantId);
  const onAttempt = async (a: Attempt) => {
    await withTenant(deps.sql, tenantId, async (tx) => {
      await tx`
        insert into attempts (tenant_id, job_id, provider, route, status, error_class, code, latency_ms, at, diagnosed, missing_fields)
        values (${tenantId}, ${jobId}, ${a.provider}, ${a.route}, ${a.status}, ${a.errorClass}, ${a.code},
          ${Math.round(a.latencyMs)}, ${a.at}, ${diagnosed}, ${a.missingFields ?? []})`;
      if (a.errorClass !== 'auth' || diagnosed) return;
      const [conn] = await tx<{ secrets_encrypted: Buffer }[]>`
        select secrets_encrypted from connections where provider = ${a.provider} for update`;
      if (!conn || keyOf(unseal(deps.secretsKey, conn.secrets_encrypted)) !== keyOf(secrets[a.provider])) return;
      await tx`
        update connections set status = 'paused_auth' where provider = ${a.provider} and status in ('active', 'paused_outage')`;
    });
  };
  return {
    stripe: createStripeClient({
      transport: deps.transportFor(tenantId, 'stripe'), apiKey: secrets.stripe.apiKey ?? '', clock: deps.clock, onAttempt,
    }),
    hubspot: createHubSpotClient({
      transport: deps.transportFor(tenantId, 'hubspot'), token: secrets.hubspot.token ?? '', clock: deps.clock, onAttempt,
    }),
  };
}

/** HubSpot for a look at its fields. Those calls are not kept in `attempts`: they are no work for a record. */
async function quietHubSpot(deps: EngineDeps, tenantId: TenantId): Promise<HubSpotClient> {
  const { token = '' } = (await secretsFor(deps, tenantId)).hubspot;
  return createHubSpotClient({ transport: deps.transportFor(tenantId, 'hubspot'), token, clock: deps.clock, onAttempt: () => {} });
}

/** The HubSpot properties that are ours. The unique ones are what makes a write safe to repeat. */
export const OUR_PROPERTIES = [
  { type: 'contacts', name: 'stripe_customer_id', groupName: 'contactinformation', unique: true },
  { type: 'contacts', name: 'stripe_customer_deleted', groupName: 'contactinformation', unique: false },
  { type: 'deals', name: 'stripe_payment_intent_id', groupName: 'dealinformation', unique: true },
] as const;

/**
 * Stores a customer with both connections and the default mappings. One that is there already stays as it is. `expiresAt` is
 * for a demo sandbox: a customer without that time is never cleaned up.
 */
export async function storeTenant(
  deps: EngineDeps, id: TenantId, input: { name: string; expiresAt?: Date; stripe: Secrets; hubspot: Secrets },
): Promise<void> {
  const now = deps.clock.now();
  // Nothing from before we connected can count as a webhook that never came.
  const since = Math.floor(now.getTime() / 1000);
  await withSystem(deps.sql, async (tx) => {
    const [t] = await tx<{ id: string }[]>`
      insert into tenants (id, name, created_at, expires_at)
      values (${id}, ${input.name}, ${now}, ${input.expiresAt ?? null}) on conflict (id) do nothing returning id`;
    if (!t) return;
    const conns = [
      ['stripe', input.stripe, 'https://api.stripe.com'],
      ['hubspot', input.hubspot, 'https://api.hubapi.com'],
    ] as const;
    for (const [provider, secrets, url] of conns) {
      await tx`
        insert into connections (tenant_id, provider, secrets_encrypted, api_base_url, created_at, webhook_secret_at, sweep_checkpoint)
        values (${id}, ${provider}, ${seal(deps.secretsKey, secrets)}, ${url}, ${now}, ${now}, ${since})`;
    }
    for (const doc of Object.values(defaultMappings())) {
      await tx`
        insert into mappings (tenant_id, flow, version, doc, active, created_at)
        values (${id}, ${doc.flow}, ${doc.version}, ${tx.json(doc as never)}, true, ${now})`;
    }
  });
}

/** Makes sure our HubSpot properties exist. */
export async function ensureProperties(hubspot: HubSpotClient): Promise<void> {
  for (const { type, name, groupName, unique: hasUniqueValue } of OUR_PROPERTIES) {
    if ((await hubspot.listProperties(type)).some((p) => p.name === name)) continue;
    await hubspot.createProperty(type, { name, label: name, type: 'string', fieldType: 'text', groupName, hasUniqueValue });
  }
}

/**
 * A new customer, with our properties in its HubSpot. It is not live yet: the go-live checklist (src/golive) is what opens
 * it. A demo sandbox brings its own id and the time it expires, stored with it.
 */
export async function provisionTenant(
  deps: EngineDeps,
  input: { name: string; sandbox?: { id: TenantId; expiresAt: Date }; stripe: { apiKey: string; webhookSecret: string }; hubspot: { token: string } },
): Promise<TenantId> {
  const { sandbox, ...rest } = input;
  const tenantId = sandbox?.id ?? randomUUID();
  await storeTenant(deps, tenantId, { ...rest, expiresAt: sandbox?.expiresAt });
  await ensureProperties((await clientsFor(deps, tenantId, null)).hubspot);
  return tenantId;
}

/**
 * Nothing but timeouts from HubSpot can be an outage or answers lost on the way back. The next answer
 * tells which, so diagnosis waits for one, but not for ever. While a stopped worker holds the test call nobody asks:
 * that silence is ours, and the minute starts again after it (`held`). Of Stripe it is no question: after a write without an
 * answer the next try asks Stripe itself (wentThrough).
 */
function undecided(attempts: Attempt[], provider: Provider, now: Date, held: boolean): boolean {
  if (provider === 'stripe') return false;
  const mine = attempts.filter((a) => a.provider === provider);
  return mine.length > 0 && mine.every((a) => a.errorClass === 'timeout')
    && (held || mine.every((a) => now.getTime() - a.at.getTime() < TIMEOUT_VERDICT_MS));
}

/** SQL for an incident's records plus these, each once. */
const merged = (tx: Tx, more: string[] | ReturnType<Tx>) =>
  tx`array(select distinct r collate "C" from unnest(affected || ${more as string[]}::text[]) r order by 1)`;

/** SQL for whether connection `c` is paused or on hold. */
const onHold = (tx: Tx, now: Date, c = tx`c`) => tx`(${c}.status <> 'active' or coalesce(${c}.not_before > ${now}, false))`;

/** SQL for whether the newest call over connection `c` was answered, so that the account takes our calls. True when there was none. */
const answered = (tx: Tx) => tx`coalesce((
  select a.error_class from attempts a where a.tenant_id = c.tenant_id and a.provider = c.provider
  order by a.at desc, a.id desc limit 1), '') <> all(${NOT_TAKEN}::text[])`;

/**
 * SQL for whether job `j`, of a live customer, waits for the provider of connection `c`: that is on hold, or did not take the job's last
 * call, or the job is for a record that incident `i` lists and has only its turn to wait for. One that the other connection (`o`)
 * holds up does not, nor one whose last try failed there or was refused for what it asked.
 */
const waitsFor = (tx: Tx, now: Date) => tx`(${onHold(tx, now)} or (not ${onHold(tx, now, tx`o`)}
  and case when j.last_error ~ '^(stripe|hubspot) ' then j.last_error ~ ('^' || c.provider || ' (' || ${NOT_TAKEN.join('|')}::text || ')')
    else j.object_key = any(i.affected) end))`;

/**
 * SQL for when connection `c` had its key refused, while that still stands: it is paused for it and no call got through
 * since. Null otherwise. A call that failed in any other way tells nothing about the key.
 */
const refusedAt = (tx: Tx) => tx`(case when c.status = 'paused_auth' then (
  select case when a.error_class = 'auth' then a.at end from attempts a
  where a.tenant_id = c.tenant_id and a.provider = c.provider and (a.error_class is null or a.error_class = 'auth')
  order by a.at desc, a.id desc limit 1) end)`;

/** Which job an event asks for. Events are hints: the handler fetches the object itself. */
function targetOf(event: StripeEvent): { kind: string; key: string } | null {
  const obj = event.data.object as { id?: string; payment_intent?: string | null };
  const key = event.type === 'charge.refunded' ? obj.payment_intent : obj.id;
  if (!key) return null;
  if (event.type.startsWith('customer.')) return { kind: 'customer', key };
  if (event.type === 'payment_intent.succeeded' || event.type === 'charge.refunded') return { kind: 'payment', key };
  return null;
}

/** Inbox row and job in the caller's transaction. False when the event id was already stored. */
async function storeEvent(
  tx: Tx, tenantId: TenantId, event: StripeEvent, body: string, disposition: 'accepted' | 'recovered',
  reason: string | null, now: Date,
): Promise<boolean> {
  const target = targetOf(event);
  const created = new Date(event.created * 1000);
  // Only a webhook can arrive late; the sweep lists events in whatever order it likes.
  // Stripe's timestamps are whole seconds, so within one second only a "created" can be told to be late.
  const late = disposition === 'accepted' && target
    ? (await tx`
        select 1 from inbox_events
        where provider = 'stripe' and object_key = ${target.key}
          and (event_created > ${created} or ${event.type === 'customer.created'}) and event_id <> ${event.id} limit 1`).length > 0
    : false;
  const [row] = await tx<{ fresh: boolean }[]>`
    insert into inbox_events (tenant_id, provider, event_id, event_type, event_created, disposition, reason,
      object_key, out_of_order, body, received_at)
    values (${tenantId}, 'stripe', ${event.id}, ${event.type}, ${created}, ${disposition}, ${reason},
      ${target?.key ?? null}, ${late}, ${body}, ${now})
    on conflict (tenant_id, provider, event_id)
    do update set duplicate_count = inbox_events.duplicate_count + 1, last_duplicate_at = ${now}
    returning (xmax = 0) as fresh`;
  if (row!.fresh && target) await enqueue(tx, { tenantId, kind: target.kind, objectKey: target.key }, now);
  return row!.fresh;
}

/**
 * All that is kept of a request we turned away: the event id it names, which the sweep compares with Stripe's own log.
 * The rest is the sender's to choose, its size included. '' when it names nothing that looks like an id.
 */
function namedEvent(body: string): string {
  try {
    const id = (JSON.parse(body) as { id?: unknown } | null)?.id;
    return typeof id === 'string' && /^\w{1,255}$/.test(id) ? id : ''; // Stripe's ids have at most 255 characters
  } catch {
    return '';
  }
}

/**
 * One press of Replay, as its incident keeps it. `action`: its line in `actions`. `ended` once it is known: `ok` when every
 * record got through, and `how` in words.
 */
export interface Replay { at: string; action: number; records: string[]; ended?: { at: string; ok: boolean; how: string } }

interface Link {
  /** The HubSpot id. */
  id: string;
  /** The contact is another customer's copy. */
  shared: boolean;
  contactId: string | null;
  remembered: Remembered | null;
}
/**
 * Where a customer ended up. `emailHeldBy` is the other contact that has its email, and `held` the email seen on that
 * one. `behind` is the customer whose contact it shares although the email they have in common is not on that contact
 * yet. `email` is what its own contact has now, when that is known. `remembered` is what both sides hold of its own contact.
 * With two ways on, `waiting` is what waits for a person, and `toStripe` what Stripe is still to get.
 */
interface Place {
  id: string; shared: boolean; emailHeldBy?: string; held?: string | null; behind?: string; email?: string | null;
  remembered?: Remembered; waiting?: Reconciled['ask']; toStripe?: ToStripe;
}
/**
 * Writes a customer to a contact and says what both hold then: to the one with this HubSpot id, or to its own (null), which
 * is made when there is none. `takenOver`: the contact was a customer's that is deleted. `withoutEmail`: another one has it.
 */
type Write = (contact: string | null, how?: { takenOver?: boolean; withoutEmail?: boolean }) => Promise<Place>;
/** HubSpot's answer to a write: what the record has, since when by HubSpot's clock, and whether the write made it. */
type Wrote = Pick<HubSpotObject, 'properties' | 'updatedAt'> & { created?: boolean };
/** What we need to know about a contact to tell whose it is. */
export const HOLDER = ['email', 'stripe_customer_id', 'stripe_customer_deleted'];
/** The most customers with one email whose contact is looked for in HubSpot by their Stripe id: a call each. */
const LOOK_UP_MAX = 10;
/**
 * What each side held at the last sync, by HubSpot property. Stripe's values as the mapping gives them; '' is empty.
 * `at`: when HubSpot stored that sync's write, by HubSpot's own clock. `removed`: the fields that its answer left out, which
 * are empty or removed, and those removed since. They are '' here until it was read what they held at that time.
 * `left`, with two ways on: the fields in which the contact has what its earlier, deleted customer left there.
 */
interface Remembered { at?: string; stripe: Record<string, string>; hubspot: Record<string, string>; removed?: string[]; left?: string[] }

/** How a customer syncs two ways, and its writes under way: noted before the call, so the next try can ask whether they went through. */
interface TwoWays { settings: Record<string, Owner>; policy: Policy; toHubspot: ToHubspot | null; toStripe: ToStripe | null }
/**
 * A write to a contact, or a contact to be made (null). `at`: when the contact last changed as it was read before, by HubSpot's
 * clock. `before` and `after`: what both sides hold when it did not go through, and when it did.
 */
interface ToHubspot { contact: string | null; at: string; values: Record<string, string>; before: Remembered | null; after: Remembered }
/** A write to the customer. `since`: when it was noted, in seconds. What both hold when it did not go through is on the link. */
interface ToStripe { change: StripeCustomerChange; key: string; since: number; after: Remembered }
const emailHash = (email: string | null | undefined) => (email ? createHash('sha256').update(email.toLowerCase()).digest('hex') : null);

/** SQL for the time of a link's last write by HubSpot's clock. By ours when HubSpot gave none, or from before it was kept (migration 017). */
const wroteAt = (tx: Tx) => tx`last_write(remembered, synced_at)`;
/** SQL for whether a link remembers fields as `removed`. As in the index of these links, or all are gone through to find them. */
const someRemoved = (tx: Tx) => tx`remembered::text like '%"removed":%'`;

/**
 * How many records are read from HubSpot in one call, and at most in one look at its fields. HubSpot's guide names no number
 * for a read with history, and nobody is told of a refusal there, so it is half of what a batch may hold.
 */
const READ_BATCH = 50;
const READ_BACK_MAX = 1_000;
// Looked for in the text as it is stored: Postgres cannot look into json with a zero character or half an emoji in it.
const quoted = (field: string) => JSON.stringify(field).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namedRemoved = (field: string) => String.raw`"removed": ?\[[^\]]*${quoted(field)}`;
const knownEmpty = (field: string) => String.raw`"hubspot": ?\{[^}]*${quoted(field)}: ?""`;

/** What is stored: without `removed` or `left` when there is none. */
const remembering = ({ at, stripe, hubspot, left }: Remembered, removed: string[]): Remembered => ({
  ...(at ? { at } : {}), stripe, hubspot, ...(removed.length ? { removed } : {}), ...(left?.length ? { left } : {}), // wroteAt looks for `at` in front
});
/** HubSpot's time of a change, as it is remembered. Undefined when it gave none. */
const timeOf = (updatedAt: string): string | undefined => {
  const at = new Date(updatedAt);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

/** Stores what these links remember now, except where that was changed after `was` was read. */
const rewrite = (tx: Tx, rows: { id: string; was: string; now: Remembered }[]) => tx`
  update links l set remembered = r.now::json
  from unnest(${rows.map((r) => r.id)}::bigint[], ${rows.map((r) => r.was)}::text[], ${rows.map((r) => JSON.stringify(r.now))}::text[]) r (id, was, now)
  where l.id = r.id and l.remembered::text = r.was and r.now <> r.was`;

/**
 * Remembers a field as empty in HubSpot on every link of this type: when a field is removed, its value is gone from every
 * record. Not remembering that would make it look as if a person had emptied it on each of them. With `madeAnew`, the time
 * at which a new field was made under the old name, only on links written earlier than that: it is empty for good there.
 * Otherwise the field is still away, and its values are read again if it is restored.
 */
async function forgetField(tx: Tx, stripeType: string, field: string, madeAnew: Date | null): Promise<void> {
  const rows = await tx<{ id: string; was: string }[]>`
    select id, remembered::text as was from links where stripe_type = ${stripeType} and remembered is not null and ${madeAnew
      ? tx`${wroteAt(tx)} < ${madeAnew} and (remembered::text ~ ${namedRemoved(field)} or remembered::text !~ ${knownEmpty(field)})`
      : tx`remembered::text !~ ${namedRemoved(field)}`}`;
  if (!rows.length) return;
  await rewrite(tx, rows.map(({ id, was }) => {
    const r = JSON.parse(was) as Remembered;
    const others = (r.removed ?? []).filter((f) => f !== field);
    return { id, was, now: remembering({ ...r, hubspot: { ...r.hubspot, [field]: '' } }, madeAnew ? others : [...others, field]) };
  }));
}

/** What a field held at that time, by its history in HubSpot. '' when it was empty. */
const heldAt = (history: { value: string; timestamp: string }[], at: Date): string =>
  history.filter((v) => new Date(v.timestamp) <= at).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0]?.value ?? '';

/**
 * One kind of record in a look at a customer's HubSpot. `oldest`: the earliest last write of its links, null when none
 * remembers anything. `named`: the fields of both kinds that the open incident for removed fields names, null without one.
 */
interface Look { type: string; objectType: HubSpotObjectType; doc: MappingDoc; oldest: Date | null; waiting: boolean; named: string[] | null; failing: boolean }

/** What the call answers, or undefined when the provider no longer has the record. */
export async function unlessGone<T>(call: Promise<T>): Promise<T | undefined> {
  try {
    return await call;
  } catch (e) {
    if (!(e instanceof ProviderError) || e.errorClass !== 'not_found') throw e;
  }
}

/** What a job does for one record. The go-live test run uses these too, so it proves the real path. */
export function createHandlers(deps: EngineDeps) {
  const { sql, clock } = deps;
  const rulesIn = async (tx: Tx, flow: Flow) => {
    const [row] = await tx<{ doc: MappingDoc; twoWay: boolean; settings: Record<string, Owner>; policy: Policy }[]>`
      select m.doc, t.two_way as "twoWay", t.field_settings as settings, t.clash_rule as policy
      from mappings m join tenants t on t.id = m.tenant_id where m.flow = ${flow} and m.active order by m.version desc limit 1`;
    if (!row) throw new Error(`no active mapping for ${flow}`);
    return row;
  };
  const activeDoc = async (tenantId: TenantId, flow: Flow) => (await withTenant(sql, tenantId, (tx) => rulesIn(tx, flow))).doc;
  const linkOf = async (tenantId: TenantId, stripeType: string, stripeId: string): Promise<Link | undefined> => {
    const [row] = await withTenant(sql, tenantId, (tx) => tx<Link[]>`
      select hubspot_id as id, shared, contact_id as "contactId", remembered from links
      where stripe_type = ${stripeType} and stripe_id = ${stripeId}`);
    return row;
  };
  /**
   * What to write for a record, its mapping and its link. The fields that get a value are noted before the call, beside the ones of
   * earlier tries that nobody noted an answer to: HubSpot may have those values, so they are emptied if Stripe has none now.
   * Of a customer with two ways on nothing is decided or noted yet: its contact is still to be read (bothWays).
   */
  const prepare = (
    tenantId: TenantId, flow: Flow, stripeType: string, stripeId: string, source: unknown,
  ): Promise<{ doc: MappingDoc; link: Link | undefined; props: Record<string, string>; two?: TwoWays }> => withTenant(sql, tenantId, async (tx) => {
    const { doc, twoWay, settings, policy } = await rulesIn(tx, flow);
    if (twoWay && flow === 'customer_to_contact') {
      const [row] = await tx<(Link & Pick<TwoWays, 'toHubspot' | 'toStripe'>)[]>`
        select l.hubspot_id as id, l.shared, l.contact_id as "contactId", l.remembered, s.to_hubspot as "toHubspot", s.to_stripe as "toStripe"
        from (select ${stripeType}::text as type, ${stripeId}::text as id) x
        left join links l on l.stripe_type = x.type and l.stripe_id = x.id
        left join sending s on s.stripe_type = x.type and s.stripe_id = x.id`;
      const { toHubspot, toStripe, ...link } = row!;
      return { doc, link: link.id ? link : undefined, props: {}, two: { settings, policy, toHubspot, toStripe } };
    }
    const [row] = await tx<(Link & { sent: string[] })[]>`
      with s as (
        insert into sending (tenant_id, stripe_type, stripe_id, fields)
        values (${tenantId}, ${stripeType}, ${stripeId}, ${Object.keys(applyMapping(doc, source))}::text[])
        on conflict (tenant_id, stripe_type, stripe_id)
        do update set fields = array(select distinct unnest(sending.fields || excluded.fields)) returning fields)
      select s.fields as sent, l.hubspot_id as id, l.shared, l.contact_id as "contactId", l.remembered
      from s left join links l on l.stripe_type = ${stripeType} and l.stripe_id = ${stripeId}`;
    const { sent, ...link } = row!;
    return { doc, link: link.id ? link : undefined, props: oneWay(doc, source, link.remembered, sent) };
  });
  const saveLink = async (
    tx: Tx, tenantId: TenantId, stripeType: string, stripeId: string, hubspotType: string,
    l: { id: string; shared?: boolean; emailHeldBy?: string | null; held?: string | null; contactId?: string | null; waiting?: Reconciled['ask'] },
    remembered: Remembered | null,
  ): Promise<void> => {
    // On another customer's contact nothing was written, so what this one sends stays noted until it has a contact of its own.
    await tx`
      with noted as (delete from sending
        where tenant_id = ${tenantId} and stripe_type = ${stripeType} and stripe_id = ${stripeId} and not ${l.shared ?? false})
      insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id, shared, email_held_by, synced_hash, contact_id, synced_at, remembered, waiting)
      values (${tenantId}, ${stripeType}, ${stripeId}, ${hubspotType}, ${l.id}, ${l.shared ?? false}, ${l.emailHeldBy ?? null},
        ${emailHash(l.held)}, ${l.contactId ?? null}, ${clock.now()}, ${remembered && JSON.stringify(remembered)}::text::json,
        ${l.waiting?.length ? JSON.stringify(l.waiting) : null}::text::json)
      on conflict (tenant_id, stripe_type, stripe_id) do update set hubspot_id = excluded.hubspot_id, shared = excluded.shared,
        email_held_by = excluded.email_held_by, synced_hash = excluded.synced_hash, contact_id = excluded.contact_id,
        synced_at = excluded.synced_at, remembered = excluded.remembered, waiting = excluded.waiting`;
  };

  /**
   * What each side holds after a write that went through. HubSpot's answer to it has values in HubSpot's own form (an email
   * in small letters) and ones that we did not write. It leaves out an empty field and a removed one alike, and a removed
   * one may have a value that comes back with it. So the look at HubSpot's fields reads what those held at that moment
   * (lookForRemoved), many records in one call. Not of a record that this write made: that had nothing before.
   */
  const whatBothHold = (doc: MappingDoc, props: Record<string, string>, wrote: Wrote): Remembered => {
    const fields = doc.fields.map((f) => f.to);
    const all = (from: Record<string, string | null>) =>
      Object.fromEntries(fields.map((to) => [to, (Object.hasOwn(from, to) ? from[to] : null) ?? '']));
    return remembering(
      { at: timeOf(wrote.updatedAt), stripe: all(props), hubspot: all(wrote.properties) },
      wrote.created ? [] : fields.filter((to) => !Object.hasOwn(wrote.properties, to)),
    );
  };

  /** For a write that HubSpot refused because fields no longer exist. Always throws `e` again. */
  // ponytail: reads all of the customer's links of this type each time such a write is refused, once a minute for a job.
  const fieldGone = (tenantId: TenantId, stripeType: string) => async (e: unknown): Promise<never> => {
    const fields = e instanceof ProviderError && e.code === 'PROPERTY_DOESNT_EXIST' ? (e.detail as { properties: string[] }).properties : [];
    if (fields.length) await withTenant(sql, tenantId, async (tx) => { for (const f of fields) await forgetField(tx, stripeType, f, null); });
    throw e;
  };

  /**
   * Everyone else whose place depends on this contact looks again: customers sharing it, and customers whose email it
   * held. Run after its owner was worked on, was deleted or lost it. While the contact still has the email that a
   * customer saw on it (`email`, when known), that one is left alone: two that wait for each other would never rest.
   */
  const wakeOthers = (tx: Tx, tenantId: TenantId, contactId: string, id: string, email?: string | null) =>
    enqueueAll(tx, tenantId, 'customer', tx<{ stripe_id: string }[]>`
      select stripe_id from links where stripe_type = 'customer' and stripe_id <> ${id}
        and ((hubspot_id = ${contactId} and shared) or (email_held_by = ${contactId}
          and (${emailHash(email)}::text is null or synced_hash is distinct from ${emailHash(email)})))`);
  const enqueueAll = async (tx: Tx, tenantId: TenantId, kind: string, rows: PromiseLike<{ stripe_id: string }[]>) => {
    for (const r of await rows) await enqueue(tx, { tenantId, kind, objectKey: r.stripe_id }, clock.now());
  };
  /** For a customer that moved to another contact: its deals have to follow. The old contact's other deals are looked at too, which changes nothing. */
  const moveDeals = (tx: Tx, tenantId: TenantId, from: string) =>
    enqueueAll(tx, tenantId, 'payment', tx<{ stripe_id: string }[]>`
      select stripe_id from links where stripe_type = 'payment_intent' and contact_id = ${from}`);

  /**
   * The contact that is a customer's own although we have not noted that: HubSpot stored it, and then the answer was
   * lost or the worker stopped. It carries the customer's Stripe id. Read by that id and not searched for, because the
   * search does not show a contact made seconds ago.
   */
  const ownContact = (c: Clients, id: string): Promise<HubSpotObject | undefined> =>
    unlessGone(c.hubspot.get('contacts', id, HOLDER, 'stripe_customer_id'));

  /**
   * Puts a customer on the contact that already has its email. When that contact is the copy of another live
   * customer nothing is written: they are one person to HubSpot, and the first customer's details stand.
   */
  async function useHolder(id: string, holder: HubSpotObject, write: Write): Promise<Place> {
    const { stripe_customer_id: owner, stripe_customer_deleted: gone } = holder.properties;
    if (owner && owner !== id && gone !== 'true') return { id: holder.id, shared: true };
    return write(holder.id, { takenOver: gone === 'true' });
  }

  /** How a one-way customer is written: what Stripe has, whatever the contact has. */
  const oneWayOnly = (c: Clients, id: string, doc: MappingDoc, props: Record<string, string>): Write => async (contact, how = {}) => {
    const { email, ...rest } = props;
    const values = { ...(how.withoutEmail ? rest : props), ...(how.takenOver ? { stripe_customer_deleted: 'false' } : {}) };
    const wrote = contact ? await c.hubspot.update('contacts', contact, values) : await c.hubspot.upsert('contacts', 'stripe_customer_id', id, values);
    return { id: contact ?? wrote.id, shared: false, email, remembered: whatBothHold(doc, props, wrote) };
  };

  /** Whether a write to Stripe that got no answer was carried out: the customer has it all, or had since, by Stripe's log. */
  // ponytail: goes through all customers' changes since then. Stripe's clock may be five seconds behind ours.
  async function wentThrough(c: Clients, customer: StripeCustomer, { change, since }: ToStripe): Promise<boolean> {
    const paths = CHANGEABLE.filter((path) => read(change, path) !== undefined);
    const has = (x: unknown) => paths.every((path) => (read(x, path) ?? '') === read(change, path));
    if (has(customer)) return true;
    for (let after: string | undefined; ;) {
      const page = await c.stripe.listEvents({ types: ['customer.updated'], createdGte: since - 5, startingAfter: after, limit: 100 });
      if (page.data.some((e) => e.data.object.id === customer.id && has(e.data.object))) return true;
      if (!page.has_more || !page.data.length) return false;
      after = page.data.at(-1)!.id;
    }
  }

  /**
   * How a customer with two ways on is written. The contact is read as it is now, `reconcile` decides about both sides, and only
   * what differs is written: HubSpot's part here, Stripe's by syncCustomer once the link is saved. A write is noted before its
   * call. When a try finds one that nobody noted an answer to, it finds out whether it went through, from what the contact
   * held since, so that a person's change after our write is not taken for one before it.
   */
  const bothWays = (c: Clients, tenantId: TenantId, customer: StripeCustomer, doc: MappingDoc, link: Link | undefined, two: TwoWays): Write => async (contactId, how = {}) => {
    const { id } = customer;
    const names = doc.fields.map((f) => f.to);
    const readContact = (key: string, by?: string) =>
      c.hubspot.get('contacts', key, [...new Set([...names, ...Object.keys(doc.constants ?? {}), ...HOLDER])], by);
    const send = <T>(w: ToHubspot, call: () => Promise<T>): Promise<T> => withTenant(sql, tenantId, (tx) => tx`
      insert into sending (tenant_id, stripe_type, stripe_id, fields, to_hubspot)
      values (${tenantId}, 'customer', ${id}, ${Object.keys(w.values).filter((f) => w.values[f])}::text[], ${JSON.stringify(w)}::text::json)
      on conflict (tenant_id, stripe_type, stripe_id) do update set to_hubspot = excluded.to_hubspot,
        fields = array(select distinct unnest(sending.fields || excluded.fields))`).then(call);

    const contact = contactId ? await readContact(contactId)
      : (link && !link.shared ? await unlessGone(readContact(link.id)) : undefined) ?? await unlessGone(readContact(id, 'stripe_customer_id'));
    if (!contact) {
      // Made, the first time or again: it gets all that Stripe has, whoever may change a field later.
      const props = applyMapping(doc, customer);
      const after = whatBothHold(doc, props, { properties: props, updatedAt: '', created: true });
      const wrote = await send({ contact: null, at: '', values: props, before: null, after }, () => c.hubspot.upsert('contacts', 'stripe_customer_id', id, props));
      return { id: wrote.id, shared: false, email: props.email, remembered: whatBothHold(doc, props, wrote) };
    }

    const now = contact.properties;
    const there = (f: string) => Object.hasOwn(now, f); // HubSpot leaves out a field that it does not have, and gives an empty one as null
    const known = link && !link.shared && link.id === contact.id;
    const sent = two.toHubspot && (two.toHubspot.contact ?? (now.stripe_customer_id === id && contact.id)) === contact.id ? two.toHubspot : null;
    const asked = known ? two.toStripe : null;
    const bases = [known ? link.remembered : null, sent?.before, sent?.after, asked?.after].filter((r) => !!r);
    // The history is read only where the values of now do not say enough: after a write without an answer, of a field that was
    // away, and of one that is empty now and was not: a person emptied it, or it was made anew and is empty on every contact.
    const doubt = names.concat(Object.keys(sent?.values ?? {})).filter((f, i, all) => all.indexOf(f) === i && there(f) && (
      (sent?.contact && Object.hasOwn(sent.values, f)) || bases.some((r) => r.removed?.includes(f) || (!now[f] && r.hubspot[f]))));
    const past = doubt.length ? (await c.hubspot.getHistory('contacts', [contact.id], doubt))[0]?.propertiesWithHistory ?? {} : {};
    const written = sent ? Object.keys(sent.values).filter(there) : [];
    const arrived = !!sent && (!sent.contact || (written.length > 0 && written.every((f) =>
      past[f]?.some((v) => Date.parse(v.timestamp) > Date.parse(sent.at) && v.value.toLowerCase() === sent.values[f]!.toLowerCase()))));
    const through = !!asked && await wentThrough(c, customer, asked);
    const base = how.takenOver ? null : arrived ? sent!.after : through ? asked!.after : sent ? sent.before : known ? link.remembered : null;
    if (base) {
      for (const f of names.filter(there)) {
        if (base.removed?.includes(f)) base.hubspot[f] = heldAt(past[f] ?? [], new Date(base.at ?? 0));
        if (!now[f] && base.hubspot[f] && !past[f]?.length) base.hubspot[f] = '';
      }
    }

    // What a deleted customer left on the contact is not this one's: it is not brought to Stripe until a person changes it.
    const sameSource = (f: FieldMap) => doc.fields.filter((g) => g.from === f.from);
    const isLeft = (f: FieldMap) => how.takenOver || (sameSource(f).some((g) => base?.left?.includes(g.to))
      && sameSource(f).every((g) => (now[g.to] ?? '') === base!.hubspot[g.to]));
    const left = doc.fields.filter(isLeft).map((f) => f.to);
    const settings = Object.fromEntries(Object.entries(two.settings).filter(([f]) => !left.includes(f)));
    const { toStripe: change, toHubspot: values, remember, ask } = reconcile(doc, settings, two.policy, base, customer, now);
    const after: Remembered = { at: timeOf(contact.updatedAt), ...remember };
    const missing = names.filter((f) => !there(f));
    const ofStripe = oneWay(doc, customer, base);
    // With one half of a name away the other half was not decided either. Were it, with the missing half empty, the job waits too.
    const would = reconcile(doc, settings, two.policy, base, customer, { ...now, ...Object.fromEntries(missing.map((f) => [f, ''])) });
    const undecided = would.toStripe.name !== change.name || would.ask.length > ask.length
      || Object.keys(would.toHubspot).some((f) => !Object.hasOwn(values, f));
    for (const f of missing) {
      // HubSpot refuses a field that it does not have, which raises the incident, and the job waits for the field.
      if (Object.hasOwn(ofStripe, f)) values[f] = ofStripe[f]!;
      else if (undecided) values[f] = '';
      after.hubspot[f] = '';
      after.stripe[f] ??= '';
    }
    for (const f of left) {
      after.stripe[f] ??= '';
      after.hubspot[f] ??= now[f] ?? '';
    }
    after.left = left.filter((f) => !after.stripe[f] && after.hubspot[f]);
    if (how.takenOver) values.stripe_customer_deleted = 'false';
    if (how.withoutEmail) {
      delete values.email;
      after.hubspot.email = now.email ?? '';
    }

    // What both hold while Stripe has not got its part: what goes there still counts as before.
    const half: Remembered = { ...after, stripe: { ...after.stripe }, hubspot: { ...after.hubspot } };
    for (const { to } of doc.fields.filter((f) => read(change, f.from) !== undefined)) {
      delete half.stripe[to];
      if (base && Object.hasOwn(base.stripe, to)) half.stripe[to] = base.stripe[to]!;
      if (Object.hasOwn(values, to)) continue;
      delete half.hubspot[to];
      if (base && Object.hasOwn(base.hubspot, to)) half.hubspot[to] = base.hubspot[to]!;
    }
    if (Object.keys(values).length) {
      const wrote = await send({ contact: contact.id, at: contact.updatedAt, values, before: base, after: remembering(half, missing) },
        () => c.hubspot.update('contacts', contact.id, values));
      // Of the other fields the contact as it was read counts: the answer can have what a person typed since, which is still to be seen.
      for (const f of names.filter((x) => Object.hasOwn(values, x))) after.hubspot[f] = half.hubspot[f] = wrote.properties[f] ?? '';
      after.at = half.at = timeOf(wrote.updatedAt);
    }
    // The same change under the same key, so that Stripe makes it once. One that went through and is wanted again is another change.
    const again = asked && !through && JSON.stringify(asked.change) === JSON.stringify(change) ? asked : null;
    const toStripe = Object.keys(change).length ? {
      change, key: again?.key ?? randomUUID(), since: again?.since ?? Math.floor(clock.now().getTime() / 1000), after: remembering(after, missing),
    } : undefined;
    return { id: contact.id, shared: false, email: values.email ?? now.email, remembered: remembering(half, missing), waiting: ask, toStripe };
  };

  /**
   * No contact has this email, but a customer with a contact of its own may have just changed to it. That one goes
   * before a new customer, whichever job runs first: a contact made here would take the email from it. HubSpot cannot
   * tell, Stripe can. A customer that already shares a contact (`on`) only stays there, it does not move to a third one.
   */
  // ponytail: Stripe matches the email exactly, so two spellings (Pat@ and pat@) are not seen as one here and
  // still end as an EMAIL_CONFLICT. Only the newest 100 customers with the email are looked at, and of those without a
  // contact of their own on file only LOOK_UP_MAX.
  async function shareWithChanged(
    c: Clients, tenantId: TenantId, id: string, email: string, on: string | null, write: Write,
  ): Promise<Place | null> {
    const same = (await c.stripe.listCustomers({ email, limit: 100 })).data.map((x) => x.id).filter((x) => x !== id);
    const links = await withTenant(sql, tenantId, (tx) => tx<{ customer: string; contact: string; shared: boolean; heldBy: string | null; held: string | null }[]>`
      select stripe_id as customer, hubspot_id as contact, shared, email_held_by as "heldBy", synced_hash as held from links
      where stripe_type = 'customer' and stripe_id = any(${same}::text[]) order by synced_at, stripe_id`);
    // The email may be there already and only the search behind. Then nothing is left to do for the other customer.
    const written = (contact: HubSpotObject | undefined) => contact?.properties.email?.toLowerCase() === email.toLowerCase();
    const share = (customer: string, contact: string, at: HubSpotObject): Place =>
      ({ id: contact, shared: true, behind: written(at) ? undefined : customer });
    for (const { customer, contact, heldBy, held } of links.filter((l) => !l.shared && (!on || l.contact === on))) {
      const at = await unlessGone(c.hubspot.get('contacts', contact, HOLDER));
      if (!at) continue; // someone removed or merged it in HubSpot: nothing to share, the new customer goes on without it
      const holder = heldBy && !written(at) ? await unlessGone(c.hubspot.get('contacts', heldBy, HOLDER)) : undefined;
      if (holder && written(holder)) return useHolder(id, holder, write);
      // That customer still waits for an email itself, and nothing has changed there: asking it again would only make it ask back.
      if (holder && emailHash(holder.properties.email) === held) return { id: contact, shared: true };
      return share(customer, contact, at);
    }
    const never = same.filter((x) => !links.some((l) => l.customer === x));
    for (const customer of [...never, ...links.filter((l) => l.shared).map((l) => l.customer)].slice(0, LOOK_UP_MAX)) {
      const own = await ownContact(c, customer);
      if (own && (!on || own.id === on)) return share(customer, own.id, own);
    }
    return null;
  }

  /** Writes the customer to its contact, and finds that contact first when it has none of its own. */
  async function place(
    c: Clients, tenantId: TenantId, customer: StripeCustomer, link: Link | undefined, doc: MappingDoc, write: Write,
  ): Promise<Place> {
    const { id } = customer;
    const email = doc.matchBy === 'email' ? customer.email?.toLowerCase() : undefined;
    let holderId: string | undefined;
    try {
      if (email && (!link || link.shared)) {
        const [hit] = await c.hubspot.search('contacts', 'email', email);
        // HubSpot's search lags behind its records, so the contact itself has the last word.
        const holder = hit && (await unlessGone(c.hubspot.get('contacts', hit.id, HOLDER)));
        let at: Place | null;
        if (holder?.properties.email?.toLowerCase() === email) {
          holderId = holder.id;
          at = await useHolder(id, holder, write);
        } else at = await shareWithChanged(c, tenantId, id, customer.email!, link?.id ?? null, write);
        // A customer with a contact of its own does not leave it for another one's.
        if (at && !(at.shared && (await ownContact(c, id)))) return at;
      }
      return await write(null);
    } catch (e) {
      if (!email || !(e instanceof ProviderError) || e.errorClass !== 'conflict') throw e;
      holderId ??= (e.detail as { existingId?: string } | undefined)?.existingId;
      if (!holderId) throw e;
      const own = await ownContact(c, id);
      const holder = await unlessGone(c.hubspot.get('contacts', holderId, HOLDER));
      if (!holder) throw e; // removed this very moment: the next try finds the email free
      if (!own) return useHolder(id, holder, write);
      // Two contacts exist and only a person can say whether they are one. Everything but the email is written.
      return { ...await write(own.id, { withoutEmail: true }), emailHeldBy: holderId, held: holder.properties.email, email: own.properties.email };
    }
  }

  /** Stores where a customer is now, and queues everything that depends on it, its own job for `toStripe` when this is not that one. */
  const note = (tenantId: TenantId, id: string, link: Link | undefined, at: Place, ownJob = false) =>
    withTenant(sql, tenantId, async (tx) => {
      await saveLink(tx, tenantId, 'customer', id, 'contacts', at, at.remembered ?? null);
      if (at.toStripe) {
        await tx`
          insert into sending (tenant_id, stripe_type, stripe_id, fields, to_stripe)
          values (${tenantId}, 'customer', ${id}, '{}', ${JSON.stringify(at.toStripe)}::text::json)`;
        if (!ownJob) await enqueue(tx, { tenantId, kind: 'customer', objectKey: id }, clock.now());
      } else if (!ownJob) {
        // A payment has done what the customer's own job was given up on for, so that one is no longer given up.
        await tx`update jobs set state = 'done' where tenant_id = ${tenantId} and kind = 'customer' and object_key = ${id} and state = 'dead'`;
      }
      // Its job may be done, waiting, or lost with its event. Once it has run, it wakes this customer again.
      if (at.behind) await enqueue(tx, { tenantId, kind: 'customer', objectKey: at.behind }, clock.now());
      if (!at.shared) {
        // It owns the contact now, so a customer that owned it before (deleted since) no longer does.
        await tx`
          update links set shared = true, remembered = null, waiting = null where stripe_type = 'customer' and hubspot_id = ${at.id} and stripe_id <> ${id} and not shared`;
        await wakeOthers(tx, tenantId, at.id, id, at.email);
      }
      if (!link || link.id === at.id) return;
      if (!link.shared) {
        // Its own contact was removed in HubSpot. Who shared that goes along, a customer deleted in Stripe included.
        await wakeOthers(tx, tenantId, link.id, id);
        await tx`update links set hubspot_id = ${at.id} where stripe_type = 'customer' and hubspot_id = ${link.id} and shared`;
      }
      await moveDeals(tx, tenantId, link.id);
    });

  /**
   * Resolves where the customer is now, or null for a deleted customer that has no contact. Only the customer's own job writes
   * to Stripe. Any other, a payment's, would not come back here once the link is there, so it queues that job for it.
   */
  async function syncCustomer(c: Clients, tenantId: TenantId, id: string, ownJob = false): Promise<Place | null> {
    const customer = await c.stripe.getCustomer(id);
    if (customer.deleted) {
      const link = await linkOf(tenantId, 'customer', id);
      const own = await ownContact(c, id);
      if (own) {
        await c.hubspot.update('contacts', own.id, { stripe_customer_deleted: 'true' });
        await note(tenantId, id, link, { id: own.id, shared: false });
        return { id: own.id, shared: false };
      }
      // It never had one, or uses another customer's: that is left alone. A contact that was removed is not made again.
      if (!link) return null;
      if (await unlessGone(c.hubspot.get('contacts', link.id, HOLDER))) {
        // Its own contact no longer names it, so what that one holds is no longer about this customer.
        if (!link.shared) await withTenant(sql, tenantId, (tx) => tx`update links set remembered = null, waiting = null where stripe_type = 'customer' and stripe_id = ${id}`);
        return { id: link.id, shared: link.shared };
      }
      await withTenant(sql, tenantId, async (tx) => {
        await tx`delete from links where stripe_type = 'customer' and stripe_id = ${id}`;
        await wakeOthers(tx, tenantId, link.id, id);
      });
      return null;
    }
    const { doc, link, props, two } = await prepare(tenantId, 'customer_to_contact', 'customer', id, customer);
    const write = two ? bothWays(c, tenantId, customer, doc, link, two) : oneWayOnly(c, id, doc, props);
    const at = await place(c, tenantId, customer, link, doc, write).catch(fieldGone(tenantId, 'customer'));
    // On another customer's contact nothing was written, so there is nothing to remember, and nothing goes to Stripe.
    await note(tenantId, id, link, at, ownJob);
    if (at.toStripe && ownJob) {
      const { change, key, after } = at.toStripe;
      await c.stripe.updateCustomer(id, change, key);
      await withTenant(sql, tenantId, (tx) => tx`
        with noted as (delete from sending where stripe_type = 'customer' and stripe_id = ${id})
        update links set remembered = ${JSON.stringify(after)}::text::json where stripe_type = 'customer' and stripe_id = ${id} and not shared`);
    }
    return at;
  }

  /** The payment with what is left of its amount. A refund shows on the charge, not on the payment intent. */
  const afterRefunds = async (c: Clients, pi: StripePaymentIntent): Promise<StripePaymentIntent> => {
    const refunded = pi.latest_charge ? (await c.stripe.getCharge(pi.latest_charge)).amount_refunded : 0;
    return { ...pi, amount: pi.amount - refunded };
  };

  const dealProps = async (c: Clients, tenantId: TenantId, pi: StripePaymentIntent, doc?: MappingDoc): Promise<Record<string, string>> =>
    applyMapping(doc ?? (await activeDoc(tenantId, 'payment_to_deal')), await afterRefunds(c, pi));

  async function syncPayment(c: Clients, tenantId: TenantId, id: string): Promise<void> {
    const pi = await c.stripe.getPaymentIntent(id);
    if (pi.status !== 'succeeded') return;
    const { doc, link, props } = await prepare(tenantId, 'payment_to_deal', 'payment_intent', id, await afterRefunds(c, pi));
    const wrote = await c.hubspot.upsert('deals', 'stripe_payment_intent_id', id, props)
      .catch(fieldGone(tenantId, 'payment_intent'));
    const dealId = wrote.id;
    const remembered = whatBothHold(doc, props, wrote);
    let on = link?.contactId ?? null;
    const save = (contactId: string | null) =>
      withTenant(sql, tenantId, (tx) => saveLink(tx, tenantId, 'payment_intent', id, 'deals', { id: dealId, contactId }, remembered));
    await save(on);
    if (!pi.customer) return;
    /** The new contact is noted before the call, so a deal is on no contact we do not know of, also when the answer is lost. */
    const attach = async (to: string) => {
      if (on && on !== to) await unlessGone(c.hubspot.detachDealFromContact(dealId, on));
      await save(on = to);
      await c.hubspot.associateDealToContact(dealId, to);
      return true;
    };
    let contactId = (await linkOf(tenantId, 'customer', pi.customer))?.id ?? (await syncCustomer(c, tenantId, pi.customer))?.id;
    if (contactId && !(await unlessGone(attach(contactId)))) {
      // The contact was removed in HubSpot. It is made again, with the details of the customer it belonged to.
      const [owner] = await withTenant(sql, tenantId, (tx) => tx<{ id: string }[]>`
        select stripe_id as id from links
        where stripe_type = 'customer' and hubspot_id = ${contactId!} and not shared and stripe_id <> ${pi.customer}`);
      if (owner) await syncCustomer(c, tenantId, owner.id);
      contactId = (await syncCustomer(c, tenantId, pi.customer))?.id;
      if (contactId) await attach(contactId);
    }
  }

  return { activeDoc, linkOf, dealProps, syncCustomer, syncPayment };
}

/** `tenants` are the customers this engine serves: it runs and takes back their jobs and reads their evidence, nobody else's. */
export function createSyncEngine(deps: EngineDeps, tenants: TenantId[]): SyncEngine {
  const { sql, clock } = deps;
  const rand = deps.rand ?? Math.random;
  const { activeDoc, syncCustomer, syncPayment } = createHandlers(deps);
  // ponytail: failures in a row are counted in memory, per process. Move to the connections row when
  // more than one worker process shares a tenant. The sweep has a count of its own: its success says nothing about the
  // calls that jobs make, nor theirs about the event log.
  const failures = new Map<string, number>();
  /** When each customer's HubSpot was last asked which fields it has, in ms. */
  const lookedAt = new Map<TenantId, number>();

  const flowOf = (kind: string): Flow | null =>
    kind === 'customer' ? 'customer_to_contact' : kind === 'payment' ? 'payment_to_deal' : null;

  /** Back to ready without using up the attempt: the job was held, it did not fail. Not when another worker has it by now. */
  const release = (job: Job, workerId: string, error: string, runAt: Date) =>
    withSystem(sql, async (tx) => {
      const own = await tx`select 1 from jobs where id = ${job.id} and state = 'running' and locked_by = ${workerId} for update`;
      if (!own.length) return;
      await tx`
        delete from jobs where tenant_id = ${job.tenantId} and kind = ${job.kind} and object_key = ${job.objectKey}
          and state = 'ready'`;
      await tx`
        update jobs set state = 'ready', attempts = attempts - 1, locked_by = null, locked_at = null,
          last_error = ${error}, run_at = ${runAt}
        where id = ${job.id}`;
    });

  /** The next test call, unless one is already waiting or running: a provider has one. */
  const probe = async (tx: Tx, tenantId: TenantId, provider: Provider, now: Date, runAt = new Date(now.getTime() + PROBE_EVERY_MS)) => {
    const open = await tx`
      select 1 from jobs where tenant_id = ${tenantId} and kind = 'probe' and object_key = ${provider} and state in ('ready', 'running')`;
    if (!open.length) await enqueue(tx, { tenantId, kind: 'probe', objectKey: provider, runAt, bypassHold: true }, now);
  };

  /**
   * Asks HubSpot which fields it has, and puts right what depends on that: the open incident for removed fields, and what the
   * links remember. A field that is gone is empty there. One that is younger than a link's last write was made anew under
   * the old name, and is empty too. Any other that a link lists as `removed` was empty at that write or away: what it held
   * then is read (`waiting`: some link needs that), and not what it holds now, which a person may have changed since. Only
   * read, because a new sync of each record would undo such changes. What is wrong with the connection is told by the calls
   * for records, which are kept in `attempts`, and these are not (quietHubSpot). Only while the newest of those failed
   * (`failing`) they are kept too, or nothing would tell a customer without changes that HubSpot answers again.
   */
  // ponytail: a field restored just before this list and removed again just before its records are read counts as empty.
  async function lookForRemoved(tenantId: TenantId, flows: Look[]): Promise<void> {
    const hubspot = flows[0]!.failing ? (await clientsFor(deps, tenantId, null, true)).hubspot : await quietHubSpot(deps, tenantId);
    const lists = new Map<HubSpotObjectType, HubSpotProperty[]>();
    for (const { objectType } of flows) lists.set(objectType, await hubspot.listProperties(objectType));
    await takeOffRestored(tenantId, flows[0]!.named ?? [], lists);
    for (const { type, objectType, doc, oldest, waiting } of flows) {
      if (!oldest) continue; // nothing is remembered: only the incident asked
      const has = new Map(lists.get(objectType)!.map((p) => [p.name, p]));
      const madeAt = (to: string) => (has.get(to)?.createdAt ? new Date(has.get(to)!.createdAt!) : null);
      const fields = doc.fields.map((f) => f.to);
      const empty = fields.filter((to) => !has.has(to) || (madeAt(to) ?? oldest) > oldest);
      const back = fields.filter((to) => has.has(to));
      if (!empty.length && !waiting) continue;
      const links = await withTenant(sql, tenantId, async (tx) => {
        for (const to of empty) await forgetField(tx, type, to, madeAt(to));
        return tx<{ id: string; record: string; was: string; at: Date }[]>`
          select id, hubspot_id as record, remembered::text as was, ${wroteAt(tx)} as at from links
          where stripe_type = ${type} and ${someRemoved(tx)} and remembered::text ~ any(${back.map(namedRemoved)}::text[]) order by id limit ${READ_BACK_MAX}`;
      });
      for (let i = 0; i < links.length; i += READ_BATCH) {
        const some = links.slice(i, i + READ_BATCH).map((l) => ({ ...l, r: JSON.parse(l.was) as Remembered }));
        const wanted = back.filter((f) => some.some(({ r }) => r.removed!.includes(f)));
        const records = new Map((await hubspot.getHistory(objectType, some.map((l) => l.record), wanted)).map((o) => [o.id, o.propertiesWithHistory]));
        await withTenant(sql, tenantId, (tx) => rewrite(tx, some.map(({ id, record, was, at, r }) => {
          for (const f of r.removed!) if (back.includes(f)) r.hubspot[f] = heldAt(records.get(record)?.[f] ?? [], at);
          return { id, was, now: remembering(r, r.removed!.filter((f) => !back.includes(f))) };
        })));
      }
    }
  }

  /** Takes the fields that HubSpot has again off the open incident. With none left it stays as it is, and closes once no change waits. */
  async function takeOffRestored(tenantId: TenantId, named: string[], lists: Map<HubSpotObjectType, HubSpotProperty[]>): Promise<void> {
    const there = new Set([...lists].flatMap(([type, list]) => list.map((p) => `${type}.${p.name}`)));
    const missing = named.filter((f) => !there.has(f));
    if (!missing.length || missing.length === named.length) return;
    const [summary, fix] = aboutMissing('HubSpot', missing);
    await withTenant(sql, tenantId, (tx) => tx`
      update incidents set summary = ${summary}, fix = ${fix}, missing_fields = ${missing}
      where cause = 'SCHEMA_DRIFT' and state <> 'resolved' and missing_fields = ${named}::text[]`);
  }

  const sweepOf = (tenantId: TenantId) => `${tenantId}:sweep`;
  /** A refused key is an answer of Stripe's, whoever was told: the sweeps without one are then no longer in a row. */
  const endsCount = (tenantId: TenantId, e: ProviderError) => {
    if (e.provider === 'stripe' && e.errorClass === 'auth') failures.delete(sweepOf(tenantId));
  };

  /** Why no job of this customer gets through now, as far as Slipway knows without a call. Null: nothing it knows of. */
  const heldBy = async (tx: Tx, tenantId: TenantId, now: Date): Promise<string | null> => {
    const [t] = await tx`select 1 from tenants where id = ${tenantId} and live_at is not null`;
    if (!t) return WAITS_FOR.go_live();
    const [c] = await tx<{ provider: Provider; status: string }[]>`
      select provider, status from connections c where tenant_id = ${tenantId} and ${onHold(tx, now)} order by status = 'active', status, provider limit 1`;
    return c ? WAITS_FOR[c.status === 'active' ? 'rate_limit' : c.status === 'paused_outage' ? 'outage' : 'auth'](c.provider) : null;
  };

  /**
   * Whether HubSpot takes our calls now and has every field that these records need: asked when a replay is pressed, because Slipway
   * may not have met the trouble yet, or not that it is over. Two calls at most. They say nothing about a record: how a replay ends,
   * its jobs tell. Resolves `field` when one is missing, and the error's class when a call fails.
   */
  async function askHubSpot(tenantId: TenantId, records: string[]): Promise<'ready' | 'field' | ErrorClass> {
    const hubspot = await quietHubSpot(deps, tenantId);
    try {
      for (const [flow, type] of [['customer_to_contact', 'contacts'], ['payment_to_deal', 'deals']] as const) {
        // A payment writes its customer too when that is not in HubSpot yet, and only its job finds out.
        if (type === 'deals' && records.every((id) => id.startsWith('cus_'))) continue;
        const has = (await hubspot.listProperties(type)).map((p) => p.name);
        const doc = await activeDoc(tenantId, flow);
        const needs = [...doc.fields.map((f) => f.to), ...Object.keys(doc.constants ?? {}), ...OUR_PROPERTIES.filter((p) => p.type === type).map((p) => p.name)];
        if (needs.some((f) => !has.includes(f))) return 'field';
      }
      return 'ready';
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      return e.errorClass;
    }
  }

  /**
   * Notes how the replays ended of which that is known by now: every record got through, or what is left was given up on or waits
   * for something that trying again does not bring. With none under way any more the incident is no longer recovering.
   */
  async function endReplays(tx: Tx, tenantId: TenantId, conflicts: string[], now: Date): Promise<void> {
    const rows = await tx<{ id: string; cause: Cause; replays: Replay[] }[]>`
      select id, cause, replays from incidents
      where tenant_id = ${tenantId} and jsonb_path_exists(replays, '$[*] ? (!exists(@.ended))') for update`;
    const held = rows.length ? await heldBy(tx, tenantId, now) : null;
    for (const { id, cause, replays } of rows) {
      for (const r of replays.filter((x) => !x.ended)) {
        // Of each record the jobs that wait or run, or else how its last one ended.
        const jobs = await tx<{ record: string; state: string; error: string | null }[]>`
          select object_key as record, state, last_error as error from jobs j
          where tenant_id = ${tenantId} and kind in ('customer', 'payment') and object_key = any(${r.records}::text[])
            and (state in ('ready', 'running') or not exists (select 1 from jobs n where n.tenant_id = j.tenant_id
              and n.object_key = j.object_key and n.kind = j.kind and (n.state in ('ready', 'running') or n.seq > j.seq)))`;
        const why = jobs.filter((j) => j.state !== 'done')
          .map((j) => ({ record: j.record, why: j.state === 'running' ? null : j.state === 'dead' ? stuckOn(j.error, true) : held ?? stuckOn(j.error, false) }));
        if (why.some((x) => !x.why)) continue; // still under way
        if (cause === 'EMAIL_CONFLICT') {
          for (const record of r.records) if (conflicts.includes(record)) why.push({ record, why: WAITS_FOR.email() });
        }
        const stuck = new Set(why.map((x) => x.record)).size;
        r.ended = { at: now.toISOString(), ok: !stuck, how: replayEnded(r.records.length, stuck, why[0]?.why ?? '') };
      }
      await tx`
        update incidents set replays = ${tx.json(replays as never)},
          state = case when state = 'recovering' and ${replays.every((r) => r.ended)} then 'open' else state end
        where id = ${id}`;
    }
  }

  /**
   * After a refused login or a rate limit: resolves when the jobs may try again, or null for any other error. A refused
   * login has paused the connection already (clientsFor). Where it has not, there is a new key to try at once.
   */
  async function hold(tenantId: TenantId, e: ProviderError, now: Date): Promise<Date | null> {
    if (e.errorClass === 'auth') return now;
    if (e.errorClass !== 'rate_limit') return null;
    const until = new Date(now.getTime() + (e.retryAfterMs ?? 10_000));
    await withTenant(sql, tenantId, (tx) => tx`update connections set not_before = ${until} where provider = ${e.provider}`);
    return until;
  }

  async function onError(job: Job, workerId: string, e: unknown): Promise<void> {
    const now = clock.now();
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof ProviderError) endsCount(job.tenantId, e);
    if (job.kind === 'probe') {
      // Still down: look again later. A probe never dies, the circuit would stay open for ever.
      // After a refused key the next one is due at once: it tries the key saved meanwhile, or ends without a call.
      const refused = e instanceof ProviderError && e.errorClass === 'auth';
      // One transaction: a worker that stopped between the two would leave the connection paused with no test call.
      await withSystem(sql, async (tx) => {
        await completeIn(tx, job.id, workerId);
        await probe(tx, job.tenantId, job.objectKey as Provider, now, refused ? now : undefined);
      });
      return;
    }
    if (e instanceof ProviderError) {
      const provider = e.provider;
      const until = await hold(job.tenantId, e, now);
      if (until) {
        await release(job, workerId, message, until);
        return;
      }
      if (NO_ANSWER.includes(e.errorClass)) {
        const key = `${job.tenantId}:${provider}`;
        const count = (failures.get(key) ?? 0) + 1;
        failures.set(key, count);
        if (count >= CIRCUIT_AT) {
          failures.delete(key);
          await withTenant(sql, job.tenantId, async (tx) => {
            await tx`update connections set status = 'paused_outage' where provider = ${provider} and status = 'active'`;
            await probe(tx, job.tenantId, provider, now);
          });
          await release(job, workerId, message, now);
          return;
        }
      }
      const flow = flowOf(job.kind);
      if (e.errorClass === 'validation' && e.code === 'PROPERTY_DOESNT_EXIST' && flow) {
        // ponytail: each job of a paused flow tries again once a minute and the first success resumes the
        // flow. One probe per flow instead, if those calls ever matter.
        await withTenant(sql, job.tenantId, (tx) => tx`update mappings set flow_paused = true where flow = ${flow} and active`);
        await release(job, workerId, message, new Date(now.getTime() + FLOW_RETRY_MS));
        return;
      }
    }
    await fail(sql, job.id, workerId, message, now, rand);
  }

  return {
    async receiveWebhook(tenantId, provider, req) {
      const answer = (status: number, body: string): HttpResponse => ({ status, headers: {}, body });
      if (provider !== 'stripe') return answer(404, 'no receiver for this provider');
      const now = clock.now();
      const body = req.body ?? '';
      const secret = (await secretsFor(deps, tenantId)).stripe.webhookSecret ?? '';
      const check = verifyStripeSignature(body, req.headers['stripe-signature'], secret, now);
      let reason = check.ok ? null : check.reason;
      let event: StripeEvent | null = null;
      if (check.ok) {
        try {
          event = JSON.parse(body) as StripeEvent;
          if (typeof event?.id !== 'string' || typeof event.type !== 'string') reason = 'malformed';
        } catch {
          reason = 'malformed';
        }
      }
      if (reason || !event) {
        await withTenant(sql, tenantId, (tx) => tx`
          insert into inbox_events (tenant_id, provider, disposition, reason, body, received_at)
          values (${tenantId}, 'stripe', 'rejected', ${reason}, ${namedEvent(body)}, ${now})`);
        return answer(400, reason ?? 'malformed');
      }
      const accepted = event;
      const fresh = await withTenant(sql, tenantId, (tx) => storeEvent(tx, tenantId, accepted, body, 'accepted', null, now));
      return answer(200, fresh ? 'accepted' : 'duplicate');
    },

    async runOnce(workerId) {
      const job = await claim(sql, tenants, workerId, clock.now());
      if (!job) return false;
      try {
        const c = await clientsFor(deps, job.tenantId, job.id);
        if (job.kind === 'probe') {
          const provider = job.objectKey as Provider;
          // Planned for an outage. If the key was refused since, only a new one helps and there is nothing to ask.
          const [down] = await withTenant(sql, job.tenantId, (tx) =>
            tx`select 1 from connections where provider = ${provider} and status = 'paused_outage'`);
          if (down) {
            await (provider === 'stripe' ? c.stripe.getAccount() : c.hubspot.getTokenInfo());
            await withTenant(sql, job.tenantId, (tx) =>
              tx`update connections set status = 'active' where provider = ${provider} and status = 'paused_outage'`);
          }
        } else if (job.kind === 'customer') await syncCustomer(c, job.tenantId, job.objectKey, true);
        else if (job.kind === 'payment') await syncPayment(c, job.tenantId, job.objectKey);
        else throw new Error(`unknown job kind ${job.kind}`);
        const flow = flowOf(job.kind);
        if (flow) {
          await withTenant(sql, job.tenantId, (tx) =>
            tx`update mappings set flow_paused = false where flow = ${flow} and flow_paused`);
        }
        failures.delete(`${job.tenantId}:stripe`);
        failures.delete(`${job.tenantId}:hubspot`);
        await complete(sql, job.id, workerId);
      } catch (e) {
        await onError(job, workerId, e);
      }
      return true;
    },

    async sweep(tenantId) {
      const [conn] = await withTenant(sql, tenantId, (tx) =>
        tx<{ sweep_checkpoint: string | null; status: string; wait: boolean | null; refused: Date | null }[]>`
          select sweep_checkpoint, status, not_before > ${clock.now()} as wait, ${refusedAt(tx)} as refused
          from connections c where provider = 'stripe'`);
      // A refused key is refused until there is another one, or until a go-live check got through with it.
      if (conn?.wait || conn?.refused) return null;
      const { stripe } = await clientsFor(deps, tenantId, null);
      const since = conn?.sweep_checkpoint == null ? undefined : Number(conn.sweep_checkpoint);
      const events: StripeEvent[] = [];
      try {
        for (let after: string | undefined; ;) {
          const page = await stripe.listEvents({ createdGte: since, startingAfter: after, limit: 100, types: STRIPE_EVENTS });
          events.push(...page.data);
          if (!page.has_more || page.data.length === 0) break;
          after = page.data.at(-1)!.id;
        }
      } catch (e) {
        // Trouble at Stripe is told by its incident. The checkpoint stays, so the next sweep lists the same events and more.
        if (!(e instanceof ProviderError)) throw e;
        endsCount(tenantId, e);
        if (await hold(tenantId, e, clock.now())) return null;
        if (!NO_ANSWER.includes(e.errorClass)) throw e;
        failures.set(sweepOf(tenantId), (failures.get(sweepOf(tenantId)) ?? 0) + 1);
        return null;
      }
      failures.delete(sweepOf(tenantId));
      if (conn?.status === 'paused_auth') {
        await withTenant(sql, tenantId, (tx) =>
          tx`update connections set status = 'active' where provider = 'stripe' and status = 'paused_auth'`);
      }
      const now = clock.now();
      const settled = events.filter((e) => now.getTime() - e.created * 1000 >= SWEEP_GRACE_MS);
      if (settled.length === 0) return 0;
      return withTenant(sql, tenantId, async (tx) => {
        let recovered = 0;
        for (const event of settled.reverse()) {
          if ((await tx`select 1 from inbox_events where provider = 'stripe' and event_id = ${event.id}`).length) continue;
          // It did come and we turned it away. Only Stripe knows its event ids, so this is what tells it from a stranger's.
          // `body` is the event id it named, or the whole request in a row stored before only the id was kept.
          const rejected = await tx`
            select 1 from inbox_events
            where disposition = 'rejected' and reason = 'bad_signature' and position(${event.id}::text in body) > 0 limit 1`;
          await storeEvent(tx, tenantId, event, JSON.stringify(event), 'recovered', rejected.length ? 'was_rejected' : null, now);
          recovered++;
        }
        await tx`update connections set sweep_checkpoint = ${Math.max(...settled.map((e) => e.created))} where provider = 'stripe'`;
        return recovered;
      });
    },

    async tick() {
      const now = clock.now();
      const reaped = await reapExpired(sql, tenants, now, LEASE_MS);
      const due = tenants.filter((id) => now.getTime() - (lookedAt.get(id) ?? 0) >= FIELDS_EVERY_MS);
      const toLook = await withSystem(sql, async (tx) => {
        const crashed = reaped.length
          ? await tx<{ id: string; tenant_id: string; record: string | null }[]>`
            select id, tenant_id, case when kind in ('customer', 'payment') then object_key end as record from jobs where id = any(${reaped}::uuid[])`
          : [];
        const served = await tx<{ id: string }[]>`select id from tenants where id = any(${tenants}::uuid[])`;
        // `held`: a worker has the test call, or it was taken back from a stopped one (which sets run_at) less than a minute ago.
        const paused = await tx<{ tenant_id: string; provider: Provider; held: boolean }[]>`
          select c.tenant_id, c.provider, exists (select 1 from jobs j where j.tenant_id = c.tenant_id and j.kind = 'probe'
            and j.object_key = c.provider and (j.state = 'running'
              or (j.last_error is not null and j.run_at > ${new Date(now.getTime() - TIMEOUT_VERDICT_MS)}))) as held
          from connections c where c.tenant_id = any(${tenants}::uuid[]) and c.status = 'paused_outage'`;
        // A connection paused for an outage always has a test call coming; one that lost its call gets a new one.
        for (const c of paused) await probe(tx, c.tenant_id, c.provider, now);
        for (const { id } of served) {
          // `moot`: under way when Stripe refused the key, and failed in another way. Only the key matters by then.
          const unread = await tx<(Attempt & { id: string; record: string | null; moot: boolean | null })[]>`
            select a.id, a.provider, a.route, a.status, a.error_class as "errorClass", a.code, a.latency_ms as "latencyMs", a.at,
              a.missing_fields as "missingFields",
              case when j.kind in ('customer', 'payment') then j.object_key end as record,
              a.provider = 'stripe' and a.error_class <> 'auth' and a.at >= (
                select ${refusedAt(tx)} from connections c where c.tenant_id = ${id} and c.provider = 'stripe') as moot
            from attempts a left join jobs j on j.id = a.job_id where a.tenant_id = ${id} and not a.diagnosed`;
          const held = (p: Provider) => paused.some((c) => c.tenant_id === id && c.provider === p && c.held);
          const attempts = unread.filter((a) => !undecided(unread, a.provider, now, held(a.provider)));
          await tx`update attempts set diagnosed = true where id = any(${attempts.map((a) => a.id)}::bigint[])`;
          await tx`
            delete from inbox_events where tenant_id = ${id} and disposition = 'rejected'
              and received_at < ${new Date(now.getTime() - KEEP_REJECTED_MS)}`;
          const inbox = await tx<{
            provider: Provider; event_id: string | null; disposition: string; reason: string | null;
            out_of_order: boolean; received_at: Date; dupes: number; diagnosed: boolean; object_key: string | null;
          }[]>`
            select provider, event_id, disposition, reason, out_of_order, received_at, diagnosed, object_key,
              duplicate_count - diagnosed_duplicates as dupes
            from inbox_events
            where tenant_id = ${id} and (not diagnosed or duplicate_count > diagnosed_duplicates) for update`;
          // Stripe's own webhooks that we rejected: the new ones, and all since the secret on file was entered, because that
          // secret stays wrong however quiet it is. A webhook that passed, for an event newer than the sweep that found
          // these, was signed after them: then the secret is right after all.
          // ponytail: reads every such row on each tick. Keep only a count and the records if a secret stays wrong for weeks.
          const refused = await tx<{ provider: Provider; at: Date; record: string | null }[]>`
            select e.provider, e.received_at as at, e.object_key as record
            from inbox_events e join connections c on c.tenant_id = e.tenant_id and c.provider = e.provider
            where e.tenant_id = ${id} and e.reason = 'was_rejected' and (not e.diagnosed or (e.event_created > c.webhook_secret_at
              and e.received_at >= coalesce((select max(event_created) from inbox_events
                where tenant_id = ${id} and provider = 'stripe' and disposition = 'accepted'), '-infinity')))`;
          await tx`
            update inbox_events set diagnosed = true, diagnosed_duplicates = duplicate_count
            where tenant_id = ${id} and (not diagnosed or duplicate_count > diagnosed_duplicates)`;
          const fresh = inbox.filter((r) => !r.diagnosed);
          const seen = (r: (typeof inbox)[number]) => ({ provider: r.provider, eventId: r.event_id ?? '', at: r.received_at, record: r.object_key });
          const conflicts = await tx<{ record: string }[]>`
            select stripe_id as record from links where tenant_id = ${id} and email_held_by is not null order by stripe_id`;
          const dead = await tx<(Evidence['givenUp'][number] & { seq: string })[]>`
            update jobs set diagnosed = true
            where tenant_id = ${id} and state = 'dead' and not diagnosed and kind in ('customer', 'payment')
            returning object_key as record, last_error as error, attempts, seq`;
          // The incident says which fields are missing, and the ones it names already stand in calls that were read before.
          const [drift] = attempts.some((a) => a.code === 'PROPERTY_DOESNT_EXIST') ? await tx<{ fields: string[] }[]>`
            select missing_fields as fields from incidents where tenant_id = ${id} and cause = 'SCHEMA_DRIFT' and state <> 'resolved'` : [];
          const evidence: Evidence = {
            attempts: attempts.filter((a) => !a.moot),
            webhookRejections: refused.map((r) => ({ ...r, reason: 'bad_signature' })),
            duplicateDeliveries: inbox.flatMap((r) => Array.from({ length: r.dupes }, () => seen(r))),
            outOfOrderEvents: fresh.filter((r) => r.out_of_order).map(seen),
            sweepRecovered: fresh.filter((r) => r.disposition === 'recovered' && !r.reason).map(seen),
            expiredLeases: crashed.filter((j) => j.tenant_id === id).map((j) => ({ jobId: j.id, at: now, record: j.record })),
            openCircuits: [
              ...paused.filter((c) => c.tenant_id === id).map((c) => c.provider),
              ...((failures.get(sweepOf(id)) ?? 0) >= CIRCUIT_AT ? ['stripe' as const] : []),
            ],
            emailConflicts: [...conflicts],
            givenUp: dead.toSorted((a, b) => Number(a.seq) - Number(b.seq)),
            missingFields: drift?.fields ?? [],
          };
          const findings = diagnose(evidence);
          for (const f of findings) {
            if (f.severity === 'note') {
              const detail = { cause: f.cause, side: f.side, provider: f.provider, count: f.evidenceCount };
              await tx`
                insert into audit_log (tenant_id, actor, action, detail, at)
                values (${id}, 'system', 'diagnosis.note', ${tx.json(detail as never)}, ${now})`;
              continue;
            }
            // Still happening: the open incident takes the new records in, and is open again if a replay was under way.
            // A give-up has an incident per record, which takes the newest error. One for removed fields names them all.
            const open = f.cause === 'GAVE_UP'
              ? await tx`
                update incidents set side = ${f.side}, provider = ${f.provider}, summary = ${f.summary}, state = 'open'
                where tenant_id = ${id} and cause = ${f.cause} and affected = ${f.records}::text[]
                  and state <> 'resolved' returning id`
              : await tx`
                update incidents set affected = ${merged(tx, f.records)}, state = 'open'${f.missingFields
                  ? tx`, summary = ${f.summary}, fix = ${f.fix}, missing_fields = ${f.missingFields}` : tx``}
                where tenant_id = ${id} and cause = ${f.cause} and coalesce(provider, '') = ${f.provider ?? ''}
                  and state <> 'resolved' returning id`;
            if (open.length) continue;
            await tx`
              insert into incidents (tenant_id, cause, side, provider, detected_at, summary, fix, affected, missing_fields)
              values (${id}, ${f.cause}, ${f.side}, ${f.provider}, ${now}, ${f.summary}, ${f.fix}, ${f.records}, ${f.missingFields ?? []})`;
          }
          // While we may not call a provider, every record that waits for it is affected, not only the ones whose call failed.
          await tx`
            update incidents i set affected = ${merged(tx, tx`array(
              select object_key from jobs where tenant_id = ${id} and state = 'ready' and kind in ('customer', 'payment'))`)}
            where tenant_id = ${id} and state <> 'resolved' and cause in ('AUTH_EXPIRED', 'PROVIDER_OUTAGE', 'RATE_LIMITED')
              and exists (select 1 from connections c
                where c.tenant_id = i.tenant_id and c.provider = i.provider and (c.status <> 'active' or c.not_before > ${now}))`;
          // A refused key is an answer: the trouble before it is over, and what waits now waits for a new key.
          await tx`
            update incidents i set state = 'resolved', resolved_at = ${now}, actions = actions || ${ENDED_REFUSED}::text
            where tenant_id = ${id} and state <> 'resolved' and cause in ('PROVIDER_OUTAGE', 'RATE_LIMITED')
              and exists (select 1 from connections c where c.tenant_id = i.tenant_id and c.provider = i.provider and ${refusedAt(tx)} is not null)`;
          await endReplays(tx, id, conflicts.map((c) => c.record), now);
          // A given-up record's incident closes when a later job for it went through, however busy the queue is.
          await tx`
            update incidents i set state = 'resolved', resolved_at = ${now}, actions = actions || 'Resolved: the record went through.'::text
            where tenant_id = ${id} and state <> 'resolved' and cause = 'GAVE_UP' and (
              select j.state from jobs j where j.tenant_id = ${id} and j.object_key = i.affected[1] and j.state in ('done', 'dead')
              order by j.seq desc limit 1) = 'done'`;
          // These are about one provider and close once that one is well and no change waits for it, whatever else a change waits for.
          // Well is: it has answered, not that no call was made since the last tick. Somebody always asks: the sweep at Stripe, and
          // at HubSpot a job, a test call or the look at its fields. After a new signing secret the sweep still has to find what was
          // rejected just before it: the same incident, not a second one.
          await tx`
            update incidents i set state = 'resolved', resolved_at = ${now}, actions = actions || 'Resolved: the cause is over and no change was waiting for it.'::text
            from connections c join connections o on o.tenant_id = c.tenant_id and o.provider <> c.provider
            where i.tenant_id = ${id} and i.state <> 'resolved' and c.tenant_id = i.tenant_id and c.provider = i.provider
              and i.cause || ' ' || i.provider <> all(${findings.map((f) => `${f.cause} ${f.provider}`)}::text[])
              and case when i.cause = 'SIGNATURE_MISMATCH' then c.webhook_secret_at <= ${new Date(now.getTime() - SWEEP_GRACE_MS)}
                when i.cause = any(${UNTIL_ANSWERED}::text[]) then not ${onHold(tx, now)} and ${answered(tx)} else false end
              and not exists (select 1 from jobs j join tenants t on t.id = j.tenant_id
                where j.tenant_id = ${id} and j.state in ('ready', 'running') and j.kind in ('customer', 'payment')
                  and t.live_at is not null and ${waitsFor(tx, now)})`;
          const busy = await tx`select 1 from jobs where tenant_id = ${id} and state in ('ready', 'running') limit 1`;
          if (busy.length) continue;
          await tx`
            update incidents i set state = 'resolved', resolved_at = ${now}, actions = actions || 'Resolved: the cause was no longer seen and no job was waiting.'::text
            where tenant_id = ${id} and state <> 'resolved' and cause <> all(${['GAVE_UP', 'SIGNATURE_MISMATCH', ...UNTIL_ANSWERED]}::text[])
              and not (cause = any(${findings.map((f) => f.cause)}::text[]))`;
        }
        // Only where something is remembered, the open incident names a field or one waits for HubSpot to answer (a change that is held
        // for Stripe does not ask it), and not while HubSpot may not be called.
        return tx<(Look & { tenant: TenantId })[]>`
          select m.tenant_id as tenant, t.type, t."objectType", m.doc, l.oldest, l.waiting, i.named, not ${answered(tx)} as failing
          from mappings m
          join (values ('customer_to_contact', 'customer', 'contacts'), ('payment_to_deal', 'payment_intent', 'deals')) t (flow, type, "objectType") on t.flow = m.flow
          join connections c on c.tenant_id = m.tenant_id and c.provider = 'hubspot'
          cross join lateral (
            select (select min(${wroteAt(tx)}) from links where tenant_id = m.tenant_id and stripe_type = t.type and remembered is not null) as oldest,
              exists (select 1 from links where tenant_id = m.tenant_id and stripe_type = t.type and ${someRemoved(tx)}) as waiting) l
          left join lateral (
            select missing_fields as named from incidents where tenant_id = m.tenant_id and cause = 'SCHEMA_DRIFT' and state <> 'resolved') i on true
          where m.tenant_id = any(${due}::uuid[]) and m.active
            and (l.oldest is not null or exists (select 1 from unnest(i.named) f where f like t."objectType" || '._%')
              or (not ${answered(tx)} and exists (select 1 from incidents n where n.tenant_id = m.tenant_id and n.state <> 'resolved'
                and n.provider = 'hubspot' and n.cause = any(${UNTIL_ANSWERED}::text[]))))
            and not ${onHold(tx, now)}`;
      });
      for (const [tenantId, flows] of Map.groupBy(toLook, (r) => r.tenant)) {
        lookedAt.set(tenantId, now.getTime());
        await lookForRemoved(tenantId, flows).catch((e) => {
          if (!(e instanceof ProviderError)) throw e; // no answer: it is asked again next time
        });
      }
    },

    async reconnect(tenantId, provider, secrets) {
      await withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ secrets_encrypted: Buffer }[]>`
          select secrets_encrypted from connections where provider = ${provider} for update`;
        if (!row) throw new Error(`no ${provider} connection`);
        const merged: Secrets = { ...unseal(deps.secretsKey, row.secrets_encrypted) };
        if (secrets.token) merged[provider === 'stripe' ? 'apiKey' : 'token'] = secrets.token;
        const newSecret = !!secrets.webhookSecret && secrets.webhookSecret !== merged.webhookSecret;
        if (newSecret) merged.webhookSecret = secrets.webhookSecret;
        await tx`
          update connections set secrets_encrypted = ${seal(deps.secretsKey, merged)},
            webhook_secret_at = case when ${newSecret} then ${clock.now()} else webhook_secret_at end,
            status = case when status = 'paused_auth' and ${!!secrets.token} then 'active' else status end
          where provider = ${provider}`;
        await tx`
          update incidents set actions = actions || ${`${provider === 'stripe' ? 'Stripe' : 'HubSpot'} was reconnected with new credentials.`}::text
          where provider = ${provider} and state <> 'resolved' and cause in ('AUTH_EXPIRED', 'SIGNATURE_MISMATCH')`;
      });
    },

    // Nothing is replayed from memory: each job reads the record from Stripe as it is now, and writes are keyed on
    // the Stripe id. So a replay cannot bring old data back or make a second record, whenever it is run.
    async replay(tenantId, incidentId) {
      const find = async (tx: Tx) => (await tx<{ affected: string[]; replays: Replay[]; done: number }[]>`
        select affected, replays, cardinality(actions) as done from incidents where id = ${incidentId} for update`)[0];
      const [found, waits] = await withTenant(sql, tenantId, async (tx) => [await find(tx), await heldBy(tx, tenantId, clock.now())] as const);
      if (!found) return null;
      if (!found.affected.length) return 0;
      // An outage or a rate limit of HubSpot's may be over since Slipway last asked. Only HubSpot knows.
      const passing = [WAITS_FOR.outage('hubspot'), WAITS_FOR.rate_limit('hubspot')];
      const answer = !waits || passing.includes(waits) ? await askHubSpot(tenantId, found.affected) : null;
      const answers = answer === 'ready' || answer === 'field';
      const now = clock.now();
      return withTenant(sql, tenantId, async (tx) => {
        const incident = await find(tx);
        if (!incident) return null;
        const { affected: records, replays, done } = incident;
        for (const id of records) {
          await enqueue(tx, { tenantId, kind: id.startsWith('cus_') ? 'customer' : 'payment', objectKey: id }, now);
        }
        // What an earlier try ran into says nothing about this replay (endReplays).
        await tx`update jobs set last_error = null where state = 'ready' and kind in ('customer', 'payment') and object_key = any(${records}::text[])`;
        if (waits && answers) {
          // As after a test call that got through: the jobs may go now.
          await tx`
            update connections set not_before = null, status = case when status = 'paused_outage' then 'active' else status end
            where provider = 'hubspot'`;
        }
        let why = await heldBy(tx, tenantId, now);
        if (why && passing.includes(why)) { // still, or by now for another reason
          if (answer === 'auth' || answer === 'rate_limit') why = WAITS_FOR[answer]('hubspot');
          else if (NO_ANSWER.some((x) => x === answer)) why = WAITS_FOR.outage('hubspot');
        }
        const replay: Replay = { at: now.toISOString(), action: done, records };
        if (why) replay.ended = { at: replay.at, ok: false, how: replayEnded(records.length, records.length, why) };
        await tx`
          update incidents set actions = actions || ${`Replayed: ${records.length} record${records.length === 1 ? '' : 's'} queued again.`}::text,
            replays = ${tx.json([...replays, replay] as never)},
            state = case when state = 'resolved' then state when ${answer === 'ready' && !why} then 'recovering' else 'open' end
          where id = ${incidentId}`;
        await tx`
          insert into audit_log (tenant_id, actor, action, detail, at)
          values (${tenantId}, 'user', 'incident.replay', ${tx.json({ incidentId, records: records.length })}, ${now})`;
        return records.length;
      });
    },
  };
}
