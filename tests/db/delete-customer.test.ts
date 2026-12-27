// Deleting a customer finds each job's calls by an index. Asked of Postgres's own counters, so a slow PC changes nothing.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.ts';
import { withSystem } from '../../src/db/pool.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(() => db?.drop());

async function busyCustomer(): Promise<void> {
  const [t] = await db.admin<{ id: string }[]>`insert into tenants (name) values ('Busy') returning id`;
  await db.admin`
    insert into jobs (tenant_id, kind, object_key, state, run_at, created_at)
    select ${t!.id}, 'customer', 'cus_' || i, 'done', now(), now() from generate_series(1, 20) i`;
  await db.admin`
    insert into attempts (tenant_id, job_id, provider, route, latency_ms, at)
    select tenant_id, id, 'stripe', 'GET /v1/x', 1, now() from jobs`;
}

/** Deletes every customer and says how often the whole list of calls was read for it. */
const readsToDelete = () => withSystem(db.sql, async (tx) => {
  await tx`set local enable_seqscan = off`; // on a table this small Postgres would pass over any index
  await tx`delete from tenants`;
  return (await tx<{ n: number }[]>`select seq_scan::int as n from pg_stat_xact_user_tables where relname = 'attempts'`)[0]!.n;
});

it('deleting a customer never reads the whole list of calls', async () => {
  await busyCustomer();
  expect(await readsToDelete()).toBe(0);
  expect(await db.admin`select 1 from attempts`).toHaveLength(0);
});

it('a database from before the index gets it at the next start and keeps its rows', async () => {
  await db.admin`drop index attempts_by_job`;
  await db.admin`delete from schema_migrations where name = '010_attempts_by_job.sql'`;
  await busyCustomer();
  const rows = () => db.admin`select * from attempts order by id`;
  const before = [...(await rows())];
  expect(await migrate(db.admin)).toEqual(['010_attempts_by_job.sql']);
  expect([...(await rows())]).toEqual(before);
  expect(await readsToDelete()).toBe(0);
});
