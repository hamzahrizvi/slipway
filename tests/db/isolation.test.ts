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
  imports: (s, t) => s`insert into imports (tenant_id, state) values (${t}, 'running')`,
  sending: (s, t, n) => s`insert into sending (tenant_id, stripe_type, stripe_id, fields) values (${t}, 'customer', ${'cus_' + n}, '{phone}')`,
  audit_log: (s, t) => s`insert into audit_log (tenant_id, actor, action, at) values (${t}, 'tester', 'created', ${at})`,
};
// One ordinary column of each table set to a constant: no unique key, nothing that reads the row.
const edits: Record<string, string> = {
  tenants: `name = 'changed'`,
  connections: `api_base_url = 'http://changed.test'`,
  mappings: `doc = '{"changed": true}'`,
  inbox_events: `body = 'changed'`,
  jobs: `last_error = 'changed'`,
  links: `hubspot_id = 'changed'`,
  attempts: `route = 'changed'`,
  incidents: `summary = 'changed'`,
  gate_results: `gate = 'changed'`,
  imports: `customers_done = 7`,
  sending: `fields = '{changed}'`,
  audit_log: `actor = 'changed'`,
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
  return (await tablesOf(db)).filter((t) => !seeds[t] || !edits[t]);
}

/** Every row of one customer in one table, whole, as text. */
const rowsOf = async (s: Sql, table: string, owner: string) =>
  (await s`select to_jsonb(t)::text as row from ${s(table)} t where ${s(ownerColumn(table))} = ${owner} order by 1`).map((r) => r.row as string);

const ROLLBACK = new Error('rollback');
/**
 * Runs fn as customer `as`, then looks at the rows of customer `other` from the system context in the same
 * transaction, which is always rolled back. Returns how it went wrong: the other's rows are not what they
 * were, or an error that is not the refusal expected. Undefined when all is well.
 */
async function attempt(db: TestDb, table: string, as: string, other: string, refusal: RegExp | null, fn: (tx: Sql) => PromiseLike<unknown>): Promise<string | undefined> {
  const before = await rowsOf(db.admin, table, other);
  let wrong: string | undefined;
  await withTenant(db.sql, as, async (t) => {
    const tx = t as unknown as Sql;
    const error = await fn(tx).then(() => undefined, (e: Error) => e.message);
    if (error !== undefined) {
      if (!refusal?.test(error)) wrong = error;
    } else {
      await tx`select set_config('app.system', 'on', true)`;
      if (JSON.stringify(await rowsOf(tx, table, other)) !== JSON.stringify(before)) wrong = 'accepted';
    }
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });
  return wrong;
}

/** What is wrong with the isolation of one table, looking from each customer at the other. */
async function problems(db: TestDb, table: string, a: string, b: string): Promise<string[]> {
  const seed = seeds[table];
  const edit = edits[table];
  if (!seed || !edit) return [`${table}: this test has no rows for it`];
  const found: string[] = [];
  const col = ownerColumn(table);
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const who = x === a ? 'A' : 'B';
    const own = await withTenant(db.sql, x, (tx) => tx`select ${tx(col)} as owner from ${tx(table)}`);
    if (!own.length) found.push(`${table}: ${who} reads none of its own rows`);
    if (own.some((r) => r.owner !== x)) found.push(`${table}: ${who} reads a row of the other customer`);

    // The update and the delete have no where and no returning: with either, Postgres applies the read rule
    // too, and that would hide a hole in the rule for the command itself.
    const rls = /row-level security/;
    const noRight = table === 'audit_log' ? /permission denied/ : null; // append-only: the app may do neither
    const tries: [string, RegExp | null, (tx: Sql) => PromiseLike<unknown>][] = [
      ['add a row for', rls, (tx) => seed(tx, y, 1)],
      ['give a row to', noRight ?? rls, (tx) => tx`update ${tx(table)} set ${tx(col)} = ${y}`],
      ['change a row of', noRight, (tx) => tx`update ${tx(table)} set ${tx.unsafe(edit)}`],
      ['delete a row of', noRight, (tx) => tx`delete from ${tx(table)}`],
    ];
    for (const [what, refusal, fn] of tries) {
      const wrong = await attempt(db, table, x, y, refusal, fn);
      if (wrong) found.push(`${table}: ${who} can ${what} the other customer (${wrong})`);
    }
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

// Ways the rule can go wrong on one table, each with everything the check must then report: no rule at all
// (security off), a rule that lets everyone in, a rule that was dropped (the table then shows nobody
// anything), and a second rule that opens only one command and leaves reading as it was.
test('loosening the rule on any one table makes the check name what got open', async () => {
  const { db, a, b } = copy;
  const policy = (t: string) => `${ownerColumn(t)} = nullif(current_setting('app.tenant_id', true), '')::uuid`;
  const [read, add, give, change, remove] = ['reads a row of', 'can add a row for', 'can give a row to', 'can change a row of', 'can delete a row of'].map((w) => `${w} the other customer`) as [string, string, string, string, string];
  const extra = (rule: (t: string) => string) => [(t: string) => `create policy extra on ${t} ${rule(t)}`, (t: string) => `drop policy extra on ${t}`] as const;
  const breaks: Record<string, readonly [(t: string) => string, (t: string) => string, string[]]> = {
    'security off': [(t) => `alter table ${t} disable row level security`, (t) => `alter table ${t} enable row level security`, [read, add, give, change, remove]],
    'rule lets everyone in': [(t) => `alter policy tenant_isolation on ${t} using (true)`, (t) => `alter policy tenant_isolation on ${t} using (${policy(t)})`, [read, add, give, change, remove]],
    'rule dropped': [(t) => `drop policy tenant_isolation on ${t}`, (t) => `create policy tenant_isolation on ${t} using (${policy(t)})`, ['reads none of its own rows']],
    'every row open to update': [...extra(() => 'for update using (true)'), [give, change]],
    'every row open to update, if it ends up one\'s own': [...extra((t) => `for update using (true) with check (${policy(t)})`), [change]],
    'own rows open to any update': [...extra((t) => `for update using (${policy(t)}) with check (true)`), [give]],
    'every row open to delete': [...extra(() => 'for delete using (true)'), [remove]],
  };
  const tried: string[] = [];
  for (const table of await tablesOf(db)) {
    for (const [how, [off, on, opened]] of Object.entries(breaks)) {
      // The app holds no right to update or delete audit_log, so there no rule can open those.
      const expected = table === 'audit_log' ? opened.filter((o) => ![give, change, remove].includes(o)) : opened;
      await db.admin.unsafe(off(table));
      try {
        const found = (await problems(db, table, a, b)).map((f) => f.replace(/ \(.*\)$/s, ''));
        expect(found, `${table} with ${how}`).toEqual(['A', 'B'].flatMap((who) => expected.map((o) => `${table}: ${who} ${o}`)));
      } finally {
        await db.admin.unsafe(on(table));
      }
    }
    tried.push(table);
    expect(await problems(db, table, a, b), `${table} restored`).toEqual([]);
  }
  expect(tried).toEqual(Object.keys(seeds).sort());
});
