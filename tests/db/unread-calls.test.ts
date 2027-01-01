// The tick looks for calls that the diagnosis has not read, every 30 seconds for each customer. Asked of Postgres's own plan
// of the engine's own query, so a slow PC changes nothing.
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.ts';
import { withSystem } from '../../src/db/pool.ts';
import { createManualClock } from '../../src/lab/clock.ts';
import { createSyncEngine } from '../../src/sync/engine.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const CALLS = 90_000;
let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

async function manyCalls(): Promise<string> {
  const [t] = await db.admin<{ id: string }[]>`insert into tenants (name) values ('Quiet') returning id`;
  await db.admin`
    insert into attempts (tenant_id, provider, route, status, latency_ms, at, diagnosed)
    select ${t!.id}, 'stripe', 'GET /v1/events', 200, 100, timestamptz '2026-01-01' + n * interval '30 seconds', true from generate_series(1, ${CALLS}::int) n`;
  await db.admin`insert into attempts (tenant_id, provider, route, status, latency_ms, at) values (${t!.id}, 'stripe', 'GET /v1/events', 200, 100, '2026-03-01')`;
  await db.admin`analyze attempts`; // Postgres does it by itself in time
  return t!.id;
}

interface Node { 'Relation Name'?: string; 'Actual Rows': number; 'Rows Removed by Filter'?: number; Plans?: Node[] }
const read = (n: Node): number => (n['Relation Name'] === 'attempts' ? n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) : 0) + (n.Plans ?? []).reduce((sum, p) => sum + read(p), 0);

/** How many calls Postgres goes through when a tick looks for the unread ones. */
async function readByTick(tenant: string): Promise<number> {
  const { host, port, database, user, pass } = db.sql.options as unknown as { host: string[]; port: number[]; database: string; user: string; pass: string };
  let look: { query: string; args: unknown[] } | undefined;
  const sql = postgres({
    host: host[0], port: port[0], database, user, pass, max: 1, onnotice: () => {},
    debug: (_, query, args) => { if (/not a\.diagnosed/.test(query)) look = { query, args }; },
  });
  const transportFor = () => async () => { throw new Error('nothing is called here'); };
  await createSyncEngine({ sql, clock: createManualClock(), transportFor, secretsKey: Buffer.alloc(32) }, [tenant]).tick();
  await sql.end();
  const [row] = await withSystem(db.sql, (tx) => tx.unsafe<{ 'QUERY PLAN': { Plan: Node }[] }[]>(`explain (analyze, format json) ${look!.query}`, look!.args as never[]));
  return read(row!['QUERY PLAN'][0]!.Plan);
}

it('looking for unread calls does not go through the ones that were read', async () => {
  expect(await readByTick(await manyCalls())).toBeLessThan(10);
}, 180_000); // waits until the server has written the 90,000 calls and gone through them, as the next one

it('a database from before the index gets it at the next start and keeps its rows', async () => {
  await db.admin`drop index attempts_unread`;
  await db.admin`delete from schema_migrations where name = '014_unread_calls.sql'`;
  const tenant = await manyCalls();
  const rows = async () => (await db.admin`select count(*)::int as n, md5(string_agg(a::text, ',' order by id)) as all from attempts a`)[0];
  const before = await rows();
  expect(await migrate(db.admin)).toEqual(['014_unread_calls.sql']);
  expect(await rows()).toEqual(before);
  expect(await readByTick(tenant)).toBeLessThan(10);
}, 180_000); // and until it has compared them all and made the index again: on a busy PC it ran out at 60
