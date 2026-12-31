// The regular round, a sweep and a tick, of a customer with many old records on file. Asked of Postgres's own plans of the
// engine's own queries, each in the place where the engine makes it, so a slow PC changes nothing.
import type postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Provider, Transport } from '../../src/core/types.ts';
import { migrate } from '../../src/db/migrate.ts';
import type { Sql, Tx } from '../../src/db/pool.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { defaultMappings } from '../../src/mapping/mapping.ts';
import { createSyncEngine, storeTenant } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const MANY = 8_000; // making them takes most of the time of this file
/** The most pages of 8 KB that one query may look at. All the calls, jobs or links of the customer below are over 100. */
const PAGES = 60;
const NAME = '017_many_records.sql';
let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

const clock = createManualClock();
/** HubSpot has all our fields, and no record. Nothing else is asked. */
const hubspot: Transport = async ({ url }) => {
  const fields = Object.values(defaultMappings()).flatMap((doc) => doc.fields).map(({ to }) => ({ name: to, label: to, type: 'string', fieldType: 'text' }));
  return { status: 200, headers: {}, body: JSON.stringify({ results: url.includes('/properties/') ? fields : [] }) };
};
const deps = (sql: Sql) => ({ sql, clock, secretsKey: Buffer.alloc(32), transportFor: () => hubspot });
const ago = (ms: number) => new Date(clock.now().getTime() - ms);

/** A customer that brought in many records long ago. The newest call to `quiet` is older than many to the other provider. */
async function oldCustomer(quiet: Provider): Promise<string> {
  const id = crypto.randomUUID();
  await storeTenant(deps(db.sql), id, { name: `Quiet ${quiet}`, stripe: { apiKey: 'x' }, hubspot: { token: 'x' } });
  // The sweep looks whether it may ask Stripe, and leaves it at that. So it adds no newer call.
  await db.admin`update connections set not_before = ${ago(-3_600_000)} where tenant_id = ${id} and provider = 'stripe'`;
  await db.admin`
    insert into attempts (tenant_id, provider, route, status, latency_ms, at, diagnosed)
    select ${id}, case when n = 1 then ${quiet} else ${quiet === 'stripe' ? 'hubspot' : 'stripe'} end, 'GET /', 200, 100, ${ago(86_400_000)}::timestamptz + n * interval '1 second', true
    from generate_series(1, ${MANY}::int) n`;
  await db.admin`
    insert into jobs (tenant_id, kind, object_key, state, run_at, created_at)
    select ${id}, 'customer', 'cus_' || n, 'done', ${ago(86_400_000)}, ${ago(86_400_000)} from generate_series(1, ${MANY}::int) n`;
  await db.admin`
    insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id, synced_at, remembered)
    select ${id}, 'customer', 'cus_' || n, 'contacts', n, ${ago(86_400_000)}, json_build_object('at', ${ago(86_400_000).toISOString()}::text, 'stripe', json_build_object('phone', n::text), 'hubspot', json_build_object('phone', n::text))
    from generate_series(1, ${MANY}::int) n`;
  await db.admin`
    update links set remembered = (left(remembered::text, -1) || ',"removed":["phone"]}')::json where tenant_id = ${id} and stripe_id = 'cus_2'`;
  await db.admin`
    insert into incidents (tenant_id, cause, side, provider, detected_at, summary, fix, affected)
    select ${id}, cause, 'provider', provider, ${ago(60_000)}, '', '', '{cus_1}'
    from unnest('{GAVE_UP,AUTH_EXPIRED,PROVIDER_OUTAGE}'::text[]) cause, unnest('{stripe,hubspot}'::text[]) provider`;
  await db.admin`analyze attempts, jobs, links`; // Postgres does it by itself in time
  return id;
}

interface Plan { 'Shared Hit Blocks': number; 'Shared Read Blocks': number }
/** The queries of a sweep and a tick that looked at more pages than PAGES. */
async function heavy(tenant: string): Promise<string[]> {
  const found: string[] = [];
  const watched = (tx: Tx) => new Proxy(tx, {
    apply(target, self, args: [TemplateStringsArray, ...never[]]) {
      const query = Reflect.apply(target, self, args) as postgres.PendingQuery<postgres.Row[]>;
      if (!('raw' in args[0])) return query;
      const then = query.then.bind(query);
      query.then = (async (...done: Parameters<typeof then>) => { // only what is sent by itself is waited for, not a part of another
        try {
          await tx.unsafe('savepoint before');
          const [row] = await tx<{ 'QUERY PLAN': { Plan: Plan }[] }[]>`explain (analyze, buffers, format json) ${target(...args)}`;
          await tx.unsafe('rollback to before');
          const { 'Shared Hit Blocks': hit, 'Shared Read Blocks': read } = row!['QUERY PLAN'][0]!.Plan;
          if (hit + read > PAGES) found.push(args[0].join('?').replace(/\s+/g, ' ').trim());
        } catch (e) { return done[1]?.(e); }
        return then(...done);
      }) as typeof then;
      return query;
    },
  });
  const sql = { begin: (fn: (tx: Tx) => Promise<unknown>) => db.sql.begin((tx) => fn(watched(tx))) } as unknown as Sql;
  const engine = createSyncEngine(deps(sql), [tenant]);
  await engine.sweep(tenant);
  await engine.tick();
  return found;
}

/** What the round looks for differs with the state of the two connections, and with whether a job waits. */
async function heavyInAnyState(tenant: string): Promise<string[]> {
  const found = new Set<string>();
  for (const [stripe, hubspot, waits] of [['active', 'active', false], ['paused_auth', 'active', false], ['paused_outage', 'paused_auth', true], ['active', 'paused_outage', true]] as const) {
    await db.admin`update connections set status = case provider when 'stripe' then ${stripe} else ${hubspot} end where tenant_id = ${tenant}`;
    await db.admin`update incidents set state = 'open' where tenant_id = ${tenant}`;
    await db.admin`delete from jobs where tenant_id = ${tenant} and state <> 'done'`;
    await db.admin`
      insert into jobs (tenant_id, kind, object_key, state, run_at, created_at, last_error)
      select ${tenant}, 'customer', 'cus_1', state, ${clock.now()}, ${clock.now()}, 'x' from unnest(${waits ? ['ready', 'dead'] : ['dead']}::text[]) state`;
    for (const query of await heavy(tenant)) found.add(query);
  }
  return [...found];
}

it.each(['stripe', 'hubspot'] as const)('a round goes through none of the many calls, jobs and links on file, with no recent call to %s', async (quiet) => {
  expect(await heavyInAnyState(await oldCustomer(quiet))).toEqual([]);
}, 120_000);

it('a database from before this gets the indexes at the next start, and keeps its rows', async () => {
  await db.admin`drop index attempts_newest, jobs_not_done, jobs_by_object, links_by_last_write, links_to_read`;
  await db.admin`drop function last_write`;
  await db.admin`delete from schema_migrations where name = ${NAME}`;
  const tenant = await oldCustomer('hubspot');
  const rows = async () => (await db.admin`
    select (select md5(string_agg(a::text, ',' order by id)) from attempts a) as calls, (select md5(string_agg(j::text, ',' order by seq)) from jobs j) as jobs,
      (select md5(string_agg(l::text, ',' order by id)) from links l) as links`)[0];
  const before = await rows();
  expect(await migrate(db.admin)).toEqual([NAME]);
  expect(await rows()).toEqual(before);
  expect(await heavyInAnyState(tenant)).toEqual([]);
}, 120_000);
