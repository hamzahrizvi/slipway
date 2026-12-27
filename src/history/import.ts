// The history import: queues the customers and payments that Stripe already had, a few at a time. The ordinary jobs bring
// them to HubSpot. All it knows is in the `imports` row, so it can stop at any moment and go on in another process.
import { ProviderError } from '../core/types.ts';
import type { StripeClient, StripeCustomer, StripePaymentIntent, TenantId } from '../core/types.ts';
import { withTenant } from '../db/pool.ts';
import type { Tx } from '../db/pool.ts';
import { backoffMs, enqueue } from '../queue/jobs.ts';
import { clientsFor } from '../sync/engine.ts';
import type { EngineDeps } from '../sync/engine.ts';

/** HubSpot takes 100 calls in ten seconds. The import stays under this many, those of everything else counted, and leaves the rest free. */
const CALLS = 80;
const WINDOW_MS = 10_000;
/** The most calls to HubSpot that one record takes: 17 for a customer whose email many others have (`place` in the engine). */
// ponytail: more when several contacts of customers with that email were removed in HubSpot. Then a refused call can raise RATE_LIMITED.
const CALLS_A_RECORD = 20;
const OUTAGE_AT = 3; // failures in a row, as in the engine

type Page = { data: (StripeCustomer | StripePaymentIntent)[] };
const PHASES = {
  customers: { kind: 'customer', type: 'customer', done: 'customers_done', list: (s: StripeClient, p: object): Promise<Page> => s.listCustomers(p) },
  payments: { kind: 'payment', type: 'payment_intent', done: 'payments_done', list: (s: StripeClient, p: object): Promise<Page> => s.listPaymentIntents(p) },
};

export function createHistoryImport(deps: EngineDeps) {
  const { sql, clock } = deps;
  /** Calls to Stripe that failed in a row, and when the next may be made. In memory: a new process just asks at once. */
  const failed = new Map<TenantId, { tries: number; until: number }>();

  /**
   * Where the import is and how many records may be queued now. Nothing when it may not go on: it is not running, a job of
   * this customer waits or runs, whatever brought it, or a connection is on hold.
   */
  const turn = async (tx: Tx, tenantId: TenantId, now: Date) => (await tx<{ phase: keyof typeof PHASES; page: string[]; room: number }[]>`
    select phase, page, (${CALLS} - (select count(*) from attempts
      where tenant_id = ${tenantId} and provider = 'hubspot' and at > ${new Date(now.getTime() - WINDOW_MS)}))::int / ${CALLS_A_RECORD} as room
    from imports
    where tenant_id = ${tenantId} and state = 'running'
      and not exists (select 1 from jobs where tenant_id = ${tenantId} and state = 'ready')
      and not exists (select 1 from jobs where tenant_id = ${tenantId} and state = 'running')
      and not exists (select 1 from connections where tenant_id = ${tenantId} and (status <> 'active' or not_before > ${now}))
    for update of imports`)[0];

  /** Starts the import of a live customer, or goes on with one that was stopped. False when it is not running after that. */
  const start = (tenantId: TenantId): Promise<boolean> => withTenant(sql, tenantId, async (tx) => {
    await tx`
      insert into imports (tenant_id, state) select id, 'running' from tenants where live_at is not null
      on conflict (tenant_id) do update set state = 'running' where imports.state = 'stopped'`;
    return (await tx`select 1 from imports where state = 'running'`).length > 0;
  });

  /** What is in the queue still goes in; nothing more is added. */
  const stop = (tenantId: TenantId): Promise<void> => withTenant(sql, tenantId, async (tx) => {
    await tx`update imports set state = 'stopped' where state = 'running'`;
  });

  /** Queues the next page when it is time for one. To be called again and again; false when there was nothing to do now. */
  async function step(tenantId: TenantId): Promise<boolean> {
    if (clock.now().getTime() < (failed.get(tenantId)?.until ?? 0)) return false;
    const at = await withTenant(sql, tenantId, (tx) => turn(tx, tenantId, clock.now()));
    if (!at || at.room < 1) return false;
    const { kind, type, done, list } = PHASES[at.phase];
    /** Saves what this step did, unless a job came in meanwhile or someone else moved or stopped the import: then it is done over. */
    const save = (fn: (tx: Tx, now: Date) => Promise<boolean>) => withTenant(sql, tenantId, async (tx) => {
      const now = clock.now();
      const still = await turn(tx, tenantId, now);
      if (!still || still.phase !== at.phase || still.page.join() !== at.page.join()) return false;
      return fn(tx, now);
    });
    // A payment has its link before its deal is on the contact. A job sees that through; a go-live test run that broke off
    // there may not have, so a payment linked before go-live, when no job ran, is done over.
    const inHubSpot = (tx: Tx, ids: string[]) => tx<{ id: string }[]>`
      select stripe_id as id from links where tenant_id = ${tenantId} and stripe_type = ${type} and stripe_id = any(${ids}::text[])
        and (stripe_type = 'customer' or synced_at >= (select live_at from tenants where id = ${tenantId}))`;

    let found: Page['data'];
    try {
      const { stripe } = await clientsFor(deps, tenantId, null);
      found = (await list(stripe, { startingAfter: at.page.at(-1), limit: at.room })).data;
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.code === 'resource_missing' && at.page.length) {
        // The customer that marked the place was deleted in Stripe: the one before it does. With none left it begins at the
        // top and counts again, which goes fast, because what is in HubSpot is not queued again.
        const gone = at.page.at(-1)!;
        return save(async (tx) => {
          const counted = (await inHubSpot(tx, [gone])).length;
          await tx`
            update imports set page = ${at.page.slice(0, -1)}::text[], ${tx(done)} = ${at.page.length > 1 ? tx`${tx(done)} + ${counted}` : 0}
            where tenant_id = ${tenantId}`;
          return true;
        });
      }
      const tries = (failed.get(tenantId)?.tries ?? 0) + 1;
      failed.set(tenantId, { tries, until: clock.now().getTime() + (e.retryAfterMs ?? backoffMs(tries, deps.rand ?? Math.random)) });
      const down = tries >= OUTAGE_AT && ['server', 'connection', 'timeout'].includes(e.errorClass);
      if (e.errorClass !== 'auth' && !down) return false;
      // As the engine does for a job: the connection is held, which holds the import too. A test call in the queue finds out
      // when it is over, and keeps the incident open until then. For an outage the tick plans it.
      return save(async (tx, now) => {
        await tx`update connections set status = ${down ? 'paused_outage' : 'paused_auth'} where provider = 'stripe' and status = 'active'`;
        if (!down) await enqueue(tx, { tenantId, kind: 'probe', objectKey: 'stripe' }, now);
        return false;
      });
    }
    failed.delete(tenantId);

    // Of two customers with one email the first to come has its details on the contact. So they never share a page: a retry
    // could turn them round, and an import that was stopped would end differently.
    const emails = new Set<string>();
    const twin = found.findIndex((r) => {
      const email = 'email' in r ? r.email?.toLowerCase() : undefined;
      return email && emails.size === emails.add(email).size;
    });
    const page = found.slice(0, twin < 0 ? undefined : twin).map((r) => r.id);

    return save(async (tx, now) => {
      const next = page.length ? { state: 'running', phase: at.phase } : at.phase === 'customers' ? { state: 'running', phase: 'payments' } : { state: 'finished', phase: at.phase };
      const there = new Set((await inHubSpot(tx, [...at.page, ...page])).map((r) => r.id));
      await tx`
        update imports set ${tx(next)}, page = ${page}::text[], ${tx(done)} = ${tx(done)} + ${at.page.filter((id) => there.has(id)).length}
        where tenant_id = ${tenantId}`;
      for (const id of page) if (!there.has(id)) await enqueue(tx, { tenantId, kind, objectKey: id }, now);
      return true;
    });
  }

  return { start, stop, step };
}
