// The one lasting customer: real Stripe and HubSpot test accounts, reached over the network, beside the visitors' invented
// ones. It has a loop of its own, so however long its accounts take to answer, no visitor waits for it. It imports nothing
// of the lab.
import { hkdfSync, randomUUID } from 'node:crypto';
import { STRIPE_WEBHOOK_PATH } from '../api/server.ts';
import { ProviderError } from '../core/types.ts';
import type { Clock, HttpRequest, HttpResponse, Provider, StripeClient, Transport } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql, Tx } from '../db/pool.ts';
import { fetchTransport } from '../providers/fetch.ts';
import { verifyStripeSignature } from '../providers/webhook.ts';
import { MAX_ATTEMPTS } from '../queue/jobs.ts';
import { clientsFor, createSyncEngine, ensureProperties, seal, storeTenant, STRIPE_EVENTS, unlessGone, unseal } from '../sync/engine.ts';
import type { Clients, EngineDeps, Secrets } from '../sync/engine.ts';

/** Always the same, so a restart finds the customer it had. */
export const LASTING_ID = '51195a4e-0000-4000-8000-000000000001';
/** Held by the one server that works for this customer. A server beside it looks this often whether it has stopped. */
const TURN_LOCK = 733103;
const TURN_EVERY_MS = 20_000;
/** The working server lets the database hear from it this often. After the longer silence the database ends its turn. */
const PULSE_MS = 10_000;
const SILENT_MS = 30_000;
/** A sweep, a tick and a look at the queue: about 10 transactions and a call to Stripe. */
const ROUND_MS = 30_000;
const SET_UP_AGAIN_MS = 20_000;
const SET_UP_AGAIN_MAX_MS = 5 * 60_000;
/** A missing permission waits for a person, and a try costs up to two calls to Stripe: one a minute at most. */
const PERMISSION_AGAIN_MS = 60_000;
/** What stopped is tried again within the hour: a round and the work after it still fit in. */
const TRY_AGAIN_MS = 55 * 60_000;
const KEEP_CALLS_MS = 30 * 24 * 60 * 60_000;
/** At most so many old calls are deleted in a round, and once there are fewer the next look is an hour later. */
const DELETE_MOST = 1_000;
const DELETE_EVERY_MS = 60 * 60_000;
/** Rejected webhooks are kept to tell a wrong signing secret from a webhook that never came. Anyone can send one, so at most
 *  this many at once and then one in so many ms: 17,000 a day, some 10 MB. */
const REJECTED_AT_ONCE = 50;
const REJECTED_EVERY_MS = 5_000;
/** The six of the go-live check (src/golive/gates.ts) and the two for making our fields. */
const HUBSPOT_SCOPES = [
  'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.deals.read', 'crm.objects.deals.write',
  'crm.schemas.contacts.read', 'crm.schemas.contacts.write', 'crm.schemas.deals.read', 'crm.schemas.deals.write',
];
/** What a restricted Stripe key needs, as https://docs.stripe.com/keys/permissions-reference calls it, and a call that tells. */
const STRIPE_PERMISSIONS: [string, (stripe: StripeClient) => Promise<unknown>][] = [
  ['customer_read', (stripe) => stripe.listCustomers({ limit: 1 })],
  ['payment_intent_read', (stripe) => stripe.getPaymentIntent('pi_slipway_permission_check')],
  ['charge_read', (stripe) => stripe.getCharge('ch_slipway_permission_check')],
  ['event_read', (stripe) => stripe.listEvents({ limit: 1 })],
  ['webhook_write', (stripe) => stripe.listWebhookEndpoints()], // tells only that it may read them: register() tells the rest
];

export interface Accounts {
  stripeKey: string; hubspotToken: string;
  /** Where the internet reaches this server. */
  publicUrl: string;
  /** Where the two APIs are, when not at Stripe and HubSpot: a simulator behind a web server. */
  stripeApi?: string; hubspotApi?: string;
}

/**
 * The lasting customer's settings, or null when they are not all there. Throws, without showing the value, when one cannot
 * be right. A Stripe key that is not a test key is refused also when the rest is missing.
 */
export function readAccounts(env: Record<string, string | undefined>, log: (line: string) => void): Accounts | null {
  const given = (name: string) => env[name]?.trim() ?? ''; // pasted with a line break, a key would be sent without and hidden with it
  const secret = (name: string) => {
    if (/[^!-~]/.test(given(name))) throw new Error(`${name} has a space, a line break or another character inside that no key has. Paste it again.`);
    return given(name);
  };
  const address = (name: string) => {
    if (given(name) && !/^https?:$/.test(URL.parse(given(name))?.protocol ?? '')) throw new Error(`${name} is not a web address. It must begin with https:// or http://.`);
    return given(name);
  };
  const stripeKey = secret('STRIPE_SECRET_KEY');
  if (/^\w+_live_/.test(stripeKey)) throw new Error('STRIPE_SECRET_KEY is a live key. Slipway works with test accounts only: use the secret key of a sandbox, which begins with sk_test_.');
  if (stripeKey && !/^[sr]k_test_./.test(stripeKey)) throw new Error('STRIPE_SECRET_KEY is not a secret test key. Use the secret key of a sandbox, which begins with sk_test_.');
  const accounts = {
    stripeKey, hubspotToken: secret('HUBSPOT_TOKEN'), publicUrl: address('PUBLIC_URL'),
    stripeApi: address('STRIPE_API_URL') || undefined, hubspotApi: address('HUBSPOT_API_URL') || undefined,
  };
  const missing = ['STRIPE_SECRET_KEY', 'HUBSPOT_TOKEN', 'PUBLIC_URL'].filter((name) => !given(name));
  if (!missing.length) return accounts;
  if (missing.length < 3) log(`lasting customer: off, because ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set`);
  return null;
}

/** Stores the customer, or finds it. Its keys are put on file when this server begins to work for it, and nothing is called before. */
export async function openLasting(opts: { sql: Sql; clock: Clock; accounts: Accounts; log: (line: string) => void }) {
  const { sql, clock, accounts } = opts;
  const say = (line: string) => opts.log(`lasting customer: ${line}`);
  // Only the message: what else is in an error can hold what a provider sent.
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const now = () => clock.now().getTime();

  const apis: Record<Provider, string | undefined> = { stripe: accounts.stripeApi, hubspot: accounts.hubspotApi };
  const over = (provider: Provider): Transport => async (req, o) => {
    if (!mine()) throw new Error('another server may be at work'); // the job stays in the queue, for whoever has the turn
    const { pathname, search } = new URL(req.url);
    return fetchTransport(apis[provider] ? { ...req, url: apis[provider].replace(/\/+$/, '') + pathname + search } : req, o);
  };
  const deps: EngineDeps = {
    sql, clock, transportFor: (_tenantId, provider) => over(provider),
    // From the Stripe key, which is long and random, so there is no fourth secret to keep. With another key what is on file
    // cannot be read any more: the keys come with every start, and Stripe is asked for a new signing secret.
    secretsKey: Buffer.from(hkdfSync('sha256', accounts.stripeKey, '', 'slipway connections', 32)),
  };
  const engine = createSyncEngine(deps, [LASTING_ID]);

  // ---------- what is on file ----------

  /** For Stripe. Nothing when it was sealed with another Stripe key. */
  const onFile = async (tx: Tx): Promise<Secrets> => {
    const [row] = await tx<{ sealed: Buffer }[]>`select secrets_encrypted as sealed from connections where provider = 'stripe' for update`;
    try { return unseal(deps.secretsKey, row!.sealed); } catch { return {}; }
  };
  /**
   * Changes what is on file for Stripe, and resolves what is there then. Throws, and changes nothing, when the turn that the
   * change belongs to has passed (`pid`, see Turn). A server that takes over files first too, so it waits for the row that is
   * locked here and finds what was written, or its turn is seen here. `more` is done in the same transaction.
   */
  const file = (pid: number, change: Partial<Secrets>, more?: (tx: Tx) => Promise<unknown>) => withTenant(sql, LASTING_ID, async (tx) => {
    const had = await onFile(tx);
    const held = await tx`
      select 1 from pg_locks where locktype = 'advisory' and objid = ${TURN_LOCK} and granted and pid = ${pid}
        and database = (select oid from pg_database where datname = current_database())`;
    if (!held.length) {
      secret = had.webhookSecret; // the other server's by now
      throw new Error('its turn is over');
    }
    const has: Secrets = { ...had, ...change };
    const secretAt = has.webhookSecret === had.webhookSecret ? tx`webhook_secret_at` : tx`${clock.now()}::timestamptz`;
    await tx`
      update connections set secrets_encrypted = ${seal(deps.secretsKey, has)}, webhook_secret_at = ${secretAt},
        webhook_since = coalesce(webhook_since, ${has.webhookSecret ? secretAt : null})
      where provider = 'stripe'`;
    await more?.(tx);
    return has;
  });

  await storeTenant(deps, LASTING_ID, {
    name: 'Lasting customer on real test accounts', stripe: { apiKey: accounts.stripeKey }, hubspot: { token: accounts.hubspotToken },
  });
  let secret = (await withTenant(sql, LASTING_ID, onFile)).webhookSecret;

  // ---------- one server at a time ----------

  /**
   * This server's turn to work for the customer: a transaction that stays open and holds the lock. The database ends it when
   * the server stops, however it stops, and after a silence of SILENT_MS. It touches no table, so it is in nobody's way.
   * `pid` is the database's process that holds the lock: it tells this turn from every other one.
   */
  interface Turn { tx: Tx; pid: number; heardAt: number; end: () => void }
  let turn: Turn | null = null;
  let turnOver: Promise<void> = Promise.resolve();
  let turnAt = 0;
  let waiting = false;
  /** False too when the database may have ended the turn without our knowing. */
  const mine = () => turn !== null && now() - turn.heardAt < SILENT_MS;

  /** Resolves when it is known whose turn it is. */
  const takeTurn = () => new Promise<void>((known) => {
    turnAt = now() + TURN_EVERY_MS;
    turnOver = sql.begin(async (tx) => {
      const heardAt = now();
      const [row] = await tx<{ mine: boolean; pid: number }[]>`
        select pg_try_advisory_xact_lock(${TURN_LOCK}) as mine, pg_backend_pid() as pid, set_config('app.tenant_id', ${LASTING_ID}, true),
          set_config('idle_in_transaction_session_timeout', ${String(SILENT_MS)}, true)`;
      if (!row!.mine) {
        if (!waiting) say('another server works for it, this one goes on when that one stops');
        waiting = true;
        secret = (await onFile(tx)).webhookSecret; // Stripe's webhooks can come to this server already
        return;
      }
      waiting = false;
      await begin(row!.pid);
      const { promise, resolve } = Promise.withResolvers<void>();
      turn = { tx, pid: row!.pid, heardAt, end: resolve };
      known();
      await promise;
    }).catch((e) => say(`this server has lost its turn to work for it (${why(e)}), trying again`)).finally(() => { turn = null; known(); });
  });

  async function pulse(): Promise<void> {
    const held = turn!;
    const heardAt = now();
    try {
      await held.tx`select 1`;
      held.heardAt = heardAt;
    } catch {
      turn = null;
      held.end(); // takeTurn says why
    }
  }

  /** The first thing in every turn, so at every start. Nobody can press Reconnect for this customer: this is it. */
  async function begin(pid: number): Promise<void> {
    secret = (await file(pid, { apiKey: accounts.stripeKey }, async (tx) => {
      await tx`
        update connections set secrets_encrypted = ${seal(deps.secretsKey, { token: accounts.hubspotToken })} where provider = 'hubspot'`;
      await neverSent(tx); // the server before this one may have stopped before it came to that
    })).webhookSecret;
    await tryAgain();
    await withTenant(sql, LASTING_ID, (tx) => tell(tx, null));
    ready = false; // another server may have changed the registration
    setUpAt = roundAt = lookAt = 0;
  }

  // ---------- what stopped, what the log says, what is thrown away ----------

  let tryAgainAt = 0;
  /**
   * Lifts a pause for a refused key or permission, and queues what was given up on, for one try each: a standing refusal then
   * costs little more than a quiet minute. A new job and not the old one, whose incident would close while it waits.
   */
  async function tryAgain(): Promise<void> {
    await withTenant(sql, LASTING_ID, async (tx) => {
      await tx`update connections set status = 'active' where status = 'paused_auth'`;
      await tx`
        insert into jobs (tenant_id, kind, object_key, run_at, attempts, created_at)
        select tenant_id, kind, object_key, ${clock.now()}, ${MAX_ATTEMPTS - 1}, ${clock.now()} from jobs d
        where state = 'dead' and not exists (select 1 from jobs n where n.kind = d.kind and n.object_key = d.object_key and n.seq > d.seq)
        on conflict (tenant_id, kind, object_key) where state = 'ready' do nothing`;
      await tx`
        delete from jobs d where state = 'dead' and diagnosed
          and exists (select 1 from jobs n where n.kind = d.kind and n.object_key = d.object_key and n.seq > d.seq and n.state = 'dead')`;
    });
    tryAgainAt = now() + TRY_AGAIN_MS;
  }

  /** The open incidents that the log has named. */
  const told = new Set<string>();
  /** Only the cause and the provider: the summary names a record. `since`: when the last tick began, null at the start. */
  async function tell(tx: Tx, since: Date | null): Promise<void> {
    const rows = await tx<{ id: string; cause: string; provider: Provider | null; open: boolean }[]>`
      select id, cause, provider, state <> 'resolved' as open from incidents
      where state <> 'resolved' or detected_at >= ${since} or id = any(${[...told]}::uuid[]) order by detected_at, id`;
    for (const { id, cause, provider, open } of rows) {
      const incident = `incident ${cause} ${provider === null ? 'in Slipway itself' : `at ${provider === 'stripe' ? 'Stripe' : 'HubSpot'}`}`;
      if (!told.has(id)) say(`${incident} ${since ? 'opened' : 'is still open'}`);
      told.add(id);
      if (open) continue;
      say(`${incident} ended`);
      told.delete(id);
    }
  }

  /**
   * Marks what a sweep found and Stripe never sent, because it was made before our address was first registered: the
   * diagnosis takes an event with a `reason` for no missed webhook. Its record is brought over like any other.
   */
  const neverSent = (tx: Tx) => tx`
    update inbox_events e set reason = 'before_set_up' from connections c
    where e.tenant_id = ${LASTING_ID} and e.disposition = 'recovered' and not e.diagnosed and e.reason is null
      and c.tenant_id = e.tenant_id and c.provider = 'stripe' and e.event_created < coalesce(c.webhook_since, 'infinity')`;

  let deleteAt = 0;
  /**
   * Deletes calls that are older than 30 days. Of each provider the newest call stays, which says how the connection is doing,
   * and the newest one that was answered or refused, which says whether the key still is. So do calls that no tick has read yet.
   */
  async function deleteOldCalls(tx: Tx): Promise<void> {
    // The customer is named although no other is in reach: without that Postgres reads the whole table five times.
    const newest = (provider: Provider, which = tx``) => tx`(
      select id from attempts where tenant_id = ${LASTING_ID} and provider = ${provider} ${which} order by at desc, id desc limit 1)`;
    const answered = tx`and (error_class is null or error_class = 'auth')`;
    const { count } = await tx`
      delete from attempts where id in (
        select id from attempts where tenant_id = ${LASTING_ID} and at < ${new Date(now() - KEEP_CALLS_MS)} and diagnosed and id not in (
          ${newest('stripe')} union all ${newest('stripe', answered)} union all ${newest('hubspot')} union all ${newest('hubspot', answered)})
        order by at limit ${DELETE_MOST})`;
    if (count < DELETE_MOST) deleteAt = now() + DELETE_EVERY_MS;
  }

  // ---------- setting up: every step can be repeated ----------

  /** Leaves exactly one registration for our address at Stripe, whose signing secret we have. Nothing is filed once turn `pid` has passed. */
  async function register(stripe: StripeClient, pid: number): Promise<void> {
    const url = new URL(STRIPE_WEBHOOK_PATH, accounts.publicUrl).href;
    let has = await file(pid, {});
    const ours = (await stripe.listWebhookEndpoints()).data.filter((e) => e.url === url || e.id === has.webhookId);
    const good = ours.find((e) => e.id === has.webhookId && e.url === url && e.status === 'enabled');
    const others = ours.filter((e) => e !== good);
    // One call that Stripe may still be carrying out is repeated under its own key, and so makes no second registration. One
    // that is seen in the list is deleted, because its secret is lost: what is made after that needs a new key.
    if (!good && (others.length || !has.webhookTry)) has = await file(pid, { webhookTry: randomUUID() });
    for (const { id } of others) await unlessGone(stripe.deleteWebhookEndpoint(id));
    if (good) {
      secret = has.webhookSecret; // another server may have made it since this one started
      return;
    }
    try {
      const made = await stripe.createWebhookEndpoint(url, STRIPE_EVENTS, has.webhookTry);
      if (!made.secret) throw new Error('Stripe gave no signing secret'); // the next try finds it in the list and replaces it
      secret = (await file(pid, { webhookId: made.id, webhookSecret: made.secret, webhookTry: undefined })).webhookSecret;
    } catch (e) {
      // Stripe answers the same again under the same key, a refusal included. 409: the first call is still under way.
      if (e instanceof ProviderError && e.status !== null && e.status !== 409) await file(pid, { webhookTry: undefined });
      throw e;
    }
  }

  /** The permissions at Stripe that this server has not seen yet. */
  const unseen = new Map(STRIPE_PERMISSIONS);
  let looked = false;
  /** A permission was missing at the last look. */
  let lacking = false;
  const lacks = (names: string[], notAsked: string[] = []) => {
    lacking = true;
    return new Error(`missing permission${names.length > 1 ? 's' : ''}: ${names.join(', ')}${notAsked.length ? `; not looked at again: ${notAsked.join(', ')}` : ''}`);
  };

  /**
   * Throws the names of all that were refused now, and of those that were refused before and not looked at again: after the
   * first look, what is left to see at Stripe costs one call in vain at most.
   */
  async function checkPermissions({ stripe, hubspot }: Clients): Promise<void> {
    const { scopes } = await hubspot.getTokenInfo();
    const refused: string[] = [];
    for (const [name, ask] of unseen) {
      try {
        await ask(stripe);
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        if (e.status === 403) {
          refused.push(name);
          if (looked) break;
          continue;
        }
        if (e.errorClass !== 'not_found') throw e; // "no such payment" is a yes: we were allowed to look
      }
      unseen.delete(name);
    }
    looked = true;
    const atStripe = (names: string[]) => names.map((p) => `${p} at Stripe`);
    const missing = [...HUBSPOT_SCOPES.filter((s) => !scopes.includes(s)).map((s) => `${s} at HubSpot`), ...atStripe(refused)];
    if (missing.length) throw lacks(missing, atStripe([...unseen.keys()].filter((name) => !refused.includes(name))));
  }

  let ready = false;
  let setUpAt = 0;
  let wait = SET_UP_AGAIN_MS;
  async function setUp(): Promise<void> {
    const held = turn!;
    /** What it comes to is then the other server's to say. */
    const passed = () => turn !== held || !mine();
    try {
      const clients = await clientsFor(deps, LASTING_ID, null, true);
      await checkPermissions(clients);
      await ensureProperties(clients.hubspot);
      // It has no page where a person could go through the checklist: starting the server with its keys is the word to go.
      await withTenant(sql, LASTING_ID, async (tx) => {
        const [first] = await tx`update tenants set live_at = ${clock.now()} where live_at is null returning id`;
        if (first) await tx`insert into audit_log (tenant_id, actor, action, at) values (${LASTING_ID}, 'system', 'golive.live', ${clock.now()})`;
      });
      await register(clients.stripe, held.pid).catch((e) => {
        throw e instanceof ProviderError && e.status === 403 ? lacks(['webhook_write at Stripe']) : e;
      });
      if (passed()) return;
      ready = true;
      say('set up, Stripe sends its webhooks');
      if (lacking) tryAgainAt = 0; // what was refused for it need not wait for its hour
      lacking = false;
    } catch (e) {
      if (passed()) return;
      if (lacking) wait = Math.max(wait, PERMISSION_AGAIN_MS);
      say(`not set up yet (${why(e)}), trying again in ${wait / 1000} seconds`);
      setUpAt = now() + wait;
      wait = Math.min(wait * 2, SET_UP_AGAIN_MAX_MS);
    }
  }

  // ---------- its own loop ----------

  let stopped = false;
  let roundAt = 0;
  /** When the queue may next have something: now after a webhook or a round, or when a retry is due. */
  let lookAt = 0;

  /** Its own for each server, so that one that wakes up cannot end or put back a job that another has taken over. */
  const worker = `lasting-${randomUUID()}`;
  /** This server may begin something new. */
  const goesOn = () => !stopped && mine();

  async function round(): Promise<void> {
    if (now() >= tryAgainAt) await tryAgain();
    const found = await engine.sweep(LASTING_ID).catch((e) => say(`the sweep failed (${why(e)})`));
    if (found) await withTenant(sql, LASTING_ID, neverSent);
    if (!goesOn()) return;
    const since = clock.now();
    await engine.tick();
    await withTenant(sql, LASTING_ID, async (tx) => {
      await tell(tx, since);
      if (now() >= deleteAt) await deleteOldCalls(tx);
    });
    lookAt = 0;
  }

  async function work(): Promise<void> {
    lookAt = Infinity;
    while (goesOn() && await engine.runOnce(worker));
    // An outage's test call waits for the next round: every 15 seconds would cost too much while nobody is waiting.
    const [next] = await withTenant(sql, LASTING_ID, (tx) => tx<{ at: Date | null }[]>`
      select min(run_at) as at from jobs where state = 'ready' and kind <> 'probe' and run_at > ${clock.now()}`);
    lookAt = Math.min(lookAt, next!.at?.getTime() ?? Infinity);
  }

  /** One at a time: while it is still running, a second start is the first one. */
  const alone = (fn: () => Promise<void>) => {
    let running: Promise<void> | null = null;
    return Object.assign(() => running ??= fn().catch((e) => say(why(e))).finally(() => { running = null; }), { rest: () => running });
  };
  const tasks = { takeTurn: alone(takeTurn), pulse: alone(pulse), setUp: alone(setUp), round: alone(round), work: alone(work) };
  const atRest = async () => { await Promise.all(Object.values(tasks).map((t) => t.rest())); };

  /**
   * Starts what is due, and resolves when all that was under way has ended. The tasks do not wait for each other: a sweep
   * without an answer holds up no job.
   */
  async function beat(): Promise<void> {
    if (stopped) return;
    if (!turn && now() >= turnAt) await tasks.takeTurn();
    if (turn && now() - turn.heardAt >= PULSE_MS) await tasks.pulse();
    if (goesOn()) {
      if (!ready && now() >= setUpAt) void tasks.setUp();
      if (now() >= roundAt) {
        roundAt = now() + ROUND_MS;
        void tasks.round();
      }
      if (now() >= lookAt) void tasks.work();
    }
    await atRest();
  }

  // ---------- its webhook address ----------

  let room = REJECTED_AT_ONCE;
  let roomAt = now();
  const mayKeep = () => {
    room = Math.min(REJECTED_AT_ONCE, room + (now() - roomAt) / REJECTED_EVERY_MS);
    roomAt = now();
    if (room < 1) return false;
    room--;
    return true;
  };

  /** Also while another server works: then it is stored, and that one finds it within a round. The signature is checked before the database is asked for anything, so a flood of made-up ones costs it next to nothing. */
  async function receive(req: HttpRequest): Promise<HttpResponse> {
    const answer = (status: number, body: string): HttpResponse => ({ status, headers: {}, body });
    if (!secret) return answer(503, 'not set up yet'); // Stripe sends it again
    const check = verifyStripeSignature(req.body ?? '', req.headers['stripe-signature'], secret, clock.now());
    if (!check.ok && !mayKeep()) return answer(400, check.reason);
    const res = await engine.receiveWebhook(LASTING_ID, 'stripe', req);
    if (res.status === 200) {
      lookAt = 0;
      void beat();
    }
    return res;
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    receive,
    beat,
    start() { timer = setInterval(beat, 1_000); void beat(); },
    /** Resolves when what was under way has ended. */
    async stop() {
      stopped = true;
      clearInterval(timer);
      await atRest();
      turn?.end();
      await turnOver;
    },
  };
}
