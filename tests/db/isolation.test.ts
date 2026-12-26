// Customers cannot see each other, in every table. The test finds the tables itself: a table it does not
// know how to fill fails it by name, so a new table cannot slip past. It then proves it can fail, by
// loosening the rule on each table in a copy of the database and expecting the check to notice.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { withTenant } from '../../src/db/pool.ts';
import type { Sql } from '../../src/db/pool.ts';
import { createTestDb } from '../helpers/db.ts';
import type { TestDb } from '../helpers/db.ts';

const at = new Date('2026-01-01T00:00:00Z');
// How to put one row into each table for a customer `t`. n = 0 is the first row, n = 1 a second one that
// does not clash with it (unique keys). Invented values only.
const seeds: Record<string, (s: Sql, t: string, n: number) => PromiseLike<unknown>> = {
  tenants: (s, t, n) => s`insert into tenants (id, name) values (${t}, ${'Customer ' + n})`,
  connections: (s, t, n) => s`insert into connections (tenant_id, provider, api_base_url, secrets_encrypted) values (${t}, ${n ? 'hubspot' : 'stripe'}, 'http://invented.test', ${Buffer.from('invented-not-a-key')})`,
  mappings: (s, t, n) => s`insert into mappings (tenant_id, flow, version, doc) values (${t}, 'customer_to_contact', ${n + 1}, '{}')`,
  inbox_events: (s, t, n) => s`insert into inbox_events (tenant_id, provider, event_id, disposition, body, received_at) values (${t}, 'stripe', ${'evt_' + n}, 'accepted', '{}', ${at})`,
  jobs: (s, t, n) => s`insert into jobs (tenant_id, kind, object_key, run_at, created_at) values (${t}, 'sync', ${'obj_' + n}, ${at}, ${at})`,
  links: (s, t, n) => s`insert into links (tenant_id, stripe_type, stripe_id, hubspot_type, hubspot_id) values (${t}, 'customer', ${'cus_' + n}, 'contacts', '101')`,
  attempts: (s, t) => s`insert into attempts (tenant_id, provider, route, latency_ms, at) values (${t}, 'stripe', 'GET /v1/customers', 5, ${at})`,
  incidents: (s, t) => s`insert into incidents (tenant_id, cause, side, detected_at, summary, fix) values (${t}, 'invented cause', 'platform', ${at}, 'invented', 'invented')`,
  gate_results: (s, t) => s`insert into gate_results (tenant_id, gate, passed, checked_at) values (${t}, 'invented_gate', true, ${at})`,
  audit_log: (s, t) => s`insert into audit_log (tenant_id, actor, action, at) values (${t}, 'tester', 'created', ${at})`,
};
const ownerColumn = (table: string) => (table === 'tenants' ? 'id' : 'tenant_id');

async function tablesOf(db: TestDb): Promise<string[]> {
  const rows = await db.admin`
    select relname from pg_class
    where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> 'schema_migrations' order by relname`;
  return rows.map((r) => r.relname as string);
}

/** A copy with two customers, one row of each table apiece (what this test knows how to fill). */
async function seeded(): Promise<{ db: TestDb; a: string; b: string }> {
  const db = await createTestDb();
  const [a, b] = [randomUUID(), randomUUID()] as [string, string];
  for (const table of Object.keys(seeds)) for (const t of [a, b]) await seeds[table]!(db.admin, t, 0);
  return { db, a, b };
}

/** Tables the database has and this test cannot fill. */
async function unfilled(db: TestDb): Promise<string[]> {
  return (await tablesOf(db)).filter((t) => !seeds[t]);
}

// Runs fn as customer `as` and always rolls back, so nothing an attempt manages to change outlives it.
const ROLLBACK = new Error('rollback');
async function attempt(db: TestDb, as: string, fn: (tx: Sql) => PromiseLike<{ length: number }>): Promise<{ rows: number; error?: string }> {
  const out: { rows: number; error?: string } = { rows: 0 };
  await withTenant(db.sql, as, async (tx) => {
    try { out.rows = (await fn(tx as unknown as Sql)).length; } catch (e) { out.error = (e as Error).message; }
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });
  return out;
}

/** What is wrong with the isolation of one table, looking from each customer at the other. */
async function problems(db: TestDb, table: string, a: string, b: string): Promise<string[]> {
  const seed = seeds[table];
  if (!seed) return [`${table}: this test has no rows for it`];
  const found: string[] = [];
  const col = ownerColumn(table);
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const who = x === a ? 'A' : 'B';
    const own = await withTenant(db.sql, x, (tx) => tx`select ${tx(col)} as owner from ${tx(table)}`);
    if (!own.length) found.push(`${table}: ${who} reads none of its own rows`);
    if (own.some((r) => r.owner !== x)) found.push(`${table}: ${who} reads a row of the other customer`);

    const add = await attempt(db, x, (tx) => seed(tx, y, 1) as never);
    if (!add.error?.includes('row-level security')) found.push(`${table}: ${who} can add a row for the other customer (${add.error ?? 'accepted'})`);

    // Moving the other's row to oneself is the worst change; nothing may match, so nothing may change.
    const change = await attempt(db, x, (tx) => tx`update ${tx(table)} set ${tx(col)} = ${x} where ${tx(col)} = ${y} returning 1`);
    if (change.rows) found.push(`${table}: ${who} can change a row of the other customer`);
    const remove = await attempt(db, x, (tx) => tx`delete from ${tx(table)} where ${tx(col)} = ${y} returning 1`);
    if (remove.rows) found.push(`${table}: ${who} can delete a row of the other customer`);
  }
  return found;
}

let real: { db: TestDb; a: string; b: string };
let copy: { db: TestDb; a: string; b: string }; // the one the rule is loosened in
beforeAll(async () => { [real, copy] = await Promise.all([seeded(), seeded()]); }, 120_000);
afterAll(() => Promise.all([real?.db.drop(), copy?.db.drop()]));

test('this test fills every table the database has', async () => {
  expect(await unfilled(real.db)).toEqual([]);
});

test('each customer reads its own rows and none of the other, and cannot add, change or delete the other\'s, in every table', async () => {
  const found: string[] = [];
  for (const table of await tablesOf(real.db)) found.push(...(await problems(real.db, table, real.a, real.b)));
  expect(found).toEqual([]);
});

test('a table this test cannot fill is named', async () => {
  await copy.db.admin`create table zz_late_table (id int, tenant_id uuid)`;
  try {
    expect(await unfilled(copy.db)).toEqual(['zz_late_table']);
    expect(await problems(copy.db, 'zz_late_table', copy.a, copy.b)).toEqual(['zz_late_table: this test has no rows for it']);
  } finally {
    await copy.db.admin`drop table zz_late_table`;
  }
});

// Three ways the rule can go wrong on one table: no rule at all (security off), a rule that lets everyone
// in, and a rule that was dropped (the table then shows nobody anything).
test('loosening the rule on any one table makes the check fail, and only for that table', async () => {
  const { db, a, b } = copy;
  const policy = (t: string) => `${ownerColumn(t)} = nullif(current_setting('app.tenant_id', true), '')::uuid`;
  const breaks: Record<string, [(t: string) => string, (t: string) => string]> = {
    'security off': [(t) => `alter table ${t} disable row level security`, (t) => `alter table ${t} enable row level security`],
    'rule lets everyone in': [(t) => `alter policy tenant_isolation on ${t} using (true)`, (t) => `alter policy tenant_isolation on ${t} using (${policy(t)})`],
    'rule dropped': [(t) => `drop policy tenant_isolation on ${t}`, (t) => `create policy tenant_isolation on ${t} using (${policy(t)})`],
  };
  const tried: string[] = [];
  for (const table of await tablesOf(db)) {
    for (const [how, [off, on]] of Object.entries(breaks)) {
      await db.admin.unsafe(off(table));
      try {
        const found = await problems(db, table, a, b);
        expect(found.length, `${table} with ${how}`).toBeGreaterThan(0);
        expect(found.every((f) => f.startsWith(`${table}:`))).toBe(true);
      } finally {
        await db.admin.unsafe(on(table));
      }
    }
    tried.push(table);
    expect(await problems(db, table, a, b), `${table} restored`).toEqual([]);
  }
  expect(tried).toEqual(Object.keys(seeds).sort());
});
