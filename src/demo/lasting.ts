// The one lasting customer: real Stripe and HubSpot test accounts, reached over the network, beside the visitors' invented
// ones. It has a loop of its own, so however long its accounts take to answer, no visitor waits for it. It imports nothing
// of the lab.
import { hkdfSync, randomUUID } from 'node:crypto';
import { STRIPE_WEBHOOK_PATH } from '../api/server.ts';
import { ProviderError } from '../core/types.ts';
import type { Clock, HttpRequest, HttpResponse, Provider, StripeClient, Transport } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Sql } from '../db/pool.ts';
import { fetchTransport } from '../providers/fetch.ts';
import { verifyStripeSignature } from '../providers/webhook.ts';
import { clientsFor, createSyncEngine, ensureProperties, seal, storeTenant, STRIPE_EVENTS, unlessGone, unseal } from '../sync/engine.ts';
import type { EngineDeps, Secrets } from '../sync/engine.ts';

/** Always the same, so a restart finds the customer it had. */
export const LASTING_ID = '51195a4e-0000-4000-8000-000000000001';
const SET_UP_LOCK = 733103;
/** A sweep, a tick and a look at the queue: about 10 transactions and a call to Stripe. */
const ROUND_MS = 30_000;
const SET_UP_AGAIN_MS = 20_000;
const SET_UP_AGAIN_MAX_MS = 5 * 60_000;
/** Rejected webhooks are kept to tell a wrong signing secret from a webhook that never came. Anyone can send one, so at most
 *  this many at once and then one in so many ms: 17,000 a day, some 10 MB. */
const REJECTED_AT_ONCE = 50;
const REJECTED_EVERY_MS = 5_000;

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

/** Stores the customer, or finds it, and gives it the keys of this start. Nothing is called until the first beat. */
export async function openLasting(opts: { sql: Sql; clock: Clock; accounts: Accounts; log: (line: string) => void }) {
  const { sql, clock, accounts } = opts;
  const say = (line: string) => opts.log(`lasting customer: ${line}`);
  // Only the message: what else is in an error can hold what a provider sent.
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const now = () => clock.now().getTime();

  const apis: Record<Provider, string | undefined> = { stripe: accounts.stripeApi, hubspot: accounts.hubspotApi };
  const over = (provider: Provider): Transport => (req, o) => {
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

  /** Changes what is on file for Stripe, and resolves what is there then. */
  const file = (change: Partial<Secrets>) => withTenant(sql, LASTING_ID, async (tx) => {
    const [row] = await tx<{ sealed: Buffer }[]>`select secrets_encrypted as sealed from connections where provider = 'stripe' for update`;
    let had: Secrets = {};
    try { had = unseal(deps.secretsKey, row!.sealed); } catch { /* sealed with another Stripe key */ }
    const has: Secrets = { ...had, ...change };
    await tx`
      update connections set secrets_encrypted = ${seal(deps.secretsKey, has)},
        webhook_secret_at = case when ${has.webhookSecret !== had.webhookSecret} then ${clock.now()} else webhook_secret_at end
      where provider = 'stripe'`;
    return has;
  });

  await storeTenant(deps, LASTING_ID, {
    name: 'Lasting customer on real test accounts', stripe: { apiKey: accounts.stripeKey }, hubspot: { token: accounts.hubspotToken },
  });
  let secret = (await file({ apiKey: accounts.stripeKey })).webhookSecret;
  // Nobody can press Reconnect for this customer, so every start is one: a refused key is tried once more.
  await withTenant(sql, LASTING_ID, async (tx) => {
    await tx`update connections set secrets_encrypted = ${seal(deps.secretsKey, { token: accounts.hubspotToken })} where provider = 'hubspot'`;
    await tx`update connections set status = 'active' where status = 'paused_auth'`;
  });

  // ---------- setting up: every step can be repeated ----------

  /** Leaves exactly one registration for our address at Stripe, whose signing secret we have. */
  async function register(stripe: StripeClient): Promise<void> {
    const url = new URL(STRIPE_WEBHOOK_PATH, accounts.publicUrl).href;
    let has = await file({});
    const ours = (await stripe.listWebhookEndpoints()).data.filter((e) => e.url === url || e.id === has.webhookId);
    const good = ours.find((e) => e.id === has.webhookId && e.url === url && e.status === 'enabled');
    const others = ours.filter((e) => e !== good);
    // One call that Stripe may still be carrying out is repeated under its own key, and so makes no second registration. One
    // that is seen in the list is deleted, because its secret is lost: what is made after that needs a new key.
    if (!good && (others.length || !has.webhookTry)) has = await file({ webhookTry: randomUUID() });
    for (const { id } of others) await unlessGone(stripe.deleteWebhookEndpoint(id));
    if (good) {
      secret = has.webhookSecret; // another server may have made it since this one started
      return;
    }
    try {
      const made = await stripe.createWebhookEndpoint(url, STRIPE_EVENTS, has.webhookTry);
      if (!made.secret) throw new Error('Stripe gave no signing secret'); // the next try finds it in the list and replaces it
      secret = (await file({ webhookId: made.id, webhookSecret: made.secret, webhookTry: undefined })).webhookSecret;
    } catch (e) {
      // Stripe answers the same again under the same key, a refusal included. 409: the first call is still under way.
      if (e instanceof ProviderError && e.status !== null && e.status !== 409) await file({ webhookTry: undefined });
      throw e;
    }
  }

  let ready = false;
  let setUpAt = 0;
  let wait = SET_UP_AGAIN_MS;
  async function setUp(): Promise<void> {
    try {
      // Held to the end: a server that starts beside this one would make a second registration.
      await sql.begin(async (lock) => {
        const [row] = await lock`select pg_try_advisory_xact_lock(${SET_UP_LOCK}) as mine`;
        if (!row!.mine) throw new Error('another server is at it');
        const { stripe, hubspot } = await clientsFor(deps, LASTING_ID, null, true);
        await ensureProperties(hubspot);
        // It has no page where a person could go through the checklist: starting the server with its keys is the word to go.
        await withTenant(sql, LASTING_ID, async (tx) => {
          const [first] = await tx`update tenants set live_at = ${clock.now()} where live_at is null returning id`;
          if (first) await tx`insert into audit_log (tenant_id, actor, action, at) values (${LASTING_ID}, 'system', 'golive.live', ${clock.now()})`;
        });
        await register(stripe);
      });
      ready = true;
      say('set up, Stripe sends its webhooks');
    } catch (e) {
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

  async function round(): Promise<void> {
    await engine.sweep(LASTING_ID).catch((e) => say(`the sweep failed (${why(e)})`));
    if (!stopped) await engine.tick();
    lookAt = 0;
  }

  async function work(): Promise<void> {
    lookAt = Infinity;
    while (!stopped && await engine.runOnce('lasting'));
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
  const tasks = { setUp: alone(setUp), round: alone(round), work: alone(work) };
  const atRest = async () => { await Promise.all(Object.values(tasks).map((t) => t.rest())); };

  /**
   * Starts what is due, and resolves when all that was under way has ended. The tasks do not wait for each other: a sweep
   * without an answer holds up no job.
   */
  async function beat(): Promise<void> {
    if (stopped) return;
    if (!ready && now() >= setUpAt) void tasks.setUp();
    if (now() >= roundAt) {
      roundAt = now() + ROUND_MS;
      void tasks.round();
    }
    if (now() >= lookAt) void tasks.work();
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

  /** The signature is checked before the database is asked for anything, so a flood of made-up ones costs it next to nothing. */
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
    },
  };
}
